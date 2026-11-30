import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { FileStorage } from '@search-docs/storage';
import { DBEngine } from '@search-docs/db-engine';
import type { SearchDocsConfig } from '@search-docs/types';
import { FileWatcher, type FileChangeEvent } from '../file-watcher.js';
import { WatcherProcess } from '../../watcher/watcher-process.js';

const parcelWatcher = vi.hoisted(() => {
  const callbacks: Array<(error: Error | null, events: Array<{ type: string; path: string }>) => void> = [];
  return {
    callbacks,
    subscribe: vi.fn(async (_root: string, callback: (error: Error | null, events: Array<{ type: string; path: string }>) => void) => {
      callbacks.push(callback);
      return { unsubscribe: vi.fn(async () => {}) };
    }),
  };
});

vi.mock('@parcel/watcher', () => ({ subscribe: parcelWatcher.subscribe }));

const filesConfig = {
  sources: ['docs/**/public-*.md'],
  exclude: ['**/excluded/**'],
  ignoreGitignore: true,
  maxFileSize: 1024 * 1024,
};

function createServiceConfig(projectRoot: string, indexPath: string): SearchDocsConfig {
  return {
    version: '1.0',
    project: { name: 'new-directory-recovery-test', root: projectRoot },
    files: filesConfig,
    indexing: {
      maxTokensPerSection: 2000,
      minTokensForSplit: 100,
      maxDepth: 3,
      vectorDimension: 256,
      embeddingModel: 'test',
    },
    search: { defaultLimit: 10, maxLimit: 100, includeCleanOnly: false },
    server: { host: 'localhost', port: 24280, protocol: 'json-rpc' },
    storage: { documentsPath: projectRoot, indexPath, cachePath: projectRoot },
    worker: { enabled: true, interval: 25, maxConcurrent: 1 },
    watcher: { enabled: true, debounceMs: 0, awaitWriteFinishMs: 0 },
  };
}

async function writeNewDirectoryFixture(projectRoot: string): Promise<string> {
  const directory = path.join(projectRoot, 'docs', 'new');
  await mkdir(path.join(directory, 'excluded'), { recursive: true });
  await writeFile(path.join(directory, 'public-accepted.md'), '# Accepted\n\nThis document is in scope.');
  await writeFile(path.join(directory, 'public-ignored.md'), '# Git ignored');
  await writeFile(path.join(directory, 'not-public.md'), '# Outside sources');
  await writeFile(path.join(directory, 'excluded', 'public-excluded.md'), '# Excluded');
  return directory;
}

function emitOnlyDirectoryCreate(directory: string): Array<{ type: string; path: string }> {
  const events = [{ type: 'create', path: directory }];
  expect(parcelWatcher.callbacks).toHaveLength(1);
  parcelWatcher.callbacks[0](null, events);
  return events;
}

async function startEmbeddingStub(): Promise<{ server: Server; url: string }> {
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/health') {
      response.end(JSON.stringify({ model: 'test', vectorDimension: 256 }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: string[] };
    response.end(JSON.stringify({ embeddings: body.input.map(() => Array(256).fill(0.1)) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Embedding stub failed to listen');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe('deep target の新規ディレクトリ回復', () => {
  let temporaryRoot: string;

  beforeEach(async () => {
    parcelWatcher.callbacks.length = 0;
    parcelWatcher.subscribe.mockClear();
    temporaryRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'new-directory-recovery-')));
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('子 Markdown 通知を欠落させても、対象ファイルだけを add として回収する', async () => {
    const projectRoot = path.join(temporaryRoot, 'project');
    const docsRoot = path.join(projectRoot, 'docs');
    await mkdir(docsRoot, { recursive: true });
    await writeFile(path.join(projectRoot, '.gitignore'), 'docs/new/public-ignored.md\n');
    const watcher = new FileWatcher({
      rootDir: projectRoot,
      filesConfig,
      watcherConfig: { enabled: true, debounceMs: 0, awaitWriteFinishMs: 0 },
    });
    const events: FileChangeEvent[] = [];
    const errors: Error[] = [];
    watcher.on('change', event => events.push(event));
    watcher.on('error', error => errors.push(error));
    try {
      await watcher.start();
      const directory = await writeNewDirectoryFixture(projectRoot);
      const internal = watcher as unknown as {
        subscribedTargets: Array<{ root: string; depth: string }>;
        discovery: { findFilesUnder(directory: string): Promise<string[]> };
      };

      // Native watcher から届いたのはディレクトリ作成だけ。既に存在する子ファイル通知は送らない。
      expect(internal.subscribedTargets).toContainEqual({
        root: docsRoot, depth: 'deep', ignorePatterns: expect.any(Array), ignorePaths: [],
      });
      expect(await internal.discovery.findFilesUnder('docs/new')).toEqual(['docs/new/public-accepted.md']);
      expect(emitOnlyDirectoryCreate(directory)).toEqual([{ type: 'create', path: directory }]);
      await vi.waitFor(() => expect(events).toEqual([
        expect.objectContaining({ type: 'add', path: 'docs/new/public-accepted.md' }),
      ]));
      expect(errors).toEqual([]);
    } finally {
      await watcher.stop();
    }
  });

  it('同じ通知欠落条件から FileStorage 保存と LanceDB section 作成まで進み、各 filter を保つ', { timeout: 60000 }, async () => {
    const projectRoot = path.join(temporaryRoot, 'project');
    const docsRoot = path.join(projectRoot, 'docs');
    await mkdir(docsRoot, { recursive: true });
    await writeFile(path.join(projectRoot, '.gitignore'), 'docs/new/public-ignored.md\n');

    const { server: embeddingServer, url } = await startEmbeddingStub();
    const storage = new FileStorage({ basePath: path.join(temporaryRoot, 'documents') });
    await mkdir(storage.getBasePath(), { recursive: true });
    const db = new DBEngine({ dbPath: path.join(temporaryRoot, 'index'), embeddingUrl: url });
    const watcherProcess = new WatcherProcess(
      createServiceConfig(projectRoot, path.join(temporaryRoot, 'index')),
      storage,
      db,
    );
    const internal = watcherProcess as unknown as {
      writerId: string;
      transitionToWatching(): Promise<void>;
      startupSyncWorker: { waitForSync(): Promise<void> };
    };

    try {
      await db.connect();
      await db.claimWriter({ writerId: internal.writerId, host: 'test', pid: process.pid });
      await internal.transitionToWatching();
      await internal.startupSyncWorker.waitForSync();

      const directory = await writeNewDirectoryFixture(projectRoot);
      expect(emitOnlyDirectoryCreate(directory)).toEqual([{ type: 'create', path: directory }]);

      const acceptedPath = 'docs/new/public-accepted.md';
      await vi.waitFor(async () => {
        expect((await storage.get(acceptedPath))?.content).toContain('in scope');
        expect((await db.getSectionsByPath(acceptedPath)).sections.length).toBeGreaterThan(0);
      }, { timeout: 30000, interval: 50 });

      for (const rejectedPath of [
        'docs/new/public-ignored.md',
        'docs/new/not-public.md',
        'docs/new/excluded/public-excluded.md',
      ]) {
        expect(await storage.get(rejectedPath)).toBeNull();
        expect((await db.getSectionsByPath(rejectedPath)).sections).toHaveLength(0);
      }
    } finally {
      try {
        await watcherProcess.stop();
      } finally {
        await new Promise<void>((resolve, reject) => {
          embeddingServer.close(error => error ? reject(error) : resolve());
        });
      }
    }
  });
});

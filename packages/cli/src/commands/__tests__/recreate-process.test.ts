import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine, MaintenanceLock } from '@search-docs/db-engine';
import { DEFAULT_CONFIG } from '@search-docs/types';

describe.skipIf(process.platform === 'win32')('CLI 再構築と purge の実プロセス', () => {
  it('確認なしと不明ファイルを拒否し、実 DB の再構築後に purge できる', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'recreate-cli-'));
    const outside = `${root}-outside.md`;
    let failEmbedding = false;
    let openaiRequests = 0;
    let ollamaDigest = false;
    let serverDimension = 256;
    let serverReady = true;
    const embedding = createServer((req, res) => {
      if (req.url === '/health' || req.url === '/ready') { res.writeHead(200).end(JSON.stringify({ status: 'ok', ready: serverReady, vectorDimension: serverDimension, model: 'test' })); return; }
      if (req.url === '/api/tags') { res.writeHead(200).end(JSON.stringify({ models: [{ name: 'test-model:latest', ...(ollamaDigest ? { digest: 'test-digest' } : {}) }] })); return; }
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: string[]; dimensions: number };
        const embeddings = body.input.map(() => Array.from({ length: body.dimensions }, (_, i) => !failEmbedding && i === 0 ? 1 : 0));
        if (req.url === '/v1/embeddings') {
          if (req.headers.authorization !== 'Bearer test-key') { res.writeHead(401).end(); return; }
          openaiRequests++;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: embeddings.map((vector, index) => ({ index, embedding: vector })) }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ embeddings }));
      });
    });
    await new Promise<void>((resolve, reject) => { embedding.once('error', reject); embedding.listen(0, '127.0.0.1', resolve); });
    const address = embedding.address();
    if (!address || typeof address === 'string') throw new Error('listen failed');
    const url = `http://127.0.0.1:${address.port}`;
    const executable = path.resolve('dist/index.js');
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [executable, ...args], { cwd: root, env: { ...process.env, UV_NO_SYNC: '1', UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? path.join(root, '.uv-cache'), EMBEDDING_URL: url }, maxBuffer: 4 * 1024 * 1024, timeout: 30000 });
    try {
      await mkdir(path.join(root, '.search-docs/index'), { recursive: true });
      await writeFile(path.join(root, 'source.md'), '# Title\n\nDocument');
      await writeFile(outside, '# Outside');
      const config = { ...DEFAULT_CONFIG, project: { name: 'test', root }, files: { ...DEFAULT_CONFIG.files, sources: ['*.md'], respectGitignore: false }, indexing: { ...DEFAULT_CONFIG.indexing, embeddingUrl: url } };
      const configPath = path.join(root, '.search-docs.json');
      await writeFile(configPath, JSON.stringify(config));
      await expect(run('index', 'recreate')).rejects.toThrow();
      const manifest = path.join(root, '.search-docs/index/sections.lance/_versions/1.manifest');
      await mkdir(path.dirname(manifest), { recursive: true });
      await writeFile(manifest, 'old index');
      for (const source of [`{../${path.basename(outside)},source.md}`, 'missing/*.md']) {
        await writeFile(configPath, JSON.stringify({ ...config, files: { ...config.files, sources: [source] } }));
        await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
        expect(await readFile(manifest, 'utf8')).toBe('old index');
      }
      await rm(path.join(root, '.search-docs/index/sections.lance'), { recursive: true });
      await writeFile(configPath, JSON.stringify(config));
      const unknown = path.join(root, '.search-docs/index/unknown.txt');
      await writeFile(unknown, 'original');
      await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
      expect(await readFile(unknown, 'utf8')).toBe('original');
      await rm(unknown);
      await run('index', 'recreate', '--confirm-isolated');
      const engine = new DBEngine({ dbPath: path.join(root, '.search-docs/index'), embeddingUrl: url });
      try { await engine.connect(); expect((await engine.getSectionsByPath('source.md')).sections.length).toBeGreaterThan(0); } finally { await engine.disconnect(); }
      await run('index', 'purge', '--confirm-isolated');
      expect((await readdir(path.join(root, '.search-docs/index'))).sort()).toEqual([
        'embedding_identity.lance', 'index_requests.lance', 'sections.lance', 'writer_heartbeat.lance',
      ]);
      const empty = new DBEngine({ dbPath: path.join(root, '.search-docs/index'), readOnly: true });
      try { await empty.connect({ skipInitModel: true }); expect(await empty.getIndexedPaths()).toEqual([]); } finally { await empty.disconnect(); }
      expect(await readFile(path.join(root, 'source.md'), 'utf8')).toContain('Document');
      failEmbedding = true;
      try {
        await run('index', 'recreate', '--confirm-isolated');
        throw new Error('索引化失敗が成功扱いになりました');
      } catch (error) {
        const failure = error as Error & { killed?: boolean; stderr?: string };
        expect(failure.killed).not.toBe(true);
        expect(failure.stderr).toContain('zero vector');
      }
      const lock = new MaintenanceLock(path.join(root, '.search-docs/.search-docs-maintenance'));
      await expect(lock.acquireExclusive({ requireComplete: true })).rejects.toThrow(/未完了/);
      failEmbedding = false;
      await run('index', 'recreate', '--confirm-isolated');
      const lease = await lock.acquireExclusive({ requireComplete: true });
      await lease.release();
      const provider = { provider: 'openai-compatible', baseUrl: `${url}/v1`, model: 'test-model', apiKey: 'test-key' };
      const previousIndex = await readdir(path.join(root, '.search-docs/index'));
      const versions = path.join(root, '.search-docs/index/sections.lance/_versions');
      const priorManifest = path.join(versions, (await readdir(versions))[0]);
      const priorManifestBytes = await readFile(priorManifest);
      await writeFile(configPath, JSON.stringify({ ...config, indexing: { ...config.indexing, embedding: { provider: 'builtin', url: 'http://127.0.0.1:1' } } }));
      await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
      expect(await readdir(path.join(root, '.search-docs/index'))).toEqual(previousIndex);
      expect(await readFile(priorManifest)).toEqual(priorManifestBytes);
      serverDimension = 128;
      await writeFile(configPath, JSON.stringify({ ...config, indexing: { ...config.indexing, embedding: { provider: 'builtin', url } } }));
      await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
      expect(await readFile(priorManifest)).toEqual(priorManifestBytes);
      serverDimension = 256;
      serverReady = false;
      await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
      expect(await readFile(priorManifest)).toEqual(priorManifestBytes);
      serverReady = true;
      await writeFile(configPath, JSON.stringify({ ...config, indexing: { ...config.indexing, embedding: { ...provider, baseUrl: 'http://127.0.0.1:1/v1' } } }));
      await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
      expect(await readdir(path.join(root, '.search-docs/index'))).toEqual(previousIndex);
      await writeFile(configPath, JSON.stringify({ ...config, indexing: { ...config.indexing, embedding: provider } }));
      await run('index', 'recreate', '--confirm-isolated');
      expect(openaiRequests).toBeGreaterThan(1);
      const externalEngine = new DBEngine({ dbPath: path.join(root, '.search-docs/index'), embeddingUrl: provider.baseUrl, embeddingDimension: config.indexing.vectorDimension, embeddingProvider: provider.provider, embeddingModel: provider.model, embeddingOptions: provider });
      try { await externalEngine.connect(); expect((await externalEngine.getSectionsByPath('source.md')).sections.length).toBeGreaterThan(0); } finally { await externalEngine.disconnect(); }
      const ollama = { provider: 'ollama-compat', url, model: 'test-model' };
      await writeFile(configPath, JSON.stringify({ ...config, indexing: { ...config.indexing, embedding: ollama } }));
      const openaiIndex = await readdir(path.join(root, '.search-docs/index'));
      const openaiManifest = path.join(versions, (await readdir(versions))[0]);
      const openaiManifestBytes = await readFile(openaiManifest);
      await expect(run('index', 'recreate', '--confirm-isolated')).rejects.toThrow();
      expect(await readdir(path.join(root, '.search-docs/index'))).toEqual(openaiIndex);
      expect(await readFile(openaiManifest)).toEqual(openaiManifestBytes);
      ollamaDigest = true;
      await run('index', 'recreate', '--confirm-isolated');
      const ollamaEngine = new DBEngine({ dbPath: path.join(root, '.search-docs/index'), embeddingUrl: url, embeddingDimension: config.indexing.vectorDimension, embeddingProvider: ollama.provider, embeddingModel: ollama.model, embeddingOptions: ollama });
      try { await ollamaEngine.connect(); expect((await ollamaEngine.getSectionsByPath('source.md')).sections.length).toBeGreaterThan(0); } finally { await ollamaEngine.disconnect(); }
    } finally {
      await new Promise<void>((resolve, reject) => embedding.close(error => error ? reject(error) : resolve()));
      await rm(outside, { force: true });
      await rm(root, { recursive: true, force: true });
    }
  }, 60000);
});

import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DEFAULT_CONFIG } from '@search-docs/types';
import { expect, it, vi } from 'vitest';

it('linked MCP は main の既存 index を検索し linked に index を作らない', async () => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'search-docs-worktree-e2e-')));
  const main = path.join(temp, 'main');
  const linked = path.join(temp, 'linked');
  await mkdir(main);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: main, stdio: 'pipe' });
  const embedding = createServer((req, res) => {
    if (req.url === '/health' || req.url === '/ready') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', ready: true, vectorDimension: 256, model: 'test' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const vector = Array.from({ length: 256 }, (_, i) => i === 0 ? 1 : 0);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ embeddings: inputs.map(() => vector) }));
    });
  });
  await new Promise<void>((resolve, reject) => { embedding.once('error', reject); embedding.listen(0, '127.0.0.1', resolve); });
  const address = embedding.address();
  if (!address || typeof address === 'string') throw new Error('listen failed');
  const url = `http://127.0.0.1:${address.port}`;
  const env = { ...process.env, EMBEDDING_URL: url, UV_NO_SYNC: '1' } as Record<string, string>;
  delete env.SEARCH_DOCS_CONFIG;
  delete env.VIRTUAL_ENV;
  const clients: Client[] = [];
  try {
    git('init');
    const config = {
      ...DEFAULT_CONFIG,
      project: { name: 'worktree-e2e', root: '.' },
      files: { ...DEFAULT_CONFIG.files, sources: ['*.md'], respectGitignore: false },
      indexing: { ...DEFAULT_CONFIG.indexing, embeddingUrl: url },
      watcher: { ...DEFAULT_CONFIG.watcher, enabled: false },
      worker: { ...DEFAULT_CONFIG.worker, enabled: false },
    };
    await writeFile(path.join(main, '.search-docs.json'), JSON.stringify(config));
    await writeFile(path.join(main, 'document.md'), '# Main document\n\nMAIN_ONLY_CONTENT\n');
    git('add', '.search-docs.json', 'document.md');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial');
    git('worktree', 'add', '-b', 'linked', linked);
    await writeFile(path.join(linked, 'document.md'), '# Linked document\n\nLINKED_ONLY_CONTENT\n');
    await mkdir(path.join(linked, 'docs'));
    await mkdir(path.join(temp, 'alias'));
    const linkedAlias = path.join(temp, 'alias', 'sub');
    await symlink(path.join(linked, 'docs'), linkedAlias, 'dir');

    await mkdir(path.join(main, '.search-docs', 'index'), { recursive: true });
    const cli = path.resolve('packages/cli/dist/index.js');
    const recreated = await promisify(execFile)(process.execPath, [cli, 'index', 'recreate', '--confirm-isolated'], { cwd: linked, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
    expect(recreated.stdout).toContain(`対象インデックス: ${path.join(main, '.search-docs/index')}`);
    const mcp = path.resolve('packages/mcp-server/dist/server.js');
    for (const project of [main, linked, linkedAlias]) {
      const client = new Client({ name: 'worktree-e2e', version: '1' });
      clients.push(client);
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, '--project-dir', project], cwd: project, env, stderr: 'pipe' }));
      const result = JSON.stringify(await client.callTool({ name: 'search', arguments: { query: 'main document' } }));
      expect(result).toContain('document.md');
      expect(result).toContain('MAIN_ONLY_CONTENT');
      expect(result).not.toContain('LINKED_ONLY_CONTENT');
      await client.close();
    }
    await expect(access(path.join(main, '.search-docs/index'))).resolves.toBeUndefined();
    await expect(access(path.join(linked, '.search-docs/index'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(path.join(linkedAlias, '.search-docs/index'))).rejects.toMatchObject({ code: 'ENOENT' });
    // SDK の close() は SIGTERM を送るが、サーバの停止完了は待たない。
    await vi.waitFor(async () => {
      expect(await readdir(path.join(main, '.search-docs/.search-docs-maintenance/users'))).toEqual([]);
    }, { timeout: 10000, interval: 100 });
    const purged = await promisify(execFile)(process.execPath, [cli, 'index', 'purge', '--confirm-isolated'], { cwd: linked, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
    expect(purged.stdout).toContain(`対象インデックス: ${path.join(main, '.search-docs/index')}`);
    await expect(access(path.join(linked, '.search-docs/index'))).rejects.toMatchObject({ code: 'ENOENT' });
    const afterPurge = new Client({ name: 'after-purge', version: '1' });
    clients.push(afterPurge);
    await afterPurge.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, '--project-dir', main], cwd: main, env, stderr: 'pipe' }));
    const empty = JSON.stringify(await afterPurge.callTool({ name: 'search', arguments: { query: 'main document' } }));
    expect(empty).toContain('検索結果: 0件');
    expect(empty).not.toContain('MAIN_ONLY_CONTENT');
    expect(empty).not.toContain('document.md');
    await afterPurge.close();
    await vi.waitFor(async () => {
      expect(await readdir(path.join(main, '.search-docs/.search-docs-maintenance/users'))).toEqual([]);
    }, { timeout: 10000, interval: 100 });
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await new Promise<void>(resolve => embedding.close(() => resolve()));
    await rm(temp, { recursive: true, force: true });
  }
}, 90000);

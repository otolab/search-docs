import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

// 明示実行する Docker 検証。通常の unit suite で Docker に依存しない。
it.skipIf(process.env.TEST_WORKTREE_DOCKER !== '1')('Docker の mount に応じた worktree の解決を確認する', async () => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'search-docs-docker-worktree-')));
  const main = path.join(temp, 'main');
  const linked = path.join(temp, 'linked');
  await mkdir(main);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: main, stdio: 'pipe' });
  const repo = await realpath(process.cwd());
  const docker = (...args: string[]) => promisify(execFile)('docker', args, { timeout: 30000, maxBuffer: 1024 * 1024 });
  try {
    git('init');
    await writeFile(path.join(main, '.search-docs.json'), JSON.stringify({ project: { root: '.' } }));
    git('add', '.search-docs.json');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial');
    git('worktree', 'add', '-b', 'linked', linked);
    const configScript = `import { ConfigLoader } from '/app/packages/config/dist/index.js'; const result = await ConfigLoader.resolve({ cwd: process.argv[1], traverseUp: false }); console.log(JSON.stringify({ root: result.projectRoot }));`;
    const base = ['run', '--rm', '--network', 'none', '-v', `${repo}:/app:ro`];
    const fallback = await docker(...base, '-v', `${linked}:/workspace:ro`, 'node:22-bookworm-slim', 'node', '--input-type=module', '-e', configScript, '/workspace');
    expect(fallback.stdout).toContain('"root":"/workspace"');
    expect(fallback.stderr).toContain('separate index may be created');

    const resolved = await docker(...base, '-v', `${temp}:${temp}`, 'node:22-bookworm-slim', 'node', '--input-type=module', '-e', configScript, linked);
    expect(JSON.parse(resolved.stdout.trim())).toEqual({ root: main });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60000);

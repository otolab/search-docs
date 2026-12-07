import { describe, expect, it } from 'vitest';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { DBEngine, MaintenanceLock } from '@search-docs/db-engine';
import { DEFAULT_CONFIG } from '@search-docs/types';

function waitForBootstrapPause(child: ChildProcess): Promise<{ workerPid: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    let output = '';
    let stderr = '';
    let finished = false;
    let timer: NodeJS.Timeout;
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const finish = (error?: Error, workerPid?: number) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (error) reject(error);
      else resolve({ workerPid: workerPid!, stderr });
    };
    const onStdout = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/BOOTSTRAP_PAUSED:(\d+)/);
      if (match) finish(undefined, Number(match[1]));
    };
    const onStderr = (chunk: Buffer) => { stderr += chunk.toString(); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`bootstrap pause 前に子プロセスが終了しました (${code ?? signal}): ${stderr}`));
    };
    const onError = (error: Error) => finish(error);
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
    child.once('error', onError);
    timer = setTimeout(() => finish(new Error(`bootstrap pause を待てませんでした: ${stderr}`)), 45_000);
  });
}

async function waitForWorkerGroupExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (true) {
    try { process.kill(-pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`試験 worker group の停止を確認できません: ${pid}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe.skipIf(process.platform === 'win32')('bootstrap crash recovery', () => {
  it('初期化中 SIGKILL 後に通常接続を拒否し、CLI recreate で復旧する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bootstrap-crash-recovery-'));
    const indexPath = path.join(root, '.search-docs/index');
    const managementPath = path.join(root, '.search-docs/.search-docs-maintenance');
    const dimension = DEFAULT_CONFIG.indexing.vectorDimension;
    let embeddingUrl = '';
    const embedding = createServer((req, res) => {
      if (req.url === '/health' || req.url === '/ready') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          status: 'ok', ready: true, model: 'test', vectorDimension: dimension,
        }));
        return;
      }
      if (req.method !== 'POST') {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        let body: { input?: string[] };
        try { body = JSON.parse(Buffer.concat(chunks).toString()) as { input?: string[] }; }
        catch { res.writeHead(400).end(); return; }
        const vectors = (body.input ?? ['']).map(() => Array(dimension).fill(0.1));
        if (req.url === '/v1/embeddings') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            data: vectors.map((embedding, index) => ({ index, embedding })),
          }));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ embeddings: vectors }));
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      embedding.once('error', reject);
      embedding.listen(0, '127.0.0.1', resolve);
    });
    const address = embedding.address();
    if (!address || typeof address === 'string') throw new Error('embedding server listen failed');
    embeddingUrl = `http://127.0.0.1:${address.port}`;

    const config = {
      ...DEFAULT_CONFIG,
      project: { name: 'bootstrap-crash-recovery', root },
      files: { ...DEFAULT_CONFIG.files, sources: ['source.md'], respectGitignore: false },
      indexing: { ...DEFAULT_CONFIG.indexing, embeddingUrl },
      worker: { ...DEFAULT_CONFIG.worker, enabled: false },
      watcher: { ...DEFAULT_CONFIG.watcher, enabled: false },
    };
    await writeFile(path.join(root, '.search-docs.json'), JSON.stringify(config));
    await writeFile(path.join(root, 'source.md'), '# Recovery\n\nThe source must remain available.');

    const dbEngineModuleUrl = import.meta.resolve('@search-docs/db-engine');
    const childScript = `
const { DBEngine } = await import(${JSON.stringify(dbEngineModuleUrl)});
const [indexPath, embeddingUrl] = process.argv.slice(1);
const engine = new DBEngine({ dbPath: indexPath, embeddingUrl });
const sendRequest = engine.sendRequest.bind(engine);
engine.sendRequest = async (method, ...args) => {
  if (method === 'verifyInitialization') {
    process.stdout.write('BOOTSTRAP_PAUSED:' + engine.worker.pid + '\\\\n');
    await new Promise(() => {});
  }
  return sendRequest(method, ...args);
};
await engine.connect();
`;
    const childBaseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'VIRTUAL_ENV'));
    const env = { ...childBaseEnv, EMBEDDING_URL: embeddingUrl, UV_NO_SYNC: '1' };
    let bootstrap: ChildProcess | undefined;
    let workerPid: number | undefined;
    let childSpawned = false;
    let workerSignalSent = false;
    let workerCheckAttempted = false;
    let workerGroupStopped = false;
    try {
      bootstrap = spawn(process.execPath, ['--input-type=module', '-e', childScript, indexPath, embeddingUrl], {
        cwd: root,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      childSpawned = true;
      const paused = await waitForBootstrapPause(bootstrap);
      workerPid = paused.workerPid;
      await access(path.join(managementPath, 'incomplete'));
      await access(path.join(indexPath, 'sections.lance'));

      const bootstrapExit = once(bootstrap, 'exit');
      bootstrap.kill('SIGKILL');
      try { process.kill(-workerPid, 'SIGKILL'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      workerSignalSent = true;
      await bootstrapExit;
      await expect(access(path.join(managementPath, 'incomplete'))).resolves.toBeUndefined();
      await expect(access(path.join(managementPath, 'exclusive'))).resolves.toBeUndefined();
      await expect(new MaintenanceLock(managementPath).acquireExclusive()).rejects.toThrow(/保守操作/);
      workerCheckAttempted = true;
      await waitForWorkerGroupExit(workerPid);
      workerGroupStopped = true;
      bootstrap = undefined;

      // 試験では worker group に SIGKILL を送った。実運用では全アクセスの停止確認後に限り除去する。
      await rmdir(path.join(managementPath, 'exclusive'));
      const rejected = new DBEngine({ dbPath: indexPath, embeddingUrl });
      await expect(rejected.connect()).rejects.toThrow(/未完了/);

      const runCli = promisify(execFile);
      await runCli(process.execPath, [path.resolve('dist/index.js'), 'index', 'recreate', '--confirm-isolated'], {
        cwd: root,
        env,
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });

      const recovered = new DBEngine({ dbPath: indexPath, embeddingUrl });
      try {
        await recovered.connect();
        expect((await recovered.getSectionsByPath('source.md')).sections.length).toBeGreaterThan(0);
      } finally {
        await recovered.disconnect();
      }
      await expect(readFile(path.join(root, 'source.md'), 'utf8')).resolves.toContain('The source must remain available.');
      await expect(access(path.join(managementPath, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(path.join(managementPath, 'exclusive'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      try {
        if (bootstrap && bootstrap.exitCode === null && bootstrap.signalCode === null) {
          const bootstrapExit = once(bootstrap, 'exit');
          bootstrap.kill('SIGKILL');
          if (workerPid && !workerSignalSent) {
            try { process.kill(-workerPid, 'SIGKILL'); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
            workerSignalSent = true;
          }
          await bootstrapExit;
        }
        if (workerPid && workerSignalSent && !workerCheckAttempted) {
          workerCheckAttempted = true;
          await waitForWorkerGroupExit(workerPid);
          workerGroupStopped = true;
        }
      } finally {
        await new Promise<void>((resolve, reject) => embedding.close(error => error ? reject(error) : resolve()));
        if (!childSpawned || workerGroupStopped) {
          await rm(root, { recursive: true, force: true });
        } else {
          console.error(`試験 worker の停止を確認できないため一時領域を保持します: ${root}`);
        }
      }
    }
  }, 90_000);
});

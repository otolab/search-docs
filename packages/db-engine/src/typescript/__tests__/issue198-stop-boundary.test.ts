import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('issue 198 stop boundary', () => {
  it('通常 worker の停止未確認は報告する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-shared-stop-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    try {
      const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
      const internal = engine as unknown as { worker: typeof worker; workerGroups: Set<typeof worker> };
      internal.worker = worker;
      internal.workerGroups.add(worker);
      const originalKill = process.kill.bind(process);
      vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid === -worker.pid!) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
        return originalKill(pid, signal);
      });
      const first = engine.disconnect();
      await expect(first).rejects.toThrow(/停止を確認できません.*permission denied/);
      expect(engine.disconnect()).toBe(first);
      const exclusive = await lock.acquireExclusive(); await exclusive.release();
    } finally {
      vi.restoreAllMocks();
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, 'exit');
        try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* test child only */ }
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it('不明な既存 DB は非変更で失敗し worker を停止する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-reinit-race-'));
    const index = path.join(root, 'index');
    await mkdir(index);
    await writeFile(path.join(index, 'old'), 'simulated old index');
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const endpoint = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { endpoint.once('error', reject); endpoint.listen(0, '127.0.0.1', resolve); });
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('endpoint listen failed');
    const engine = new DBEngine({ dbPath: index, maintenanceLock: lock, embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    const internal = engine as unknown as { worker: { pid?: number } | null; workerGroups: Set<unknown>; sendRequest(method: string, params?: unknown): Promise<unknown> };
    const request = vi.spyOn(internal, 'sendRequest');
    try {
      await expect(engine.connect()).rejects.toThrow(/UNKNOWN/);
      expect(request.mock.calls.some(([method]) => method === 'initModel')).toBe(false);
      expect(internal.worker).toBeNull();
      expect(internal.workerGroups.size).toBe(0);
      expect(await readFile(path.join(index, 'old'), 'utf8')).toBe('simulated old index');
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      request.mockRestore();
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});

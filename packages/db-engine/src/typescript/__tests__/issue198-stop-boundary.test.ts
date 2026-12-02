import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('issue 198 stop boundary', () => {
  it('停止未確認なら既存 shared を残し同じ identity の shared を許す', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-shared-stop-'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same-project');
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    const internal = engine as unknown as { worker: typeof worker; workerGroups: Set<typeof worker>; storageRegistrationRelease: () => Promise<void> };
    internal.storageRegistrationRelease = await lock.acquireShared();
    internal.worker = worker;
    internal.workerGroups.add(worker);
    const originalKill = process.kill.bind(process);
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -worker.pid!) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      const first = engine.disconnect();
      await expect(first).rejects.toThrow(/停止を確認できません.*permission denied/);
      expect(engine.disconnect()).toBe(first);
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      const next = await lock.acquireShared();
      await next();
      await expect(new MaintenanceLock(path.join(root, 'control'), 'different-project').acquireShared()).rejects.toThrow(/異なる/);
    } finally {
      spy.mockRestore();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* test child only */ }
      await once(worker, 'exit');
      await rm(root, { recursive: true, force: true });
    }
  });

  it('disconnect の拒否は停止以外の登録解放エラーでも発生する', async () => {
    const engine = new DBEngine();
    const internal = engine as unknown as { storageRegistrationRelease: () => Promise<void> };
    internal.storageRegistrationRelease = vi.fn().mockRejectedValue(new Error('registration release failed'));
    const first = engine.disconnect();
    await expect(first).rejects.toThrow(/停止後の共有登録 cleanup.*registration release failed/);
    expect(engine.disconnect()).toBe(first);
  });

  it('exclusive owner は既存 shared API で登録を追加できない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-exclusive-shared-'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same-project');
    const lease = await lock.acquireExclusive();
    try {
      await expect(lock.acquireShared()).rejects.toThrow(/保守操作/);
      await lease.markIncomplete();
      await expect(lock.acquireShared()).rejects.toThrow(/保守操作/);
      await lease.complete();
      await expect(lock.acquireShared()).rejects.toThrow(/保守操作/);
      await lease.release();
      const user = await lock.acquireShared();
      await user();
      const second = await lock.acquireExclusive();
      await second.markIncomplete();
      await second.release();
      await expect(lock.acquireShared()).rejects.toThrow(/未完了/);
    } finally { await lease.release(); await rm(root, { recursive: true, force: true }); }
  });

  it('通常 connect の再初期化切替は worker 停止確認後に shared を解放する', async () => {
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
    const internal = engine as unknown as { worker: { pid?: number } | null; workerGroups: Set<unknown> };
    const acquire = lock.acquireSharedAfterExclusiveWait.bind(lock);
    let switched = false;
    vi.spyOn(lock, 'acquireSharedAfterExclusiveWait').mockImplementation(async timeout => {
      if (!switched) {
        switched = true;
        const other = await lock.acquireExclusive();
        await other.markIncomplete();
        await rm(path.join(index, 'old'));
        await other.complete();
        await other.release();
      }
      return acquire(timeout);
    });
    const release = engine.releaseStorageRegistration.bind(engine);
    let stoppedBeforeRelease = false;
    vi.spyOn(engine, 'releaseStorageRegistration').mockImplementation(async () => {
      if (switched && !stoppedBeforeRelease) {
        expect(internal.worker).toBeNull();
        expect(internal.workerGroups.size).toBe(0);
        await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
        stoppedBeforeRelease = true;
      }
      await release();
    });
    vi.spyOn(lock, 'tryAcquireBootstrapExclusive').mockRejectedValue(new Error('stop after safe cutover'));
    try {
      await expect(engine.connect()).rejects.toThrow('stop after safe cutover');
      expect(stoppedBeforeRelease).toBe(true);
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});

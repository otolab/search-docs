import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('DBEngine.disconnect', () => {
  it('重複診断は strict lock を取得しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-diagnostic-identity-'));
    const lock = new MaintenanceLock(path.join(root, '.search-docs', '.search-docs-maintenance'));
    const acquireShared = vi.spyOn(lock, 'acquireShared').mockRejectedValue(new Error('strict identity lock'));
    const engine = new DBEngine({
      dbPath: path.join(root, '.search-docs', 'index'),
      maintenanceLock: lock,
    });
    await mkdir(path.join(root, '.search-docs', 'index'), { recursive: true });
    try {
      await expect(engine.diagnoseDuplicateSections()).rejects.toThrow(/sections/);
      expect(acquireShared).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('exclusive / incomplete 中も重複診断を開始し、読取り失敗を返す', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-diagnostic-lock-'));
    const lock = new MaintenanceLock(path.join(root, '.search-docs-maintenance'));
    const exclusive = await lock.acquireExclusive();
    await exclusive.markIncomplete();
    await mkdir(path.join(root, 'index'));
    try {
      const engine = new DBEngine({ dbPath: path.join(root, 'index') });
      await expect(engine.diagnoseDuplicateSections()).rejects.toThrow(/sections/);
    } finally {
      await exclusive.release();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('子プロセスの終了まで待機する', async () => {
    const worker = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200)); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await once(worker.stdout!, 'data');
      const engine = new DBEngine();
      const internal = engine as unknown as { worker: typeof worker; workerGroups: Set<typeof worker> };
      internal.worker = worker;
      internal.workerGroups.add(worker);
      const start = Date.now();
      const stopping = engine.disconnect();
      await expect(engine.connect()).rejects.toThrow(/停止中/);
      await expect(engine.diagnoseDuplicateSections()).rejects.toThrow(/停止中/);
      await stopping;
      expect(Date.now() - start).toBeGreaterThanOrEqual(150);
      expect(worker.exitCode !== null || worker.signalCode !== null).toBe(true);
    } finally {
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* 終了済み */ }
    }
  });

  it.each(['停止処理中', '再起動待機中'])('実 DB ワーカーの%sに停止すると、登録解放後に再接続しない', async stage => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-restart-stop-'));
    const lock = new MaintenanceLock(path.join(root, '.search-docs-maintenance'));
    const release = await lock.acquireShared();
    const engine = new DBEngine({ dbPath: path.join(root, 'index') });
    const internal = engine as unknown as { restartWorker(): Promise<void>; worker: unknown; workerGroups: Set<unknown> };
    try {
      await engine.connect({ skipInitModel: true });
      const restarting = internal.restartWorker();
      if (stage === '再起動待機中') {
        while (engine.getConnectionState().state !== 'disconnected') {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      await engine.disconnect();
      await release();
      const exclusive = await lock.acquireExclusive();
      try {
        await restarting;
        expect(internal.worker).toBeNull();
        expect(internal.workerGroups.size).toBe(0);
        expect(engine.getConnectionState().state).toBe('disconnected');
      } finally { await exclusive.release(); }
    } finally {
      await engine.disconnect();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('readOnly worker の停止未確認は報告し、主登録解放後の保守を阻止しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-diagnostic-stop-'));
    await mkdir(path.join(root, 'index'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same-project');
    const mainRelease = await lock.acquireShared();
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const diagnostic = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock, readOnly: true });
    const internal = diagnostic as unknown as { connectInternal: () => Promise<void>; worker: typeof worker; workerGroups: Set<typeof worker> };
    vi.spyOn(internal, 'connectInternal').mockImplementation(async () => {
      internal.worker = worker;
      internal.workerGroups.add(worker);
    });
    const originalKill = process.kill.bind(process);
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -worker.pid!) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      await diagnostic.connect({ skipInitModel: true });
      await expect(diagnostic.disconnect()).rejects.toThrow('permission denied');
      await mainRelease();
      const exclusive = await lock.acquireExclusive();
      await exclusive.release();
    } finally {
      spy.mockRestore();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* テスト用子プロセスのみ */ }
      await once(worker, 'exit');
      await rm(root, { recursive: true, force: true });
    }
  });

  it('停止が失敗した場合、登録を解放する後続処理を実行しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-disconnect-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const release = await lock.acquireShared();
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const engine = new DBEngine();
    const internal = engine as unknown as { worker: typeof worker; workerGroups: Set<typeof worker> };
    internal.worker = worker;
    internal.workerGroups.add(worker);
    const originalKill = process.kill.bind(process);
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -worker.pid!) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      await expect(engine.disconnect().then(release)).rejects.toThrow('permission denied');
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    } finally {
      spy.mockRestore();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* 終了済み */ }
      await once(worker, 'exit');
      await rm(root, { recursive: true, force: true });
    }
  });
});

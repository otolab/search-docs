import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('explicit initModel shared to exclusive transition', () => {
  beforeEach(() => {
    vi.spyOn(DBEngine.prototype as unknown as { prepareProvider(): Promise<unknown> }, 'prepareProvider').mockResolvedValue({ provider: 'builtin', model: 'test', digest: '', dimension: 2 });
    vi.spyOn(DBEngine.prototype as unknown as { diagnoseExistingUnderShared(): Promise<void> }, 'diagnoseExistingUnderShared').mockResolvedValue();
  });
  afterEach(() => { vi.restoreAllMocks(); });
  it('旧 worker を shared 下で停止し、初期化 worker の停止後に shared で新 worker を起動する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'init-transition-'));
    const control = path.join(root, 'control');
    const lock = new MaintenanceLock(control, 'same-project');
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { worker: unknown; workerGroups: Set<typeof worker>; storageRegistrationRelease: () => Promise<void>; connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown>; startMemoryMonitoring(): void };
    const internal = engine as unknown as Internal;
    const monitoring = vi.spyOn(internal, 'startMemoryMonitoring').mockImplementation(() => {});
    internal.worker = worker;
    internal.workerGroups.add(worker);
    internal.storageRegistrationRelease = await lock.acquireShared();
    let stoppedBeforeRelease = false;
    const release = engine.releaseStorageRegistration.bind(engine);
    vi.spyOn(engine, 'releaseStorageRegistration').mockImplementation(async () => {
      if (!stoppedBeforeRelease) {
        expect(internal.workerGroups.size).toBe(0);
        expect(() => process.kill(-worker.pid!, 0)).toThrow();
        await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
        stoppedBeforeRelease = true;
      }
      await release();
    });
    let starts = 0;
    internal.connectInternal = vi.fn(async () => {
      if (++starts === 1) {
        await expect(access(path.join(control, 'exclusive'))).resolves.toBeUndefined();
        await expect(access(path.join(control, 'incomplete'))).resolves.toBeUndefined();
      } else {
        await expect(access(path.join(control, 'exclusive'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(access(path.join(control, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      }
      internal.worker = {};
    });
    let preflight = 0;
    internal.sendRequest = vi.fn(async method => {
      if (method === 'preflightModel') {
        preflight++;
        if (preflight === 3) await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
        return preflight <= 2
          ? { coreReady: false, requiresInitialization: true }
          : { coreReady: true, requiresInitialization: false, success: true, model_name: 'test', dimension: 2 };
      }
      if (method === 'initModel') return { success: true, model_name: 'test', dimension: 2 };
      if (method === 'verifyInitialization') return { coreReady: true, requiresInitialization: false };
      throw new Error(`unexpected RPC: ${method}`);
    });
    try {
      await expect(engine.initModel()).resolves.toEqual({ success: true, model_name: 'test', dimension: 2 });
      expect(stoppedBeforeRelease).toBe(true);
      expect(internal.connectInternal).toHaveBeenCalledTimes(2);
      expect(monitoring).toHaveBeenCalledOnce();
      expect(preflight).toBe(3);
      await expect(access(path.join(control, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await engine.disconnect();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* test child only */ }
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it('旧 worker の停止未確認なら登録を残して排他を取得しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'init-stop-failed-'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same-project');
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { worker: typeof worker; workerGroups: Set<typeof worker>; storageRegistrationRelease: () => Promise<void>; sendRequest(method: string): Promise<unknown> };
    const internal = engine as unknown as Internal;
    internal.worker = worker;
    internal.workerGroups.add(worker);
    internal.storageRegistrationRelease = await lock.acquireShared();
    internal.sendRequest = vi.fn().mockResolvedValue({ coreReady: false, requiresInitialization: true });
    const acquire = vi.spyOn(lock, 'acquireBootstrapExclusive');
    const originalKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -worker.pid!) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      await expect(engine.initModel()).rejects.toThrow('permission denied');
      expect(acquire).not.toHaveBeenCalled();
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      const sameIdentity = await lock.acquireShared();
      await sameIdentity();
    } finally {
      kill.mockRestore();
      const exited = worker.exitCode === null && worker.signalCode === null ? once(worker, 'exit') : Promise.resolve();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* test child only */ }
      await exited;
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it('切替中の別初期化を排他下で再診断し、二重初期化しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'init-interleave-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { worker: unknown; storageRegistrationRelease: () => Promise<void>; connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown> };
    const internal = engine as unknown as Internal;
    internal.worker = {};
    internal.storageRegistrationRelease = await lock.acquireShared();
    internal.connectInternal = vi.fn(async () => {
      await expect(access(path.join(root, 'control', 'exclusive'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      internal.worker = {};
    });
    const acquire = lock.acquireBootstrapExclusive.bind(lock);
    let otherCompleted = false;
    vi.spyOn(lock, 'acquireBootstrapExclusive').mockImplementation(async timeout => {
      const other = await lock.acquireExclusive();
      await other.markIncomplete();
      await mkdir(path.join(root, 'index'));
      await writeFile(path.join(root, 'index', 'initialized'), 'other actor');
      await other.complete();
      await other.release();
      otherCompleted = true;
      return acquire(timeout);
    });
    let preflight = 0;
    internal.sendRequest = vi.fn(async method => {
      expect(method).toBe('preflightModel');
      if (++preflight === 1) return { coreReady: false, requiresInitialization: true };
      return { coreReady: true, requiresInitialization: false, success: true, model_name: 'test', dimension: 2 };
    });
    try {
      await engine.initModel();
      expect(otherCompleted).toBe(true);
      expect(internal.sendRequest).not.toHaveBeenCalledWith('initModel');
      expect(preflight).toBe(2);
      expect(internal.connectInternal).toHaveBeenCalledOnce();
    } finally { await engine.disconnect(); await rm(root, { recursive: true, force: true }); }
  });
});

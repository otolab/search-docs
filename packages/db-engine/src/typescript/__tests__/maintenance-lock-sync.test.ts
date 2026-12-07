import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const state = vi.hoisted(() => ({ failNextSync: false, failSyncPath: undefined as string | undefined, paths: [] as string[] }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (target: string, flags: string) => {
    const handle = await actual.open(target, flags);
    state.paths.push(target);
    return { sync: async () => {
      if (state.failNextSync || state.failSyncPath === target) {
        state.failNextSync = false;
        state.failSyncPath = undefined;
        throw new Error(`fsync failed: ${target}`);
      }
      await handle.sync();
    }, close: () => handle.close() };
  } };
});
import { ExclusiveMaintenance, MaintenanceLock } from '../maintenance-lock.js';
import { DBEngine } from '../index.js';

const roots: string[] = [];
beforeEach(() => { vi.spyOn(DBEngine.prototype as unknown as { prepareProvider(): Promise<unknown> }, 'prepareProvider').mockResolvedValue({ provider: 'builtin', model: 'test', digest: '', dimension: 2 }); });
afterEach(async () => { vi.restoreAllMocks(); state.failNextSync = false; state.failSyncPath = undefined; state.paths = []; await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
describe('未完了マーカーの同期', () => {
  it('マーカー本体と親を順に同期し、完了時も親を同期する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'maintenance-sync-'));
    roots.push(root);
    const directory = path.join(root, 'control');
    const lease = await new MaintenanceLock(directory).acquireExclusive();
    state.paths = [];
    await lease.markIncomplete();
    expect(state.paths).toEqual([path.join(directory, 'incomplete'), directory]);
    state.paths = [];
    await lease.complete();
    expect(state.paths).toEqual([directory]);
    await lease.release();
  });
  it('新規 worker の起動は incomplete 永続化の完了後に限る', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bootstrap-before-worker-'));
    roots.push(root);
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control') });
    const internal = engine as unknown as { connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown>; worker: object | null };
    const original = ExclusiveMaintenance.prototype.markIncomplete;
    let markerDurable = false;
    const marker = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete').mockImplementation(async function (this: ExclusiveMaintenance) {
      await original.call(this);
      markerDurable = true;
    });
    internal.connectInternal = vi.fn(async () => {
      expect(markerDurable).toBe(true);
      internal.worker = {};
    });
    let preflight = 0;
    internal.sendRequest = vi.fn(async method => {
      if (method === 'preflightModel') return ++preflight === 1
        ? { coreReady: false, requiresInitialization: true }
        : { coreReady: true, requiresInitialization: false, success: true };
      if (method === 'initModel') return { success: true, model_name: 'test', dimension: 2 };
      if (method === 'verifyInitialization') return { coreReady: true, requiresInitialization: false };
      throw new Error(`unexpected method: ${method}`);
    });
    try {
      await engine.connect();
      expect(internal.connectInternal).toHaveBeenCalledTimes(2);
      await engine.disconnect();
    } finally { marker.mockRestore(); }
  });

  it.each(['marker', 'parent'] as const)('%s の fsync が失敗すると worker を起動せず未完了保護を残す', async target => {
    const root = await mkdtemp(path.join(tmpdir(), 'bootstrap-marker-fsync-'));
    roots.push(root);
    const directory = path.join(root, 'control');
    const index = path.join(root, 'index');
    const lock = new MaintenanceLock(directory);
    const engine = new DBEngine({ dbPath: index, maintenanceLock: lock });
    const internal = engine as unknown as { connectInternal(): Promise<void> };
    internal.connectInternal = vi.fn();
    const original = ExclusiveMaintenance.prototype.markIncomplete;
    const marker = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete').mockImplementation(async function (this: ExclusiveMaintenance) {
      state.failSyncPath = target === 'marker' ? path.join(directory, 'incomplete') : directory;
      await original.call(this);
    });
    try {
      await expect(engine.connect()).rejects.toThrow('fsync failed');
      expect(internal.connectInternal).not.toHaveBeenCalled();
      await expect(access(index)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(path.join(directory, 'incomplete'))).resolves.toBeUndefined();
      await expect(engine.isWriteAdmissionOpen()).resolves.toBe(false);
      await expect(lock.acquireExclusive({ requireComplete: true })).rejects.toThrow(/未完了/);
    } finally { marker.mockRestore(); }
  });

  it('完了と解放の両方が失敗した場合も元の fsync error を伝える', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'maintenance-sync-errors-'));
    roots.push(root);
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control') });
    const internal = engine as unknown as { connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown>; worker: object | null };
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    internal.sendRequest = vi.fn(async method => {
      if (method === 'preflightModel') return { coreReady: false, requiresInitialization: true };
      if (method === 'initModel') return { success: true, model_name: 'test', dimension: 3 };
      if (method === 'verifyInitialization') {
        state.failNextSync = true;
        return { coreReady: true, requiresInitialization: false };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    let failure: unknown;
    try { await engine.connect(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    const descriptions = (failure as AggregateError).errors.map(String).join(' ');
    await expect(lock.acquireExclusive()).rejects.toThrow(/保守操作/);
    expect(descriptions).toContain('fsync failed');
    expect(descriptions).toContain('保守ロックを保持');
    expect((failure as Error).message).toContain('fsync failed');
    expect((failure as Error).message).toContain('保守ロックを保持');
  });

  it('操作と停止 cleanup が失敗すれば両方報告し排他を保持する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'maintenance-operation-stop-errors-'));
    roots.push(root);
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    const internal = engine as unknown as { connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown>; worker: object | null };
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    internal.sendRequest = vi.fn().mockRejectedValue(new Error('diagnostic failed'));
    vi.spyOn(engine, 'disconnect').mockRejectedValue(new Error('stop failed'));
    const complete = vi.spyOn(ExclusiveMaintenance.prototype, 'complete');
    let failure: unknown;
    try { await engine.connect(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain('diagnostic failed');
    expect((failure as Error).message).toContain('保守 lock を保持');
    expect((failure as Error).message).toContain('stop failed');
    expect((failure as AggregateError).errors[0]).toBeInstanceOf(AggregateError);
    expect(complete).not.toHaveBeenCalled();
    await expect(access(path.join(root, 'control', 'incomplete'))).resolves.toBeUndefined();
    await expect(lock.acquireExclusive()).rejects.toThrow(/保守操作/);
  });

  it('bootstrap 完了後の通常接続は marker を消す', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'maintenance-cleanup-failure-'));
    roots.push(root);
    const directory = path.join(root, 'control');
    const lock = new MaintenanceLock(directory);
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    const internal = engine as unknown as { connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown>; worker: object | null };
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    let preflights = 0;
    internal.sendRequest = vi.fn(async method => {
      if (method === 'preflightModel') return ++preflights === 1
        ? { coreReady: false, requiresInitialization: true }
        : { coreReady: true, requiresInitialization: false, success: true, model_name: 'test', dimension: 2 };
      if (method === 'initModel') return { success: true };
      if (method === 'verifyInitialization') return { coreReady: true, requiresInitialization: false };
      throw new Error(`unexpected method: ${method}`);
    });
    await expect(engine.connect()).resolves.toBeUndefined();
    const exclusive = await lock.acquireExclusive(); await exclusive.release();
    await engine.disconnect();
    await expect(access(path.join(directory, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    const { isUnstableOwner } = await import('../write-admission.js');
    expect(isUnstableOwner(directory)).toBe(false);
  });

  it('明示 initModel の診断エラーと排他解放エラーを両方伝える', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'maintenance-init-errors-'));
    roots.push(root);
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control') });
    const internal = engine as unknown as { connectInternal(): Promise<void>; sendRequest(method: string): Promise<unknown>; worker: object | null };
    internal.worker = {};
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    internal.sendRequest = vi.fn()
      .mockResolvedValueOnce({ coreReady: false, requiresInitialization: true })
      .mockRejectedValueOnce(new Error('diagnostic failed'));
    const release = vi.spyOn(ExclusiveMaintenance.prototype, 'release').mockRejectedValue(new Error('release failed'));
    try {
      let failure: unknown;
      try { await engine.initModel(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as Error).message).toContain('diagnostic failed');
      expect((failure as Error).message).toContain('release failed');
      expect((failure as AggregateError).errors.map(String).join(' ')).toContain('diagnostic failed');
      expect((failure as AggregateError).errors.map(String).join(' ')).toContain('release failed');
    } finally { release.mockRestore(); }
  });

  it('完了状態の同期に失敗すると排他を残す', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'maintenance-sync-'));
    roots.push(root);
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const lease = await lock.acquireExclusive();
    await lease.markIncomplete();
    state.failNextSync = true;
    await expect(lease.complete()).rejects.toThrow('fsync failed');
    await expect(lease.release()).rejects.toThrow(/ロックを保持/);
    await expect(lock.acquireExclusive()).rejects.toThrow(/保守操作/);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

const roots: string[] = [];
beforeEach(() => { vi.spyOn(DBEngine.prototype as unknown as { prepareProvider(): Promise<unknown> }, 'prepareProvider').mockResolvedValue({ provider: 'builtin', model: 'test', digest: '', dimension: 2 }); });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

type Internals = {
  connectInternal: () => Promise<void>;
  sendRequest: (method: string) => Promise<unknown>;
  worker: object | null;
};
const valid = { coreReady: true, requiresInitialization: false };

describe('DBEngine bootstrap', () => {
  it.each([false, true])('skipInitModel の接続と停止が失敗した場合は両方表示する (readOnly=%s)', async readOnly => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-skip-errors-'));
    roots.push(root);
    if (readOnly) await mkdir(path.join(root, 'index'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'maintenance'), readOnly });
    const internal = engine as unknown as Internals;
    internal.connectInternal = vi.fn().mockRejectedValue(new Error('connect failed'));
    vi.spyOn(engine, 'disconnect').mockRejectedValue(new Error('stop failed'));
    let failure: unknown;
    try { await engine.connect({ skipInitModel: true }); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain('connect failed');
    expect((failure as Error).message).toContain('stop failed');
    expect((failure as AggregateError).errors.map(String).join(' ')).toContain('connect failed');
    expect((failure as AggregateError).errors.map(String).join(' ')).toContain('stop failed');
  });

  it('新規 DB は incomplete を fsync した排他下で初期化し、検証後に通常接続へ移る', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-bootstrap-'));
    roots.push(root);
    const indexPath = path.join(root, 'index');
    const managementPath = path.join(root, 'maintenance');
    const engine = new DBEngine({ dbPath: indexPath, maintenancePath: managementPath });
    const internal = engine as unknown as Internals;
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    let preflightCount = 0;
    const calls: string[] = [];
    internal.sendRequest = vi.fn(async method => {
      calls.push(method);
      if (method === 'preflightModel') {
        preflightCount++;
        return preflightCount === 1
          ? { coreReady: false, requiresInitialization: true }
          : { ...valid, success: true, model_name: 'test', dimension: 3 };
      }
      if (method === 'initModel') {
        await expect(access(path.join(managementPath, 'exclusive'))).resolves.toBeUndefined();
        await expect(access(path.join(managementPath, 'incomplete'))).resolves.toBeUndefined();
        return { success: true, model_name: 'test', dimension: 3 };
      }
      if (method === 'verifyInitialization') return valid;
      throw new Error(`unexpected method: ${method}`);
    });

    await engine.connect();
    expect(calls).toEqual([
      'preflightModel', 'initModel', 'verifyInitialization',
      'preflightModel',
    ]);
    const lease = await new MaintenanceLock(managementPath).acquireExclusive();
    await lease.release();
    await expect(access(path.join(managementPath, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(path.join(managementPath, 'exclusive'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('他者が非空 index を初期化中なら完了を待って非変更診断に合流する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-bootstrap-late-'));
    roots.push(root);
    const indexPath = path.join(root, 'index');
    const managementPath = path.join(root, 'maintenance');
    const lock = new MaintenanceLock(managementPath);
    const lease = await lock.acquireExclusive();
    await lease.markIncomplete();
    await mkdir(indexPath);
    await writeFile(path.join(indexPath, 'partial'), 'initialized by first actor');
    const engine = new DBEngine({ dbPath: indexPath, maintenanceLock: lock });
    const internal = engine as unknown as Internals;
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    internal.sendRequest = vi.fn(async method => {
      if (method === 'preflightModel') return { ...valid, success: true, model_name: 'test', dimension: 3 };
      throw new Error(`unexpected method: ${method}`);
    });
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const wait = lock.waitForExclusive.bind(lock);
    vi.spyOn(lock, 'waitForExclusive').mockImplementation(async (...args) => {
      entered();
      await wait(...args);
    });
    let connecting: Promise<void> | undefined;
    try {
      connecting = engine.connect();
      await waiting;
      expect(internal.connectInternal).not.toHaveBeenCalled();
      expect(internal.sendRequest).not.toHaveBeenCalled();
      await lease.complete();
      await lease.release();
      await connecting;
      expect(internal.sendRequest).toHaveBeenCalledTimes(1);
      expect(internal.sendRequest).toHaveBeenCalledWith('preflightModel', expect.anything());
      expect(await readFile(path.join(indexPath, 'partial'), 'utf8')).toBe('initialized by first actor');
      await expect(access(path.join(managementPath, 'users'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await lease.release();
      await connecting?.catch(() => {});
      await engine.disconnect();
    }
  });

  it('非変更 preflight に通る既存 DB は shared 登録しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-existing-'));
    roots.push(root);
    const indexPath = path.join(root, 'index');
    const managementPath = path.join(root, 'maintenance');
    await mkdir(indexPath);
    await writeFile(path.join(indexPath, 'existing'), 'keep');
    const engine = new DBEngine({ dbPath: indexPath, maintenancePath: managementPath });
    const internal = engine as unknown as Internals;
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    internal.sendRequest = vi.fn(async method => {
      if (method === 'preflightModel') return { ...valid, success: true, model_name: 'test', dimension: 3 };
      throw new Error(`unexpected method: ${method}`);
    });

    await engine.connect();

    expect(internal.sendRequest).not.toHaveBeenCalledWith('initModel');
    expect(internal.sendRequest).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(indexPath, 'existing'), 'utf8')).resolves.toBe('keep');
    await expect(access(path.join(managementPath, 'users'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

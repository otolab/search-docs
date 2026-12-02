import { describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readdirSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine, ReadOnlyProcessStopError, UnconfirmedProcessStopError, hasUnconfirmedProcessStop, hasUnconfirmedWritableProcessStop } from '../index.js';
import { ExclusiveMaintenance, MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('issue 198 review regressions', () => {
  it('nonstandard DBs use distinct locks while normalized paths for the same DB agree', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-path-'));
    const a = new DBEngine({ dbPath: path.join(root, 'db-a') });
    const b = new DBEngine({ dbPath: path.join(root, 'db-b') });
    type Internal = { getMaintenancePath(): string; getMaintenanceLock(): MaintenanceLock };
    const aa = a as unknown as Internal;
    const bb = b as unknown as Internal;
    try {
      expect(aa.getMaintenancePath()).not.toBe(bb.getMaintenancePath());
      const same = new DBEngine({ dbPath: path.join(root, 'other', '..', 'db-a') }) as unknown as Internal;
      const standard = new DBEngine({ dbPath: path.join(root, 'index') }) as unknown as Internal;
      const explicit = new DBEngine({ dbPath: path.join(root, 'db-a'), maintenancePath: path.join(root, 'explicit') }) as unknown as Internal;
      expect(same.getMaintenancePath()).toBe(aa.getMaintenancePath());
      expect(standard.getMaintenancePath()).toBe(path.join(root, '.search-docs-maintenance'));
      expect(explicit.getMaintenancePath()).toBe(path.join(root, 'explicit'));
      const release = await aa.getMaintenanceLock().acquireShared();
      try {
        await expect(same.getMaintenanceLock().acquireExclusive()).rejects.toThrow(/使用中/);
        const other = await bb.getMaintenanceLock().acquireExclusive(); await other.release();
      } finally { await release(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('endpoint failure in workerless preparation occurs before marker and index creation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-premarker-'));
    const server = createServer((_request, response) => response.writeHead(503).end());
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await expect(engine.connect()).rejects.toThrow(/503/);
      await expect(access(path.join(root, 'index'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await engine.disconnect(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('failure after real initModel writes retains the marker', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-afterwrite-'));
    const server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 })));
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    type Internal = { sendRequest(method: string, params?: unknown): Promise<unknown> };
    const internal = engine as unknown as Internal;
    const original = internal.sendRequest.bind(internal);
    vi.spyOn(internal, 'sendRequest').mockImplementation(async (method, params) => {
      const result = await original(method, params);
      if (method === 'initModel') throw new Error('injected failure after initModel wrote');
      return result;
    });
    try {
      await expect(engine.connect()).rejects.toThrow(/injected failure after initModel wrote/);
      expect((await readdir(path.join(root, 'index'))).length).toBeGreaterThan(0);
      await expect(access(path.join(root, 'control', 'incomplete'))).resolves.toBeUndefined();
      await expect(new MaintenanceLock(path.join(root, 'control')).acquireShared()).rejects.toThrow(/未完了/);
    } finally {
      vi.restoreAllMocks(); await engine.disconnect(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('OpenAI existing DB and existing-candidate handoff reuse one vector probe', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-probes-'));
    let probes = 0;
    const server = createServer((_request, response) => {
      probes++;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ index: 0, embedding: [0, 0] }] }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const options = { dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'openai-compatible', embeddingModel: 'test', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 };
    const first = new DBEngine(options);
    const second = new DBEngine(options);
    const third = new DBEngine(options);
    type Internal = { isIndexDirectoryEmpty(): Promise<boolean> };
    const internal = third as unknown as Internal;
    const isEmpty = internal.isIndexDirectoryEmpty.bind(internal);
    try {
      await first.connect(); await first.disconnect();
      probes = 0;
      await second.connect(); await second.disconnect();
      expect(probes).toBe(1);
      probes = 0;
      vi.spyOn(internal, 'isIndexDirectoryEmpty').mockResolvedValueOnce(true).mockImplementation(isEmpty);
      await third.connect(); await third.disconnect();
      expect(probes).toBe(1);
    } finally {
      vi.restoreAllMocks();
      await first.disconnect(); await second.disconnect(); await third.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('shared wait uses the overall deadline when a gate lasts longer than one second', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-gate-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const release = await lock.acquireShared();
    await release();
    const gate = path.join(root, 'control', 'gate');
    await mkdir(gate);
    const start = Date.now();
    const laterRelease = new Promise<void>((resolve, reject) => setTimeout(() => { void rmdir(gate).then(resolve, reject); }, 1400));
    try {
      const next = await lock.acquireSharedAfterExclusiveWait(3000); await next();
      await laterRelease;
      expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
      expect(Date.now() - start).toBeLessThan(3000);
    } finally { await laterRelease; await rm(root, { recursive: true, force: true }); }
  }, 10000);

  it('bootstrap gate contention longer than one second succeeds within the same deadline', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-bootstrap-gate-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const release = await lock.acquireShared(); await release();
    const gate = path.join(root, 'control', 'gate'); await mkdir(gate);
    const later = new Promise<void>((resolve, reject) => setTimeout(() => { void rmdir(gate).then(resolve, reject); }, 1400));
    const start = Date.now();
    try {
      const lease = await lock.acquireBootstrapExclusive(3000);
      expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
      expect(Date.now() - start).toBeLessThan(3000);
      await lease.release();
    } finally { await later; await rm(root, { recursive: true, force: true }); }
  }, 10000);

  it('shared exclusive and gate waiting consume one total deadline', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-combined-deadline-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const release = await lock.acquireShared(); await release();
    const gate = path.join(root, 'control', 'gate'); await mkdir(gate);
    const wait = vi.spyOn(lock, 'waitForExclusive').mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 180)); });
    const start = Date.now();
    try {
      await expect(lock.acquireSharedAfterExclusiveWait(300)).rejects.toThrow(/管理領域は使用中/);
      expect(Date.now() - start).toBeLessThan(650);
      await expect(access(gate)).resolves.toBeUndefined();
    } finally { wait.mockRestore(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(['shared', 'bootstrap'] as const)('%s gate wait expires without removing the gate', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-gate-expiry-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const release = await lock.acquireShared(); await release();
    const gate = path.join(root, 'control', 'gate'); await mkdir(gate);
    const start = Date.now();
    try {
      const operation = mode === 'shared' ? lock.acquireSharedAfterExclusiveWait(180) : lock.acquireBootstrapExclusive(180);
      await expect(operation).rejects.toThrow(/管理領域は使用中/);
      expect(Date.now() - start).toBeLessThan(1200);
      await expect(access(gate)).resolves.toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['shared', 'bootstrap'] as const)('%s does not retry incomplete or I/O errors', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-gate-errors-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const release = await lock.acquireShared(); await release();
    const run = () => mode === 'shared' ? lock.acquireSharedAfterExclusiveWait(3000) : lock.acquireBootstrapExclusive(3000);
    try {
      await mkdir(path.join(root, 'control', 'incomplete'));
      let start = Date.now();
      await expect(run()).rejects.toThrow(/未完了/);
      expect(Date.now() - start).toBeLessThan(1000);
      await rmdir(path.join(root, 'control', 'incomplete'));
      const internal = lock as unknown as { exists(target: string): Promise<boolean> };
      const io = Object.assign(new Error('injected EIO'), { code: 'EIO' });
      vi.spyOn(internal, 'exists').mockRejectedValueOnce(io);
      start = Date.now();
      await expect(run()).rejects.toBe(io);
      expect(Date.now() - start).toBeLessThan(1000);
    } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it('shared wait does not retry an identity mismatch', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-gate-identity-'));
    const control = path.join(root, 'control');
    const first = new MaintenanceLock(control, 'first');
    const second = new MaintenanceLock(control, 'second');
    const release = await first.acquireShared();
    try {
      const start = Date.now();
      await expect(second.acquireSharedAfterExclusiveWait(3000)).rejects.toThrow(/異なるプロジェクト設定/);
      expect(Date.now() - start).toBeLessThan(1000);
    } finally { await release(); await rm(root, { recursive: true, force: true }); }
  });

  it('concurrent initModel shares the in-flight connect and settles existing waiters on failure', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-promise-'));
    const index = path.join(root, 'index');
    await mkdir(index);
    await writeFile(path.join(index, 'placeholder'), 'preexisting');
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: index, maintenanceLock: lock });
    type Internal = { prepareProvider(): Promise<void>; preflightInitialization(): Promise<unknown> };
    const internal = engine as unknown as Internal;
    vi.spyOn(internal, 'prepareProvider').mockResolvedValue();
    let entered!: () => void;
    const firstEntered = new Promise<void>(resolve => { entered = resolve; });
    let abort!: (error: Error) => void;
    const first = new Promise<never>((_resolve, reject) => { abort = reject; });
    let calls = 0;
    vi.spyOn(internal, 'preflightInitialization').mockImplementation(() => {
      if (++calls === 1) { entered(); return first; }
      return Promise.resolve({ requiresInitialization: true, coreReady: false });
    });
    let pending: Promise<void> | undefined;
    try {
      pending = engine.connect();
      void pending.catch(() => {});
      await firstEntered;
      const waiter = engine.waitForConnection();
      const initialization = engine.initModel();
      void waiter.catch(() => {}); void initialization.catch(() => {});
      expect(await Promise.race([initialization.then(() => 'resolved', () => 'rejected'), new Promise(resolve => setTimeout(() => resolve('pending'), 150))])).toBe('pending');
      expect(calls).toBe(1);
      abort(new Error('test abort'));
      await expect(pending).rejects.toThrow('test abort');
      await expect(initialization).rejects.toThrow('test abort');
      await expect(waiter).rejects.toThrow('test abort');
      expect(engine.getConnectionState().state).toBe('error');
    } finally {
      abort(new Error('test abort'));
      await pending?.catch(() => {});
      await engine.disconnect().catch(() => {});
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it('concurrent initModel and connect settle the same waiter on success without a second transition', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-promise-success-'));
    await mkdir(path.join(root, 'index'));
    await writeFile(path.join(root, 'index', 'candidate'), 'existing');
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { prepareProvider(): Promise<void>; connectInternal(): Promise<void>; preflightInitialization(): Promise<unknown>; worker: unknown };
    const internal = engine as unknown as Internal;
    vi.spyOn(internal, 'prepareProvider').mockResolvedValue();
    vi.spyOn(internal, 'connectInternal').mockImplementation(async () => { internal.worker = {}; });
    let ready!: (value: unknown) => void;
    let entered!: () => void;
    const insidePreflight = new Promise<void>(resolve => { entered = resolve; });
    const preflight = vi.spyOn(internal, 'preflightInitialization').mockImplementation(async () => {
      entered(); return await new Promise(resolve => { ready = resolve; });
    });
    try {
      const connecting = engine.connect();
      await insidePreflight;
      const waiting = engine.waitForConnection();
      const initializing = engine.initModel();
      ready({ coreReady: true, requiresInitialization: false, success: true, model_name: 'test', dimension: 2 });
      await expect(connecting).resolves.toBeUndefined();
      await expect(waiting).resolves.toBeUndefined();
      await expect(initializing).resolves.toEqual({ success: true, model_name: 'test', dimension: 2 });
      expect(preflight).toHaveBeenCalledOnce();
      expect(engine.getConnectionState().state).toBe('ready');
    } finally { await engine.disconnect(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it('a failed initModel before the first connection does not poison a subsequent connection waiter', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-first-init-failure-'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control') });
    const internal = engine as unknown as { prepareProvider(): Promise<void> };
    const prepare = vi.spyOn(internal, 'prepareProvider').mockRejectedValue(new Error('provider unavailable'));
    try {
      const initialization = engine.initModel();
      const waiting = engine.waitForConnection();
      void waiting.catch(() => {});
      await expect(initialization).rejects.toThrow('provider unavailable');
      await expect(waiting).rejects.toThrow('provider unavailable');
      prepare.mockRestore();
      await engine.connect({ skipInitModel: true });
      await expect(engine.waitForConnection()).resolves.toBeUndefined();
      expect(engine.getConnectionState().state).toBe('ready');
    } finally { await engine.disconnect(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  }, 15000);

  it('initModel acquisition failure after skipInitModel rejects the new waiter and sets error state', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-promise-ready-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { prepareProvider(): Promise<void>; preflightInitialization(): Promise<unknown> };
    const internal = engine as unknown as Internal;
    let blocker: (() => Promise<void>) | undefined;
    try {
      await engine.connect({ skipInitModel: true });
      const waiter = engine.waitForConnection();
      await expect(waiter).resolves.toBeUndefined();
      vi.spyOn(internal, 'prepareProvider').mockResolvedValue();
      vi.spyOn(internal, 'preflightInitialization').mockResolvedValue({ requiresInitialization: true, coreReady: false });
      blocker = await lock.acquireShared();
      const initialization = engine.initModel();
      const newWaiter = engine.waitForConnection();
      void newWaiter.catch(() => {});
      await expect(initialization).rejects.toThrow(/使用中/);
      await expect(newWaiter).rejects.toThrow(/使用中/);
      expect(engine.getConnectionState().state).toBe('error');
    } finally {
      await blocker?.(); await engine.disconnect().catch(() => {}); vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it('classifies nested causes and aggregates without confusing registration failures or cycles', () => {
    const stop = new UnconfirmedProcessStopError(new Error('stop EPERM'));
    const nested = new Error('outer', { cause: new AggregateError([new Error('diagnosis'), new Error('inner', { cause: stop })], 'combined') });
    expect(hasUnconfirmedProcessStop(nested)).toBe(true);
    expect(hasUnconfirmedWritableProcessStop(nested)).toBe(true);
    const readonlyStop = new ReadOnlyProcessStopError(new Error('readonly EPERM'));
    const readonlyNested = new Error('wrapper', { cause: new AggregateError([readonlyStop]) });
    expect(hasUnconfirmedProcessStop(readonlyNested)).toBe(true);
    expect(hasUnconfirmedWritableProcessStop(readonlyNested)).toBe(false);
    expect(hasUnconfirmedWritableProcessStop(new AggregateError([readonlyNested, nested]))).toBe(true);
    expect(hasUnconfirmedProcessStop(new AggregateError([new Error('diagnosis'), new Error('registration cleanup')], 'combined'))).toBe(false);
    const cycle = new Error('cycle');
    Object.defineProperty(cycle, 'cause', { value: cycle });
    expect(hasUnconfirmedProcessStop(cycle)).toBe(false);
  });

  it('readOnly diagnostic has no registration cleanup and parent registration is released', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-registration-only-'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same');
    const parent = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { prepareProvider(): Promise<void>; bootstrapUnderExclusive(lease: ExclusiveMaintenance): Promise<boolean>; connectInternal(): Promise<void> };
    const internal = parent as unknown as Internal;
    vi.spyOn(internal, 'prepareProvider').mockResolvedValue();
    vi.spyOn(internal, 'bootstrapUnderExclusive').mockImplementation(async lease => { await mkdir(path.join(root, 'index')); await lease.release(); return true; });
    vi.spyOn(DBEngine.prototype as unknown as Internal, 'connectInternal').mockRejectedValue(new Error('diagnosis failed'));
    const originalRelease = DBEngine.prototype.releaseStorageRegistration;
    vi.spyOn(DBEngine.prototype, 'releaseStorageRegistration').mockImplementation(async function (this: DBEngine) {
      if (this !== parent) throw new Error('registration cleanup failed');
      await originalRelease.call(this);
    });
    try {
      let failure: unknown;
      try { await parent.connect(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      expect(hasUnconfirmedProcessStop(failure)).toBe(false);
      expect((failure as Error).message).toContain('diagnosis failed');
      expect((await readdir(path.join(root, 'control', 'users'))).length).toBe(0);
      const exclusive = await lock.acquireExclusive(); await exclusive.release();
    } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it('mixed readOnly diagnostic and writable stop failures preserve both causes and writable registration', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-mixed-stop-'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { worker: ReturnType<typeof spawn> | null; workerGroups: Set<ReturnType<typeof spawn>>; prepareProvider(): Promise<void>; bootstrapUnderExclusive(lease: ExclusiveMaintenance): Promise<boolean>; diagnoseExistingUnderShared(): Promise<void> };
    const internal = engine as unknown as Internal;
    vi.spyOn(internal, 'prepareProvider').mockResolvedValue();
    vi.spyOn(internal, 'bootstrapUnderExclusive').mockImplementation(async lease => { await mkdir(path.join(root, 'index')); await lease.release(); return true; });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    vi.spyOn(internal, 'diagnoseExistingUnderShared').mockImplementation(async () => {
      internal.worker = child; internal.workerGroups.add(child);
      throw new ReadOnlyProcessStopError(new Error('readonly stop'));
    });
    const originalKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -child.pid!) throw Object.assign(new Error('writable stop'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      let failure: unknown;
      try { await engine.connect(); } catch (error) { failure = error; }
      expect(hasUnconfirmedWritableProcessStop(failure)).toBe(true);
      expect((failure as Error).message).toContain('readonly stop');
      expect((failure as Error).message).toContain('writable stop');
      expect((failure as Error).cause).toBeInstanceOf(AggregateError);
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    } finally {
      kill.mockRestore();
      const exited = child.exitCode === null && child.signalCode === null ? once(child, 'exit') : Promise.resolve();
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* test-owned child */ }
      await exited;
      await engine.releaseStorageRegistration();
      vi.restoreAllMocks(); await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it('nested readOnly diagnostic stop failure is reported without retaining parent registration', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'rereview-aggregate-'));
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same');
    const parent = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    type Internal = { worker: unknown; workerGroups: Set<ReturnType<typeof spawn>>; prepareProvider(): Promise<void>; bootstrapUnderExclusive(lease: ExclusiveMaintenance): Promise<boolean>; connectInternal(): Promise<void> };
    const p = parent as unknown as Internal;
    vi.spyOn(p, 'prepareProvider').mockResolvedValue();
    vi.spyOn(p, 'bootstrapUnderExclusive').mockImplementation(async lease => {
      await mkdir(path.join(root, 'index'));
      await lease.release();
      return true; // another process won the bootstrap race
    });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    vi.spyOn(DBEngine.prototype as unknown as Internal, 'connectInternal').mockImplementation(async function (this: Internal) {
      this.worker = child; this.workerGroups.add(child); throw new Error('diagnosis failed');
    });
    const originalKill = process.kill.bind(process);
    let usersAtFailure = 0;
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -child.pid!) {
        usersAtFailure = readdirSync(path.join(root, 'control', 'users')).length;
        throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' });
      }
      return originalKill(pid, signal);
    });
    try {
      let failure: unknown;
      try { await parent.connect(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(AggregateError);
      expect(hasUnconfirmedProcessStop(failure)).toBe(true);
      const combined = failure as AggregateError;
      expect(combined.errors[1]).toBeInstanceOf(UnconfirmedProcessStopError);
      expect(usersAtFailure).toBe(1);
      expect((await readdir(path.join(root, 'control', 'users'))).length).toBe(0);
      const exclusive = await lock.acquireExclusive(); await exclusive.release();
    } finally {
      kill.mockRestore();
      const exited = child.exitCode === null && child.signalCode === null ? once(child, 'exit') : Promise.resolve();
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* test-owned child */ }
      await exited;
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
});

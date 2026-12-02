import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine, strictMaintenanceLock, UnconfirmedProcessStopError } from '@search-docs/db-engine';
import { DEFAULT_CONFIG } from '@search-docs/types';
import { diagnoseStrictConfig } from '../strict-diagnostic.js';

describe.skipIf(process.platform === 'win32')('readOnly diagnostic cleanup', () => {
  it('readOnly child の停止未確認後も主登録を解放すれば保守を取得できる', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'strict-diagnostic-stop-'));
    const config = { ...DEFAULT_CONFIG, project: { ...DEFAULT_CONFIG.project, root }, files: { ...DEFAULT_CONFIG.files, sources: [] } };
    await mkdir(path.join(root, '.search-docs', 'index'), { recursive: true });
    await mkdir(path.join(root, '.search-docs', 'documents'), { recursive: true });
    const lock = await strictMaintenanceLock({ projectRoot: root, indexPath: config.storage.indexPath, documentsPath: config.storage.documentsPath, files: config.files });
    const mainRelease = await lock.acquireShared();
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    type Internal = { connectInternal(): Promise<void>; worker: typeof worker; workerGroups: Set<typeof worker> };
    const connect = vi.spyOn(DBEngine.prototype as unknown as Internal, 'connectInternal').mockImplementation(async function (this: Internal) {
      this.worker = worker;
      this.workerGroups.add(worker);
    });
    const heartbeat = vi.spyOn(DBEngine.prototype, 'getWriterHeartbeat').mockResolvedValue({ exists: false });
    const indexed = vi.spyOn(DBEngine.prototype, 'getIndexedPaths').mockResolvedValue([]);
    const pending = vi.spyOn(DBEngine.prototype, 'getPathsWithStatus').mockResolvedValue([]);
    const originalKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -worker.pid!) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      await expect(diagnoseStrictConfig(config)).rejects.toBeInstanceOf(UnconfirmedProcessStopError);
      expect(connect).toHaveBeenCalledOnce();
      await mainRelease();
      const exclusive = await lock.acquireExclusive();
      await exclusive.markIncomplete();
      await expect(diagnoseStrictConfig(config)).rejects.toBeInstanceOf(UnconfirmedProcessStopError);
      expect(connect).toHaveBeenCalledTimes(2);
      await exclusive.complete();
      await exclusive.release();
    } finally {
      connect.mockRestore(); heartbeat.mockRestore(); indexed.mockRestore(); pending.mockRestore(); kill.mockRestore();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* テスト用子プロセスのみ */ }
      await once(worker, 'exit');
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { mode: 'registration', diagnosticFailure: false },
    { mode: 'registration', diagnosticFailure: true },
    { mode: 'stop', diagnosticFailure: true },
  ] as const)('$mode cleanup failure (diagnosticFailure=$diagnosticFailure) preserves classification and causes', async ({ mode, diagnosticFailure }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'strict-diagnostic-cleanup-'));
    const config = { ...DEFAULT_CONFIG, project: { ...DEFAULT_CONFIG.project, root }, files: { ...DEFAULT_CONFIG.files, sources: [] } };
    await mkdir(path.join(root, '.search-docs', 'index'), { recursive: true });
    await mkdir(path.join(root, '.search-docs', 'documents'), { recursive: true });
    const lock = await strictMaintenanceLock({ projectRoot: root, indexPath: config.storage.indexPath, documentsPath: config.storage.documentsPath, files: config.files });
    const mainRelease = await lock.acquireShared();
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    type Internal = { connectInternal(): Promise<void>; worker: typeof worker; workerGroups: Set<typeof worker> };
    const connect = vi.spyOn(DBEngine.prototype as unknown as Internal, 'connectInternal').mockImplementation(async function (this: Internal) {
      this.worker = worker;
      this.workerGroups.add(worker);
    });
    const diagnosticError = new Error('diagnostic failure');
    const heartbeat = vi.spyOn(DBEngine.prototype, 'getWriterHeartbeat');
    if (diagnosticFailure) heartbeat.mockRejectedValue(diagnosticError);
    else heartbeat.mockResolvedValue({ exists: false });
    const indexed = vi.spyOn(DBEngine.prototype, 'getIndexedPaths').mockResolvedValue([]);
    const pending = vi.spyOn(DBEngine.prototype, 'getPathsWithStatus').mockResolvedValue([]);
    const registrationError = new Error('cleanup failure');
    const disconnect = DBEngine.prototype.disconnect;
    const release = mode === 'registration' ? vi.spyOn(DBEngine.prototype, 'disconnect').mockImplementation(async function (this: DBEngine) {
      await disconnect.call(this);
      throw registrationError;
    }) : undefined;
    const originalKill = process.kill.bind(process);
    const stopError = Object.assign(new Error('stop failure'), { code: 'EPERM' });
    const kill = mode === 'stop' ? vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -worker.pid!) throw stopError;
      return originalKill(pid, signal);
    }) : undefined;
    try {
      let failure: unknown;
      try { await diagnoseStrictConfig(config); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      if (mode === 'stop') {
        expect(failure).toBeInstanceOf(AggregateError);
        expect(worker.exitCode === null && worker.signalCode === null).toBe(true);
      } else {
        expect(failure).not.toBeInstanceOf(UnconfirmedProcessStopError);
        expect(worker.exitCode !== null || worker.signalCode !== null).toBe(true);
      }
      const cleanup = diagnosticFailure ? failure as AggregateError : undefined;
      if (diagnosticFailure) {
        expect(cleanup).toBeInstanceOf(AggregateError);
        expect(cleanup!.errors[0]).toBe(diagnosticError);
        expect((failure as Error).message).toContain('diagnostic failure');
        const cleanupCause = cleanup!.errors[1] as Error;
        if (mode === 'stop') {
          expect(cleanupCause).toBeInstanceOf(UnconfirmedProcessStopError);
          expect(cleanupCause.cause).toBe(stopError);
        } else expect(cleanupCause).toBe(registrationError);
      } else {
        expect(failure).toBe(registrationError);
      }
      expect((failure as Error).message).toContain(mode === 'stop' ? 'stop failure' : 'cleanup failure');
      await mainRelease();
      const exclusive = await lock.acquireExclusive();
      await exclusive.release();
    } finally {
      connect.mockRestore(); heartbeat.mockRestore(); indexed.mockRestore(); pending.mockRestore(); release?.mockRestore(); kill?.mockRestore();
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, 'exit');
        try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* テスト所有 child の cleanup */ }
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});

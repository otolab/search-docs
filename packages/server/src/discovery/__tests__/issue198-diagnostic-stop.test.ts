import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine, strictMaintenanceLock, UnconfirmedProcessStopError } from '@search-docs/db-engine';
import { DEFAULT_CONFIG } from '@search-docs/types';
import { diagnoseStrictConfig } from '../strict-diagnostic.js';

describe.skipIf(process.platform === 'win32')('diagnostic child registration', () => {
  it('診断 child の停止未確認後は主登録解放後も保守を拒否し通常 shared は取得できる', async () => {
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
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      const user = await lock.acquireShared();
      await user();
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    } finally {
      connect.mockRestore(); heartbeat.mockRestore(); indexed.mockRestore(); pending.mockRestore(); kill.mockRestore();
      try { process.kill(-worker.pid!, 'SIGKILL'); } catch { /* テスト用子プロセスのみ */ }
      await once(worker, 'exit');
      await rm(root, { recursive: true, force: true });
    }
  });
});

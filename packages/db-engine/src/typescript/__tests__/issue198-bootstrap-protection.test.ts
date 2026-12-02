import { describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DBEngine } from '../index.js';
import { ExclusiveMaintenance, MaintenanceLock } from '../maintenance-lock.js';

type Internals = {
  worker: ChildProcess | null;
  workerGroups: Set<ChildProcess>;
  connectInternal(options: { skipInitModel: boolean; deferInitModel: boolean }): Promise<void>;
  sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown>;
};

async function endpoint() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('endpoint listen failed');
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

describe.skipIf(process.platform === 'win32')('bootstrap stop and shared handoff', () => {
  it.each(['connect', 'initModel'] as const)('%s は完了前に実 worker を停止し shared で新 worker を起動する', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-real-handoff-'));
    const service = await endpoint();
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock, embeddingProvider: 'builtin', embeddingUrl: service.url, embeddingDimension: 2 });
    const internal = engine as unknown as Internals;
    const pids: number[] = [];
    const completeOriginal = ExclusiveMaintenance.prototype.complete;
    const complete = vi.spyOn(ExclusiveMaintenance.prototype, 'complete').mockImplementation(async function (this: ExclusiveMaintenance) {
      expect(pids).toHaveLength(1);
      expect(internal.workerGroups.size).toBe(0);
      expect(internal.worker).toBeNull();
      expect(() => process.kill(-pids[0], 0)).toThrow();
      await expect(access(path.join(root, 'control', 'exclusive'))).resolves.toBeUndefined();
      await expect(access(path.join(root, 'control', 'incomplete'))).resolves.toBeUndefined();
      await completeOriginal.call(this);
    });
    try {
      if (mode === 'initModel') await engine.connect({ skipInitModel: true });
      const original = internal.connectInternal.bind(engine);
      vi.spyOn(internal, 'connectInternal').mockImplementation(async options => {
        if (pids.length === 0) {
          await expect(access(path.join(root, 'control', 'exclusive'))).resolves.toBeUndefined();
          await expect(access(path.join(root, 'control', 'incomplete'))).resolves.toBeUndefined();
        } else {
          await expect(access(path.join(root, 'control', 'exclusive'))).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
        }
        await original(options);
        if (!internal.worker?.pid) throw new Error('worker pid missing');
        pids.push(internal.worker.pid);
      });
      if (mode === 'connect') await engine.connect();
      else await engine.initModel();
      expect(complete).toHaveBeenCalledOnce();
      expect(pids).toHaveLength(2);
      expect(pids[1]).not.toBe(pids[0]);
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    } finally {
      complete.mockRestore();
      await engine.disconnect();
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('実 worker の切替中に別 actor が初期化した DB は owner 内で起動せず shared で再診断する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-real-interleave-'));
    const service = await endpoint();
    const control = path.join(root, 'control');
    const lock = new MaintenanceLock(control, 'same');
    const options = { dbPath: path.join(root, 'index'), embeddingProvider: 'builtin' as const, embeddingUrl: service.url, embeddingDimension: 2 };
    const engine = new DBEngine({ ...options, maintenanceLock: lock });
    const other = new DBEngine({ ...options, maintenanceLock: new MaintenanceLock(control, 'same') });
    const internal = engine as unknown as Internals;
    const marker = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete');
    const candidate = vi.spyOn(engine as unknown as { diagnoseExistingUnderShared(): Promise<void> }, 'diagnoseExistingUnderShared');
    try {
      await engine.connect({ skipInitModel: true });
      const oldPid = internal.worker!.pid;
      const acquire = lock.acquireBootstrapExclusive.bind(lock);
      let otherInitialized = false;
      vi.spyOn(lock, 'acquireBootstrapExclusive').mockImplementation(async timeout => {
        expect(internal.worker).toBeNull();
        await other.connect();
        otherInitialized = true;
        await other.disconnect();
        return acquire(timeout);
      });
      const start = internal.connectInternal.bind(engine);
      const restart = vi.spyOn(internal, 'connectInternal').mockImplementation(async options => {
        expect(otherInitialized).toBe(true);
        await expect(access(path.join(control, 'exclusive'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(access(path.join(control, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
        await start(options);
      });
      const request = vi.spyOn(internal, 'sendRequest');
      await expect(engine.initModel()).resolves.toMatchObject({ success: true, dimension: 2 });
      expect(internal.worker!.pid).not.toBe(oldPid);
      expect(marker).toHaveBeenCalledOnce(); // other actor だけが初期化
      expect(candidate).toHaveBeenCalledOnce(); // 実 read-only worker による診断
      expect(restart).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalledWith('initModel');
    } finally {
      marker.mockRestore();
      candidate.mockRestore();
      await engine.disconnect();
      await other.disconnect();
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it.each(['connect', 'initModel'] as const)('%s の writable worker の shared 後検証失敗と同 worker の停止未確認では登録を維持する', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-shared-failure-'));
    const service = await endpoint();
    const lock = new MaintenanceLock(path.join(root, 'control'), 'same');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock, embeddingProvider: 'builtin', embeddingUrl: service.url, embeddingDimension: 2 });
    const internal = engine as unknown as Internals;
    const originalKill = process.kill.bind(process);
    let blockedPid = 0;
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -blockedPid && blockedPid) throw Object.assign(new Error('stop denied'), { code: 'EPERM' });
      return originalKill(pid, signal);
    });
    try {
      if (mode === 'initModel') await engine.connect({ skipInitModel: true });
      const request = internal.sendRequest.bind(engine);
      let preflights = 0;
      vi.spyOn(internal, 'sendRequest').mockImplementation(async (method, params) => {
        const result = await request(method, params);
        if (method === 'preflightModel' && ++preflights === (mode === 'connect' ? 2 : 3)) {
          blockedPid = internal.worker!.pid!;
          return { coreReady: false, requiresInitialization: true };
        }
        return result;
      });
      const operation = mode === 'connect' ? engine.connect() : engine.initModel();
      await expect(operation).rejects.toThrow(/cleanup.*shared|shared.*cleanup/);
      expect(blockedPid).toBeGreaterThan(0);
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      const same = await lock.acquireShared();
      await same();
      await expect(new MaintenanceLock(path.join(root, 'control'), 'different').acquireShared()).rejects.toThrow(/異なる/);
    } finally {
      kill.mockRestore();
      const worker = internal.worker;
      const exited = worker && worker.exitCode === null && worker.signalCode === null ? once(worker, 'exit') : Promise.resolve();
      if (blockedPid) { try { process.kill(-blockedPid, 'SIGKILL'); } catch { /* test child only */ } }
      await exited;
      await engine.releaseStorageRegistration();
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('実初期化 worker の停止未確認で marker と排他を残し、親終了後も保守を拒否する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-owner-exit-'));
    const service = await endpoint();
    const control = path.join(root, 'control');
    const lock = new MaintenanceLock(control, 'same');
    // この実 process 試験は build 後の dist を使う。
    const moduleUrl = pathToFileURL(path.resolve('dist/index.js')).href;
    const ownerUrl = pathToFileURL(path.resolve('dist/write-admission.js')).href;
    const script = `
      import { DBEngine } from ${JSON.stringify(moduleUrl)};
      import { isUnstableOwner } from ${JSON.stringify(ownerUrl)};
      const engine = new DBEngine({ dbPath: process.env.TEST_INDEX, maintenancePath: process.env.TEST_CONTROL, embeddingProvider: 'builtin', embeddingUrl: process.env.TEST_URL, embeddingDimension: 2 });
      const originalKill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (engine.worker?.pid && pid === -engine.worker.pid) throw Object.assign(new Error('stop denied'), { code: 'EPERM' });
        return originalKill(pid, signal);
      };
      try { await engine.connect(); process.send({ error: 'unexpected success' }); }
      catch (error) { process.send({ error: String(error), pid: engine.worker?.pid, owner: isUnstableOwner(process.env.TEST_CONTROL) }); }
      process.once('message', () => process.exit(0));
    `;
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, TEST_INDEX: path.join(root, 'index'), TEST_CONTROL: control, TEST_URL: service.url },
    });
    let stderr = '';
    parent.stderr?.on('data', chunk => { stderr += String(chunk); });
    let pid = 0;
    try {
      const [raw] = await Promise.race([
        once(parent, 'message'),
        once(parent, 'exit').then(() => { throw new Error(`owner exited early: ${stderr}`); }),
      ]);
      const message = raw as { error: string; pid?: number; owner: boolean };
      expect(message.error).toContain('stop denied');
      expect(message.owner).toBe(false);
      pid = message.pid ?? 0;
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(-pid, 0)).not.toThrow();
      await expect(access(path.join(control, 'incomplete'))).resolves.toBeUndefined();
      await expect(access(path.join(control, 'exclusive'))).resolves.toBeUndefined();
      await expect(lock.acquireExclusive()).rejects.toThrow(/保守操作/);
      const exited = once(parent, 'exit');
      parent.send('exit');
      await exited;
      await expect(access(path.join(control, 'incomplete'))).resolves.toBeUndefined();
      await expect(access(path.join(control, 'exclusive'))).resolves.toBeUndefined();
      await expect(lock.acquireExclusive()).rejects.toThrow(/保守操作/);
      await expect(lock.acquireShared()).rejects.toThrow(/保守操作/);
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch { /* test child only */ } }
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);
});

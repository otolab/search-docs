import { describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { ExclusiveMaintenance } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('bootstrap endpoint failure', () => {
  it('既存の正常 DB を実 worker で再接続し、非空の不明 DB は UNKNOWN として拒否する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-existing-unknown-'));
    const endpoint = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { endpoint.once('error', reject); endpoint.listen(0, '127.0.0.1', resolve); });
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('endpoint listen failed');
    const base = { embeddingProvider: 'builtin' as const, embeddingDimension: 2, embeddingUrl: `http://127.0.0.1:${address.port}` };
    const existing = { ...base, dbPath: path.join(root, 'existing', 'index'), maintenancePath: path.join(root, 'existing', 'control') };
    const first = new DBEngine(existing);
    const reopened = new DBEngine(existing);
    const unknownIndex = path.join(root, 'unknown', 'index');
    const unknown = new DBEngine({ ...base, dbPath: unknownIndex, maintenancePath: path.join(root, 'unknown', 'control') });
    const marker = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete');
    try {
      await first.connect();
      await first.disconnect();
      marker.mockClear();
      await reopened.connect();
      expect(marker).not.toHaveBeenCalled();
      await reopened.disconnect();
      await mkdir(unknownIndex, { recursive: true });
      await writeFile(path.join(unknownIndex, 'unrecognized'), 'keep');
      await expect(unknown.connect()).rejects.toThrow(/UNKNOWN/);
      expect(marker).not.toHaveBeenCalled();
      expect(await readFile(path.join(unknownIndex, 'unrecognized'), 'utf8')).toBe('keep');
      await expect(access(path.join(root, 'unknown', 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      marker.mockRestore();
      await first.disconnect();
      await reopened.disconnect();
      await unknown.disconnect();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('実 worker の明示 initModel は停止後に再起動し、通常接続は登録しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-init-real-'));
    const management = path.join(root, 'maintenance');
    const endpoint = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { endpoint.once('error', reject); endpoint.listen(0, '127.0.0.1', resolve); });
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('endpoint listen failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: management, embeddingProvider: 'builtin', embeddingDimension: 2, embeddingUrl: `http://127.0.0.1:${address.port}` });
    const internal = engine as unknown as { worker: { pid: number } | null };
    try {
      await engine.connect({ skipInitModel: true });
      // 既存の writable skipInitModel API は initModel より前に空 directory を作る。
      await expect(access(path.join(root, 'index'))).resolves.toBeUndefined();
      await expect(access(path.join(management, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
      const oldPid = internal.worker?.pid;
      const result = await engine.initModel();
      expect(result).toMatchObject({ success: true, dimension: 2 });
      expect(internal.worker?.pid).not.toBe(oldPid);
      await expect(access(path.join(management, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
      const { MaintenanceLock } = await import('../maintenance-lock.js');
      const lease = await new MaintenanceLock(management).acquireExclusive();
      await lease.release();
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('workerless 準備の endpoint 失敗は index や incomplete を作らず、復旧後に接続できる', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'db-endpoint-failure-'));
    const index = path.join(root, 'index');
    const management = path.join(root, 'maintenance');
    let available = false;
    const endpoint = createServer((_request, response) => {
      if (!available) { response.writeHead(503).end(); return; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { endpoint.once('error', reject); endpoint.listen(0, '127.0.0.1', resolve); });
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('endpoint listen failed');
    const options = { dbPath: index, maintenancePath: management, embeddingUrl: `http://127.0.0.1:${address.port}` };
    const engine = new DBEngine(options);
    const next = new DBEngine(options);
    try {
      await expect(engine.connect()).rejects.toThrow(/503/);
      await expect(access(index)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(path.join(management, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(next.connect()).rejects.toThrow(/503/);
      available = true;
      await next.connect();
      await expect(access(path.join(management, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await engine.disconnect();
      await next.disconnect();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});

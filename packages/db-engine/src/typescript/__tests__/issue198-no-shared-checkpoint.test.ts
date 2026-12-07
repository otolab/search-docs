import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { ExclusiveMaintenance, MaintenanceLock } from '../maintenance-lock.js';

async function endpoint() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('endpoint listen failed');
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(relative: string): Promise<void> {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) files[name] = createHash('sha256').update(await readFile(path.join(root, name))).digest('hex');
      else throw new Error(`unexpected index entry: ${name}`);
    }
  }
  await walk('');
  return files;
}

describe('通常接続と例外保守の境界', () => {
  it('実 worker は bootstrap 一度・既存 DB 非変更・無登録で、marker 中は write と claim を拒否する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-no-shared-'));
    const service = await endpoint();
    const control = path.join(root, 'control');
    const index = path.join(root, 'index');
    const lock = new MaintenanceLock(control);
    const options = { dbPath: index, maintenanceLock: lock, embeddingProvider: 'builtin' as const, embeddingUrl: service.url, embeddingDimension: 2 };
    const first = new DBEngine(options);
    const second = new DBEngine(options);
    const mark = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete');
    const complete = vi.spyOn(ExclusiveMaintenance.prototype, 'complete');
    let lease: ExclusiveMaintenance | undefined;
    try {
      await first.connect();
      expect(mark).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledTimes(1);
      const worker = (first as unknown as { worker: ChildProcess }).worker;
      expect(worker.spawnargs).toContain('--read-only');
      await expect(access(path.join(control, 'users'))).rejects.toMatchObject({ code: 'ENOENT' });
      await first.disconnect();
      const before = await snapshot(index);
      await second.connect();
      expect(mark).toHaveBeenCalledTimes(1);
      await second.disconnect();
      expect(await snapshot(index)).toEqual(before);

      await second.connect();
      lease = await lock.acquireExclusive();
      await lease.markIncomplete();
      await expect(second.claimWriter({ writerId: 'test', host: 'test', pid: process.pid }))
        .rejects.toMatchObject({ name: 'WriteAdmissionClosedError' });
      await expect(second.createIndexRequest({ documentPath: 'test.md', documentHash: 'test' }))
        .rejects.toMatchObject({ name: 'WriteAdmissionClosedError' });
      await lease.complete();
      await lease.release();
      lease = undefined;
      // --read-only は worker の初期化抑止であり、通常 mutation の認可境界ではない。
      await expect(second.claimWriter({ writerId: 'test', host: 'test', pid: process.pid })).resolves.toMatchObject({ success: true });
      await expect(second.releaseWriter({ writerId: 'test' })).resolves.toMatchObject({ success: true });
      await expect(second.createIndexRequest({ documentPath: 'test.md', documentHash: 'test' })).resolves.toBeDefined();
    } finally {
      mark.mockRestore();
      complete.mockRestore();
      await lease?.release();
      await first.disconnect();
      await second.disconnect();
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60000);

  it('非空の不明 DB は自動初期化せず marker や内容を変更しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-unknown-'));
    const service = await endpoint();
    const index = path.join(root, 'index');
    const control = path.join(root, 'control');
    await mkdir(index);
    await writeFile(path.join(index, 'unknown'), 'preserve');
    const before = await snapshot(index);
    const engine = new DBEngine({ dbPath: index, maintenancePath: control, embeddingProvider: 'builtin', embeddingUrl: service.url, embeddingDimension: 2 });
    try {
      await expect(engine.connect()).rejects.toThrow(/UNKNOWN/);
      expect(await snapshot(index)).toEqual(before);
      await expect(access(path.join(control, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await engine.disconnect();
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('旧 users を busy 判定に使わず削除もしない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-legacy-users-'));
    const control = path.join(root, 'control');
    const legacy = path.join(control, 'users', 'old-registration');
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, 'old data');
    const lock = new MaintenanceLock(control);
    try {
      const lease = await lock.acquireExclusive();
      await expect(readFile(legacy, 'utf8')).resolves.toBe('old data');
      await lease.release();
      await expect(readFile(legacy, 'utf8')).resolves.toBe('old data');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skipInitModel 後の initModel も例外 bootstrap を一度行う', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'issue198-deferred-'));
    const service = await endpoint();
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: service.url, embeddingDimension: 2 });
    const mark = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete');
    try {
      await engine.connect({ skipInitModel: true });
      await expect(engine.initModel()).resolves.toMatchObject({ success: true, dimension: 2 });
      expect(mark).toHaveBeenCalledOnce();
      await expect(access(path.join(root, 'control', 'users'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      mark.mockRestore();
      await engine.disconnect();
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);
});

import { describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { ExclusiveMaintenance, MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('workerless provider handoff', () => {
  it.each(['ollama-compat', 'openai-compatible'] as const)('%s runs the slow vector probes outside bootstrap exclusive', async provider => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-vector-probe-'));
    let probes = 0;
    let probeUnderExclusive = false;
    const server = createServer(async (req, response) => {
      if (req.url === '/health') { response.writeHead(404).end(); return; }
      if (req.url === '/api/tags') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [{ name: 'model-a', digest: 'digest-a' }] }));
        return;
      }
      probes++;
      try { await access(path.join(root, 'control', 'exclusive')); probeUnderExclusive = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const body = provider === 'ollama-compat' ? { embeddings: [[0, 0]] } : { data: [{ index: 0, embedding: [0, 0] }] };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: provider, embeddingModel: 'model-a', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await engine.connect();
      expect(probes).toBe(2); // workerless preparation and final shared probe
      expect(probeUnderExclusive).toBe(false);
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('preparation waiting on endpoint does not hold bootstrap lock; another actor can initialize', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-handoff-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first!: () => void;
    const firstRequest = new Promise<void>(resolve => { first = resolve; });
    let requests = 0;
    const server = createServer(async (_req, response) => {
      if (++requests === 1) { first(); await gate; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const options = { dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 };
    const firstEngine = new DBEngine(options);
    const second = new DBEngine(options);
    const marker = vi.spyOn(ExclusiveMaintenance.prototype, 'markIncomplete');
    let pending: Promise<void> | undefined;
    try {
      pending = firstEngine.connect();
      await firstRequest;
      await expect(access(options.dbPath)).rejects.toMatchObject({ code: 'ENOENT' });
      const available = await lock.acquireExclusive();
      await available.release();
      await second.connect();
      await second.disconnect();
      release();
      await pending;
      expect(marker).toHaveBeenCalledOnce();
      await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    } finally {
      release();
      await pending?.catch(() => {});
      marker.mockRestore();
      await firstEngine.disconnect();
      await second.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('rechecks endpoint identity after bootstrap under shared and rejects a changed model', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-final-identity-'));
    let calls = 0;
    const server = createServer((_req, response) => {
      calls++;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: calls >= 3 ? 'changed' : 'original', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await expect(engine.connect()).rejects.toThrow(/UNKNOWN/);
      expect(calls).toBe(3);
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('endpoint failure after marker remains fail-closed', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-postmarker-'));
    let calls = 0;
    const server = createServer((_req, response) => {
      if (++calls > 1) response.writeHead(503).end();
      else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await expect(engine.connect()).rejects.toThrow(/503/);
      await expect(access(path.join(root, 'control', 'incomplete'))).resolves.toBeUndefined();
      await expect(new MaintenanceLock(path.join(root, 'control')).acquireShared()).rejects.toThrow(/未完了/);
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});

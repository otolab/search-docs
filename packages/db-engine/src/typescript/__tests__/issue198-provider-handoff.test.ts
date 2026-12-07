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
    let requestUnderMarker = false;
    const server = createServer(async (req, response) => {
      try { await access(path.join(root, 'control', 'incomplete')); requestUnderMarker = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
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
      // 準備で検証した snapshot を再利用し、最終照合では vector probe を繰り返さない。
      expect(probes).toBe(1);
      expect(probeUnderExclusive).toBe(false);
      expect(requestUnderMarker).toBe(false);
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('explicit initModel reuses its OpenAI snapshot after exclusive handoff', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-openai-init-model-'));
    let probes = 0;
    let requestUnderMarker = false;
    const server = createServer(async (_req, response) => {
      probes++;
      try { await access(path.join(root, 'control', 'incomplete')); requestUnderMarker = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ index: 0, embedding: [0, 0] }] }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'openai-compatible', embeddingModel: 'model-a', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await engine.connect({ skipInitModel: true });
      await engine.initModel();
      expect(probes).toBe(1);
      expect(requestUnderMarker).toBe(false);
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('maintenance owner uses its pre-marker snapshot for initialization and verification without preparation network', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-maintenance-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    let calls = 0;
    let underMarker = false;
    const server = createServer(async (_req, response) => {
      calls++;
      try { await access(path.join(root, 'control', 'incomplete')); underMarker = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock, writeAdmissionOwner: true, embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    const lease = await lock.acquireExclusive();
    try {
      expect((await engine.prepareEmbeddingForMaintenance()).dimension).toBe(2);
      await lease.markIncomplete();
      await engine.connect();
      await engine.verifyInitialization();
      await engine.disconnect();
      await lease.complete();
      expect(calls).toBe(1);
      expect(underMarker).toBe(false);
    } finally {
      await engine.disconnect(); await lease.release();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('invalid snapshot rejects without preparation fallback and leaves the marker', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-invalid-snapshot-'));
    let requests = 0;
    const server = createServer((_req, response) => { requests++; response.writeHead(503).end(); });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    const internal = engine as unknown as { prepareProvider(): Promise<unknown> };
    const mock = vi.spyOn(internal, 'prepareProvider').mockResolvedValue({ provider: 'builtin', model: 'test', digest: 'not-builtin', dimension: 2 });
    try {
      await expect(engine.connect()).rejects.toThrow(/does not match configuration/);
      expect(requests).toBe(0);
      await expect(access(path.join(root, 'control', 'incomplete'))).resolves.toBeUndefined();
    } finally {
      mock.mockRestore(); await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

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
      const afterConnect = await lock.acquireExclusive();
      await afterConnect.release();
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

  it('OpenAI endpoint failure after preparation surfaces on real search, not as a startup availability guarantee', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-openai-final-failure-'));
    let requests = 0;
    const server = createServer((_req, response) => {
      requests++;
      if (requests > 1) { response.writeHead(503).end(); return; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ index: 0, embedding: [0, 0] }] }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'openai-compatible', embeddingModel: 'test', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await engine.connect();
      expect(requests).toBe(1);
      await expect(engine.search({ query: 'actual search' })).rejects.toThrow(/503/);
      expect(requests).toBe(2);
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await engine.disconnect(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('rejects a configured OpenAI identity that mismatches an existing DB without a second vector probe', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-openai-db-mismatch-'));
    let requests = 0;
    const server = createServer((_req, response) => {
      requests++;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ index: 0, embedding: [0, 0] }] }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const options = { dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'openai-compatible', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 };
    const original = new DBEngine({ ...options, embeddingModel: 'model-a' });
    const mismatch = new DBEngine({ ...options, embeddingModel: 'model-b' });
    try {
      await original.connect(); await original.disconnect();
      expect(requests).toBe(1);
      await expect(mismatch.connect()).rejects.toThrow(/identity.*configured model/);
      expect(requests).toBe(2);
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await original.disconnect(); await mismatch.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('rechecks endpoint identity after bootstrap and rejects a changed model', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'prepare-final-identity-'));
    let calls = 0;
    let changed = true;
    const server = createServer((_req, response) => {
      calls++;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: changed && calls >= 2 ? 'changed' : 'original', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
    try {
      await expect(engine.connect()).rejects.toThrow(/endpoint identity changed/);
      expect(calls).toBe(2);
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
      changed = false;
      const healthy = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: path.join(root, 'control'), embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 });
      try { await healthy.connect(); } finally { await healthy.disconnect(); }
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);

  it('endpoint failure during normal recheck rejects without marking a completed DB incomplete', async () => {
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
      await expect(access(path.join(root, 'control', 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
      const lease = await new MaintenanceLock(path.join(root, 'control')).acquireExclusive(); await lease.release();
    } finally {
      await engine.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});

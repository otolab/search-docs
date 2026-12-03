import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DBEngine } from '@search-docs/db-engine';
import { ConfigLoader } from '@search-docs/config';
import { EmbeddingServerProcess } from '../embedding-server-process.js';
import { prepareEmbeddingOptions } from '../providers.js';

let server: Server | undefined;
let engine: DBEngine | undefined;
let tempRoot: string | undefined;
let dbPath: string | undefined;
afterEach(async () => {
  await engine?.disconnect();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('indexes and searches with OpenAI-compatible embeddings and rejects a model change', async () => {
  let requests = 0;
  server = createServer((request, response) => {
    expect(request.url === '/v1/embeddings' || request.url === '/other/embeddings').toBe(true);
    expect(request.headers.authorization).toBe('Bearer secret-test-key');
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const data = JSON.parse(body) as { input: string[]; dimensions: number };
      requests++;
      expect(data.dimensions).toBe(3);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: data.input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })) }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  tempRoot = await mkdtemp(join(tmpdir(), 'search-docs-openai-'));
  dbPath = join(tempRoot, 'index');
  const configPath = join(tempRoot, '.search-docs.json');
  vi.stubEnv('TEST_OPENAI_KEY', 'secret-test-key');
  await writeFile(configPath, JSON.stringify({ indexing: { vectorDimension: 3, embedding: { provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'example', apiKey: '${env:TEST_OPENAI_KEY}' } } }));
  const config = await ConfigLoader.load(configPath);
  const embedding = config.indexing.embedding!;
  if (embedding.provider !== 'openai-compatible') throw new Error('wrong provider');
  const process = new EmbeddingServerProcess({ embedding, dimension: config.indexing.vectorDimension });
  const embeddingUrl = await process.start();
  expect(process.isExternal()).toBe(true);
  const options = { dbPath, embeddingUrl, embeddingDimension: config.indexing.vectorDimension, embeddingOptions: prepareEmbeddingOptions(embedding), embeddingProvider: embedding.provider, embeddingModel: embedding.model };
  engine = new DBEngine(options);
  await engine.connect();
  await engine.addSections([{ id: 'one', parentId: null, documentPath: 'test.md', heading: '見出し', depth: 1, content: '日本語の文書', tokenCount: 10, order: 0, isDirty: false, documentHash: 'hash', startLine: 1, endLine: 2, sectionNumber: [1], createdAt: new Date(), updatedAt: new Date() }]);
  expect((await engine.search({ query: '文書' })).results[0].documentPath).toBe('test.md');
  expect(requests).toBeGreaterThanOrEqual(3);
  await engine.disconnect();
  engine = new DBEngine(options);
  await engine.connect();
  expect((await engine.search({ query: '文書' })).results[0].documentPath).toBe('test.md');
  await engine.disconnect();
  engine = new DBEngine({ ...options, embeddingUrl: `http://127.0.0.1:${address.port}/other` });
  const mismatch = await Promise.allSettled([engine.connect(), engine.waitForConnection()]);
  expect(mismatch.every((result) => result.status === 'rejected' && String(result.reason).includes('differs from the configured model'))).toBe(true);
  await engine.disconnect();
  engine = new DBEngine({ ...options, embeddingOptions: { ...options.embeddingOptions, model: 'different' }, embeddingModel: 'different' });
  const results = await Promise.allSettled([engine.connect(), engine.waitForConnection()]);
  expect(results.every((result) => result.status === 'rejected' && String(result.reason).includes('differs from the configured model'))).toBe(true);
}, 30000);

it('rejects a redirect during Python worker initialization without forwarding the key', async () => {
  const targetRequests: string[] = [];
  const target = createServer((request, response) => { targetRequests.push(request.headers.authorization ?? ''); response.end(); });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetAddress = target.address();
  if (!targetAddress || typeof targetAddress === 'string') throw new Error('No target address');
  let count = 0;
  server = createServer((request, response) => {
    expect(request.headers.authorization).toBe('Bearer secret-test-key');
    count++;
    if (count === 1) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }));
    } else {
      response.writeHead(302, { location: `http://127.0.0.1:${targetAddress.port}/stolen` });
      response.end('secret-test-key');
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  tempRoot = await mkdtemp(join(tmpdir(), 'search-docs-redirect-'));
  dbPath = join(tempRoot, 'index');
  const embedding = { provider: 'openai-compatible' as const, baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'example', apiKey: 'secret-test-key' };
  try {
    const process = new EmbeddingServerProcess({ embedding, dimension: 3 });
    const embeddingUrl = await process.start();
    engine = new DBEngine({ dbPath, embeddingUrl, embeddingDimension: 3, embeddingProvider: embedding.provider, embeddingOptions: prepareEmbeddingOptions(embedding) });
    const results = await Promise.allSettled([engine.connect(), engine.waitForConnection()]);
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    const failureMessages = results.map((result) => result.status === 'rejected' ? String(result.reason) : '');
    expect(failureMessages.every((message) => message.includes('HTTP 302'))).toBe(true);
    expect(failureMessages.every((message) => !message.includes('secret-test-key'))).toBe(true);
    expect(targetRequests).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
}, 30000);

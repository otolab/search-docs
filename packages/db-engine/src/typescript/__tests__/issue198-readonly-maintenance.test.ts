import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('readOnly maintenance independence', () => {
  it('real workers connect with and without skip during exclusive and incomplete, without registering', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'readonly-maintenance-'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const server = createServer((_req, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test', vectorDimension: 2 }));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('endpoint failed');
    const options = { dbPath: path.join(root, 'index'), maintenanceLock: lock, embeddingProvider: 'builtin', embeddingUrl: `http://127.0.0.1:${address.port}`, embeddingDimension: 2 };
    const writer = new DBEngine(options);
    const normal = new DBEngine({ ...options, readOnly: true });
    const skip = new DBEngine({ ...options, readOnly: true });
    let lease: Awaited<ReturnType<typeof lock.acquireExclusive>> | undefined;
    try {
      await writer.connect(); await writer.disconnect();
      lease = await lock.acquireExclusive();
      await lease.markIncomplete();
      await normal.connect();
      await skip.connect({ skipInitModel: true });
      await expect(access(path.join(root, 'control', 'users'))).rejects.toMatchObject({ code: 'ENOENT' });
      await normal.disconnect(); await skip.disconnect();
      await lease.complete(); await lease.release(); lease = undefined;
    } finally {
      await normal.disconnect(); await skip.disconnect(); await writer.disconnect();
      await lease?.release();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45000);
});

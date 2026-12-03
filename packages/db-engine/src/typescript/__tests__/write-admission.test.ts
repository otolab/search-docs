import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('UNSTABLE write admission', () => {
  it('拒否し、同一プロセス内でも lease を持たない DBEngine を owner 扱いしない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'write-admission-'));
    roots.push(root);
    const managementPath = path.join(root, 'control');
    const lease = await new MaintenanceLock(managementPath).acquireExclusive();
    await lease.markIncomplete();

    const regular = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: managementPath });
    const owner = new DBEngine({
      dbPath: path.join(root, 'index'),
      maintenancePath: managementPath,
      writeAdmissionOwner: true,
    });
    const regularWrite = vi.fn();
    const ownerWrite = vi.fn();
    const attachWorker = (engine: DBEngine, write: () => void) => {
      const internal = engine as unknown as {
        worker: { stdin: { write: (data: string) => void } } | null;
        isReady: boolean;
        connectionState: string;
      };
      internal.worker = { stdin: { write } };
      internal.isReady = true;
      internal.connectionState = 'ready';
    };
    attachWorker(regular, regularWrite);
    attachWorker(owner, ownerWrite);
    const send = (engine: DBEngine) => (engine as unknown as {
      sendRequest: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
    }).sendRequest.bind(engine);

    try {
      await expect(send(regular)('claimWriter', {}, 1)).rejects.toMatchObject({
        name: 'WriteAdmissionClosedError',
      });
      expect(regularWrite).not.toHaveBeenCalled();
      await expect(send(owner)('claimWriter', {}, 1)).rejects.toThrow('Request timeout');
      expect(ownerWrite).toHaveBeenCalledOnce();

      await lease.complete();
      await expect(send(owner)('claimWriter', {}, 1)).rejects.toThrow(/排他を確認できない/);
      expect(ownerWrite).toHaveBeenCalledOnce();
    } finally {
      await lease.release();
    }
  });
});

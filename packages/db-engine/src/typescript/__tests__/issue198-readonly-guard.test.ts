import { describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

describe('read-only index guard', () => {
  it.each(['skip', 'normal', 'lease'] as const)('%s rejects missing index before worker start and releases its registration', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'readonly-guard-'));
    const index = path.join(root, 'index');
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const lease = mode === 'lease' ? await lock.acquireExclusive() : undefined;
    const engine = new DBEngine({ dbPath: index, readOnly: true, maintenanceLock: lock, maintenanceLease: lease });
    const internal = engine as unknown as { connectInternal(): Promise<void> };
    const start = vi.spyOn(internal, 'connectInternal');
    try {
      await expect(engine.connect({ skipInitModel: mode !== 'normal' })).rejects.toThrow(/読み取り専用 index が存在しません/);
      expect(start).not.toHaveBeenCalled();
      await expect(access(index)).rejects.toMatchObject({ code: 'ENOENT' });
      if (lease) await lease.release();
      const exclusive = await lock.acquireExclusive();
      await exclusive.release();
    } finally {
      start.mockRestore();
      await engine.disconnect();
      await lease?.release();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['file', 'symlink'] as const)('rejects %s as index before worker start', async kind => {
    const root = await mkdtemp(path.join(tmpdir(), 'readonly-invalid-'));
    const index = path.join(root, 'index');
    if (kind === 'file') await writeFile(index, 'not a directory');
    else { await mkdir(path.join(root, 'target')); await symlink(path.join(root, 'target'), index); }
    const engine = new DBEngine({ dbPath: index, readOnly: true });
    const internal = engine as unknown as { connectInternal(): Promise<void> };
    const start = vi.spyOn(internal, 'connectInternal');
    try {
      await expect(engine.connect({ skipInitModel: true })).rejects.toThrow(/not a regular directory/);
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      await engine.disconnect();
      await rm(root, { recursive: true, force: true });
    }
  });
});

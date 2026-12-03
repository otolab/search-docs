import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DBEngine } from '../index.js';
import { acquireStandardStorageRegistration, MaintenanceLock } from '../maintenance-lock.js';

describe.skipIf(process.platform === 'win32')('existing worker protection registration', () => {
  it('exclusive owner 中、標準 shared API と lease 診断経路は保護登録を設置しない', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'worker-registration-api-'));
    await mkdir(path.join(root, '.search-docs', 'index'), { recursive: true });
    const control = path.join(root, '.search-docs', '.search-docs-maintenance');
    const lock = new MaintenanceLock(control, 'same-project');
    const lease = await lock.acquireExclusive();
    const engine = new DBEngine({ dbPath: path.join(root, '.search-docs', 'index'), maintenanceLease: lease, readOnly: true });
    const internal = engine as unknown as { connectInternal: () => Promise<void>; worker: object | null; storageRegistrationRelease: unknown };
    internal.connectInternal = vi.fn(async () => { internal.worker = {}; });
    try {
      await expect(lock.acquireShared()).rejects.toThrow(/保守操作/);
      await expect(lock.acquireSharedAfterExclusiveWait(60)).rejects.toThrow(/完了しません/);
      await expect(acquireStandardStorageRegistration({ projectRoot: root, indexPath: '.search-docs/index', documentsPath: '.search-docs/documents' })).rejects.toThrow(/保守操作/);
      await engine.connect({ skipInitModel: true });
      expect(internal.storageRegistrationRelease).toBeNull();
      expect(await readdir(path.join(control, 'users'))).toEqual([]);
    } finally {
      await engine.disconnect();
      await lease.release();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('identity なしの標準登録は strict identity 付き shared を拒否する', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'worker-registration-identity-'));
    const control = path.join(root, '.search-docs', '.search-docs-maintenance');
    try {
      const release = await acquireStandardStorageRegistration({ projectRoot: root, indexPath: '.search-docs/index', documentsPath: '.search-docs/documents' });
      expect(release).not.toBeNull();
      await expect(new MaintenanceLock(control, 'same-project').acquireShared()).rejects.toThrow(/確認できません/);
      await release!();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['readOnly', 'writable'] as const)('親が突然終了し child が生存した場合の登録を区別する (%s の登録モデルを模擬)', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'worker-registration-parent-'));
    const control = path.join(root, 'control');
    const moduleUrl = pathToFileURL(path.resolve(process.cwd(), 'dist/maintenance-lock.js')).href;
    const script = `
      import { MaintenanceLock } from ${JSON.stringify(moduleUrl)};
      import { spawn } from 'node:child_process';
      if (${JSON.stringify(mode)} === 'writable') await new MaintenanceLock(${JSON.stringify(control)}, 'same-project').acquireShared();
      const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      worker.unref();
      console.log(JSON.stringify({ pid: worker.pid }));
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let childPid: number | undefined;
    try {
      const [chunk] = await once(parent.stdout!, 'data');
      childPid = (JSON.parse(String(chunk)) as { pid: number }).pid;
      expect(childPid).toBeGreaterThan(0);
      const parentExited = once(parent, 'exit');
      parent.kill('SIGKILL');
      await parentExited;
      expect(() => process.kill(childPid!, 0)).not.toThrow();
      const lock = new MaintenanceLock(control, 'same-project');
      if (mode === 'writable') {
        // 親が所有していた登録は自動回収しない。child の独立登録ではない。
        const users = await readdir(path.join(control, 'users'));
        expect(users).toHaveLength(1);
        expect(await readFile(path.join(control, 'users', users[0], 'identity'), 'utf8')).toBe('same-project');
        await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
        const next = await lock.acquireShared();
        await next();
        await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
      } else {
        await expect(readdir(control)).rejects.toMatchObject({ code: 'ENOENT' });
        const exclusive = await lock.acquireExclusive();
        await exclusive.release();
      }
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      if (childPid) { try { process.kill(-childPid, 'SIGKILL'); } catch { /* isolated test child only */ } }
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
});

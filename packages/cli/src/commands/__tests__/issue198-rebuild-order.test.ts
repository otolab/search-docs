import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { MaintenanceLock } from '@search-docs/db-engine';
import { runRebuildTransaction } from '../../utils/rebuild-transaction.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'rebuild-order-'));
  roots.push(root);
  await mkdir(path.join(root, '.search-docs', 'index'), { recursive: true });
  await mkdir(path.join(root, '.search-docs', 'documents'));
  await writeFile(path.join(root, '.search-docs', 'index', 'old'), 'old index');
  const managementPath = path.join(root, '.search-docs', '.search-docs-maintenance');
  return { root, managementPath, options: { projectRoot: root, indexPath: '.search-docs/index', documentsPath: '.search-docs/documents', confirmed: true } };
}

describe.skipIf(process.platform === 'win32')('rebuild target mutation boundary', () => {
  it('rebuild worker を起動する前の index clear も marker と exclusive の後で行う', async () => {
    const { managementPath, options } = await fixture();
    const order: string[] = [];
    await runRebuildTransaction({
      ...options,
      prepare: async () => { order.push('prepare'); return 'prepared'; },
      clear: async layout => {
        order.push('clear');
        await expect(access(path.join(managementPath, 'incomplete'))).resolves.toBeUndefined();
        await expect(new MaintenanceLock(managementPath).acquireShared()).rejects.toThrow(/保守操作/);
        await rm(path.join(layout.indexPath, 'old'));
      },
      rebuild: async () => { order.push('rebuild worker'); },
    });
    expect(order).toEqual(['prepare', 'clear', 'rebuild worker']);
  });

  it('marker 作成後の endpoint エラーでは対象未変更でも marker を自動解除しない', async () => {
    const { root, managementPath, options } = await fixture();
    await expect(runRebuildTransaction({
      ...options, prepare: async () => {},
      clear: async () => { throw new Error('endpoint preparation failed'); }, rebuild: vi.fn(),
    })).rejects.toThrow('endpoint preparation failed');
    await expect(access(path.join(root, '.search-docs', 'index', 'old'))).resolves.toBeUndefined();
    await expect(access(path.join(managementPath, 'incomplete'))).resolves.toBeUndefined();
  });

  it('準備が target 変更前に失敗すれば clear せず marker を作らない', async () => {
    const { managementPath, options } = await fixture();
    const clear = vi.fn();
    await expect(runRebuildTransaction({
      ...options, prepare: async () => { throw new Error('endpoint preparation failed'); }, clear, rebuild: vi.fn(),
    })).rejects.toThrow('endpoint preparation failed');
    expect(clear).not.toHaveBeenCalled();
    await expect(access(path.join(managementPath, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

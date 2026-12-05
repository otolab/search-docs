import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { MaintenanceLock } from '../maintenance-lock.js';
import { isWriteAdmissionOpen } from '../write-admission.js';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'maintenance-lock-'));
  roots.push(root);
  return { directory: path.join(root, 'control'), lock: new MaintenanceLock(path.join(root, 'control')) };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('MaintenanceLock', () => {
  it('同時の排他取得は一つだけ成功する', async () => {
    const { directory } = await fixture();
    const results = await Promise.allSettled([new MaintenanceLock(directory).acquireExclusive(), new MaintenanceLock(directory).acquireExclusive()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find(result => result.status === 'fulfilled');
    if (winner?.status === 'fulfilled') await winner.value.release();
  });

  it('bootstrap は旧登録を無視し、並列 bootstrap は完了後に再取得する', async () => {
    const { lock } = await fixture();
    const first = await lock.tryAcquireBootstrapExclusive();
    expect(first).not.toBeNull();
    await expect(lock.tryAcquireBootstrapExclusive()).resolves.toBeNull();
    const waiting = lock.acquireBootstrapExclusive(1000);
    await new Promise(resolve => setTimeout(resolve, 40));
    await first!.markIncomplete();
    await first!.complete();
    await first!.release();
    const second = await waiting;
    await second.markIncomplete();
    await second.complete();
    await second.release();
  });

  it('bootstrap の待機は有限で、排他消失後も未完了を拒否する', async () => {
    const { lock } = await fixture();
    const lease = await lock.acquireExclusive();
    await lease.markIncomplete();
    await expect(lock.waitForExclusive(50)).rejects.toThrow(/完了しません/);
    await lease.release();
    await expect(lock.waitForExclusive(50)).rejects.toThrow(/未完了/);
  });

  it('失敗後のマーカーは通常利用を拒否し、再試行成功後に解除できる', async () => {
    const { lock } = await fixture();
    const first = await lock.acquireExclusive();
    await first.markIncomplete();
    await first.release();
    await expect(isWriteAdmissionOpen(lock.managementPath)).resolves.toBe(false);
    const retry = await lock.acquireExclusive();
    await retry.markIncomplete();
    await retry.complete();
    await retry.release();
    await expect(isWriteAdmissionOpen(lock.managementPath)).resolves.toBe(true);
  });

  it('ゲートが残った場合は自動解除せず拒否する', async () => {
    const { directory, lock } = await fixture();
    await mkdir(path.join(directory, 'gate'), { recursive: true });
    await expect(lock.acquireExclusive()).rejects.toThrow(/残存ロック/);
  });

  it('残った利用登録を自動解除せず、排他の busy 判定に使わない', async () => {
    const { directory, lock } = await fixture();
    await mkdir(path.join(directory, 'users', 'legacy'), { recursive: true });
    await writeFile(path.join(directory, 'users', 'legacy', 'identity'), 'legacy');
    const exclusive = await lock.acquireExclusive();
    await exclusive.release();
    expect(await readdir(path.join(directory, 'users'))).toHaveLength(1);
  });
});

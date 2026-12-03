import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { MaintenanceLock } from '../maintenance-lock.js';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'maintenance-lock-'));
  roots.push(root);
  return { directory: path.join(root, 'control'), lock: new MaintenanceLock(path.join(root, 'control')) };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('MaintenanceLock', () => {
  it('通常利用が同時に開始しても共有登録できる', async () => {
    const { directory } = await fixture();
    const releases = await Promise.all(Array.from({ length: 8 }, () => new MaintenanceLock(directory).acquireShared()));
    const lock = new MaintenanceLock(directory);
    await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    await Promise.all(releases.map(release => release()));
    const exclusive = await lock.acquireExclusive();
    await exclusive.release();
  });

  it('共有登録の取得中に別登録が解放されても identity を誤判定しない', async () => {
    const { directory } = await fixture();
    const lock = new MaintenanceLock(directory, 'same-project');
    for (let attempt = 0; attempt < 20; attempt++) {
      const release = await lock.acquireShared();
      const [, nextRelease] = await Promise.all([release(), lock.acquireShared()]);
      await nextRelease();
    }
    const exclusive = await lock.acquireExclusive();
    await exclusive.release();
  });

  it('共有利用中は排他取得できず、解放後は取得できる', async () => {
    const { lock } = await fixture();
    const release1 = await lock.acquireShared();
    const release2 = await lock.acquireShared();
    await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    await release1();
    await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
    await release2();
    const exclusive = await lock.acquireExclusive();
    await expect(lock.acquireShared()).rejects.toThrow(/保守操作/);
    await exclusive.release();
  });

  it('同時の排他取得は一つだけ成功する', async () => {
    const { directory } = await fixture();
    const results = await Promise.allSettled([new MaintenanceLock(directory).acquireExclusive(), new MaintenanceLock(directory).acquireExclusive()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find(result => result.status === 'fulfilled');
    if (winner?.status === 'fulfilled') await winner.value.release();
  });

  it('bootstrap は利用中なら busy、並列 bootstrap は完了後に再取得する', async () => {
    const { lock } = await fixture();
    const user = await lock.acquireShared();
    await expect(lock.tryAcquireBootstrapExclusive()).rejects.toThrow(/使用中/);
    const waitingForUser = lock.waitForUsersToExit(1000);
    await new Promise(resolve => setTimeout(resolve, 40));
    await user();
    await waitingForUser;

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

  it('exclusive が存在確認後に解放されても待機側は再確認できる', async () => {
    const { directory, lock } = await fixture();
    const exclusivePath = path.join(directory, 'exclusive');
    await lock.acquireExclusive();
    const internal = lock as unknown as { exists(target: string): Promise<boolean> };
    const exists = internal.exists.bind(lock);
    let removed = false;
    internal.exists = async target => {
      const result = await exists(target);
      if (target === exclusivePath && result && !removed) {
        removed = true;
        await rmdir(exclusivePath);
      }
      return result;
    };
    await expect(lock.waitForExclusive(100)).resolves.toBeUndefined();
    expect(removed).toBe(true);
  });

  it('exclusive 消失後も incomplete を再確認する', async () => {
    const { directory, lock } = await fixture();
    const exclusivePath = path.join(directory, 'exclusive');
    await lock.acquireExclusive();
    const internal = lock as unknown as { exists(target: string): Promise<boolean> };
    const exists = internal.exists.bind(lock);
    let removed = false;
    internal.exists = async target => {
      const result = await exists(target);
      if (target === exclusivePath && result && !removed) {
        removed = true;
        await mkdir(path.join(directory, 'incomplete'));
        await rmdir(exclusivePath);
      }
      return result;
    };
    await expect(lock.waitForExclusive(100)).rejects.toThrow(/未完了/);
  });

  it.each(['file', 'symlink'])('不正な exclusive (%s) は ENOENT 競合と扱わず拒否する', async kind => {
    const { directory, lock } = await fixture();
    await mkdir(directory, { recursive: true });
    const target = path.join(directory, 'exclusive');
    if (kind === 'file') await writeFile(target, 'invalid');
    else await symlink(directory, target);
    await expect(lock.waitForExclusive(100)).rejects.toThrow(/不正/);
  });

  it('失敗後のマーカーは通常利用を拒否し、再試行成功後に解除できる', async () => {
    const { lock } = await fixture();
    const first = await lock.acquireExclusive();
    await first.markIncomplete();
    await first.release();
    await expect(lock.acquireShared()).rejects.toThrow(/未完了/);
    const retry = await lock.acquireExclusive();
    await retry.markIncomplete();
    await retry.complete();
    await retry.release();
    const release = await lock.acquireShared();
    await release();
  });

  it('ゲートが残った場合は自動解除せず拒否する', async () => {
    const { directory, lock } = await fixture();
    await mkdir(path.join(directory, 'gate'), { recursive: true });
    await expect(lock.acquireExclusive()).rejects.toThrow(/残存ロック/);
    await expect(lock.acquireShared()).rejects.toThrow(/残存ロック/);
  });

  it('旧版が残した admission ディレクトリは通常利用を妨げない', async () => {
    const { directory, lock } = await fixture();
    await mkdir(directory, { recursive: true });
    await mkdir(path.join(directory, 'admission'));
    const release = await lock.acquireShared();
    await release();
    await expect(readdir(directory)).resolves.toContain('admission');
  });

  it('残った利用登録を自動解除しない', async () => {
    const { lock } = await fixture();
    await lock.acquireShared();
    await expect(lock.acquireExclusive()).rejects.toThrow(/使用中/);
  });
});

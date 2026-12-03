import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rmdir, lstat, open, realpath, readFile, writeFile, unlink, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { FilesConfig } from '@search-docs/types';
import { activateUnstableOwner, deactivateUnstableOwner } from './write-admission.js';

const BOOTSTRAP_WAIT_MS = 30_000;

export class StorageInUseError extends Error {
  constructor() {
    super('データを使用中のプロセスがあります。停止後に再試行してください');
    this.name = 'StorageInUseError';
  }
}

/** 同一の管理領域を参照するプロセスを調停する。残存ロックは自動削除しない。 */
export class MaintenanceLock {
  private readonly gate: string;
  private readonly users: string;
  private readonly exclusive: string;
  private readonly incomplete: string;

  constructor(private readonly directory: string, private readonly identity?: string) {
    this.gate = path.join(directory, 'gate');
    this.users = path.join(directory, 'users');
    this.exclusive = path.join(directory, 'exclusive');
    this.incomplete = path.join(directory, 'incomplete');
  }

  get managementPath(): string {
    return this.directory;
  }

  private async initialize(): Promise<void> {
    await ensureDirectory(this.directory);
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('管理領域がディレクトリではないか、シンボリックリンクです');
    await ensureDirectory(this.users);
    const usersStat = await lstat(this.users);
    if (!usersStat.isDirectory() || usersStat.isSymbolicLink()) throw new Error('利用登録領域が不正です');
  }

  private async exists(target: string): Promise<boolean> {
    try {
      await lstat(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async withGate<T>(action: () => Promise<T>, deadline = Date.now() + 1000): Promise<T> {
    await this.initialize();
    while (true) {
      if (Date.now() >= deadline) throw new Error('管理領域は使用中です。残存ロックの可能性もあります');
      try {
        await mkdir(this.gate, { mode: 0o700 });
        // gate の作成を永続化してから管理状態を確認・変更する。
        await syncDirectory(this.directory);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        try {
          await assertDirectory(this.gate, '管理 lock');
        } catch (gateError) {
          // 先行 holder が EEXIST の直後に gate を解放すると、
          // lstat までの間に gate が消えることがある。その場合は取り直す。
          if ((gateError as NodeJS.ErrnoException).code !== 'ENOENT') throw gateError;
          continue;
        }
        if (Date.now() >= deadline) throw new Error('管理領域は使用中です。残存ロックの可能性もあります');
        await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(1, deadline - Date.now()))));
      }
    }
    try {
      return await action();
    } finally {
      await removeDurably(this.gate, this.directory, '管理 lock');
    }
  }

  async acquireShared(): Promise<() => Promise<void>> {
    return await this.acquireSharedUntil();
  }

  private async acquireSharedUntil(deadline?: number): Promise<() => Promise<void>> {
    const registration = path.join(this.users, randomUUID());
    const identityPath = path.join(registration, 'identity');
    await this.withGate(async () => {
      if (await this.exists(this.exclusive)) throw new Error('保守操作が実行中です');
      if (await this.exists(this.incomplete)) throw new Error('前回の保守操作が未完了です。復旧が必要です');
      if (this.identity) {
        for (const user of await readdir(this.users)) {
          let existing: string;
          try { existing = await readFile(path.join(this.users, user, 'identity'), 'utf8'); }
          catch { throw new Error('他の利用者の設定を確認できません。全プロセスを停止して確認してください'); }
          if (existing !== this.identity) throw new Error('同じ保存先に異なるプロジェクト設定の利用者がいます');
        }
      }
      await mkdir(registration, { mode: 0o700 });
      await syncDirectory(this.users);
      if (this.identity) {
        try {
          await writeFile(identityPath, this.identity, { flag: 'wx', mode: 0o600 });
          await syncFile(identityPath);
          await syncDirectory(registration);
        } catch (error) {
          await unlink(identityPath).catch(() => {});
          await removeDurably(registration, this.users, '利用登録').catch(() => {});
          throw error;
        }
      }
    }, deadline);
    let released = false;
    let releasePromise: Promise<void> | undefined;
    return async () => {
      if (released) return;
      if (!releasePromise) {
        releasePromise = this.withGate(async () => {
          if (released) return;
          if (this.identity) await unlink(identityPath);
          if (this.identity) await syncDirectory(registration);
          await removeDurably(registration, this.users, '利用登録');
          released = true;
        }).catch(error => {
          releasePromise = undefined;
          throw error;
        });
      }
      await releasePromise;
    };
  }

  /** exclusive が解放されるまで有限時間待ってから shared 登録する。 */
  async acquireSharedAfterExclusiveWait(timeoutMs = BOOTSTRAP_WAIT_MS): Promise<() => Promise<void>> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (Date.now() >= deadline) throw new Error('保守または初期化の完了を待てません。残存 lock の可能性があります');
      await this.waitForExclusive(Math.max(1, deadline - Date.now()));
      try {
        return await this.acquireSharedUntil(deadline);
      } catch (error) {
        if (!String(error).includes('保守操作が実行中')) throw error;
        if (Date.now() >= deadline) {
          throw new Error('保守または初期化の完了を待てません。残存 lock の可能性があります');
        }
      }
    }
  }

  /**
   * 起動初期化用の排他を取得する。既存利用者がいる場合は busy とし、
   * 別の初期化が進行中の場合だけ有限時間待って再試行する。
   */
  async acquireBootstrapExclusive(timeoutMs = BOOTSTRAP_WAIT_MS): Promise<ExclusiveMaintenance> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const lease = await this.tryAcquireBootstrapExclusive(deadline);
      if (lease) return lease;
      if (Date.now() >= deadline) {
        throw new Error('DB 初期化の排他を取得できません。残存 lock の可能性があります');
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  /** 一時利用の登録が解放されるのを有限時間待つ。登録は自動削除しない。 */
  async waitForUsersToExit(timeoutMs = BOOTSTRAP_WAIT_MS): Promise<void> {
    await this.initialize();
    const deadline = Date.now() + timeoutMs;
    while ((await readdir(this.users)).length > 0) {
      if (Date.now() >= deadline) {
        throw new Error('DB を使用中のプロセスが停止しません。残存 lock の可能性があります');
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  /** 既存 bootstrap を横取りせず、排他が空いていれば取得する。 */
  async tryAcquireBootstrapExclusive(deadline = Date.now() + BOOTSTRAP_WAIT_MS): Promise<ExclusiveMaintenance | null> {
    return await this.withGate(async () => {
      if (await this.exists(this.exclusive)) return null;
      if (await this.exists(this.incomplete)) {
        throw new Error('前回の初期化または保守が未完了です。DB cache の明示復旧が必要です');
      }
      if ((await readdir(this.users)).length > 0) throw new StorageInUseError();
      await mkdir(this.exclusive, { mode: 0o700 });
      await syncDirectory(this.directory);
      return new ExclusiveMaintenance(this.directory, this.exclusive, this.incomplete);
    }, deadline);
  }

  /** exclusive が解放されるまで有限時間待つ。marker は自動回収しない。 */
  async waitForExclusive(timeoutMs = BOOTSTRAP_WAIT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (await this.exists(this.exclusive)) {
      try {
        await assertDirectory(this.exclusive, '保守 lock');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // 存在確認直後に解放された場合だけ再確認する。新しい lock は待機を続ける。
        if (!await this.exists(this.exclusive)) break;
      }
      if (Date.now() >= deadline) {
        throw new Error('保守または初期化が完了しません。残存 lock の可能性があります');
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (await this.exists(this.incomplete)) {
      throw new Error('前回の初期化または保守が未完了です。DB cache の明示復旧が必要です');
    }
  }

  /** 未完了マーカーが残っていても、他の利用者がいなければ再試行できる。 */
  async acquireExclusive(options: { requireComplete?: boolean } = {}): Promise<ExclusiveMaintenance> {
    await this.withGate(async () => {
      if (await this.exists(this.exclusive)) throw new Error('保守操作が実行中です');
      if ((await readdir(this.users)).length > 0) throw new Error('データを使用中のプロセスがあります');
      if (options.requireComplete && await this.exists(this.incomplete)) throw new Error('前回の保守操作が未完了です。復旧が必要です');
      await mkdir(this.exclusive, { mode: 0o700 });
      await syncDirectory(this.directory);
    });
    return new ExclusiveMaintenance(this.directory, this.exclusive, this.incomplete);
  }
}

/** strict 起動では保守操作と同じ標準配置・管理領域を使用する。 */
export async function strictMaintenanceLock(options: {
  projectRoot: string;
  indexPath: string;
  documentsPath: string;
  files: FilesConfig;
}): Promise<MaintenanceLock> {
  const guidance = '全 search-docs プロセスを停止し、設定と保存先を確認してバックアップしてください。データを削除せず管理者に相談してください。';
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error(`この環境では保存先の調停を確認できません。${guidance}`);
  const root = await realpath(options.projectRoot);
  const index = path.resolve(root, options.indexPath);
  const documents = path.resolve(root, options.documentsPath);
  if (path.basename(index) !== 'index' || path.basename(documents) !== 'documents' || path.dirname(index) !== path.dirname(documents)) {
    throw new Error(`保存先が標準の兄弟配置ではありません。${guidance}`);
  }
  const parent = path.dirname(index);
  let parentDevice: number | undefined;
  // 未作成の標準ディレクトリは管理登録が作成する。存在する親の実体を検査する。
  try {
    const parentStat = await lstat(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error(`保存先の親が通常のディレクトリではありません。${guidance}`);
    parentDevice = parentStat.dev;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const candidate of [index, documents, path.join(parent, '.search-docs-maintenance')]) {
    try {
      const stat = await lstat(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`保存先が通常のディレクトリではありません: ${candidate}。${guidance}`);
      if (parentDevice !== undefined && stat.dev !== parentDevice) throw new Error(`保存先が親と異なる filesystem です: ${candidate}。${guidance}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  let canonicalParent: string;
  try { canonicalParent = await realpath(parent); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // 未作成の親の直上は存在し、symlink の別名を解決できる場合だけ許可する。
    canonicalParent = path.join(await realpath(path.dirname(parent)), path.basename(parent));
  }
  const files = {
    sources: options.files.sources,
    exclude: options.files.exclude,
    respectGitignore: options.files.respectGitignore ?? options.files.ignoreGitignore ?? true,
    maxFileSize: options.files.maxFileSize,
  };
  const identity = JSON.stringify({ root, index: path.join(canonicalParent, 'index'), documents: path.join(canonicalParent, 'documents'), files });
  return new MaintenanceLock(path.join(canonicalParent, '.search-docs-maintenance'), identity);
}

export class ExclusiveMaintenance {
  private released = false;
  private completionUncertain = false;
  private markerCreated = false;

  constructor(
    private readonly directory: string,
    private readonly exclusive: string,
    private readonly incomplete: string,
  ) {}

  get managementPath(): string {
    return this.directory;
  }

  /** 排他 lease を保持している間だけ、保守用 read-only 接続に渡せる。 */
  async assertActiveFor(managementPath: string): Promise<void> {
    if (this.released) throw new Error('保守 lock は解放済みです');
    if (path.resolve(managementPath) !== path.resolve(this.directory)) {
      throw new Error('保守 lease と管理 lock の保存先が一致しません');
    }
    await assertDirectory(this.exclusive, '保守 lock');
  }

  async markIncomplete(): Promise<void> {
    if (this.released) throw new Error('保守ロックは解放済みです');
    try {
      await mkdir(this.incomplete, { mode: 0o700 });
      this.markerCreated = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = await lstat(this.incomplete);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('未完了マーカーが不正です');
      this.markerCreated = true;
    }
    // 空ディレクトリを marker とするため、本体と親の両方を同期する。
    await syncDirectory(this.incomplete);
    await syncDirectory(this.directory);
    activateUnstableOwner(this.directory);
  }

  async complete(): Promise<void> {
    if (this.released) throw new Error('保守ロックは解放済みです');
    if (!this.markerCreated) throw new Error('未完了マーカーを作成していません');
    await rmdir(this.incomplete);
    try {
      await syncDirectory(this.directory);
      this.markerCreated = false;
      deactivateUnstableOwner(this.directory);
    } catch (error) {
      // 削除の永続性が不明なら marker を戻し、排他を残して通常利用を遮断する。
      deactivateUnstableOwner(this.directory);
      let restoreError: unknown;
      try {
        await mkdir(this.incomplete, { mode: 0o700 });
        await syncDirectory(this.directory);
      } catch (restoreFailure) {
        restoreError = restoreFailure;
      }
      this.completionUncertain = true;
      if (restoreError) throw new AggregateError([error, restoreError], '未完了マーカーを同期・復元できません');
      throw error;
    }
  }

  async release(): Promise<void> {
    if (this.released) return;
    if (this.completionUncertain) {
      deactivateUnstableOwner(this.directory);
      throw new Error('完了状態を同期できないため保守ロックを保持します');
    }
    deactivateUnstableOwner(this.directory);
    await removeDurably(this.exclusive, this.directory, '保守 lock');
    this.released = true;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function syncFile(file: string): Promise<void> {
  const handle = await open(file, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function ensureDirectory(directory: string): Promise<void> {
  try {
    const existing = await stat(directory);
    if (!existing.isDirectory()) throw new Error(`管理領域が通常のディレクトリではありません: ${directory}`);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const parent = path.dirname(directory);
  if (parent === directory) throw new Error(`管理領域を作成できません: ${directory}`);
  await ensureDirectory(parent);
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const created = await lstat(directory);
  if (!created.isDirectory() || created.isSymbolicLink()) {
    throw new Error(`管理領域が通常のディレクトリではありません: ${directory}`);
  }
  await syncDirectory(parent);
}

async function assertDirectory(target: string, label: string): Promise<void> {
  const current = await lstat(target);
  if (!current.isDirectory() || current.isSymbolicLink()) throw new Error(`${label} が不正です`);
}

async function removeDurably(target: string, parent: string, label: string): Promise<void> {
  await rmdir(target);
  try {
    await syncDirectory(parent);
  } catch (error) {
    let restoreError: unknown;
    try {
      await mkdir(target, { mode: 0o700 });
      await syncDirectory(parent);
    } catch (restoreFailure) {
      restoreError = restoreFailure;
    }
    if (restoreError) {
      throw new AggregateError([error, restoreError], `${label} の削除状態を確認できず、lock を復元できません`);
    }
    throw error;
  }
}

/** 標準配置に限り共有登録する。非標準配置と Windows は調停対象外。 */
export async function acquireStandardStorageRegistration(options: {
  projectRoot: string;
  indexPath: string;
  documentsPath: string;
}): Promise<(() => Promise<void>) | null> {
  if (process.platform === 'win32') return null;
  const index = path.resolve(options.projectRoot, options.indexPath);
  const documents = path.resolve(options.projectRoot, options.documentsPath);
  if (path.basename(index) !== 'index' || path.basename(documents) !== 'documents' || path.dirname(index) !== path.dirname(documents)) return null;
  return new MaintenanceLock(path.join(path.dirname(index), '.search-docs-maintenance')).acquireShared();
}

import { execFile, spawn, ChildProcess } from 'child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'events';
import type { Section, SearchOptions, SearchResult } from '@search-docs/types';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { stopProcessTree } from './process-tree.js';
import { MaintenanceLock, StorageInUseError, type ExclusiveMaintenance } from './maintenance-lock.js';
import { assertWriteAdmitted, deactivateUnstableOwner, isUnstableOwner, isWriteAdmissionOpen } from './write-admission.js';

/** DB 子プロセスの停止を確認できず、保護登録または保守の排他を維持する必要がある。 */
export class UnconfirmedProcessStopError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`DB 子プロセスの停止を確認できません: ${detail}`, { cause });
    this.name = 'UnconfirmedProcessStopError';
  }
}

/** readOnly child の停止未確認は書込み保護の保持理由にならない。 */
export class ReadOnlyProcessStopError extends UnconfirmedProcessStopError {
  constructor(cause: unknown) {
    super(cause);
    this.name = 'ReadOnlyProcessStopError';
  }
}

/** 複合エラー内の実際の停止未確認を検出する。登録 cleanup の失敗とは区別する。 */
export function hasUnconfirmedProcessStop(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    if (current instanceof UnconfirmedProcessStopError) return true;
    seen.add(current);
    if (current instanceof AggregateError) pending.push(...current.errors as unknown[]);
    pending.push(current.cause);
  }
  return false;
}

/** cleanup の失敗が readOnly child の停止未確認だけであることを確認する。 */
export function isOnlyReadOnlyProcessStop(error: unknown, seen = new Set<unknown>()): boolean {
  if (!(error instanceof Error) || seen.has(error)) return false;
  seen.add(error);
  if (error instanceof ReadOnlyProcessStopError) return !hasUnconfirmedWritableProcessStop(error.cause);
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(item => isOnlyReadOnlyProcessStop(item, new Set(seen)));
  }
  return error.cause !== undefined && isOnlyReadOnlyProcessStop(error.cause, seen);
}

/** readOnly child の失敗を除き、複合エラー内の writable 停止未確認を検出する。 */
export function hasUnconfirmedWritableProcessStop(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof ReadOnlyProcessStopError) { pending.push(current.cause); continue; }
    if (current instanceof UnconfirmedProcessStopError) return true;
    if (current instanceof AggregateError) pending.push(...current.errors as unknown[]);
    pending.push(current.cause);
  }
  return false;
}

/**
 * パッケージルートディレクトリを取得
 * 現在のファイル（src/typescript/index.ts または dist/index.js）から相対パスで計算
 */
function getPackageRoot(): string {
  const currentFile = fileURLToPath(import.meta.url);

  // src/typescript/index.ts -> src/typescript/ -> src/ -> packages/db-engine/
  // または
  // dist/index.js -> dist/ -> packages/db-engine/
  const currentDir = path.dirname(currentFile);

  // src/typescript/の場合は2階層上、dist/の場合は1階層上
  if (currentDir.endsWith('src/typescript')) {
    return path.dirname(path.dirname(currentDir));
  } else {
    // dist/の場合
    return path.dirname(currentDir);
  }
}

/** 停止未確認の readOnly child が親のイベントループを保持しないよう pipe を閉じる。 */
function detachReadOnlyChild(child: ChildProcess): void {
  child.unref();
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

export interface DBEngineOptions {
  /**
   * Embedding ServerのURL
   * @default 'http://localhost:24281'
   */
  embeddingUrl?: string;
  embeddingDimension?: number;
  embeddingOptions?: Record<string, unknown>;
  embeddingProvider?: string;
  embeddingModel?: string;
  embeddingApiKey?: string;

  /**
   * データベースパス
   * @default './.search-docs/index'
   */
  dbPath?: string;

  /**
   * バッチ処理の最大トークン数。GPUメモリピークを制御
   * @default 4000
   */
  maxBatchTokens?: number;

  /**
   * Pythonワーカーの最大メモリ使用量（MB）
   * 超過時に自動再起動
   */
  pythonMaxMemoryMB?: number;

  /**
   * メモリ監視の間隔（ミリ秒）
   * @default 30000
   */
  memoryCheckIntervalMs?: number;

  /**
   * 読み取り専用モード
   * テーブル作成・インデックス更新をスキップし、検索のみ行う
   */
  readOnly?: boolean;

  /** strict 起動では identity を含む管理 lock を呼び出し元から渡す。 */
  maintenanceLock?: MaintenanceLock;

  /** transaction-based maintenance から管理 lock の配置を渡す。 */
  maintenancePath?: string;

  /** 保守処理の管理パス（readOnly 接続では lock を取得しない）。 */
  maintenanceLease?: ExclusiveMaintenance;

  /** 排他 lease を保持する保守処理からのみ指定する。 */
  writeAdmissionOwner?: boolean;
}

function cleanupFailure(error: unknown, cleanupError: unknown, message: string): Error {
  const original = error instanceof Error ? error.message : String(error);
  const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
  const combined = new AggregateError([error, cleanupError], `${message}: 元エラー: ${original}。cleanup: ${cleanup}`);
  return hasUnconfirmedWritableProcessStop(combined) ? new UnconfirmedProcessStopError(combined) : combined;
}

async function withExclusiveRelease<T>(lease: ExclusiveMaintenance, operation: () => Promise<T>, retainExclusive: () => boolean = () => false): Promise<T> {
  let failed = false;
  let failure: unknown;
  let result!: T;
  try {
    result = await operation();
  } catch (error) {
    failed = true;
    failure = error;
  }
  if (retainExclusive()) {
    // 永続 lock は残し、この process の owner 権限だけを放棄する。
    deactivateUnstableOwner(lease.managementPath);
    if (failed) throw failure;
    throw new Error('cleanup を確認できないため保守 lock を保持します');
  }
  try {
    await lease.release();
  } catch (releaseError) {
    if (failed) throw cleanupFailure(failure, releaseError, 'DB 操作と保守 lock の解放に失敗しました');
    throw releaseError;
  }
  if (failed) throw failure;
  return result;
}

interface EmbeddingModelResult { success: boolean; model_name: string; dimension: number }
interface EmbeddingIdentity { provider: string; model: string; digest: string; dimension: number }
interface InitializationPreflight extends EmbeddingModelResult {
  coreReady: boolean;
  requiresInitialization: boolean;
}

const WRITE_METHODS = new Set([
  'initModel',
  'addSections',
  'deleteSectionsByPath',
  'deleteSectionsByPathExceptHash',
  'markDirty',
  'createIndexRequest',
  'updateIndexRequest',
  'updateManyIndexRequests',
  'skipCapturedIndexRequests',
  'claimWriter',
  'updateHeartbeat',
  'releaseWriter',
  'recreateRepairTable',
]);

const INITIALIZATION_METHODS = new Set([
  'initModel',
  'preflightModel',
  'verifyInitialization',
]);
const READ_METHODS = new Set([
  'search',
  'getSectionsByPath',
  'getSectionById',
  'findSectionsByPathAndHash',
  'getDirtySections',
  'getStats',
  'findIndexRequests',
  'countIndexRequests',
  'getIndexedPaths',
  'getPathsWithStatus',
  'getWriterHeartbeat',
  'repairTables',
  'probeRepairTable',
  'checkRepairDimension',
  'preflightModel',
  'verifyInitialization',
]);

export interface DBEngineStatus {
  status: 'ok' | 'error';
  model_name?: string;
  dimension?: number;
}

// SearchParams is deprecated. Use SearchOptions from @search-docs/types
export interface SearchParams extends SearchOptions {
  query: string;
}

// DBEngine returns SearchResponse without 'took' field (added by Server layer)
export interface DBEngineSearchResponse {
  results: SearchResult[];
  total: number;
}

export interface StatsResponse {
  totalSections: number;
  dirtyCount: number;
  totalDocuments: number;
}

export interface RepairTableResult {
  status: 'ok' | 'missing' | 'corrupted';
  action?: 'created' | 'dropped_and_recreated' | 'drop_failed';
  error?: string;
  dropError?: string;
}

export interface RepairTablesResponse {
  tables: Record<string, RepairTableResult>;
  repairedCount: number;
  createdCount?: number;
  initTablesError?: string;
}

// Python形式のセクション（snake_case）
interface PythonSection {
  id: string;
  document_path: string;
  heading: string;
  depth: number;
  content: string;
  token_count: number;
  vector?: number[];
  parent_id: string | null;
  order: number;
  is_dirty: boolean;
  document_hash: string;
  created_at: string;
  updated_at: string;
  summary?: string;
  document_summary?: string;
  start_line: number;
  end_line: number;
  section_number: number[];
}

// Python形式の検索結果
interface PythonSearchResult {
  id: string;
  document_path: string;
  document_hash: string;
  heading: string;
  depth: number;
  content: string;
  score: number;
  is_dirty: boolean;
  token_count: number;
  start_line: number;
  end_line: number;
  section_number: number[];
}

// IndexRequest関連の型定義
export interface IndexRequest {
  id: string;
  documentPath: string;
  documentHash: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';
  createdAt: string;  // ISO 8601
  startedAt?: string;  // ISO 8601
  completedAt?: string;  // ISO 8601
  error?: string;
}

export interface IndexRequestFilter {
  documentPath?: string;
  documentHash?: string;
  status?: IndexRequest['status'] | IndexRequest['status'][];
  createdAt?: {
    $lt?: string;  // ISO 8601
    $gt?: string;  // ISO 8601
  };
  order?: 'created_at ASC' | 'created_at DESC';
}

export interface CreateIndexRequestParams {
  documentPath: string;
  documentHash: string;
}

export interface UpdateIndexRequestParams {
  id: string;
  updates: Partial<Omit<IndexRequest, 'id' | 'documentPath' | 'documentHash'>>;
}

export interface UpdateManyIndexRequestsParams {
  filter: Omit<IndexRequestFilter, 'order'>;
  updates: Partial<Omit<IndexRequest, 'id' | 'documentPath' | 'documentHash'>>;
}

interface PerformanceLog {
  type: 'performance';
  timestamp: number;
  elapsed: number;
  threads: number;
  rss_mb: number;
  vms_mb: number;
  method_calls: {
    add_sections: number;
    search: number;
    get_stats: number;
    find_index_requests: number;
    create_index_request: number;
    update_index_request: number;
  };
  requests: {
    completed: number;
    processing: number;
    pending: number;
  };
}

export class DBEngine extends EventEmitter {
  private worker: ChildProcess | null = null;
  private workerGroups = new Set<ChildProcess>();
  private diagnosticGroups = new Set<ChildProcess>();
  private disconnectPromise: Promise<void> | null = null;
  private stopGeneration = 0;
  private diagnosticRunning = false;
  private requestId = 0;
  private pendingRequests = new Map<number, PendingRequest>();
  private isReady = false;
  private buffer = ''; // 受信データのバッファ
  private options: Pick<Required<DBEngineOptions>, 'embeddingUrl' | 'dbPath' | 'maxBatchTokens'> & Pick<DBEngineOptions, 'readOnly' | 'embeddingDimension' | 'embeddingProvider' | 'embeddingModel' | 'embeddingApiKey' | 'embeddingOptions' | 'maintenanceLock' | 'maintenancePath' | 'maintenanceLease' | 'writeAdmissionOwner'>;
  private storageRegistrationRelease: (() => Promise<void>) | null = null;
  private retainStorageRegistration = false;
  private initializedModel: EmbeddingModelResult | null = null;
  private preparedSnapshot: EmbeddingIdentity | undefined;
  private connectionOperation: Promise<void> | null = null;
  private initializationOperation: Promise<EmbeddingModelResult> | null = null;
  private unstableLeaseActive = false;
  private performanceCsvPath: string | null = null;
  private performanceCsvStream: fs.WriteStream | null = null;
  private memoryCheckInterval: NodeJS.Timeout | null = null;
  private pythonMaxMemoryMB: number | null = null;
  private memoryCheckIntervalMs: number = 30000;
  private lastReportedRssMB: number | null = null;

  // 接続状態管理
  private connectionState: 'disconnected' | 'connecting' | 'initializing_model' | 'ready' | 'error' = 'disconnected';
  private connectionError: Error | null = null;

  // openPromiseパターン: 接続完了を外部から待機可能にする
  private connectedPromise: Promise<void>;
  private resolveConnected!: () => void;
  private rejectConnected!: (error: Error) => void;
  private connectedSettled = false;

  /**
   * 接続状態を取得
   */
  getConnectionState(): { state: 'disconnected' | 'connecting' | 'initializing_model' | 'ready' | 'error'; error: Error | null } {
    return {
      state: this.connectionState,
      error: this.connectionError,
    };
  }

  constructor(options: DBEngineOptions = {}) {
    super();
    if (options.embeddingProvider === 'openai-compatible' && options.embeddingUrl) {
      let url: URL;
      try { url = new URL(options.embeddingUrl); } catch { throw new Error('Embedding URL must be a valid HTTP URL'); }
      if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) {
        throw new Error('Embedding URL must be HTTP without credentials, query or fragment');
      }
    }
    this.options = {
      embeddingUrl: options.embeddingUrl || process.env.EMBEDDING_URL || 'http://localhost:24281',
      embeddingDimension: options.embeddingDimension,
      embeddingOptions: options.embeddingOptions,
      embeddingProvider: options.embeddingProvider,
      embeddingModel: options.embeddingModel,
      embeddingApiKey: options.embeddingApiKey,
      dbPath: options.dbPath || './.search-docs/index',
      maxBatchTokens: options.maxBatchTokens ?? 4000,
      readOnly: options.readOnly,
      maintenanceLock: options.maintenanceLock,
      maintenancePath: options.maintenancePath,
      maintenanceLease: options.maintenanceLease,
      writeAdmissionOwner: options.writeAdmissionOwner,
    };
    this.pythonMaxMemoryMB = options.pythonMaxMemoryMB ?? null;
    this.memoryCheckIntervalMs = options.memoryCheckIntervalMs ?? 30000;

    // 接続完了を待機できるPromiseを作成
    this.connectedPromise = this.createConnectionPromise();
  }

  /**
   * データベースに接続
   */
  async connect(options?: { skipInitModel?: boolean }): Promise<void> {
    if (this.disconnectPromise) throw new Error('DBEngine の停止中は接続を開始できません');
    if (this.connectionOperation) return this.connectionOperation;
    if (this.initializationOperation) await this.initializationOperation;
    if (this.connectionOperation) return this.connectionOperation;
    const operation = this.connectWithLock(options);
    this.connectionOperation = operation;
    try {
      await operation;
    } finally {
      if (this.connectionOperation === operation) this.connectionOperation = null;
    }
  }

  private async connectWithLock(options?: { skipInitModel?: boolean }): Promise<void> {
    if (options?.skipInitModel && !this.options.readOnly && !this.options.writeAdmissionOwner) {
      if (this.worker && this.connectionState === 'ready') return;
      if (this.worker) return this.connectedPromise;
      this.resetConnectionPromiseIfNeeded();
      this.storageRegistrationRelease = await this.getMaintenanceLock().acquireSharedAfterExclusiveWait();
      try {
        await this.connectInternal({ skipInitModel: true });
      } catch (error) {
        if (hasUnconfirmedWritableProcessStop(error)) this.retainStorageRegistrationOnDisconnect();
        try { await this.disconnect(); }
        catch (stopError) { throw cleanupFailure(error, stopError, 'DB 接続と worker / 登録の cleanup に失敗しました'); }
        throw error;
      }
      return;
    }

    if (options?.skipInitModel && this.options.readOnly) {
      if (this.worker && this.connectionState === 'ready') return;
      if (this.worker) return this.connectedPromise;
      this.resetConnectionPromiseIfNeeded();
      try {
        await this.assertReadableIndexDirectory();
        await this.connectInternal({ skipInitModel: true });
      } catch (error) {
        const original = error instanceof Error ? error : new Error(String(error));
        this.rejectConnected(original);
        let failure: unknown = error;
        try { await this.disconnect(); }
        catch (stopError) { failure = cleanupFailure(error, stopError, '読み取り専用 DB 接続と worker の cleanup に失敗しました'); }
        this.connectionState = 'error';
        this.connectionError = failure instanceof Error ? failure : new Error(String(failure));
        throw failure;
      }
      return;
    }

    if (options?.skipInitModel) {
      if (this.options.writeAdmissionOwner && !isUnstableOwner(this.getMaintenancePath())) {
        throw new Error('保守排他を確認できないため DB 接続を拒否しました');
      }
      this.resetConnectionPromiseIfNeeded();
      return this.connectInternal(options);
    }

    if (this.worker && this.connectionState === 'ready') return;
    if (this.worker) return this.connectedPromise;
    this.resetConnectionPromiseIfNeeded();

    if (this.options.readOnly) {
      try {
        await this.assertReadableIndexDirectory();
        await this.connectInternal({ skipInitModel: true, deferInitModel: true });
        const preflight = this.preparedSnapshot
          ? await this.preflightInitialization(false, this.preparedSnapshot)
          : await this.preflightInitialization();
        if (preflight.requiresInitialization || !preflight.coreReady || !preflight.success) {
          throw new Error('読み取り専用接続では初期化が必要な DB を開けません');
        }
        this.initializedModel = { success: preflight.success, model_name: preflight.model_name, dimension: preflight.dimension };
        this.finishInitialization();
        return;
      } catch (error) {
        this.connectionState = 'error';
        this.connectionError = error instanceof Error ? error : new Error(String(error));
        this.rejectConnected(this.connectionError);
        let failure: unknown = error;
        try { await this.disconnect(); }
        catch (stopError) { failure = cleanupFailure(error, stopError, '読み取り専用 DB 接続と worker の cleanup に失敗しました'); }
        this.connectionState = 'error';
        this.connectionError = failure instanceof Error ? failure : new Error(String(failure));
        throw failure;
      }
    }

    if (this.options.writeAdmissionOwner) {
      if (!isUnstableOwner(this.getMaintenancePath())) {
        throw new Error('保守排他を確認できないため DB 接続を拒否しました');
      }
      return this.connectInternal(options);
    }

    try {
      const generation = this.stopGeneration;
      this.preparedSnapshot = await this.prepareProvider();
      if (generation !== this.stopGeneration) throw new Error('provider 準備中に停止が要求されました');
      const lock = this.getMaintenanceLock();
      let recheckedAfterExclusive = false;
      while (true) {
        if (!this.worker) {
          await lock.waitForExclusive();
          if (await this.isIndexDirectoryEmpty()) {
            let lease: ExclusiveMaintenance | null | undefined;
            try {
              lease = await lock.tryAcquireBootstrapExclusive();
            } catch (error) {
              if (!(error instanceof StorageInUseError)) throw error;
              if (await this.isIndexDirectoryEmpty()) {
                await lock.waitForUsersToExit();
              }
              continue;
            }
            if (!lease) {
              await lock.waitForExclusive();
              continue;
            }
            const existingCandidate = await this.bootstrapUnderExclusive(lease);
            // 既存候補は shared の read-only worker で初めて正常性を判断する。
            this.storageRegistrationRelease = await lock.acquireSharedAfterExclusiveWait();
            if (existingCandidate) await this.diagnoseExistingUnderShared();
            await this.connectInternal({ skipInitModel: true, deferInitModel: true });
            recheckedAfterExclusive = true;
          } else {
            this.storageRegistrationRelease = await lock.acquireSharedAfterExclusiveWait();
            await this.connectInternal({ skipInitModel: true, deferInitModel: true });
          }
        }

        // 現在の identity と DB を照合する。OpenAI 互換の identity は設定由来で可用性を保証しない。
        const preflight = await this.preflightInitialization(true, undefined, this.preparedSnapshot);
        if (!preflight.requiresInitialization) {
          if (!preflight.coreReady || !preflight.success) {
            throw new Error('shared 登録後に DB 状態が変わりました。初期化をやり直してください');
          }
          this.initializedModel = { success: preflight.success, model_name: preflight.model_name, dimension: preflight.dimension };
          this.finishInitialization();
          return;
        }
        if (recheckedAfterExclusive) throw new Error('排他取得後の shared 再診断で DB 初期化状態を確認できません');
        // 生存 worker を shared 登録で保護したまま停止し、停止確認後に登録を解放する。
        await this.disconnect();
      }
    } catch (error) {
      this.connectionState = 'error';
      this.connectionError = error instanceof Error ? error : new Error(String(error));
      this.rejectConnected(this.connectionError);
      if (hasUnconfirmedWritableProcessStop(error)) this.retainStorageRegistrationOnDisconnect();
      try {
        await this.disconnect();
      } catch (stopError) {
        throw cleanupFailure(error, stopError, 'DB 接続と worker / 登録の cleanup に失敗しました');
      }
      throw error;
    }
  }

  /** 排他取得後に storage を再確認し、新規の場合だけ marker 下で初期化する。 */
  private async bootstrapUnderExclusive(lease: ExclusiveMaintenance): Promise<boolean> {
    let retainExclusive = false;
    return await withExclusiveRelease(lease, async () => {
      // 切替中に他者が初期化した場合、owner 内では worker を起動しない。
      if (!await this.isIndexDirectoryEmpty()) return true;
      if (!this.preparedSnapshot) throw new Error('Prepared embedding identity is required for bootstrap');
      await lease.markIncomplete();
      this.unstableLeaseActive = true;
      let operationError: unknown;
      let failed = false;
      try {
        await this.connectInternal({ skipInitModel: true, deferInitModel: true });
        // marker 下では検証済み snapshot を利用し、準備用ネットワーク通信を行わない。
        const preflight = await this.preflightInitialization(false, this.preparedSnapshot);
        if (preflight.requiresInitialization) {
          await this.sendRequest('initModel', { reusePrepared: true });
          const verification = await this.sendRequest('verifyInitialization') as InitializationPreflight;
          if (!verification.coreReady || verification.requiresInitialization) {
            throw new Error('DB 初期化後の必須 table・schema・identity 検証に失敗しました');
          }
        } else if (!preflight.coreReady) {
          throw new Error('新規 DB の初期化状態を確認できません');
        }
      } catch (error) {
        failed = true;
        operationError = error;
      }
      try {
        // complete / release の前に、追跡 worker の停止と cleanup を確認する。
        await this.disconnect();
      } catch (cleanupError) {
        retainExclusive = true;
        if (failed) throw cleanupFailure(operationError, cleanupError, 'DB 初期化と cleanup に失敗し保守 lock を保持します');
        throw cleanupFailure(new Error('初期化後の cleanup を確認できません'), cleanupError, '保守 lock を保持します');
      } finally {
        this.unstableLeaseActive = false;
      }
      if (failed) throw operationError;
      await lease.complete();
      return false;
    }, () => retainExclusive);
  }

  private async diagnoseExistingUnderShared(): Promise<void> {
    const diagnostic = new DBEngine({
      ...this.options,
      readOnly: true,
      maintenanceLock: this.getMaintenanceLock(),
      maintenanceLease: undefined,
      writeAdmissionOwner: false,
    });
    // 親の writable 登録下で診断するが、readOnly worker 自身は登録しない。
    diagnostic.preparedSnapshot = this.preparedSnapshot;
    // connect 自身が失敗時の worker cleanup を行う。
    await diagnostic.connect();
    await diagnostic.disconnect();
  }

  private createConnectionPromise(): Promise<void> {
    this.connectedSettled = false;
    const promise = new Promise<void>((resolve, reject) => {
      this.resolveConnected = () => { this.connectedSettled = true; resolve(); };
      this.rejectConnected = error => { this.connectedSettled = true; reject(error); };
    });
    void promise.catch(() => {});
    return promise;
  }

  private resetConnectionPromiseIfNeeded(): void {
    if (!this.connectedSettled) return;
    this.connectedPromise = this.createConnectionPromise();
  }

  private getMaintenancePath(): string {
    const indexPath = path.resolve(this.options.dbPath);
    const name = path.basename(indexPath);
    return this.options.maintenanceLock?.managementPath
      ?? this.options.maintenancePath
      ?? this.options.maintenanceLease?.managementPath
      ?? path.join(path.dirname(indexPath), name === 'index' ? '.search-docs-maintenance' : `.${name}.search-docs-maintenance`);
  }

  private getMaintenanceLock(): MaintenanceLock {
    return this.options.maintenanceLock ?? new MaintenanceLock(this.getMaintenancePath());
  }

  private embeddingEnvironment(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      SEARCH_DOCS_EMBEDDING_OPTIONS: JSON.stringify(this.options.embeddingOptions ?? {}),
      SEARCH_DOCS_EMBEDDING_PROVIDER: this.options.embeddingProvider ?? '',
      SEARCH_DOCS_EMBEDDING_MODEL: this.options.embeddingModel ?? '',
      SEARCH_DOCS_EMBEDDING_API_KEY: this.options.embeddingApiKey ?? '',
      PYTHONUNBUFFERED: '1',
      TOKENIZERS_PARALLELISM: 'false',
    };
  }

  /** DB worker を構築せず、endpoint の準備を bootstrap 排他より先に確認する。 */
  private async prepareProvider(): Promise<EmbeddingIdentity> {
    const packageRoot = getPackageRoot();
    const script = path.join(packageRoot, 'src/python/worker.py');
    const isDocker = process.env.IS_DOCKER === 'true';
    const args = isDocker ? [script] : ['--project', packageRoot, 'run', 'python', script];
    args.push('--prepare-only');
    if (this.options.embeddingUrl) args.push(`--embedding-url=${this.options.embeddingUrl}`);
    if (this.options.embeddingDimension) args.push(`--embedding-dimension=${this.options.embeddingDimension}`);
    try {
      const { stdout } = await promisify(execFile)(isDocker ? 'python' : 'uv', args, { env: this.embeddingEnvironment() });
      const value: unknown = JSON.parse(stdout);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid prepared embedding identity');
      const identity = value as Record<string, unknown>;
      if (Object.keys(identity).sort().join(',') !== 'digest,dimension,model,provider'
          || typeof identity.provider !== 'string' || typeof identity.model !== 'string' || !identity.model
          || typeof identity.digest !== 'string' || typeof identity.dimension !== 'number'
          || !Number.isInteger(identity.dimension) || identity.dimension <= 0) {
        throw new Error('Invalid prepared embedding identity');
      }
      return identity as unknown as EmbeddingIdentity;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr;
      throw new Error(`Embedding provider の準備に失敗しました: ${stderr || String(error)}`, { cause: error });
    }
  }

  private async preflightInitialization(identityOnly = false, snapshot?: EmbeddingIdentity, expectedIdentity?: EmbeddingIdentity): Promise<InitializationPreflight> {
    return await this.sendRequest('preflightModel', snapshot ? { snapshot } : { identityOnly, expectedIdentity }) as InitializationPreflight;
  }

  private async assertReadableIndexDirectory(): Promise<void> {
    const indexPath = path.resolve(this.options.dbPath);
    let info: fs.Stats;
    try {
      info = await fs.promises.lstat(indexPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`読み取り専用 index が存在しません: ${indexPath}`, { cause: error });
      }
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Index path is not a regular directory: ${indexPath}`);
    }
  }

  private async isIndexDirectoryEmpty(): Promise<boolean> {
    const indexPath = path.resolve(this.options.dbPath);
    try {
      const info = await fs.promises.lstat(indexPath);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error(`Index path is not a regular directory: ${indexPath}`);
      }
      return (await fs.promises.readdir(indexPath)).length === 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
  }

  private finishInitialization(): void {
    this.connectionState = 'ready';
    this.resolveConnected();
    this.startMemoryMonitoring();
  }

  private async connectInternal(options?: { skipInitModel?: boolean; deferInitModel?: boolean }): Promise<void> {
    console.log('[DBEngine.connect] Starting connection...');
    if (this.disconnectPromise) throw new Error('DBEngine の停止中は接続を開始できません');

    if (this.worker && this.connectionState === 'ready') {
      // 既に接続済みかつ準備完了の場合は何もしない（冪等性）
      console.log('DBEngine: Already connected and ready, skipping reconnection');
      this.connectionState = 'ready';
      // 既に解決済みのPromiseが返される
      return;
    }

    if (this.worker) {
      // pingだけでなくモデル初期化の成否まで、すべての呼び出し元で共有する。
      return this.connectedPromise;
    }

    // 接続開始
    this.connectionState = 'connecting';
    this.connectionError = null;

    // パッケージルートを取得（@search-docs/db-engineパッケージのルート）
    const packageRoot = getPackageRoot();
    console.log('[DBEngine.connect] packageRoot:', packageRoot);

    // Pythonスクリプトのパス（パッケージルートからの相対パス）
    const pythonScript = path.join(packageRoot, 'src/python/worker.py');
    console.log('[DBEngine.connect] pythonScript:', pythonScript);
    console.log('[DBEngine.connect] pythonScript exists:', fs.existsSync(pythonScript));

    // Docker環境ではpythonコマンドを直接使用（uv/.venv不要）
    const isDocker = process.env.IS_DOCKER === 'true';

    if (!isDocker) {
      // pyproject.tomlの存在確認（パッケージルート、uv実行に必要）
      const pyprojectPath = path.join(packageRoot, 'pyproject.toml');
      console.log('[DBEngine.connect] Checking pyproject.toml at:', pyprojectPath);
      console.log('[DBEngine.connect] pyproject.toml exists:', fs.existsSync(pyprojectPath));

      if (!fs.existsSync(pyprojectPath)) {
        console.error('[DBEngine.connect] ERROR: pyproject.toml not found at:', pyprojectPath);
        throw new Error(
          'pyproject.toml not found. Please ensure the Python environment is properly set up with uv.'
        );
      }
      console.log('[DBEngine.connect] pyproject.toml found OK');
    }

    // Python実行コマンドの構築
    const pythonCmd = isDocker ? 'python' : 'uv';
    const pythonArgs = isDocker
      ? [pythonScript]
      : ['--project', packageRoot, 'run', 'python', pythonScript];

    // Embedding URLオプションを追加
    if (this.options.embeddingUrl) {
      pythonArgs.push(`--embedding-url=${this.options.embeddingUrl}`);
    }
    if (this.options.embeddingDimension) {
      pythonArgs.push(`--embedding-dimension=${this.options.embeddingDimension}`);
    }

    // maxBatchTokensオプションを追加
    if (this.options.maxBatchTokens !== undefined) {
      pythonArgs.push(`--max-batch-tokens=${this.options.maxBatchTokens}`);
    }

    // read-onlyオプションを追加
    if (this.options.readOnly) {
      pythonArgs.push('--read-only');
    }

    // dbPathを絶対パスに解決して追加
    const absoluteDbPath = path.isAbsolute(this.options.dbPath)
      ? this.options.dbPath
      : path.resolve(process.cwd(), this.options.dbPath);
    pythonArgs.push(`--db-path=${absoluteDbPath}`);

    // デバッグ情報を出力
    console.log('[DBEngine.connect] Starting Python worker with:');
    console.log('  Command:', pythonCmd);
    console.log('  Args:', pythonArgs);
    console.log('  process.cwd():', process.cwd());
    console.log('  this.options.dbPath:', this.options.dbPath);
    console.log('  absoluteDbPath:', absoluteDbPath);

    this.worker = spawn(pythonCmd, pythonArgs, {
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.embeddingEnvironment(),
    });
    this.workerGroups.add(this.worker);
    const currentWorker = this.worker;

    this.worker.stdout?.on('data', (data: Buffer) => {
      // バッファに追加（UTF-8を明示的に指定）
      this.buffer += data.toString('utf-8');

      // 改行で分割して処理
      const lines = this.buffer.split('\n');

      // 最後の要素は不完全な可能性があるので、バッファに残す
      this.buffer = lines.pop() || '';

      // 完全な行だけを処理
      for (const line of lines) {
        if (!line.trim()) continue;

        try {
          const response = JSON.parse(line) as JsonRpcResponse;
          const request = this.pendingRequests.get(response.id);
          if (request) {
            this.pendingRequests.delete(response.id);
            if (response.error) {
              request.reject(new Error(response.error.message));
            } else {
              request.resolve(response.result);
            }
          }
        } catch (error) {
          console.error('Failed to parse response:', error);
          console.error('Line was:', line);
        }
      }
    });

    // stderrの内容を蓄積（パフォーマンスログは除外）
    let stderrBuffer = '';
    let stderrLineBuffer = '';

    this.worker.stderr?.on('data', (data: Buffer) => {
      const output = data.toString('utf-8');
      stderrLineBuffer += output;

      // 行単位で処理
      const lines = stderrLineBuffer.split('\n');
      stderrLineBuffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;

        // パフォーマンスログのJSONをパース
        try {
          const parsed = JSON.parse(line) as PerformanceLog;
          if (parsed.type === 'performance') {
            this.handlePerformanceLog(parsed);
            continue; // パフォーマンスログはバッファ蓄積・標準エラー出力しない
          }
        } catch {
          // JSONでない行は通常のstderr出力として扱う
        }

        stderrBuffer += line + '\n';
        if (/\[ERROR\]|Error[:!]|Traceback/i.test(line)) {
          console.error('Python stderr:', line);
        } else {
          console.log('Python:', line);
        }
      }
    });

    // ワーカープロセスのエラーや異常終了を追跡
    let workerError: Error | null = null;
    let workerExited = false;

    this.worker.on('error', (error) => {
      console.error('Failed to start Python worker:', error);
      const errorWithCode = error as NodeJS.ErrnoException;
      console.error('  Error code:', errorWithCode.code);
      console.error('  Error syscall:', errorWithCode.syscall);
      console.error('  Error path:', errorWithCode.path);
      workerError = error;
      this.emit('error', error);
    });

    this.worker.on('exit', (code, signal) => {
      console.log(`Python worker exited with code ${code}, signal ${signal}`);
      if (stderrBuffer) {
        console.error('Accumulated stderr output:', stderrBuffer);
      }
      workerExited = true;
      if (code !== 0 && !workerError) {
        const errorMsg = stderrBuffer
          ? `Python worker exited with code ${code}. Stderr: ${stderrBuffer}`
          : `Python worker exited with code ${code}`;
        workerError = new Error(errorMsg);
      }
      if (this.worker === currentWorker) {
        this.isReady = false;
        this.worker = null;
      }
    });

    // ワーカーの起動を待つ（実際にpingが通るまで）
    try {
      await this.waitForReady(workerError, () => workerExited);
    } catch (error) {
      // エラー状態に設定
      this.connectionState = 'error';
      this.connectionError = error instanceof Error ? error : new Error(String(error));
      this.rejectConnected(this.connectionError);

      // ワーカーが異常終了した場合は、より詳細なエラーを投げる
      if (workerError !== null) {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw workerError;
      }
      if (error instanceof Error) {
        throw error;
      }
      throw new Error(String(error));
    }

    if (options?.skipInitModel) {
      if (options.deferInitModel) {
        this.connectionState = 'initializing_model';
      } else {
        // メンテナンス用: embedding model なしで接続完了
        console.log('[DBEngine.connect] Skipping initModel (maintenance mode)');
        this.connectionState = 'ready';
        this.resolveConnected();
      }
    } else {
      // モデルの初期化を確認
      console.log('[DBEngine.connect] Initializing embedding model...');
      this.connectionState = 'initializing_model';

      try {
        const initResult = await this.initModel();
        if (!initResult.success) {
          const error = new Error(
            `Failed to initialize embedding model: ${initResult.model_name}. ` +
            'Vector search will not function properly. ' +
            'Please ensure all Python dependencies (protobuf, sentencepiece) are installed.'
          );
          this.connectionState = 'error';
          this.connectionError = error;
          this.rejectConnected(error);
          throw error;
        }
        console.log(`[DBEngine.connect] Embedding model initialized: ${initResult.model_name} (${initResult.dimension}d)`);
        this.initializedModel = initResult;

        // 接続完了
        this.connectionState = 'ready';
        this.resolveConnected();

        // メモリ監視を開始
        this.startMemoryMonitoring();
      } catch (error) {
        // initModelでエラーが発生した場合
        this.connectionState = 'error';
        this.connectionError = error instanceof Error ? error : new Error(String(error));
        this.rejectConnected(this.connectionError);
        throw error;
      }
    }
  }

  /**
   * DBが準備完了するまで待つ
   */
  private async waitForReady(
    workerError: Error | null,
    isWorkerExited: () => boolean
  ): Promise<void> {
    const maxRetries = 60; // CI環境を考慮して60秒待つ
    const retryInterval = 1000; // 1秒ごとにリトライ

    for (let i = 0; i < maxRetries; i++) {
      // ワーカーが異常終了した場合は即座に失敗
      if (isWorkerExited()) {
        if (workerError) {
          throw workerError;
        }
        throw new Error('Python worker exited unexpectedly during initialization');
      }

      try {
        const status = await this.ping();
        if (status.status === 'ok') {
          this.isReady = true;
          console.log('DB is ready:', status);
          // waitForReadyは完了したが、まだモデル初期化が残っているため、
          // resolveConnected()はinitModel完了後に呼ぶ
          return;
        }
      } catch (_e) {
        // pingが失敗しても続ける（ワーカーが生きている限り）
        if (!isWorkerExited()) {
          console.log(`Waiting for DB to be ready... (${i + 1}/${maxRetries})`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, retryInterval));
    }

    const error = new Error('Timeout waiting for DB to be ready');
    this.rejectConnected(error);
    throw error;
  }

  /**
   * 接続完了を待機
   * DB接続が完了するまで待機するPromiseを返す
   * 何度呼んでも同じPromiseが返される（冪等性）
   */
  waitForConnection(): Promise<void> {
    return this.connectedPromise;
  }

  /**
   * ヘルスチェック
   */
  async ping(): Promise<DBEngineStatus> {
    // isReadyチェックをスキップ（起動中にも呼ばれるため）
    if (!this.worker) {
      throw new Error('Not connected to database');
    }

    const id = ++this.requestId;
    const request = {
      jsonrpc: '2.0',
      method: 'ping',
      params: {},
      id,
    };

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, {
        method: 'ping',
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error('Ping timeout'));
      }, 5000); // 5秒のタイムアウト

      this.worker!.stdin?.write(JSON.stringify(request) + '\n');

      // タイムアウトをクリア
      const originalResolve = this.pendingRequests.get(id)!.resolve;
      this.pendingRequests.get(id)!.resolve = (value) => {
        clearTimeout(timeout);
        originalResolve(value);
      };
      const originalReject = this.pendingRequests.get(id)!.reject;
      this.pendingRequests.get(id)!.reject = (error) => {
        clearTimeout(timeout);
        originalReject(error);
      };
    });
  }

  /** 保守対象を変更する前に provider を準備する。DB worker は起動しない。 */
  async prepareEmbeddingForMaintenance(): Promise<EmbeddingModelResult> {
    if (!this.options.writeAdmissionOwner || this.worker) throw new Error('保守用 provider 準備は worker 起動前に行ってください');
    this.preparedSnapshot = await this.prepareProvider();
    return { success: true, model_name: this.preparedSnapshot.model, dimension: this.preparedSnapshot.dimension };
  }

  /** 現 worker の準備済み identity で DB schema を非変更で確認する。 */
  async verifyInitialization(): Promise<void> {
    const verification = await this.sendRequest('verifyInitialization') as InitializationPreflight;
    if (!verification.coreReady || verification.requiresInitialization || !verification.success) {
      throw new Error('DB の必須 table・schema・identity 検証に失敗しました');
    }
  }

  /**
   * モデルを初期化
   * connect後に明示的に呼び出す
   */
  async initModel(): Promise<{ success: boolean; model_name: string; dimension: number }> {
    if (this.initializedModel?.success) return this.initializedModel;
    if (this.options.readOnly) throw new Error('読み取り専用接続では DB を初期化できません');
    if (this.isWriteAdmissionOwner()) {
      if (this.preparedSnapshot) await this.preflightInitialization(false, this.preparedSnapshot);
      const result = await this.sendRequest('initModel', this.preparedSnapshot ? { reusePrepared: true } : undefined) as EmbeddingModelResult;
      const verification = await this.sendRequest('verifyInitialization') as InitializationPreflight;
      if (!verification.coreReady || verification.requiresInitialization) {
        throw new Error('排他下での DB 初期化後に必須 table・schema・identity を確認できません');
      }
      this.initializedModel = result;
      return result;
    }

    if (this.initializationOperation) return await this.initializationOperation;
    const operation = this.initModelWithTransition();
    this.initializationOperation = operation;
    try {
      return await operation;
    } finally {
      if (this.initializationOperation === operation) this.initializationOperation = null;
    }
  }

  private async initModelWithTransition(): Promise<EmbeddingModelResult> {
    try {
      // 進行中の接続と旧 worker の停止を競合させない。既存 waiter は置換しない。
      if (this.connectionOperation) await this.connectionOperation;
      if (this.initializedModel?.success) return this.initializedModel;
      this.resetConnectionPromiseIfNeeded();
      this.connectionState = 'initializing_model';
      this.connectionError = null;
      const generation = this.stopGeneration;
      this.preparedSnapshot = await this.prepareProvider();
      if (generation !== this.stopGeneration) throw new Error('provider 準備中に停止が要求されました');
      const current = await this.preflightInitialization(false, this.preparedSnapshot);
      if (!current.requiresInitialization) {
        if (!current.coreReady || !current.success) throw new Error('DB 初期化状態を確認できません');
        this.initializedModel = { success: current.success, model_name: current.model_name, dimension: current.dimension };
        this.finishInitialization();
        return this.initializedModel;
      }

      // 旧 worker を停止確認してから shared 登録を解放し、非原子的に排他へ切り替える。
      await this.disconnect();
      this.connectionState = 'initializing_model';
      const lease = await this.getMaintenanceLock().acquireBootstrapExclusive();
      const existingCandidate = await this.bootstrapUnderExclusive(lease);
      try {
        this.storageRegistrationRelease = await this.getMaintenanceLock().acquireSharedAfterExclusiveWait();
        if (existingCandidate) await this.diagnoseExistingUnderShared();
        await this.connectInternal({ skipInitModel: true, deferInitModel: true });
        const verified = await this.preflightInitialization(true, undefined, this.preparedSnapshot) as InitializationPreflight & EmbeddingModelResult;
        if (!verified.coreReady || verified.requiresInitialization || !verified.success) {
          throw new Error('shared 登録後の DB 検証に失敗しました');
        }
        this.initializedModel = { success: verified.success, model_name: verified.model_name, dimension: verified.dimension };
      } catch (error) {
        if (hasUnconfirmedWritableProcessStop(error)) this.retainStorageRegistrationOnDisconnect();
        try { await this.disconnect(); }
        catch (stopError) {
          throw cleanupFailure(error, stopError, '初期化後の共有接続と worker / 登録の cleanup に失敗しました');
        }
        throw error;
      }
      if (!this.initializedModel) throw new Error('DB 初期化の結果を確認できません');
      this.finishInitialization();
      return this.initializedModel;
    } catch (error) {
      this.connectionState = 'error';
      this.connectionError = error instanceof Error ? error : new Error(String(error));
      this.rejectConnected(this.connectionError);
      throw error;
    }
  }

  private isWriteAdmissionOwner(): boolean {
    return this.unstableLeaseActive
      || (this.options.writeAdmissionOwner === true && isUnstableOwner(this.getMaintenancePath()));
  }

  /**
   * パフォーマンスログの記録を開始
   */
  startPerformanceLogging(outputPath?: string): void {
    if (this.performanceCsvStream) {
      console.warn('Performance logging already started');
      return;
    }

    // 出力パスの決定
    if (!outputPath) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
      const dbDir = path.dirname(this.options.dbPath);
      outputPath = path.join(dbDir, `performance-${timestamp}.csv`);
    }

    this.performanceCsvPath = outputPath;

    // ディレクトリ作成
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // CSVファイルを作成してヘッダーを書き込む
    this.performanceCsvStream = fs.createWriteStream(outputPath, { flags: 'w' });
    const header = 'Time(s),Threads,RSS(MB),VMS(MB),AddSections,Search,GetStats,FindRequests,CreateRequest,UpdateRequest,ReqCompleted,ReqProcessing,ReqPending\n';
    this.performanceCsvStream.write(header);

    console.log(`[DBEngine] Performance logging started: ${outputPath}`);
  }

  /**
   * パフォーマンスログの記録を停止
   */
  stopPerformanceLogging(): void {
    if (this.performanceCsvStream) {
      this.performanceCsvStream.end();
      this.performanceCsvStream = null;
      console.log(`[DBEngine] Performance logging stopped: ${this.performanceCsvPath}`);
      this.performanceCsvPath = null;
    }
  }

  /**
   * パフォーマンスログを処理
   */
  private handlePerformanceLog(log: PerformanceLog): void {
    // メモリ監視用にRSSを保持（CSV記録の有無に関わらず）
    this.lastReportedRssMB = log.rss_mb;

    if (!this.performanceCsvStream) {
      return; // 記録が開始されていない
    }

    // CSVの行を構築
    const row = [
      log.elapsed.toFixed(2),
      log.threads.toString(),
      log.rss_mb.toFixed(2),
      log.vms_mb.toFixed(2),
      log.method_calls.add_sections.toString(),
      log.method_calls.search.toString(),
      log.method_calls.get_stats.toString(),
      log.method_calls.find_index_requests.toString(),
      log.method_calls.create_index_request.toString(),
      log.method_calls.update_index_request.toString(),
      log.requests.completed.toString(),
      log.requests.processing.toString(),
      log.requests.pending.toString(),
    ].join(',') + '\n';

    this.performanceCsvStream.write(row);
  }

  /**
   * データベースとの接続を切断
   */
  disconnect(): Promise<void> {
    this.stopGeneration++;
    if (this.disconnectPromise) return this.disconnectPromise;
    this.stopMemoryMonitoring();
    this.stopPerformanceLogging();
    const worker = this.worker;
    const groups = [...this.workerGroups];
    const diagnostics = [...this.diagnosticGroups];
    this.isReady = false;
    this.buffer = '';
    const stopping = (async () => {
      for (const group of groups) {
        try { await stopProcessTree(group); }
        catch (error) {
          if (this.options.readOnly) {
            detachReadOnlyChild(group);
            throw new ReadOnlyProcessStopError(error);
          }
          throw new UnconfirmedProcessStopError(error);
        }
        this.workerGroups.delete(group);
      }
      if (this.worker === worker) this.worker = null;
      const failures: unknown[] = [];
      for (const group of diagnostics) {
        try { await stopProcessTree(group); this.diagnosticGroups.delete(group); }
        catch (error) { detachReadOnlyChild(group); failures.push(new ReadOnlyProcessStopError(error)); }
      }
      if (!this.retainStorageRegistration && this.storageRegistrationRelease) {
        try { await this.releaseStorageRegistration(); }
        catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          failures.push(new Error(`Python worker 停止後の共有登録 cleanup に失敗しました: ${detail}`, { cause: error }));
        }
      }
      this.connectionState = 'disconnected';
      this.connectionError = null;
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, '診断 worker の停止または登録 cleanup に失敗しました');
    })();
    this.disconnectPromise = stopping;
    void stopping.then(() => { this.disconnectPromise = null; }, () => {});
    return stopping;
  }

  async releaseStorageRegistration(): Promise<void> {
    if (!this.storageRegistrationRelease) return;
    const release = this.storageRegistrationRelease;
    await release();
    this.storageRegistrationRelease = null;
  }

  retainStorageRegistrationOnDisconnect(): void {
    this.retainStorageRegistration = true;
  }

  async isWriteAdmissionOpen(): Promise<boolean> {
    return await isWriteAdmissionOpen(this.getMaintenancePath());
  }

  /**
   * メモリ監視を開始
   */
  private startMemoryMonitoring(): void {
    // 既に監視中の場合は何もしない
    if (this.memoryCheckInterval) {
      return;
    }

    // pythonMaxMemoryMBが設定されていない場合は監視しない
    if (!this.pythonMaxMemoryMB) {
      console.log('[DBEngine] Memory monitoring disabled (pythonMaxMemoryMB not set)');
      return;
    }

    console.log(`[DBEngine] Memory monitoring started: limit=${this.pythonMaxMemoryMB}MB, interval=${this.memoryCheckIntervalMs}ms`);

    this.memoryCheckInterval = setInterval(() => {
      void this.checkMemoryUsage().catch(error => console.error('[DBEngine] Memory monitoring failed:', error));
    }, this.memoryCheckIntervalMs);
  }

  /**
   * メモリ監視を停止
   */
  private stopMemoryMonitoring(): void {
    if (this.memoryCheckInterval) {
      clearInterval(this.memoryCheckInterval);
      this.memoryCheckInterval = null;
    }
  }

  /**
   * メモリ使用量をチェックし、必要に応じて再起動
   * Python PerformanceLoggerが報告するRSSを参照する
   */
  private async checkMemoryUsage(): Promise<void> {
    if (!this.worker || !this.pythonMaxMemoryMB) {
      return;
    }

    const rssMB = this.lastReportedRssMB;
    if (rssMB === null) {
      return; // まだPerformanceLoggerからの報告がない
    }

    if (rssMB > this.pythonMaxMemoryMB) {
      console.warn(`[DBEngine] Python worker memory exceeded limit: ${rssMB.toFixed(0)}MB > ${this.pythonMaxMemoryMB}MB`);
      console.warn('[DBEngine] Restarting Python worker...');

      // ワーカーを再起動
      await this.restartWorker();
    }
  }

  /**
   * Pythonワーカーを再起動
   */
  private async restartWorker(): Promise<void> {
    console.log('[DBEngine] Restarting Python worker due to memory limit...');

    // 既存の接続を切断
    const generation = this.stopGeneration + 1;
    await this.disconnect();

    // 少し待ってから再接続
    await new Promise(resolve => setTimeout(resolve, 1000));

    // 再接続
    if (generation !== this.stopGeneration) return;
    await this.connect();

    console.log('[DBEngine] Python worker restarted successfully');
  }

  /**
   * TypeScript Section → Python形式に変換
   */
  private convertSectionToPythonFormat(section: Omit<Section, 'vector'>): unknown {
    return {
      id: section.id,
      document_path: section.documentPath,        // snake_case
      heading: section.heading,
      depth: section.depth,
      content: section.content,
      token_count: section.tokenCount,            // snake_case
      // vector はPython側で生成されるため送信しない
      parent_id: section.parentId,                // snake_case
      order: section.order,
      is_dirty: section.isDirty,                  // snake_case
      document_hash: section.documentHash,        // snake_case
      created_at: section.createdAt,
      updated_at: section.updatedAt,
      summary: section.summary,
      document_summary: section.documentSummary,  // snake_case
      start_line: section.startLine,              // snake_case
      end_line: section.endLine,                  // snake_case
      section_number: section.sectionNumber,      // snake_case
    };
  }

  /**
   * Python形式 → TypeScript Sectionに変換
   */
  private convertSectionFromPythonFormat(pythonSection: PythonSection): Section {
    return {
      id: pythonSection.id,
      documentPath: pythonSection.document_path,
      heading: pythonSection.heading,
      depth: pythonSection.depth,
      content: pythonSection.content,
      tokenCount: pythonSection.token_count,
      vector: pythonSection.vector ? new Float32Array(pythonSection.vector) : new Float32Array(0),
      parentId: pythonSection.parent_id,
      order: pythonSection.order,
      isDirty: pythonSection.is_dirty,
      documentHash: pythonSection.document_hash,
      createdAt: new Date(pythonSection.created_at),
      updatedAt: new Date(pythonSection.updated_at),
      summary: pythonSection.summary,
      documentSummary: pythonSection.document_summary,
      startLine: pythonSection.start_line,
      endLine: pythonSection.end_line,
      sectionNumber: pythonSection.section_number,
    };
  }

  /**
   * 複数のセクションを一括追加
   */
  async addSections(sections: Array<Omit<Section, 'vector'>>, options?: { rejectSkipped?: boolean }): Promise<{ count: number }> {
    const pythonSections = sections.map((s) => this.convertSectionToPythonFormat(s));
    const result = await this.sendRequest('addSections', { sections: pythonSections, ...options });
    return result as { count: number };
  }

  /**
   * セクションを検索
   */
  async search(params: SearchParams): Promise<DBEngineSearchResponse> {
    const result = await this.sendRequest('search', params);
    const response = result as { results: PythonSearchResult[]; total: number };

    // Pythonから返された検索結果をTypeScript形式に変換
    const convertedResults = response.results.map((pythonResult): SearchResult => ({
      id: pythonResult.id,
      documentPath: pythonResult.document_path,
      documentHash: pythonResult.document_hash,
      heading: pythonResult.heading,
      depth: pythonResult.depth,
      content: pythonResult.content,
      score: pythonResult.score,
      isDirty: pythonResult.is_dirty,
      tokenCount: pythonResult.token_count,
      // Task 14フィールド
      startLine: pythonResult.start_line,
      endLine: pythonResult.end_line,
      sectionNumber: pythonResult.section_number,
    }));

    return {
      results: convertedResults,
      total: response.total,
    };
  }

  /**
   * 指定パスのセクションを取得
   */
  async getSectionsByPath(documentPath: string): Promise<{ sections: Section[] }> {
    const result = await this.sendRequest('getSectionsByPath', { documentPath });
    const response = result as { sections: PythonSection[] };

    // Pythonから返されたセクションをTypeScript形式に変換
    const convertedSections = response.sections.map((section) =>
      this.convertSectionFromPythonFormat(section)
    );

    return { sections: convertedSections };
  }

  async diagnoseDuplicateSections(): Promise<{
    version: number; complete: boolean; rowsRead: number; bytesRead: number;
    candidates: Array<{ path: string; rootIds: string[]; rootCount: number }>; ambiguous: number; omitted: number;
  }> {
    if (this.disconnectPromise) throw new Error('DBEngine の停止中は診断を開始できません');
    if (this.diagnosticRunning) throw new Error('重複候補の検査は既に実行中です。');
    this.diagnosticRunning = true;
    const generation = this.stopGeneration;
    let diagnosticChild: ChildProcess | undefined;
    let failed = false;
    let failure: unknown;
    let diagnosis!: {
      version: number; complete: boolean; rowsRead: number; bytesRead: number;
      candidates: Array<{ path: string; rootIds: string[]; rootCount: number }>; ambiguous: number; omitted: number;
    };
    try {
      await this.assertReadableIndexDirectory();
      if (generation !== this.stopGeneration) throw new Error('診断開始中に停止が要求されました');
      const root = getPackageRoot();
      const script = path.join(root, 'src/python/duplicate_diagnostics.py');
      const docker = process.env.IS_DOCKER === 'true';
      const command = docker ? 'python' : 'uv';
      const args = docker ? [script, path.resolve(this.options.dbPath)]
        : ['--project', root, 'run', 'python', script, path.resolve(this.options.dbPath)];
      const result = await new Promise<string>((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
        diagnosticChild = child;
        this.diagnosticGroups.add(child);
        let output = '';
        let errors = '';
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error); else resolve(output);
        };
        const timer = setTimeout(() => {
          finish(new Error('重複候補の検査が時間制限を超えました。'));
        }, 30000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          output += chunk;
          if (Buffer.byteLength(output) > 1024 * 1024) {
            finish(new Error('重複候補の検査結果が大きすぎます。'));
          }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => { errors = (errors + chunk).slice(-4096); });
        child.on('error', error => {
          this.diagnosticRunning = false;
          finish(error);
        });
        child.on('close', code => {
          this.diagnosticRunning = false;
          if (code === 0) finish();
          else finish(new Error(`重複候補の検査が終了しました (${code}): ${errors}`));
        });
      });
      diagnosis = JSON.parse(result) as typeof diagnosis;
    } catch (error) {
      failed = true;
      failure = error;
    }
    this.diagnosticRunning = false;
    if (diagnosticChild) {
      try {
        await stopProcessTree(diagnosticChild);
        this.diagnosticGroups.delete(diagnosticChild);
      } catch (error) {
        detachReadOnlyChild(diagnosticChild);
        const stopError = new ReadOnlyProcessStopError(error);
        failure = failed ? cleanupFailure(failure, stopError, '重複診断と worker 停止に失敗しました') : stopError;
        failed = true;
      }
    }
    if (failed) throw failure;
    return diagnosis;
  }

  /**
   * IDでセクションを取得
   */
  async getSectionById(sectionId: string): Promise<{ section: Section }> {
    const result = await this.sendRequest('getSectionById', { sectionId });
    const response = result as { section: PythonSection };

    // Pythonから返されたセクションをTypeScript形式に変換
    const convertedSection = this.convertSectionFromPythonFormat(response.section);

    return { section: convertedSection };
  }

  /**
   * 指定パスのセクションを削除
   */
  async deleteSectionsByPath(documentPath: string): Promise<{ deleted: boolean }> {
    const result = await this.sendRequest('deleteSectionsByPath', { documentPath });
    return result as { deleted: boolean };
  }

  /**
   * 特定のdocument_pathとdocument_hashのセクションを取得
   */
  async findSectionsByPathAndHash(documentPath: string, documentHash: string): Promise<Section[]> {
    const result = await this.sendRequest('findSectionsByPathAndHash', {
      documentPath,
      documentHash
    });
    const response = result as { sections: PythonSection[] };

    // Pythonから返されたセクションをTypeScript形式に変換
    return response.sections.map((section) => this.convertSectionFromPythonFormat(section));
  }

  /**
   * 指定パスのセクションのうち、指定したhash以外を削除
   */
  async deleteSectionsByPathExceptHash(documentPath: string, documentHash: string): Promise<{ deleted: boolean }> {
    const result = await this.sendRequest('deleteSectionsByPathExceptHash', {
      documentPath,
      documentHash
    });
    return result as { deleted: boolean };
  }

  /**
   * 指定パスのセクションをDirtyにマーク
   */
  async markDirty(documentPath: string): Promise<{ marked: boolean }> {
    const result = await this.sendRequest('markDirty', { documentPath });
    return result as { marked: boolean };
  }

  /**
   * Dirtyなセクションを取得
   */
  async getDirtySections(limit: number = 100): Promise<{ sections: Section[] }> {
    const result = await this.sendRequest('getDirtySections', { limit });
    const response = result as { sections: PythonSection[] };

    // Pythonから返されたセクションをTypeScript形式に変換
    const convertedSections = response.sections.map((section) =>
      this.convertSectionFromPythonFormat(section)
    );

    return { sections: convertedSections };
  }

  /**
   * 統計情報を取得
   */
  async getStats(): Promise<StatsResponse> {
    const result = await this.sendRequest('getStats');
    return result as StatsResponse;
  }

  /**
   * JSON-RPCリクエストを送信
   */
  private async sendRequest(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (WRITE_METHODS.has(method)) {
      const owner = this.isWriteAdmissionOwner();
      if (this.options.writeAdmissionOwner && !isUnstableOwner(this.getMaintenancePath())) {
        throw new Error('保守排他を確認できないため書き込みを拒否しました');
      }
      try {
        await assertWriteAdmitted(this.getMaintenancePath(), owner);
      } catch (error) {
        if (error instanceof Error && error.message.includes('不安定状態')) {
          this.emit('writeAdmissionClosed', error);
        }
        throw error;
      }
    } else if (!READ_METHODS.has(method)) {
      throw new Error(`書込み区分を確認できない DB 操作を拒否しました: ${method}`);
    }

    if (!this.worker || !this.isReady ||
        (this.connectionState !== 'ready' && !INITIALIZATION_METHODS.has(method))) {
      throw new Error('Not connected to database');
    }

    const id = ++this.requestId;
    const request = {
      jsonrpc: '2.0',
      method,
      params,
      id,
    };

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { method, resolve, reject });

      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error('Request timeout'));
      }, timeoutMs ?? 300000);

      this.worker!.stdin?.write(JSON.stringify(request) + '\n');

      // タイムアウトをクリア
      const originalResolve = this.pendingRequests.get(id)!.resolve;
      this.pendingRequests.get(id)!.resolve = (value) => {
        clearTimeout(timeout);
        originalResolve(value);
      };
      const originalReject = this.pendingRequests.get(id)!.reject;
      this.pendingRequests.get(id)!.reject = (error) => {
        clearTimeout(timeout);
        originalReject(error);
      };
    });
  }

  /**
   * 現在のステータスを取得
   */
  async getStatus(): Promise<DBEngineStatus> {
    if (!this.isReady) {
      return {
        status: 'error',
      };
    }
    try {
      return await this.ping();
    } catch (_e) {
      return {
        status: 'error',
      };
    }
  }

  // ========================================
  // IndexRequest操作
  // ========================================

  /**
   * IndexRequestを作成
   */
  async createIndexRequest(params: CreateIndexRequestParams): Promise<IndexRequest> {
    // camelCase → snake_caseに変換
    const pythonParams = {
      document_path: params.documentPath,
      document_hash: params.documentHash,
    };

    const result = await this.sendRequest('createIndexRequest', pythonParams);
    return result as IndexRequest;
  }

  /**
   * IndexRequestを検索
   */
  async findIndexRequests(filter: IndexRequestFilter = {}): Promise<IndexRequest[]> {
    // camelCase → snake_caseに変換
    const pythonParams: Record<string, unknown> = {};

    if (filter.documentPath) {
      pythonParams.document_path = filter.documentPath;
    }
    if (filter.documentHash) {
      pythonParams.document_hash = filter.documentHash;
    }
    if (filter.status) {
      pythonParams.status = filter.status;
    }
    if (filter.createdAt) {
      pythonParams.created_at = filter.createdAt;
    }
    if (filter.order) {
      pythonParams.order = filter.order.replace('created_at', 'created_at');
    }

    const result = await this.sendRequest('findIndexRequests', pythonParams);
    const response = result as { requests: IndexRequest[] };
    return response.requests;
  }

  /**
   * IndexRequestの件数をカウント（高速）
   */
  async countIndexRequests(filter: IndexRequestFilter = {}): Promise<number> {
    // camelCase → snake_caseに変換
    const pythonParams: Record<string, unknown> = {};

    if (filter.documentPath) {
      pythonParams.document_path = filter.documentPath;
    }
    if (filter.documentHash) {
      pythonParams.document_hash = filter.documentHash;
    }
    if (filter.status) {
      pythonParams.status = filter.status;
    }
    if (filter.createdAt) {
      pythonParams.created_at = filter.createdAt;
    }

    const result = await this.sendRequest('countIndexRequests', pythonParams);
    const response = result as { count: number };
    return response.count;
  }

  /**
   * IndexRequestを更新
   */
  async updateIndexRequest(id: string, updates: Partial<Omit<IndexRequest, 'id' | 'documentPath' | 'documentHash' | 'createdAt'>>): Promise<IndexRequest> {
    // camelCase → snake_caseに変換
    const pythonUpdates: Record<string, unknown> = {};

    if (updates.status) {
      pythonUpdates.status = updates.status;
    }
    if (updates.startedAt) {
      pythonUpdates.started_at = updates.startedAt;
    }
    if (updates.completedAt) {
      pythonUpdates.completed_at = updates.completedAt;
    }
    if (updates.error) {
      pythonUpdates.error = updates.error;
    }

    const pythonParams = {
      id: id,
      updates: pythonUpdates,
    };

    const result = await this.sendRequest('updateIndexRequest', pythonParams);
    return result as IndexRequest;
  }

  /**
   * 複数のIndexRequestを更新
   */
  async updateManyIndexRequests(
    filter: Partial<IndexRequestFilter>,
    updates: Partial<Omit<IndexRequest, 'id' | 'documentPath' | 'documentHash' | 'createdAt'>>,
    options: { refreshConnection?: boolean } = {}
  ): Promise<{ updated: boolean; count: number }> {
    // camelCase → snake_caseに変換
    const pythonFilter: Record<string, unknown> = {};

    if (filter.documentPath) {
      pythonFilter.document_path = filter.documentPath;
    }
    if (filter.status) {
      pythonFilter.status = filter.status;
    }
    if (filter.createdAt) {
      pythonFilter.created_at = filter.createdAt;
    }

    const pythonUpdates: Record<string, unknown> = {};

    if (updates.status) {
      pythonUpdates.status = updates.status;
    }
    if (updates.completedAt) {
      pythonUpdates.completed_at = updates.completedAt;
    }
    if (updates.error) {
      pythonUpdates.error = updates.error;
    }

    const pythonParams = {
      filter: pythonFilter,
      updates: pythonUpdates,
      refresh_connection: options.refreshConnection ?? false,
    };

    const result = await this.sendRequest('updateManyIndexRequests', pythonParams);
    return result as { updated: boolean; count: number };
  }

  async skipCapturedIndexRequests(documentPath: string, ids: string[]): Promise<void> {
    await this.sendRequest('skipCapturedIndexRequests', { documentPath, ids });
  }

  /** sections に存在する文書パスを取得 */
  async getIndexedPaths(): Promise<string[]> {
    const result = await this.sendRequest('getIndexedPaths', {}) as { paths: string[] };
    return result.paths;
  }

  /** 特定の status を持つ文書パスを取得 */
  async getPathsWithStatus(statuses: IndexRequest['status'][]): Promise<string[]> {
    const result = await this.sendRequest('getPathsWithStatus', { statuses });
    const response = result as { paths: string[] };
    return response.paths;
  }

  async probeRepairTable(table: 'sections' | 'index_requests' | 'writer_heartbeat'): Promise<{ readable: boolean; error?: string }> {
    return await this.sendRequest('probeRepairTable', { table }) as { readable: boolean; error?: string };
  }

  async recreateRepairTable(table: 'sections' | 'index_requests' | 'writer_heartbeat', dimension: number): Promise<void> {
    await this.sendRequest('recreateRepairTable', { table, dimension });
  }

  async checkRepairDimension(dimension: number): Promise<void> {
    await this.sendRequest('checkRepairDimension', { dimension });
  }

  // ========================================
  // Writer Heartbeat操作
  // ========================================

  /**
   * Writer mastership を claim
   */
  async claimWriter(params: { writerId: string; host: string; pid: number }): Promise<{ success: boolean; writerId: string; state: string }> {
    return await this.sendRequest('claimWriter', {
      writer_id: params.writerId,
      host: params.host,
      pid: params.pid,
    }) as { success: boolean; writerId: string; state: string };
  }

  /**
   * Heartbeat を更新
   */
  async updateHeartbeat(params: { writerId: string; host: string; pid: number; state: string; warnings?: string[] }): Promise<{ success: boolean; updatedAt: string }> {
    return await this.sendRequest('updateHeartbeat', {
      writer_id: params.writerId,
      host: params.host,
      pid: params.pid,
      state: params.state,
      warnings: params.warnings,
    }) as { success: boolean; updatedAt: string };
  }

  /**
   * 現在のwriter heartbeat を取得
   */
  async getWriterHeartbeat(): Promise<{ exists: boolean; heartbeat?: { writerId: string; host: string; pid: number; state: string; updatedAt: string; ageSeconds: number; warnings?: string[] } }> {
    const result = await this.sendRequest('getWriterHeartbeat') as { exists: boolean; heartbeat?: { writer_id: string; host: string; pid: number; state: string; updated_at: string; age_seconds: number; warnings?: string[] } };
    if (!result.exists || !result.heartbeat) {
      return { exists: false };
    }
    const hb = result.heartbeat;
    return {
      exists: true,
      heartbeat: {
        writerId: hb.writer_id,
        host: hb.host,
        pid: hb.pid,
        state: hb.state,
        updatedAt: hb.updated_at,
        ageSeconds: hb.age_seconds,
        warnings: hb.warnings,
      },
    };
  }

  /**
   * Writer mastership を解放
   */
  async releaseWriter(params: { writerId: string }): Promise<{ success: boolean }> {
    return await this.sendRequest('releaseWriter', {
      writer_id: params.writerId,
    }) as { success: boolean };
  }

  async repairTables(): Promise<RepairTablesResponse> {
    return await this.sendRequest('repairTables', undefined, 600000) as RepairTablesResponse;
  }
}

export default DBEngine;

export { MaintenanceLock, acquireStandardStorageRegistration, strictMaintenanceLock, type ExclusiveMaintenance } from './maintenance-lock.js';

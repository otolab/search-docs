import * as path from 'node:path';
import { lstat } from 'node:fs/promises';
import { DBEngine, strictMaintenanceLock, UnconfirmedProcessStopError, type ExclusiveMaintenance, type MaintenanceLock } from '@search-docs/db-engine';
import { FileStorage } from '@search-docs/storage';
import type { SearchDocsConfig } from '@search-docs/types';
import { FileDiscovery } from './file-discovery.js';
import { assertDocumentKey, assertRelativePattern, assertSourcePath } from './strict-path.js';

export class StrictSafetyError extends Error {}

const REQUIRED_TABLES = ['sections', 'index_requests', 'writer_heartbeat'] as const;
const MAX_MISSING_TABLE_ATTEMPTS = 5;
const MISSING_TABLE_RETRY_DELAY_MS = 100;

/** 呼び出し元は共有登録を保持する。DB と文書を変更しない。 */
export async function diagnoseStrictConfig(config: SearchDocsConfig, options: {
  skipTable?: 'sections' | 'index_requests' | 'writer_heartbeat';
  skipDatabase?: boolean;
  maintenanceLease?: ExclusiveMaintenance;
  maintenanceLock?: MaintenanceLock;
} = {}): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await diagnoseStrictConfigOnce(config, options);
      return;
    } catch (error) {
      if (!isMissingRequiredTable(error) || attempt >= MAX_MISSING_TABLE_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, MISSING_TABLE_RETRY_DELAY_MS));
    }
  }
}

function isMissingRequiredTable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return REQUIRED_TABLES.some(table => error.message === `Table '${table}' was not found`);
}

async function diagnoseStrictConfigOnce(config: SearchDocsConfig, options: {
  skipTable?: 'sections' | 'index_requests' | 'writer_heartbeat';
  skipDatabase?: boolean;
  maintenanceLease?: ExclusiveMaintenance;
  maintenanceLock?: MaintenanceLock;
}): Promise<void> {
  const root = config.project.root;
  for (const pattern of [...config.files.sources, ...config.files.exclude]) assertRelativePattern(pattern);
  const storagePath = path.resolve(root, config.storage.documentsPath);
  const indexPath = path.resolve(root, config.storage.indexPath);
  const exists = async (file: string): Promise<boolean> => {
    try { await lstat(file); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  const hasIndex = await exists(indexPath);
  const hasStorage = await exists(storagePath);
  if (hasIndex && !hasStorage) throw new Error('インデックスに対応する文書保存先がありません。データを変更せず確認してください');
  const discovery = new FileDiscovery({ rootDir: root, config: config.files });
  for (const key of await discovery.findFiles()) await assertSourcePath(root, key);
  const storage = new FileStorage({ basePath: storagePath });
  if (options.skipDatabase) return;
  if (!hasIndex) {
    if (hasStorage) {
      for (const key of await storage.list({ strict: true })) {
        assertDocumentKey(key);
        await assertSourcePath(root, key);
        const document = await storage.get(key);
        if (document && document.path !== key) throw new Error(`文書コピーのキーが一致しません: ${key}`);
      }
    }
    return;
  }
  const maintenanceLock = options.maintenanceLock ?? (options.maintenanceLease ? undefined : await strictMaintenanceLock({
    projectRoot: root,
    indexPath: config.storage.indexPath,
    documentsPath: config.storage.documentsPath,
    files: config.files,
  }));
  const diagnostic = new DBEngine({ dbPath: indexPath, readOnly: true, maintenanceLock, maintenanceLease: options.maintenanceLease });
  let failed = false;
  let failure: unknown;
  try {
    await diagnostic.connect({ skipInitModel: true });
    if (options.skipTable !== 'writer_heartbeat') await diagnostic.getWriterHeartbeat();
    const keys = new Set([
      ...await storage.list({ strict: true }),
      ...(options.skipTable === 'sections' ? [] : await diagnostic.getIndexedPaths()),
      ...(options.skipTable === 'index_requests' ? [] : await diagnostic.getPathsWithStatus(['pending', 'processing'])),
    ]);
    for (const key of keys) {
      assertDocumentKey(key);
      await assertSourcePath(root, key);
      const document = await storage.get(key);
      if (document && document.path !== key) throw new Error(`文書コピーのキーが一致しません: ${key}`);
    }
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await diagnostic.disconnect();
  } catch (cleanupError) {
    if (!failed) throw cleanupError;
    const diagnosticMessage = failure instanceof Error ? failure.message : String(failure);
    const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    const combined = new AggregateError([failure, cleanupError], `診断と cleanup に失敗しました: 診断: ${diagnosticMessage}。cleanup: ${cleanupMessage}`);
    // 呼び出し元が停止未確認時の登録・排他保持を継続できるよう型を保つ。
    if (cleanupError instanceof UnconfirmedProcessStopError) throw new UnconfirmedProcessStopError(combined);
    throw combined;
  }
  if (failed) throw failure;
}

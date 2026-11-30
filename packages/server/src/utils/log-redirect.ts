/**
 * ログリダイレクト設定
 */

import * as path from 'path';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  type Dirent,
} from 'fs';
import { RotatingWriteStream } from './rotating-log.js';

const MAX_RETAINED_INACTIVE_PROCESS_LOGS = 10;
let activeLogStream: RotatingWriteStream | undefined;

export interface ProcessLogMetadata {
  /** 起動形態。ファイル名とログ先頭に記録する。 */
  role: 'cli' | 'mcp' | 'server';
  /** search-docs のバージョン */
  version: string;
  /** ログの対象プロジェクト */
  projectRoot: string;
  /** 同一プロセス内で一貫させる起動時刻 */
  startedAt?: string;
}

/**
 * ログ出力をRotatingWriteStreamにリダイレクトする。
 *
 * metadata を省略した既存の呼び出しは、従来どおり指定されたパスを使う。
 * プロセス情報を渡した場合は、指定パスをベース名として一意なログを作る。
 */
export function setupLogRedirect(logPath: string): void;
export function setupLogRedirect(logPath: string, metadata: ProcessLogMetadata): string;
export function setupLogRedirect(logPath: string, metadata?: ProcessLogMetadata): string | void {
  const processLog = metadata ? createProcessLogStream(logPath, metadata) : undefined;
  const actualLogPath = processLog?.logPath ?? logPath;
  mkdirSync(path.dirname(actualLogPath), { recursive: true });
  const logStream = processLog?.stream ?? new RotatingWriteStream(actualLogPath);
  activeLogStream = logStream;

  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;

  console.log = (...args: unknown[]) => { logStream.write(formatMessage(args)); };
  console.error = (...args: unknown[]) => { logStream.write(formatMessage(['[ERROR]', ...args])); };
  console.warn = (...args: unknown[]) => { logStream.write(formatMessage(['[WARN]', ...args])); };

  // フォアグラウンドモードではコンソールにも出力
  if (process.stdout.isTTY) {
    console.log = (...args: unknown[]) => { logStream.write(formatMessage(args)); originalLog(...args); };
    console.error = (...args: unknown[]) => { logStream.write(formatMessage(['[ERROR]', ...args])); originalError(...args); };
    console.warn = (...args: unknown[]) => { logStream.write(formatMessage(['[WARN]', ...args])); originalWarn(...args); };
  }

  if (metadata) return actualLogPath;
}

/** console を経由せず、初期化済みプロセスログへだけ書き込む。 */
export function writeLogRedirect(...args: unknown[]): void {
  activeLogStream?.write(formatMessage(args));
}

function formatMessage(args: unknown[]): string {
  const timestamp = new Date().toISOString();
  const message = args.map(a =>
    typeof a === 'string' ? a : JSON.stringify(a, null, 2)
  ).join(' ');
  return `[${timestamp}] ${message}\n`;
}

/**
 * プロセス識別付きローテーションログを作る。
 * CLI の起動記録など、console 全体を差し替えない用途でも利用できる。
 */
export function createProcessLogStream(
  basePath: string,
  metadata: ProcessLogMetadata,
): { logPath: string; stream: RotatingWriteStream } {
  const startedAt = metadata.startedAt ?? new Date().toISOString();
  const instanceId = randomUUID();
  const logPath = processLogPath(basePath, metadata.role, process.pid, startedAt, instanceId);
  mkdirSync(path.dirname(logPath), { recursive: true });

  const processInfo = {
    role: metadata.role,
    pid: process.pid,
    startedAt,
    version: metadata.version,
    projectRoot: metadata.projectRoot,
    logPath,
    instanceId,
  };
  const header = `[${startedAt}] search-docs process start ${JSON.stringify(processInfo)}\n`;
  pruneInactiveProcessLogs(basePath);
  return {
    logPath,
    stream: new RotatingWriteStream(logPath, { header }),
  };
}

function processLogPath(
  basePath: string,
  role: ProcessLogMetadata['role'],
  pid: number,
  startedAt: string,
  instanceId: string,
): string {
  const extension = path.extname(basePath) || '.log';
  const baseName = path.basename(basePath, path.extname(basePath));
  const timestamp = new Date(startedAt).toISOString().replace(/[-:.]/g, '');
  const fileName = `${baseName}.${role}.${pid}.${timestamp}.${instanceId}${extension}`;
  return path.join(path.dirname(basePath), fileName);
}

function pruneInactiveProcessLogs(basePath: string): void {
  const directory = path.dirname(basePath);
  const extension = path.extname(basePath) || '.log';
  const baseName = path.basename(basePath, path.extname(basePath));
  const expression = new RegExp(
    `^${escapeRegExp(baseName)}\\.(cli|mcp|server)\\.(\\d+)\\.\\d{8}T\\d{9}Z\\.[0-9a-f-]{36}${escapeRegExp(extension)}(?:\\.[1-3])?$`,
  );

  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    // 整理に失敗しても、既存ログを巻き込んだり起動を妨げたりしない。
    return;
  }

  const groups = new Map<string, { pid: number; paths: string[]; modifiedAt: number }>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = expression.exec(entry.name);
    if (!match) continue;

    const groupName = entry.name.replace(/\.[1-3]$/, '');
    const filePath = path.join(directory, entry.name);
    let group = groups.get(groupName);
    if (!group) {
      group = { pid: Number(match[2]), paths: [], modifiedAt: 0 };
      groups.set(groupName, group);
    }
    group.paths.push(filePath);
    try {
      group.modifiedAt = Math.max(group.modifiedAt, statSync(filePath).mtimeMs);
    } catch {
      // ファイルが同時に消えた場合は次回の整理に任せる。
    }
  }

  const inactive = [...groups.entries()]
    .filter(([, group]) => !isProcessAlive(group.pid))
    .sort((left, right) => right[1].modifiedAt - left[1].modifiedAt);

  for (const [, group] of inactive.slice(MAX_RETAINED_INACTIVE_PROCESS_LOGS)) {
    for (const filePath of group.paths) {
      try {
        unlinkSync(filePath);
      } catch {
        // 同時に整理された場合や権限不足では、次回の起動時に再試行する。
      }
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // 権限不足など、生存を否定できない場合は安全側に倒す。
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

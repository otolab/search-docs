/**
 * ログリダイレクト設定
 */

import * as path from 'path';
import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  type Dirent,
} from 'fs';
import { Writable } from 'node:stream';
import { RotatingWriteStream } from './rotating-log.js';

const MAX_RETAINED_INACTIVE_PROCESS_LOGS = 10;
let activeLogWriter: ((message: string) => void) | undefined;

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
  activeLogWriter = message => logStream.write(message);

  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;

  if (metadata?.role === 'mcp') {
    const consoleOutput = createConsoleOutput(message => logStream.write(message));
    const consoleErrorOutput = createConsoleOutput(
      message => logStream.write(message),
      process.stdout.isTTY ? process.stderr : undefined,
    );
    Object.assign(console, new Console({
      stdout: consoleOutput,
      stderr: consoleErrorOutput,
    }));
  }

  console.log = (...args: unknown[]) => { logStream.write(formatMessage(args)); };
  console.error = (...args: unknown[]) => { logStream.write(formatMessage(['[ERROR]', ...args])); };
  console.warn = (...args: unknown[]) => { logStream.write(formatMessage(['[WARN]', ...args])); };

  // フォアグラウンドモードではコンソールにも出力
  if (process.stdout.isTTY) {
    console.log = (...args: unknown[]) => {
      logStream.write(formatMessage(args));
      // MCP の stdout は JSON-RPC 用なので、TTY 接続でもログを流さない。
      if (metadata?.role !== 'mcp') originalLog(...args);
    };
    console.error = (...args: unknown[]) => { logStream.write(formatMessage(['[ERROR]', ...args])); originalError(...args); };
    console.warn = (...args: unknown[]) => { logStream.write(formatMessage(['[WARN]', ...args])); originalWarn(...args); };
  }

  if (metadata) return actualLogPath;
}

/**
 * Docker MCP用。プロセスログファイルを作らず、consoleとdebugLogをstderrへ送り、
 * Docker logging driverに収集させる。
 */
export function setupStderrLogRedirect(metadata: ProcessLogMetadata): void {
  const startedAt = metadata.startedAt ?? new Date().toISOString();
  activeLogWriter = message => { process.stderr.write(message); };

  const dockerOutput = createConsoleOutput(message => process.stderr.write(message));
  Object.assign(console, new Console({
    stdout: dockerOutput,
    stderr: dockerOutput,
  }));

  const processInfo = {
    role: metadata.role,
    pid: process.pid,
    startedAt,
    version: metadata.version,
    projectRoot: metadata.projectRoot,
    logDestination: 'docker-stderr',
  };
  writeLogRedirect(`search-docs process start ${JSON.stringify(processInfo)}`);
}

/** console を経由せず、初期化済みプロセスログへだけ書き込む。 */
export function writeLogRedirect(...args: unknown[]): void {
  activeLogWriter?.(formatMessage(args));
}

function createConsoleOutput(
  write: (message: string) => void,
  mirror?: NodeJS.WriteStream,
): Writable {
  return new Writable({
    write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      for (const part of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
        const line = part.endsWith('\n') ? part.slice(0, -1) : part;
        write(formatMessage([line]));
      }
      if (mirror) mirror.write(text, callback);
      else callback();
    },
  });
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
    `^${escapeRegExp(baseName)}\\.(cli|mcp|server)\\.(\\d+)\\.(\\d{8}T\\d{9}Z)\\.[0-9a-f-]{36}${escapeRegExp(extension)}(?:\\.[1-3])?$`,
  );

  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    // 整理に失敗しても、既存ログを巻き込んだり起動を妨げたりしない。
    return;
  }

  const groups = new Map<string, {
    pid: number;
    startedAt: number;
    paths: string[];
    modifiedAt: number;
  }>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = expression.exec(entry.name);
    if (!match) continue;

    const groupName = entry.name.replace(/\.[1-3]$/, '');
    const filePath = path.join(directory, entry.name);
    let group = groups.get(groupName);
    if (!group) {
      const startedAt = parseProcessLogTimestamp(match[3]);
      if (startedAt === undefined) continue;
      group = { pid: Number(match[2]), startedAt, paths: [], modifiedAt: 0 };
      groups.set(groupName, group);
    }
    group.paths.push(filePath);
    try {
      group.modifiedAt = Math.max(group.modifiedAt, statSync(filePath).mtimeMs);
    } catch {
      // ファイルが同時に消えた場合は次回の整理に任せる。
    }
  }

  const processStartTimes = new Map<number, number | undefined>();
  const inactive = [...groups.entries()]
    .filter(([, group]) => !isProcessLogFromLiveProcess(group.pid, group.startedAt, processStartTimes))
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

function isProcessLogFromLiveProcess(
  pid: number,
  logStartedAt: number,
  processStartTimes: Map<number, number | undefined>,
): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    // EPERMでもPIDだけでは別プロセスへの再利用を見分けられないため、OSの開始時刻を調べる。
  }

  let processStartedAt: number | undefined;
  if (processStartTimes.has(pid)) {
    processStartedAt = processStartTimes.get(pid);
  } else {
    processStartedAt = getProcessStartTime(pid);
    processStartTimes.set(pid, processStartedAt);
  }

  // 開始時刻を取得できない場合は、稼働中のログを誤って消さないよう保持する。
  // psの時刻は秒単位なので、同じ秒に見えるログも保守的に稼働中として扱う。
  return processStartedAt === undefined || logStartedAt >= processStartedAt;
}

let linuxClockTicksPerSecond: number | null | undefined;

function getProcessStartTime(pid: number): number | undefined {
  if (process.platform === 'linux') return getLinuxProcessStartTime(pid);

  const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error || result.status !== 0) return undefined;

  const startedAt = Date.parse(result.stdout.trim());
  return Number.isFinite(startedAt) ? startedAt : undefined;
}

function getLinuxProcessStartTime(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm欄には空白や括弧も含まれうるため、最後の`)`以降をフィールドとして読む。
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    const startTicks = Number(fields[19]); // proc_pid_statの22番目のフィールド
    const uptimeSeconds = Number(readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]);
    const clockTicksPerSecond = getLinuxClockTicksPerSecond();
    if (
      !Number.isFinite(startTicks)
      || !Number.isFinite(uptimeSeconds)
      || clockTicksPerSecond === undefined
    ) return undefined;

    // /proc/uptimeは1/100秒精度なので余裕を引き、稼働中を誤って新しいPIDと判定しない。
    return Date.now() - uptimeSeconds * 1000 + (startTicks / clockTicksPerSecond) * 1000 - 100;
  } catch {
    return undefined;
  }
}

function getLinuxClockTicksPerSecond(): number | undefined {
  if (linuxClockTicksPerSecond === undefined) {
    const result = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' });
    const parsed = Number(result.stdout?.trim());
    linuxClockTicksPerSecond = !result.error && result.status === 0 && parsed > 0
      ? parsed
      : null;
  }
  return linuxClockTicksPerSecond ?? undefined;
}

function parseProcessLogTimestamp(timestamp: string): number | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(timestamp);
  if (!match) return undefined;

  const startedAt = Date.parse(
    `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`,
  );
  return Number.isFinite(startedAt) ? startedAt : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

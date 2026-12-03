import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';

/**
 * 標準配置の linked worktree だけを認識する。判断できなければ起点を変えない。
 * Git コマンドは不要だが、両 worktree と管理領域が同じパスで見える必要がある。
 */
export async function resolveWorktreeStart(start: string): Promise<string> {
  const original = path.resolve(start);
  // 探索だけ実パスで行い、非 worktree や判定不能時は元の起点を維持する。
  let directory: string;
  try {
    directory = await realpath(original);
  } catch {
    directory = original;
  }
  while (true) {
    const marker = path.join(directory, '.git');
    let entry;
    try {
      entry = await lstat(marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        warn(marker, error);
        return original;
      }
    }
    if (entry) {
      try {
        if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(marker)).isDirectory())) return original;
        if (!entry.isFile() && !entry.isSymbolicLink()) return original;
        return await resolveMarker(directory, marker, original);
      } catch (error) {
        warn(marker, error);
        return original;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return original;
    directory = parent;
  }
}

async function resolveMarker(directory: string, marker: string, original: string): Promise<string> {
  try {
    const content = await readFile(marker, 'utf8');
    const match = /^gitdir: (.+)\s*$/i.exec(content.trim());
    if (!match) throw new Error('invalid .git file');
    const gitdir = await realpath(path.resolve(directory, match[1]));
    let commonText: string;
    try {
      commonText = (await readFile(path.join(gitdir, 'commondir'), 'utf8')).trim();
    } catch (error) {
      // submodule や別置き gitdir は通常 commondir を持たない。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && path.basename(path.dirname(gitdir)) !== 'worktrees') return original;
      throw error;
    }
    if (!commonText) throw new Error('empty commondir');
    const common = await realpath(path.resolve(gitdir, commonText));
    const worktrees = await realpath(path.join(common, 'worktrees'));
    if (path.dirname(gitdir) !== worktrees || path.basename(common) !== '.git') {
      throw new Error('unsupported worktree metadata layout');
    }
    const main = path.dirname(common);
    if (!(await stat(path.join(main, '.git'))).isDirectory() || await realpath(path.join(main, '.git')) !== common) {
      throw new Error('main worktree .git does not match commondir');
    }
    const config = await readFile(path.join(common, 'config'), 'utf8');
    if (isBareRepository(config)) throw new Error('bare repository has no main worktree');
    const backlink = (await readFile(path.join(gitdir, 'gitdir'), 'utf8')).trim();
    if (!backlink || await realpath(path.resolve(gitdir, backlink)) !== await realpath(marker)) {
      throw new Error('worktree backlink does not match .git');
    }
    return main;
  } catch (error) {
    warn(marker, error);
    return original;
  }
}

function isBareRepository(config: string): boolean {
  let core = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]/.exec(line);
    if (section) core = section[1].trim().toLowerCase() === 'core';
    else if (core && /^\s*bare(?:\s*=\s*"?(?:true|yes|on|1)"?)?\s*(?:[;#].*)?$/i.test(line)) return true;
  }
  return false;
}

function warn(marker: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`[search-docs] Cannot resolve main worktree from ${marker}: ${reason}. Using the original directory; a separate index may be created.`);
}

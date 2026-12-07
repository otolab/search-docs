import { lstat } from 'node:fs/promises';
import * as path from 'node:path';

const unstableOwners = new Set<string>();

export class WriteAdmissionClosedError extends Error {
  constructor() {
    super('DB が不安定状態または保守中のため書き込みを拒否しました');
    this.name = 'WriteAdmissionClosedError';
  }
}

export function activateUnstableOwner(directory: string): void {
  unstableOwners.add(path.resolve(directory));
}

export function deactivateUnstableOwner(directory: string): void {
  unstableOwners.delete(path.resolve(directory));
}

export function isUnstableOwner(directory: string): boolean {
  return unstableOwners.has(path.resolve(directory));
}

export async function isWriteAdmissionOpen(directory: string): Promise<boolean> {
  const managementPath = path.resolve(directory);
  for (const target of [path.join(managementPath, 'exclusive'), path.join(managementPath, 'incomplete')]) {
    try {
      const info = await lstat(target);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error(`不安定状態 marker が不正です: ${target}`);
      }
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return true;
}

/** 保守排他の外から来た書き込みは、LanceDB に渡す前に拒否する。 */
export async function assertWriteAdmitted(directory: string, owner = false): Promise<void> {
  const managementPath = path.resolve(directory);
  const isOwner = owner && isUnstableOwner(managementPath);

  if (owner && !isOwner) {
    throw new Error('不安定操作の排他を確認できないため書き込みを拒否しました');
  }

  const stable = await isWriteAdmissionOpen(managementPath);

  if (!stable && !isOwner) throw new WriteAdmissionClosedError();
  if (isOwner && stable) {
    throw new Error('不安定操作の marker が見つからないため書き込みを拒否しました');
  }
}

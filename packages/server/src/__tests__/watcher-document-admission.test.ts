import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '@search-docs/db-engine';
import { FileStorage } from '@search-docs/storage';
import { DEFAULT_CONFIG } from '@search-docs/types';
import { WatcherProcess } from '../watcher/watcher-process.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'watcher-admission-'));
  const control = path.join(root, 'control');
  await writeFile(path.join(root, 'doc.md'), '# source');
  const db = new DBEngine({ dbPath: path.join(root, 'index'), maintenancePath: control });
  const storage = new FileStorage({ basePath: path.join(root, 'documents') });
  const config = {
    ...DEFAULT_CONFIG,
    project: { ...DEFAULT_CONFIG.project, root },
    watcher: { ...DEFAULT_CONFIG.watcher, enabled: false },
    worker: { ...DEFAULT_CONFIG.worker, enabled: false },
  };
  const watcher = new WatcherProcess(config, storage, db);
  const internal = watcher as unknown as {
    writerState: string;
    handleFileChange(event: { type: 'add' | 'change'; path: string; timestamp: Date }): Promise<void>;
    indexDocument(filePath: string): Promise<{ success: boolean }>;
  };
  internal.writerState = 'watching';
  return { root, control, db, storage, internal };
}

describe('文書書込み前の UNSTABLE 入口確認', () => {
  it.each(['add', 'change', 'startup index'] as const)('%s は marker を確認したら save と request を開始せず停止する', async mode => {
    const f = await fixture();
    try {
      await mkdir(path.join(f.control, 'incomplete'), { recursive: true });
      const save = vi.spyOn(f.storage, 'save');
      const request = vi.spyOn(f.db, 'createIndexRequest');
      const result = mode === 'startup index'
        ? f.internal.indexDocument('doc.md')
        : f.internal.handleFileChange({ type: mode, path: 'doc.md', timestamp: new Date() });
      await expect(result).rejects.toMatchObject({ name: 'WriteAdmissionClosedError' });
      expect(save).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(f.internal.writerState).toBe('sleeping');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each(['add', 'startup index'] as const)('%s は安定時に従来どおり save と request を行う', async mode => {
    const f = await fixture();
    try {
      const request = vi.spyOn(f.db, 'createIndexRequest').mockResolvedValue({} as never);
      const result = mode === 'startup index'
        ? f.internal.indexDocument('doc.md')
        : f.internal.handleFileChange({ type: mode, path: 'doc.md', timestamp: new Date() });
      await result;
      expect((await f.storage.get('doc.md'))?.content).toBe('# source');
      expect(request).toHaveBeenCalledOnce();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('入口確認後に marker が現れる競合は DB write 側で拒否する', async () => {
    const f = await fixture();
    try {
      const save = f.storage.save.bind(f.storage);
      vi.spyOn(f.storage, 'save').mockImplementation(async (key, document) => {
        await save(key, document);
        await mkdir(path.join(f.control, 'incomplete'), { recursive: true });
      });
      await expect(f.internal.handleFileChange({ type: 'add', path: 'doc.md', timestamp: new Date() }))
        .rejects.toMatchObject({ name: 'WriteAdmissionClosedError' });
      expect((await f.storage.get('doc.md'))?.content).toBe('# source');
      expect(f.internal.writerState).toBe('sleeping');
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

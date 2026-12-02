import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DBEngine } from '../index.js';

const injection = vi.hoisted(() => ({ path: '', attempts: 0 }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
    if (String(args[0]) === injection.path) { injection.attempts++; throw Object.assign(new Error('injected EROFS'), { code: 'EROFS' }); }
    return await actual.mkdir(...args);
  } };
});

it.each([false, true])('read-only connect does not create the EROFS management directory (skipInitModel=%s)', async skipInitModel => {
  const root = await mkdtemp(path.join(tmpdir(), 'rereview-erofs-'));
  const index = path.join(root, 'custom-db');
  await mkdir(index);
  injection.path = path.join(root, '.custom-db.search-docs-maintenance');
  const engine = new DBEngine({ dbPath: index, readOnly: true });
  const internal = engine as unknown as { preflightInitialization(): Promise<unknown> };
  const preflight = vi.spyOn(internal, 'preflightInitialization').mockResolvedValue({ coreReady: true, requiresInitialization: false, success: true, model_name: 'test', dimension: 2 });
  try {
    await engine.connect({ skipInitModel });
    expect(injection.attempts).toBe(0);
  } finally {
    injection.path = '';
    injection.attempts = 0;
    preflight.mockRestore();
    await engine.disconnect();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

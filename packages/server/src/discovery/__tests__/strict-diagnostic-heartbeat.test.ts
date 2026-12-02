import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DEFAULT_CONFIG } from '@search-docs/types';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  heartbeat: vi.fn(),
  indexed: vi.fn(),
  pending: vi.fn(),
  strictLock: vi.fn(),
  dbOptions: vi.fn(),
}));

vi.mock('@search-docs/db-engine', () => ({
  strictMaintenanceLock: mocks.strictLock,
  DBEngine: class {
    constructor(options: unknown) { mocks.dbOptions(options); }
    connect = mocks.connect;
    disconnect = mocks.disconnect;
    getWriterHeartbeat = mocks.heartbeat;
    getIndexedPaths = mocks.indexed;
    getPathsWithStatus = mocks.pending;
  },
  UnconfirmedProcessStopError: class extends Error {},
}));

import { diagnoseStrictConfig } from '../strict-diagnostic.js';

describe('strict heartbeat diagnosis', () => {
  let root = '';
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    vi.resetAllMocks();
  });
  beforeEach(() => {
    mocks.strictLock.mockResolvedValue({ managementPath: '/test/.search-docs-maintenance' });
  });

  it('rejects an unreadable heartbeat except when explicitly selected for force repair', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'strict-heartbeat-'));
    await mkdir(path.join(root, '.search-docs/index'), { recursive: true });
    await mkdir(path.join(root, '.search-docs/documents'));
    const config = {
      ...DEFAULT_CONFIG,
      project: { ...DEFAULT_CONFIG.project, root },
      files: { ...DEFAULT_CONFIG.files, sources: [] },
    };
    mocks.connect.mockResolvedValue(undefined);
    mocks.disconnect.mockResolvedValue(undefined);
    mocks.indexed.mockResolvedValue([]);
    mocks.pending.mockResolvedValue([]);
    mocks.heartbeat.mockRejectedValue(new Error('heartbeat unreadable'));

    await expect(diagnoseStrictConfig(config)).rejects.toThrow('heartbeat unreadable');
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.dbOptions).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
    expect(mocks.dbOptions.mock.calls[0][0]).not.toHaveProperty('maintenanceLock');
    expect(mocks.strictLock).not.toHaveBeenCalled();
    await expect(diagnoseStrictConfig(config, { skipTable: 'writer_heartbeat' })).resolves.toBeUndefined();
    expect(mocks.heartbeat).toHaveBeenCalledOnce();
  });

  it('retries a required table that is still being created, then completes diagnosis', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'strict-heartbeat-retry-'));
    await mkdir(path.join(root, '.search-docs/index'), { recursive: true });
    await mkdir(path.join(root, '.search-docs/documents'));
    const config = {
      ...DEFAULT_CONFIG,
      project: { ...DEFAULT_CONFIG.project, root },
      files: { ...DEFAULT_CONFIG.files, sources: [] },
    };
    mocks.connect.mockResolvedValue(undefined);
    mocks.disconnect.mockResolvedValue(undefined);
    mocks.heartbeat
      .mockRejectedValueOnce(new Error("Table 'writer_heartbeat' was not found"))
      .mockRejectedValueOnce(new Error("Table 'writer_heartbeat' was not found"))
      .mockResolvedValue(undefined);
    mocks.indexed.mockResolvedValue([]);
    mocks.pending.mockResolvedValue([]);

    await expect(diagnoseStrictConfig(config)).resolves.toBeUndefined();
    expect(mocks.heartbeat).toHaveBeenCalledTimes(3);
    expect(mocks.disconnect).toHaveBeenCalledTimes(3);
  });

  it('still fails closed after bounded retries for a persistently missing required table', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'strict-heartbeat-missing-'));
    await mkdir(path.join(root, '.search-docs/index'), { recursive: true });
    await mkdir(path.join(root, '.search-docs/documents'));
    const config = {
      ...DEFAULT_CONFIG,
      project: { ...DEFAULT_CONFIG.project, root },
      files: { ...DEFAULT_CONFIG.files, sources: [] },
    };
    mocks.connect.mockResolvedValue(undefined);
    mocks.disconnect.mockResolvedValue(undefined);
    mocks.heartbeat.mockRejectedValue(new Error("Table 'writer_heartbeat' was not found"));

    await expect(diagnoseStrictConfig(config)).rejects.toThrow("Table 'writer_heartbeat' was not found");
    expect(mocks.heartbeat).toHaveBeenCalledTimes(5);
    expect(mocks.disconnect).toHaveBeenCalledTimes(5);
  });
});

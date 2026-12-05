import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../server.js';
import { ReadOnlyProcessStopError } from '@search-docs/db-engine';

const mocks = vi.hoisted(() => ({
  resolveConfig: vi.fn(),
  dbEngineConstructor: vi.fn(),
  dbEngineConnect: vi.fn(),
  dbEngineDisconnect: vi.fn(),
  embeddingServerConstructor: vi.fn(),
  searchServerConstructor: vi.fn(),
  jsonRpcConstructor: vi.fn(),
  watcherConstructor: vi.fn(),
  readPidFile: vi.fn(),
  writePidFile: vi.fn(),
  deletePidFile: vi.fn(),
  isProcessAlive: vi.fn(),
  setupLogRedirect: vi.fn(),
  strictMaintenanceLock: vi.fn(),
  diagnoseStrictConfig: vi.fn(),
  mkdir: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdir: mocks.mkdir,
}));
vi.mock('@search-docs/config', () => ({
  ConfigLoader: { resolve: mocks.resolveConfig },
}));
vi.mock('@search-docs/storage', () => ({
  FileStorage: vi.fn(),
}));
vi.mock('@search-docs/db-engine', async importOriginal => ({
  ...await importOriginal<typeof import('@search-docs/db-engine')>(),
  DBEngine: mocks.dbEngineConstructor,
  strictMaintenanceLock: mocks.strictMaintenanceLock,
}));
vi.mock('../../index.js', () => ({
  SearchDocsServer: mocks.searchServerConstructor,
  JsonRpcServer: mocks.jsonRpcConstructor,
  WatcherProcess: mocks.watcherConstructor,
  EmbeddingServerProcess: mocks.embeddingServerConstructor,
  diagnoseStrictConfig: mocks.diagnoseStrictConfig,
}));
vi.mock('../../utils/pid.js', () => ({
  writePidFile: mocks.writePidFile,
  deletePidFile: mocks.deletePidFile,
  readPidFile: mocks.readPidFile,
  isProcessAlive: mocks.isProcessAlive,
}));
vi.mock('../../utils/log-redirect.js', () => ({
  setupLogRedirect: mocks.setupLogRedirect,
}));

describe('server startup cleanup', () => {
  const embeddingServer = {
    start: vi.fn(),
    stop: vi.fn(),
  };
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mocks.dbEngineConstructor.mockImplementation(function () {
      return {
        connect: mocks.dbEngineConnect,
        disconnect: mocks.dbEngineDisconnect,
      };
    });
    mocks.dbEngineConnect.mockResolvedValue(undefined);
    mocks.dbEngineDisconnect.mockResolvedValue(undefined);
    mocks.embeddingServerConstructor.mockImplementation(function () { return embeddingServer; });
    embeddingServer.start.mockResolvedValue('http://localhost:24281');
    embeddingServer.stop.mockResolvedValue(undefined);
    mocks.strictMaintenanceLock.mockResolvedValue({});
    mocks.diagnoseStrictConfig.mockResolvedValue(undefined);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.resolveConfig.mockResolvedValue({
      config: {
        project: { name: 'test-project' },
        indexing: { embeddingUrl: undefined, vectorDimension: 256 },
        worker: { maxBatchTokens: 4000, pythonMaxMemoryMB: undefined, memoryCheckIntervalMs: undefined },
        server: { host: '127.0.0.1', port: 24280 },
        storage: { indexPath: '.search-docs/index', documentsPath: '.search-docs/documents' },
      },
      configPath: '/tmp/test-project/.search-docs.json',
      projectRoot: '/tmp/test-project',
    });
    mocks.readPidFile.mockResolvedValue(null);
    mocks.isProcessAlive.mockReturnValue(true);
    mocks.deletePidFile.mockResolvedValue(undefined);
    mocks.writePidFile.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('stops the local embedding child when later server startup checks fail', async () => {
    const beforeSigintListeners = process.listenerCount('SIGINT');
    const beforeSigtermListeners = process.listenerCount('SIGTERM');
    mocks.diagnoseStrictConfig
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('startup validation failed'));

    await main();

    expect(embeddingServer.start).toHaveBeenCalledOnce();
    expect(embeddingServer.start.mock.invocationCallOrder[0]).toBeLessThan(mocks.mkdir.mock.invocationCallOrder[0]);
    expect(embeddingServer.stop).toHaveBeenCalledOnce();
    expect(mocks.dbEngineConnect).toHaveBeenCalledOnce();
    expect(mocks.dbEngineDisconnect).toHaveBeenCalledOnce();
    expect(mocks.writePidFile).toHaveBeenCalledOnce();
    expect(mocks.deletePidFile).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigintListeners);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigtermListeners);
  });

  it.each(['stop', 'nested-stop'] as const)('classifies diagnostic %s failure at startup', async mode => {
    const stop = new ReadOnlyProcessStopError(new Error('stop failed'));
    const failure = mode === 'stop' ? stop : new Error('wrapper', { cause: new AggregateError([new Error('diagnosis failed'), stop]) });
    mocks.diagnoseStrictConfig.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await main();
    expect(log).toHaveBeenCalledWith('Failed to start server:', failure);
    expect(mocks.dbEngineDisconnect).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it.each(['stop', 'nested-stop'] as const)('classifies diagnostic %s failure on HTTP promotion', async mode => {
    const stop = new ReadOnlyProcessStopError(new Error('stop failed'));
    const failure = mode === 'stop' ? stop : new Error('wrapper', { cause: new AggregateError([new Error('diagnosis failed'), stop]) });
    mocks.diagnoseStrictConfig.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    let promote!: () => Promise<void>;
    let unsafe!: (error: unknown) => void;
    mocks.searchServerConstructor.mockImplementation(function () { return { setWatcherProcess: vi.fn() }; });
    const jsonRpc = { start: vi.fn(), stop: vi.fn() };
    mocks.jsonRpcConstructor.mockImplementation(function () { return jsonRpc; });
    mocks.watcherConstructor.mockImplementation(function (_config, _storage, _db, check, onUnsafe) {
      promote = check;
      unsafe = onUnsafe;
      return { start: vi.fn(), stop: vi.fn() };
    });
    const beforeInt = process.listeners('SIGINT');
    const beforeTerm = process.listeners('SIGTERM');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await main();
      await expect(promote()).rejects.toBe(failure);
      unsafe(failure);
      await vi.waitFor(() => expect(embeddingServer.stop).toHaveBeenCalled());
      expect(log).toHaveBeenCalledWith('安全性を確認できないためサービスを停止します:', failure);
        expect(jsonRpc.stop).toHaveBeenCalledOnce();
      } finally {
      for (const listener of process.listeners('SIGINT')) if (!beforeInt.includes(listener)) process.removeListener('SIGINT', listener);
      for (const listener of process.listeners('SIGTERM')) if (!beforeTerm.includes(listener)) process.removeListener('SIGTERM', listener);
    }
  });

  it('reports readOnly child cleanup failure', async () => {
    const stop = new ReadOnlyProcessStopError(new Error('readonly stop failed'));
    mocks.diagnoseStrictConfig.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('startup validation failed'));
    mocks.dbEngineDisconnect.mockRejectedValueOnce(stop);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await main();
    expect(log).toHaveBeenCalledWith('Failed to clean up after server startup failure:', expect.objectContaining({ errors: [stop] }));
    expect(process.exitCode).toBe(1);
  });

  it('reports an unconfirmed database worker stop', async () => {
    mocks.diagnoseStrictConfig
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('startup validation failed'));
    mocks.dbEngineDisconnect.mockRejectedValueOnce(new Error('worker stop unconfirmed'));
    await main();
    expect(embeddingServer.start).toHaveBeenCalledOnce();
    expect(embeddingServer.stop).toHaveBeenCalledOnce();
    expect(mocks.dbEngineConnect).toHaveBeenCalledOnce();
    expect(mocks.dbEngineDisconnect).toHaveBeenCalledOnce();
    expect(mocks.deletePidFile).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../server.js';

const mocks = vi.hoisted(() => ({
  resolveConfig: vi.fn(),
  dbEngineConstructor: vi.fn(),
  dbEngineConnect: vi.fn(),
  dbEngineDisconnect: vi.fn(),
  dbEngineReleaseStorageRegistration: vi.fn(),
  embeddingServerConstructor: vi.fn(),
  readPidFile: vi.fn(),
  writePidFile: vi.fn(),
  deletePidFile: vi.fn(),
  isProcessAlive: vi.fn(),
  setupLogRedirect: vi.fn(),
  releaseRegistration: vi.fn(),
  releasePreparationRegistration: vi.fn(),
  acquirePreparationRegistration: vi.fn(),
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
vi.mock('@search-docs/db-engine', () => ({
  DBEngine: mocks.dbEngineConstructor,
  strictMaintenanceLock: mocks.strictMaintenanceLock,
  UnconfirmedProcessStopError: class extends Error {},
}));
vi.mock('../../index.js', () => ({
  SearchDocsServer: vi.fn(),
  JsonRpcServer: vi.fn(),
  WatcherProcess: vi.fn(),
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
  let storageRegistrationHeld = false;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    storageRegistrationHeld = false;
    mocks.dbEngineConstructor.mockImplementation(function () {
      return {
        connect: mocks.dbEngineConnect,
        disconnect: mocks.dbEngineDisconnect,
        releaseStorageRegistration: mocks.dbEngineReleaseStorageRegistration,
      };
    });
    mocks.dbEngineConnect.mockImplementation(() => {
      storageRegistrationHeld = true;
    });
    mocks.dbEngineDisconnect.mockImplementation(async () => {
      await mocks.dbEngineReleaseStorageRegistration();
    });
    mocks.dbEngineReleaseStorageRegistration.mockImplementation(async () => {
      if (!storageRegistrationHeld) return;
      await mocks.releaseRegistration();
      storageRegistrationHeld = false;
    });
    mocks.embeddingServerConstructor.mockImplementation(function () { return embeddingServer; });
    embeddingServer.start.mockResolvedValue('http://localhost:24281');
    embeddingServer.stop.mockResolvedValue(undefined);
    mocks.releaseRegistration.mockResolvedValue(undefined);
    mocks.releasePreparationRegistration.mockResolvedValue(undefined);
    mocks.acquirePreparationRegistration.mockResolvedValue(mocks.releasePreparationRegistration);
    mocks.strictMaintenanceLock.mockResolvedValue({ acquireSharedAfterExclusiveWait: mocks.acquirePreparationRegistration });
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
    expect(embeddingServer.start.mock.invocationCallOrder[0]).toBeLessThan(mocks.acquirePreparationRegistration.mock.invocationCallOrder[0]);
    expect(mocks.acquirePreparationRegistration.mock.invocationCallOrder[0]).toBeLessThan(mocks.mkdir.mock.invocationCallOrder[0]);
    expect(mocks.releasePreparationRegistration).toHaveBeenCalledOnce();
    expect(embeddingServer.stop).toHaveBeenCalledOnce();
    expect(mocks.dbEngineConnect).toHaveBeenCalledOnce();
    expect(mocks.dbEngineDisconnect).toHaveBeenCalledOnce();
    expect(mocks.releaseRegistration).toHaveBeenCalledOnce();
    expect(mocks.writePidFile).toHaveBeenCalledOnce();
    expect(mocks.deletePidFile).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigintListeners);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigtermListeners);
  });

  it('retains registration when the database worker stop is unconfirmed', async () => {
    mocks.diagnoseStrictConfig
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('startup validation failed'));
    mocks.dbEngineDisconnect.mockRejectedValueOnce(new Error('worker stop unconfirmed'));
    await main();
    expect(embeddingServer.start).toHaveBeenCalledOnce();
    expect(embeddingServer.stop).toHaveBeenCalledOnce();
    expect(mocks.dbEngineConnect).toHaveBeenCalledOnce();
    expect(mocks.dbEngineDisconnect).toHaveBeenCalledOnce();
    expect(mocks.releaseRegistration).not.toHaveBeenCalled();
    expect(mocks.deletePidFile).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });
});

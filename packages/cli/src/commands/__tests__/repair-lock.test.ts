import { describe, expect, it, vi, afterEach } from 'vitest';
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), diagnose: vi.fn(), connect: vi.fn(), repair: vi.fn(), disconnect: vi.fn(), options: vi.fn(), lock: vi.fn() }));
vi.mock('@search-docs/config', () => ({ ConfigLoader: { resolve: mocks.resolve } }));
vi.mock('@search-docs/server', () => ({ diagnoseStrictConfig: mocks.diagnose }));
vi.mock('@search-docs/db-engine', () => ({
  strictMaintenanceLock: mocks.lock,
  DBEngine: class {
    constructor(options: unknown) { mocks.options(options); }
    connect = mocks.connect; repairTables = mocks.repair; disconnect = mocks.disconnect;
  },
}));
import { executeMaintenanceRepair } from '../maintenance/repair.js';
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
function setup() {
  mocks.resolve.mockResolvedValue({ projectRoot: '/project', config: { storage: { indexPath: '.search-docs/index', documentsPath: '.search-docs/documents' } } });
  mocks.diagnose.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue(undefined);
  mocks.repair.mockResolvedValue({ tables: {}, repairedCount: 0 });
  mocks.disconnect.mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
}
describe('repair の無登録診断', () => {
  it('readOnly worker で診断し登録せず停止する', async () => {
    setup();
    await executeMaintenanceRepair({});
    expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
    expect(mocks.diagnose.mock.invocationCallOrder[0]).toBeLessThan(mocks.connect.mock.invocationCallOrder[0]);
    expect(mocks.repair).toHaveBeenCalledOnce();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.lock).not.toHaveBeenCalled();
  });
  it('診断失敗時は接続と repair を行わず cleanup する', async () => {
    setup();
    mocks.diagnose.mockRejectedValue(new Error('読取不可'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(executeMaintenanceRepair({})).rejects.toThrow('exit');
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.repair).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.lock).not.toHaveBeenCalled();
  });
  it('worker 停止失敗を報告する', async () => {
    setup();
    mocks.disconnect.mockRejectedValue(new Error('stop failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(executeMaintenanceRepair({})).rejects.toThrow('exit');
    expect(error).toHaveBeenCalledWith('Error:', 'stop failed');
    expect(mocks.lock).not.toHaveBeenCalled();
  });
});

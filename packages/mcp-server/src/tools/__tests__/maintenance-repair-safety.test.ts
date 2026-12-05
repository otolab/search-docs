import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolRegistrationContext } from '../types.js';
const mocks = vi.hoisted(() => ({ diagnose: vi.fn(), lock: vi.fn(), options: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), repair: vi.fn() }));
vi.mock('@search-docs/server', () => ({ diagnoseStrictConfig: mocks.diagnose }));
vi.mock('@search-docs/db-engine', () => ({
  strictMaintenanceLock: mocks.lock,
  DBEngine: class {
    constructor(options: unknown) { mocks.options(options); }
    connect = mocks.connect; disconnect = mocks.disconnect; repairTables = mocks.repair;
  },
}));
import { registerMaintenanceRepairTool } from '../maintenance-repair.js';
afterEach(() => { vi.clearAllMocks(); });
function setup(existing: boolean) {
  let handler: (() => Promise<unknown>) | undefined;
  const config = { storage: { indexPath: 'index', documentsPath: 'documents' } };
  const server = { registerTool: (_name: unknown, _definition: unknown, fn: () => Promise<unknown>) => { handler = fn; return {}; } };
  mocks.diagnose.mockResolvedValue(undefined); mocks.connect.mockResolvedValue(undefined); mocks.disconnect.mockResolvedValue(undefined);
  mocks.repair.mockResolvedValue({ tables: {}, repairedCount: 0 });
  const engine = { repairTables: mocks.repair };
  registerMaintenanceRepairTool({ server, systemState: { state: 'RUNNING', config, projectRoot: '/project' }, getDbEngine: () => existing ? engine : null } as unknown as ToolRegistrationContext);
  return handler!;
}
describe('MCP repair 無登録診断', () => {
  it.each([true, false])('診断失敗時は既存 DB / fallback を変更しない: existing=%s', async existing => {
    const run = setup(existing); mocks.diagnose.mockRejectedValue(new Error('unreadable'));
    await expect(run()).rejects.toThrow(/CLI/);
    expect(mocks.repair).not.toHaveBeenCalled(); expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.lock).not.toHaveBeenCalled();
  });
  it.each([true, false])('診断成功後に無登録で repair を実行する: existing=%s', async existing => {
    const run = setup(existing); await run();
    expect(mocks.diagnose.mock.invocationCallOrder[0]).toBeLessThan(mocks.repair.mock.invocationCallOrder[0]);
    expect(mocks.lock).not.toHaveBeenCalled();
    if (existing) expect(mocks.options).not.toHaveBeenCalled();
    else {
      expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
      expect(mocks.disconnect).toHaveBeenCalledOnce();
    }
  });
  it('診断停止失敗を報告し書込み接続をしない', async () => {
    const run = setup(true);
    mocks.diagnose.mockRejectedValue(new Error('readonly stop unconfirmed'));
    await expect(run()).rejects.toThrow(/修復前の診断/);
    expect(mocks.repair).not.toHaveBeenCalled();
    expect(mocks.lock).not.toHaveBeenCalled();
  });
});

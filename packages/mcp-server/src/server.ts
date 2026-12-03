#!/usr/bin/env node
/**
 * search-docs MCP Server
 * Claude Code統合用のMCPサーバ
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Command } from 'commander';
import { createRequire } from 'module';
import * as path from 'path';
import {
  setupLogRedirect,
  setupStderrLogRedirect,
  StrictSafetyError,
  writeLogRedirect,
} from '@search-docs/server';

import { detectSystemState, createService, type SystemState, type ServiceInstances } from './state.js';
import { ServerManager } from './server-manager.js';
import { refreshServiceState } from './refresh-service-state.js';
import { ServiceLifecycle, registerShutdownHandlers } from './service-lifecycle.js';
import { gateService, RequestGate } from './maintenance/request-gate.js';
import {
  registerInitTool,
  registerSystemStatusTool,
  registerSearchTool,
  registerGetDocumentTool,
  registerGetOutlineTool,
  registerIndexStatusTool,
  registerListRelatedProjectsTool,
  registerAddRelatedProjectTool,
  registerMaintenanceRepairTool,
  registerDiagnoseDuplicatesTool,
  registerIndexPurgeTool,
  type RegisteredTool,
} from './tools/index.js';
import { registerResources } from './resources/index.js';

// package.jsonからバージョンを読み込む
const require = createRequire(import.meta.url);
const packageJson = require('../package.json') as { version: string };
const VERSION = packageJson.version;
const isDebugMode = process.env.DEBUG === '1' || process.env.NODE_ENV === 'development';

/** 起動・状態判定の情報をプロセスログへ記録する */
function debugLog(message: string): void {
  const formattedMessage = `[mcp-server] ${message}`;
  if (isDebugMode) console.error(formattedMessage);
  else writeLogRedirect(formattedMessage);
}

/**
 * CLIオプション
 */
interface CLIOptions {
  projectDir?: string;
}

/**
 * コマンドライン引数を解析
 */
function parseArgs(): CLIOptions {
  const program = new Command();

  program
    .name('search-docs-mcp')
    .description('MCP Server for search-docs - Claude Code integration')
    .version(VERSION)
    .option(
      '--project-dir <path>',
      'Project directory path (optional, will auto-detect from config file if not specified)'
    )
    .parse(process.argv);

  const options = program.opts<{ projectDir?: string }>();

  return {
    projectDir: options.projectDir ? path.resolve(options.projectDir) : undefined,
  };
}

/**
 * ツールハンドル
 */
interface ToolHandles {
  init: RegisteredTool;
  systemStatus: RegisteredTool;
  search: RegisteredTool;
  getDocument: RegisteredTool;
  getOutline: RegisteredTool;
  indexStatus: RegisteredTool;
  listRelatedProjects: RegisteredTool;
  addRelatedProject: RegisteredTool;
  maintenanceRepair: RegisteredTool;
  diagnoseDuplicates: RegisteredTool;
  indexPurge: RegisteredTool;
}

/**
 * ツールの有効/無効を更新
 *
 * 現在は全ツールを常時有効にし、各ツール内で状態チェックを行う。
 * NOT_CONFIGURED状態でもadd_related_projectで関連プロジェクトを追加し、
 * 検索等を利用できるようにするため。
 *
 * TODO: Claude Codeがnotifications/tools/list_changed に対応した場合、
 * 状態に応じたenable/disable制御を有効化する。
 * 現在はClaude Codeが未対応のため、disableしてもツールリストに反映されない。
 */
function updateToolAvailability(_state: SystemState, handles: ToolHandles): void {
  debugLog(`Updating tool availability for state: ${_state}`);

  // 全ツールを常時有効にする
  // 各ツール内で状態チェックを行い、適切なエラーメッセージを返す
  handles.init.enable();
  handles.systemStatus.enable();
  handles.search.enable();
  handles.getDocument.enable();
  handles.getOutline.enable();
  handles.indexStatus.enable();
  handles.listRelatedProjects.enable();
  handles.addRelatedProject.enable();
  handles.maintenanceRepair.enable();
  handles.diagnoseDuplicates.enable();
  handles.indexPurge.enable();
  debugLog('All tools enabled (state check delegated to each tool)');
}

/**
 * メイン処理
 */
async function main() {
  // コマンドライン引数の解析
  const { projectDir } = parseArgs();

  // プロジェクトディレクトリを決定
  const cwd = projectDir || process.cwd();
  const systemState = await detectSystemState(cwd);
  const startedAt = new Date().toISOString();

  const logMetadata = {
    role: 'mcp',
    version: VERSION,
    projectRoot: systemState.projectRoot,
    startedAt,
  } as const;

  if (process.env.IS_DOCKER === 'true') {
    // Docker MCP logs belong to the container's logging driver, not a shared project file.
    setupStderrLogRedirect(logMetadata);
    if (process.env.SEARCH_DOCS_LOG_PATH) {
      console.warn(
        '[mcp-server] SEARCH_DOCS_LOG_PATH is ignored in Docker; use the Docker logging driver for MCP logs.',
      );
    }
    console.log('[mcp-server] Process log initialized: Docker logging driver (stderr)');
  } else {
    const logPath = process.env.SEARCH_DOCS_LOG_PATH
      || path.join(systemState.projectRoot, '.search-docs', 'server.log');
    const actualLogPath = setupLogRedirect(logPath, logMetadata);
    console.log(`[mcp-server] Process log initialized: ${actualLogPath}`);
  }
  debugLog(`Working directory: ${cwd}`);

  const requestGate = new RequestGate();
  let serviceInstances: ServiceInstances | null = null;

  debugLog('='.repeat(60));
  debugLog(`System state detected: ${systemState.state}`);
  debugLog(`Project root: ${systemState.projectRoot}`);
  debugLog(`Config exists: ${systemState.config ? 'YES' : 'NO'}`);
  debugLog(`Config path: ${systemState.configPath || '(none)'}`);

  // 設定があればin-processでサービスを起動
  if (systemState.state === 'RUNNING' && systemState.config) {
    debugLog('Creating in-process service...');
    try {
      serviceInstances = await createService(systemState.config, systemState.projectRoot, VERSION);
      systemState.service = gateService(serviceInstances.service, requestGate);
      debugLog('✓ In-process service created successfully');
    } catch (error) {
      debugLog(`✗ Service creation failed: ${(error as Error).message}`);
      if (error instanceof StrictSafetyError) throw error;
    }
  }
  debugLog('='.repeat(60));

  // MCPサーバの初期化
  const server = new McpServer(
    {
      name: 'search-docs',
      version: VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: [
        'search-docsはプロジェクト内のドキュメントを高速・効率的に検索するシステムです。',
        'システムの設計や背景知識を探したいときや、ドキュメントのメンテナンス時の作業を強力にアシストします。',
        'Git linked worktree では、自動判定できる場合は main worktree の checkout 内容を検索し、パスも main からの相対パスになります。起動元 worktree の変更は反映されません。',
        '判定できない場合は警告して従来の起点を使います。設定ファイルを明示指定した場合も、その設定に従います。',
        '詳しい使い方や設定はこのMCPサーバーのリソース（resources/list）を参照してください。',
      ].join('\n'),
    }
  );

  // ツールハンドルを保持する変数
  let toolHandles: ToolHandles | null = null;

  // システム状態を再検出する関数
  const lifecycle = new ServiceLifecycle(() => refreshServiceState({
    cwd, version: VERSION, systemState,
    getInstances: () => serviceInstances,
    setInstances: (instances) => { serviceInstances = instances; },
    wrapService: (service) => gateService(service, requestGate),
    onRefreshed: () => {
      if (toolHandles) updateToolAvailability(systemState.state, toolHandles);
    },
    debugLog,
  }), () => serviceInstances, (instances) => { serviceInstances = instances; });
  const refreshSystemState = () => lifecycle.refresh();

  // サーバマネージャーの作成（複数プロジェクト管理用）
  const serverManager = new ServerManager();

  // ツール登録コンテキスト
  const context = {
    server,
    systemState,
    refreshSystemState,
    serverManager,
    getDbEngine: () => serviceInstances?.dbEngine ?? null,
    runDbRequest: <T>(operation: () => Promise<T>) => requestGate.run(operation),
    runMaintenance: (operation: () => Promise<void>) => lifecycle.maintenance(requestGate, () => { systemState.service = undefined; }, operation),
  };

  // リソース登録
  registerResources(server);

  // 全ツールを登録
  debugLog('Registering all tools...');
  toolHandles = {
    init: registerInitTool(context),
    systemStatus: registerSystemStatusTool(context),
    search: registerSearchTool(context),
    getDocument: registerGetDocumentTool(context),
    getOutline: registerGetOutlineTool(context),
    indexStatus: registerIndexStatusTool(context),
    listRelatedProjects: registerListRelatedProjectsTool(context),
    addRelatedProject: registerAddRelatedProjectTool(context),
    maintenanceRepair: registerMaintenanceRepairTool(context),
    diagnoseDuplicates: registerDiagnoseDuplicatesTool(context),
    indexPurge: registerIndexPurgeTool(context),
  };

  // 初期状態に応じてツールの有効/無効を設定
  updateToolAvailability(systemState.state, toolHandles);

  // プロセス終了時も進行中の refresh と drain を待つ。
  registerShutdownHandlers(process, () => lifecycle.shutdown(), (code) => process.exit(code),
    (error) => console.error('[mcp-server] Shutdown failed:', error));

  // サーバの起動
  const transport = new StdioServerTransport();
  debugLog('Starting MCP server...');
  await server.connect(transport);
  debugLog(`MCP server started (state: ${systemState.state})`);
}

main().catch((error) => {
  console.error('[mcp-server] Server error:', error);
  process.exitCode = 1;
});

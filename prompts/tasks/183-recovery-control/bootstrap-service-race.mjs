import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const root = await mkdtemp(path.join(tmpdir(), 'issue183-bootstrap-service-race-'));
const projectRoot = path.join(root, 'project');
const indexPath = path.join(projectRoot, '.search-docs', 'index');
const managementPath = path.join(projectRoot, '.search-docs', '.search-docs-maintenance');
const barrierDirectory = path.join(root, 'worker-barriers');
const initModelReleasePath = path.join(root, 'release-init-model');
const initTablesReleasePath = path.join(root, 'release-init-tables');
const sectionsCreateReleasePath = path.join(root, 'release-sections-create');
const workerRegistryPath = path.join(root, 'worker-groups.jsonl');
const mcpLogPath = path.join(root, 'mcp-debug.log');
const mcpLogAuditPath = path.join(root, 'mcp-debug-redirect.jsonl');
const instrumentedPython = path.join(root, 'instrumented-python');
const serviceProcesses = [];
let preserveRoot = false;
let signalInitialProbesArrived;
let releaseInitialProbeResponses;
let initialProbeCount = 0;
const initialProbeArrivals = new Promise(resolve => { signalInitialProbesArrived = resolve; });
const initialProbeResponses = new Promise(resolve => { releaseInitialProbeResponses = resolve; });
const initialProbeRequests = [];
const dimension = 16;
const model = 'issue183-bootstrap-race';
const apiKey = 'issue183-bootstrap-race-key';
const requiredTables = ['sections', 'index_requests', 'writer_heartbeat'];
const require = createRequire(path.join(repo, 'packages/mcp-server/package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { DEFAULT_CONFIG } = await import(
  pathToFileURL(path.join(repo, 'packages/types/dist/index.js')).href);

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function timeout(promise, label, ms = 30000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref();
    }),
  ]);
}

async function waitForBarrier(stage, expectedCount, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matches = await readBarrierRecords(stage);
    if (matches.length >= expectedCount) return matches;
    await delay(20);
  }
  const matches = await readBarrierRecords(stage);
  throw new Error(`Only ${matches.length} worker barriers were recorded; expected ${expectedCount} at ${stage}`);
}

function processGroupSnapshot(pgid) {
  const result = spawnSync('ps', ['-axo', 'pid=,pgid=,ppid=,command='], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error('Could not inspect process groups with ps', { cause: result.error });
  }
  return result.stdout.split('\n').map(line => line.trim()).filter(Boolean)
    .filter(line => Number(line.split(/\s+/)[1]) === pgid);
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
  const state = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
  if (state.status !== 0) return false;
  return !state.stdout.trim().startsWith('Z');
}

async function waitUntilStopped(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!check()) return true;
    await delay(25);
  }
  if (check()) throw new Error(`Could not confirm ${label} stopped`);
  return true;
}

async function stopKnownMcpProcess(record) {
  if (!record.pid || !processExists(record.pid)) return;
  const result = spawnSync('ps', ['-p', String(record.pid), '-o', 'command='], { encoding: 'utf8' });
  const command = result.stdout.trim();
  assert(
    command.includes(path.join(repo, 'packages/mcp-server/dist/server.js'))
      && command.includes(projectRoot),
    `refusing to signal PID ${record.pid}; it no longer identifies this fixture MCP process: ${command}`,
  );
  process.kill(record.pid, 'SIGTERM');
  try {
    await waitUntilStopped(() => processExists(record.pid), `fixture MCP process ${record.pid}`);
  } catch {
    const current = spawnSync('ps', ['-p', String(record.pid), '-o', 'command='], { encoding: 'utf8' }).stdout.trim();
    assert(
      current.includes(path.join(repo, 'packages/mcp-server/dist/server.js'))
        && current.includes(projectRoot),
      `refusing SIGKILL for PID ${record.pid}; process identity changed: ${current}`,
    );
    process.kill(record.pid, 'SIGKILL');
    await waitUntilStopped(() => processExists(record.pid), `fixture MCP process ${record.pid}`);
  }
}

async function stopKnownWorkerGroup(record) {
  const pgid = Number(record.pid);
  let processes = processGroupSnapshot(pgid);
  if (processes.length === 0) return;
  const expectedDb = path.resolve(indexPath);
  assert(
    processes.every(line => line.includes(expectedDb) && line.includes('worker.py')),
    `refusing to signal process group ${pgid}; command lines do not all identify the disposable worker:\n${processes.join('\n')}`,
  );
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  try {
    await waitUntilStopped(() => processGroupSnapshot(pgid).length > 0, `fixture worker group ${pgid}`);
  } catch {
    processes = processGroupSnapshot(pgid);
    assert(
      processes.every(line => line.includes(expectedDb) && line.includes('worker.py')),
      `refusing SIGKILL for process group ${pgid}; command lines changed:\n${processes.join('\n')}`,
    );
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    await waitUntilStopped(() => processGroupSnapshot(pgid).length > 0, `fixture worker group ${pgid}`);
  }
}

async function readBarrierRecords(stage) {
  const names = await readdir(barrierDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(names.filter(name => name.startsWith(`${stage}-`) && name.endsWith('.json'))
    .map(async name => JSON.parse(await readFile(path.join(barrierDirectory, name), 'utf8'))));
}

const embedding = createServer((request, response) => {
  void (async () => {
    if (request.url !== '/v1/embeddings' || request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    initialProbeRequests.push({ url: request.url, model: body.model, input: body.input });
    if (initialProbeCount < 2) {
      initialProbeCount += 1;
      if (initialProbeCount === 2) signalInitialProbesArrived();
      await timeout(initialProbeResponses, 'release of initial embedding probes', 30000);
    }
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      data: inputs.map((_, index) => ({
        index,
        embedding: [1, ...Array.from({ length: dimension - 1 }, () => 0)],
      })),
    }));
  })().catch(error => {
    if (!response.headersSent) response.writeHead(500);
    response.end(String(error));
  });
});

let report;
let mainError;
try {
  await mkdir(projectRoot, { recursive: true });
  await mkdir(path.join(projectRoot, '.search-docs', 'documents'), { recursive: true });
  await writeFile(path.join(projectRoot, 'source.md'), '# Disposable bootstrap race\n\nNo user data.');
  const address = await new Promise((resolve, reject) => {
    embedding.once('error', reject);
    embedding.listen(0, '127.0.0.1', () => resolve(embedding.address()));
  });
  if (!address || typeof address === 'string') throw new Error('Could not bind disposable embedding endpoint');
  const embeddingUrl = `http://127.0.0.1:${address.port}/v1`;
  const config = {
    ...DEFAULT_CONFIG,
    project: { ...DEFAULT_CONFIG.project, name: 'issue183-bootstrap-race', root: projectRoot },
    files: {
      ...DEFAULT_CONFIG.files,
      sources: ['*.md'],
      exclude: [],
      respectGitignore: false,
    },
    storage: {
      ...DEFAULT_CONFIG.storage,
      indexPath: '.search-docs/index',
      documentsPath: '.search-docs/documents',
    },
    indexing: {
      ...DEFAULT_CONFIG.indexing,
      embeddingUrl,
      embedding: {
        provider: 'openai-compatible',
        baseUrl: embeddingUrl,
        model,
        apiKey,
      },
      vectorDimension: dimension,
    },
    worker: { ...DEFAULT_CONFIG.worker, enabled: false },
    watcher: { ...DEFAULT_CONFIG.watcher, enabled: false },
  };
  await writeFile(path.join(projectRoot, '.search-docs.json'), JSON.stringify(config, null, 2));
  await mkdir(barrierDirectory);
  await writeFile(workerRegistryPath, '');

  const originalPython = path.join(repo, 'packages/db-engine/src/python');
  await cp(originalPython, instrumentedPython, { recursive: true });
  const workerPath = path.join(instrumentedPython, 'worker.py');
  const originalWorker = await readFile(workerPath, 'utf8');
  const classAnchor = 'class SearchDocsWorker:';
  const initModelAnchor = '            elif method == "initModel":\n                result = self.init_model()';
  const tablesAnchor = '            existing_tables = self.db.table_names()';
  const sectionsCreateAnchor = '                    self.db.create_table(SECTIONS_TABLE, schema=get_sections_schema(self.vector_dimension))';
  assert(originalWorker.includes(classAnchor), 'SearchDocsWorker class anchor not found');
  assert(originalWorker.includes(initModelAnchor), 'initModel dispatch anchor not found');
  assert(originalWorker.includes(tablesAnchor), 'init_tables table-list anchor not found');
  assert(originalWorker.includes(sectionsCreateAnchor), 'sections create_table anchor not found');
  const helper = `def _issue183_bootstrap_barrier(stage, worker, tables):
    barrier_directory = os.environ.get('ISSUE183_BOOTSTRAP_BARRIER_DIR')
    release_path = os.environ.get('ISSUE183_BOOTSTRAP_' + stage.upper().replace('-', '_') + '_RELEASE')
    if not barrier_directory or not release_path:
        return
    record = {
        'stage': stage,
        'pid': os.getpid(),
        'db_path': str(worker.db_path),
        'tables': sorted(tables),
    }
    barrier_path = os.path.join(barrier_directory, stage + '-' + str(os.getpid()) + '.json')
    with open(barrier_path, 'x', encoding='utf-8') as output:
        json.dump(record, output)
        output.flush()
    deadline = time.monotonic() + 30
    while not os.path.exists(release_path):
        if time.monotonic() >= deadline:
            raise TimeoutError('Issue 183 bootstrap barrier timed out: ' + stage)
        time.sleep(0.02)


`;
  let instrumentedSource = originalWorker.replace(classAnchor, `${helper}${classAnchor}`);
  instrumentedSource = instrumentedSource.replace(
    initModelAnchor,
    `            elif method == "initModel":
                _issue183_bootstrap_barrier('before-init-model', self, self.db.table_names())
                result = self.init_model()`,
  );
  instrumentedSource = instrumentedSource.replace(
    tablesAnchor,
    `${tablesAnchor}
            _issue183_bootstrap_barrier('before-init-tables-create', self, existing_tables)`,
  );
  instrumentedSource = instrumentedSource.replace(
    sectionsCreateAnchor,
    `                    _issue183_bootstrap_barrier('before-sections-create', self, self.db.table_names())
${sectionsCreateAnchor}`,
  );
  assert.notEqual(instrumentedSource, originalWorker, 'Python worker instrumentation did not apply');
  await writeFile(workerPath, instrumentedSource);

  const whichUv = spawnSync('which', ['uv'], { encoding: 'utf8' });
  if (whichUv.status !== 0) throw new Error('uv was not found in PATH');
  const realUv = whichUv.stdout.trim();
  const binDirectory = path.join(root, 'bin');
  await mkdir(binDirectory);
  const uvWrapper = path.join(binDirectory, 'uv');
  const originalWorkerPath = path.join(repo, 'packages/db-engine/src/python/worker.py');
  await writeFile(uvWrapper, `#!/bin/bash
args=()
for arg in "$@"; do
  if [ "$arg" = ${shellQuote(originalWorkerPath)} ]; then
    args+=(${shellQuote(workerPath)})
  else
    args+=("$arg")
  fi
done
exec ${shellQuote(realUv)} "\${args[@]}"
`);
  await chmod(uvWrapper, 0o755);

  const preloadPath = path.join(root, 'mcp-preload.mjs');
  await writeFile(preloadPath, `
import childProcess from 'node:child_process';
import { createRequire } from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const originalAppendFileSync = fs.appendFileSync.bind(fs);
fs.appendFileSync = function(file, data, ...args) {
  if (file === '/tmp/mcp-server-debug.log') {
    const destination = process.env.ISSUE183_MCP_DEBUG_LOG;
    const audit = process.env.ISSUE183_MCP_DEBUG_AUDIT;
    if (!destination || !audit
      || !path.resolve(destination).startsWith(path.resolve(process.env.ISSUE183_FIXTURE_ROOT) + path.sep)
      || !path.resolve(audit).startsWith(path.resolve(process.env.ISSUE183_FIXTURE_ROOT) + path.sep)) {
      throw new Error('Refusing to redirect MCP debug logging outside disposable root');
    }
    originalAppendFileSync(audit, JSON.stringify({ requestedPath: file, redirectedPath: destination }) + '\\n');
    return originalAppendFileSync(destination, data, ...args);
  }
  return originalAppendFileSync(file, data, ...args);
};
const originalSpawn = childProcess.spawn;
childProcess.spawn = function(command, args = [], options = {}) {
  const child = originalSpawn.call(this, command, args, options);
  if (child.pid
    && args.some(value => typeof value === 'string' && value.includes(process.env.ISSUE183_FIXTURE_ROOT))
    && args.some(value => typeof value === 'string' && value.includes('worker.py'))) {
    appendFileSync(process.env.ISSUE183_WORKER_REGISTRY, JSON.stringify({
      pid: child.pid, command, args,
    }) + '\\n');
  }
  return child;
};
syncBuiltinESMExports();
`);

  const env = {
    ...process.env,
    PATH: `${binDirectory}${path.delimiter}${process.env.PATH}`,
    VIRTUAL_ENV: path.join(repo, 'packages/db-engine/.venv'),
    UV_PROJECT_ENVIRONMENT: path.join(repo, 'packages/db-engine/.venv'),
    UV_NO_SYNC: '1',
    UV_CACHE_DIR: path.join(root, 'uv-cache'),
    PYTHONDONTWRITEBYTECODE: '1',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import=${pathToFileURL(preloadPath).href}`,
    SEARCH_DOCS_LOG_PATH: path.join(projectRoot, '.search-docs', 'service.log'),
    ISSUE183_BOOTSTRAP_BARRIER_DIR: barrierDirectory,
    ISSUE183_BOOTSTRAP_BEFORE_INIT_MODEL_RELEASE: initModelReleasePath,
    ISSUE183_BOOTSTRAP_BEFORE_INIT_TABLES_CREATE_RELEASE: initTablesReleasePath,
    ISSUE183_BOOTSTRAP_BEFORE_SECTIONS_CREATE_RELEASE: sectionsCreateReleasePath,
    ISSUE183_MCP_DEBUG_LOG: mcpLogPath,
    ISSUE183_MCP_DEBUG_AUDIT: mcpLogAuditPath,
    ISSUE183_FIXTURE_ROOT: root,
    ISSUE183_WORKER_REGISTRY: workerRegistryPath,
  };
  const serverPath = path.join(repo, 'packages/mcp-server/dist/server.js');
  const records = ['A', 'B'].map(label => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, '--project-dir', projectRoot],
      cwd: projectRoot,
      stderr: 'pipe',
      env,
    });
    const client = new Client({ name: `issue183-bootstrap-${label}`, version: '1.0.0' });
    transport.stderr?.setEncoding('utf8');
    const record = { label, transport, client, stderr: '', connectResult: null, connectError: null, pid: null };
    transport.stderr?.on('data', chunk => { record.stderr += chunk; });
    serviceProcesses.push(record);
    return record;
  });

  const connectPromises = records.map(async record => {
    try {
      await record.client.connect(record.transport);
      record.connectResult = 'connected';
    } catch (error) {
      record.connectResult = 'failed';
      record.connectError = String(error);
    }
    return record.connectResult;
  });

  await timeout((async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      for (const record of records) record.pid ??= record.transport.pid;
      if (records.every(record => Number.isInteger(record.pid))) return;
      await delay(10);
    }
    throw new Error('MCP child PIDs were not captured after spawn');
  })(), 'MCP process startup', 11000);

  await timeout(initialProbeArrivals, 'both external embedding probes', 30000);
  assert.equal(initialProbeCount, 2, `Expected two initial embedding probes; got ${initialProbeCount}`);
  assert(records.every(record => Number.isInteger(record.pid)), 'MCP child PID was not available');
  assert.deepEqual(initialProbeRequests.slice(0, 2).map(item => item.model), [model, model]);
  const usersAtPreflightBarrier = await readdir(path.join(managementPath, 'users'));
  assert.equal(usersAtPreflightBarrier.length, 2,
    'both services should hold shared registration after their read-only preflight');
  const noWriterWorkersBeforeProbeRelease = await readFile(workerRegistryPath, 'utf8');
  assert.equal(noWriterWorkersBeforeProbeRelease.trim(), '',
    'writable DB workers must not start until the embedding probe is released');

  releaseInitialProbeResponses();
  const beforeInitModel = await waitForBarrier('before-init-model', 2);
  assert.deepEqual(beforeInitModel.map(record => record.tables), [[], []],
    'both real SearchDocsWorker instances should connect to the initially empty disposable DB');
  await writeFile(initModelReleasePath, 'released');

  const beforeInitTables = await waitForBarrier('before-init-tables-create', 2, 60000);
  assert.deepEqual(beforeInitTables.map(record => record.tables), [
    beforeInitTables[0].tables,
    beforeInitTables[0].tables,
  ], 'both workers should observe the same table inventory before init_tables mutates it');
  assert(beforeInitTables.every(record =>
    !requiredTables.some(table => record.tables.includes(table))),
  `required tables unexpectedly existed before initialization: ${JSON.stringify(beforeInitTables)}`);
  await writeFile(initTablesReleasePath, 'released');
  const beforeSectionsCreate = await waitForBarrier('before-sections-create', 2, 60000);
  assert.deepEqual(beforeSectionsCreate.map(record => record.tables), [
    beforeSectionsCreate[0].tables,
    beforeSectionsCreate[0].tables,
  ], 'both workers should reach sections.create_table with the same observed table set');
  assert(beforeSectionsCreate.every(record => !record.tables.includes('sections')),
    `sections unexpectedly existed at create barrier: ${JSON.stringify(beforeSectionsCreate)}`);
  await writeFile(sectionsCreateReleasePath, 'released');

  const connectSettled = await timeout(Promise.all(connectPromises), 'MCP startup results', 90000);
  const finalTableDirectories = (await readdir(indexPath, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.lance'))
    .map(entry => entry.name.slice(0, -'.lance'.length))
    .sort();
  const usersAfterStartup = await readdir(path.join(managementPath, 'users'));
  const workerGroups = (await readFile(workerRegistryPath, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line));
  assert.equal(workerGroups.length, 2,
    `expected to track both fixture DB worker groups, got ${workerGroups.length}`);
  report = {
    scope: 'two actual MCP service processes and writable SearchDocsWorker instances; new disposable project/LanceDB; Python worker copy instrumented only with barriers; fake loopback embedding; no product source changed',
    readOnlyPreflight: 'both processes observed absent index path and reached the external embedding probe before either writable worker started',
    sharedRegistrationsAtBarrier: usersAtPreflightBarrier.length,
    connectedWorkerPreInitTables: beforeInitModel.map(record => record.tables),
    initTablesPreMutationTables: beforeInitTables.map(record => record.tables),
    sectionsCreatePreCallTables: beforeSectionsCreate.map(record => record.tables),
    startupResults: records.map((record, index) => ({
      process: record.label,
      pid: record.pid,
      result: connectSettled[index],
      error: record.connectError,
      stderrTail: record.stderr.slice(-3000),
    })),
    finalTableDirectories,
    requiredTablesPresent: requiredTables.every(table => finalTableDirectories.includes(table)),
    sharedRegistrationsAfterStartup: usersAfterStartup.length,
    writableWorkerGroups: workerGroups.length,
    fakeEmbeddingRequests: initialProbeRequests.length,
  };
} catch (error) {
  mainError = error;
} finally {
  releaseInitialProbeResponses?.();
  await writeFile(initModelReleasePath, 'released').catch(() => {});
  await writeFile(initTablesReleasePath, 'released').catch(() => {});
  await writeFile(sectionsCreateReleasePath, 'released').catch(() => {});

  for (const record of serviceProcesses) {
    await record.client.close().catch(() => {});
  }
  for (const record of serviceProcesses) {
    if (record.pid && processExists(record.pid)) {
      try {
        await stopKnownMcpProcess(record);
      } catch (error) {
        preserveRoot = true;
        console.error(error);
      }
    }
  }

  const registeredGroups = await readFile(workerRegistryPath, 'utf8').catch(() => '');
  for (const line of registeredGroups.split('\n').filter(Boolean)) {
    const record = JSON.parse(line);
    try {
      await stopKnownWorkerGroup(record);
    } catch (error) {
      preserveRoot = true;
      console.error(error);
    }
  }

  if (embedding.listening) {
    await new Promise(resolve => embedding.close(() => resolve()));
  }
  if (!preserveRoot) {
    await rm(root, { recursive: true, force: true });
  } else {
    console.error(`Preserved disposable root because a fixture process stop was not confirmed: ${root}`);
  }
}

if (report) console.log(JSON.stringify(report, null, 2));
if (mainError) {
  console.error(mainError);
  if (report) console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
}

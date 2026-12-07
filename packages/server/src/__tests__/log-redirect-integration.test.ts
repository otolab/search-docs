import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createProcessLogStream } from '../utils/log-redirect.js';

async function runFixture(logPath: string, mode = 'warnings') {
  const child = spawn(process.execPath, [join(process.cwd(), 'src/__tests__/fixtures/issue150-log-redirect.mjs'), logPath, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, stdout, stderr };
}

async function runProcessLogFixture(basePath: string, role = 'server', mode = 'normal') {
  const child = spawn(process.execPath, [
    join(process.cwd(), 'src/__tests__/fixtures/issue179-process-log.mjs'),
    basePath,
    role,
    mode,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, stdout, stderr };
}

function isMcpLog(name: string, baseName = 'server'): boolean {
  return name.startsWith(`${baseName}.mcp.`) && name.endsWith('.log');
}

describe('process-scoped log redirection', () => {
  it('keeps multiple MCP sessions separate under the project or configured base path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-log-'));
    try {
      for (const override of [false, true]) {
        const project = join(root, override ? 'custom' : 'default');
        const { mkdir } = await import('node:fs/promises');
        await mkdir(project);
        const logDirectory = override ? join(root, 'custom-logs') : join(project, '.search-docs');
        const baseName = override ? 'custom' : 'server';
        const basePath = join(logDirectory, `${baseName}.log`);
        const env: NodeJS.ProcessEnv = { ...process.env, DEBUG: '1' };
        if (override) {
          await mkdir(logDirectory);
          env.SEARCH_DOCS_LOG_PATH = basePath;
        }
        else delete env.SEARCH_DOCS_LOG_PATH;
        const entry = join(process.cwd(), '../mcp-server/dist/server.js');
        const children = [0, 1].map(() =>
          spawn(process.execPath, [entry, '--project-dir', project], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
        );
        const stderr = children.map(child => {
          let output = '';
          child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
          return () => output;
        });
        try {
          await vi.waitFor(async () => {
            const files = (await readdir(logDirectory)).filter(name => isMcpLog(name, baseName));
            const processStatus = children.map((child, index) => ({
              pid: child.pid,
              exitCode: child.exitCode,
              signalCode: child.signalCode,
              stderr: stderr[index](),
            }));
            expect(files, JSON.stringify(processStatus)).toHaveLength(2);
            const contents = await Promise.all(files.map(file => readFile(join(logDirectory, file), 'utf8')));
            for (const content of contents) {
              expect(content).toContain('Process log initialized');
              expect(content).toContain(`[mcp-server] Working directory: ${project}`);
              expect(content).toContain('"role":"mcp"');
              expect(content).toContain(`"projectRoot":"${project}"`);
              expect(content).toContain('"version":');
            }
          }, { timeout: 15000 });
          const files = (await readdir(logDirectory)).filter(name => isMcpLog(name, baseName));
          expect(new Set(files).size).toBe(2);
          const contents = await Promise.all(files.map(file => readFile(join(logDirectory, file), 'utf8')));
          const pids = contents.map(content => Number(content.match(/"pid":(\d+)/)?.[1]));
          expect(new Set(pids).size).toBe(2);
          expect(stderr.map(read => read()).join('')).not.toContain('Working directory:');
        } finally {
          await Promise.all(children.map(async child => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            child.kill('SIGTERM');
            await new Promise<void>(resolve => child.once('close', () => resolve()));
          }));
        }
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30000);

  it('separates an HTTP server process from a concurrent MCP session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'server-and-mcp-log-'));
    const project = join(root, 'project');
    const logDirectory = join(project, '.search-docs');
    await (await import('node:fs/promises')).mkdir(project, { recursive: true });

    const basePath = join(logDirectory, 'server.log');
    const serverFixture = spawn(process.execPath, [
      join(process.cwd(), 'src/__tests__/fixtures/issue179-process-log.mjs'),
      basePath,
      'server',
      'hold',
      project,
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const mcpEnv: NodeJS.ProcessEnv = { ...process.env };
    delete mcpEnv.SEARCH_DOCS_LOG_PATH;
    const mcpServer = spawn(process.execPath, [
      join(process.cwd(), '../mcp-server/dist/server.js'),
      '--project-dir',
      project,
    ], { cwd: root, env: mcpEnv, stdio: ['pipe', 'pipe', 'pipe'] });

    let serverContent = '';
    let mcpContent = '';
    try {
      await vi.waitFor(async () => {
        const files = await readdir(logDirectory);
        const serverLog = files.find(file => file.startsWith('server.server.') && file.endsWith('.log'));
        const mcpLog = files.find(file => file.startsWith('server.mcp.') && file.endsWith('.log'));
        expect(serverLog).toBeDefined();
        expect(mcpLog).toBeDefined();
        if (!serverLog || !mcpLog) return;

        serverContent = await readFile(join(logDirectory, serverLog), 'utf8');
        mcpContent = await readFile(join(logDirectory, mcpLog), 'utf8');
        expect(serverContent).toContain('"role":"server"');
        expect(serverContent).toContain('fixture-console-log');
        expect(mcpContent).toContain('"role":"mcp"');
        expect(mcpContent).toContain(`[mcp-server] Working directory: ${project}`);
      }, { timeout: 15000 });

      expect(serverContent).toContain('"role":"server"');
      expect(serverContent).toContain('fixture-console-log');
      expect(serverContent).not.toContain('[mcp-server]');
      expect(mcpContent).toContain('"role":"mcp"');
      expect(mcpContent).toContain(`[mcp-server] Working directory: ${project}`);
      expect(mcpContent).not.toContain('fixture-console-log');
    } finally {
      await Promise.all([serverFixture, mcpServer].map(async child => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        await new Promise<void>(resolve => child.once('close', () => resolve()));
      }));
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('records process metadata and routes console methods to one log', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-log-metadata-'));
    try {
      const basePath = join(root, 'server.log');
      const result = await runProcessLogFixture(basePath, 'server');
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');

      const files = (await readdir(root)).filter(name => name.startsWith('server.server.') && name.endsWith('.log'));
      expect(files).toHaveLength(1);
      const log = await readFile(join(root, files[0]), 'utf8');
      expect(log.split('\n')[0]).toContain('"role":"server"');
      expect(log.split('\n')[0]).toContain('"pid":');
      expect(log.split('\n')[0]).toContain('"startedAt":');
      expect(log.split('\n')[0]).toContain('"version":"fixture-version"');
      expect(log.split('\n')[0]).toContain(`"projectRoot":"${process.cwd()}"`);
      expect(log).toContain('fixture-console-log');
      expect(log).toContain('[WARN] fixture-console-warning');
      expect(log).toContain('[ERROR] fixture-console-error');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps MCP console and normal debug logs off stdout when stdout is a TTY', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-tty-log-'));
    try {
      for (const mode of ['normal', 'tty']) {
        const result = await runProcessLogFixture(join(root, `${mode}.log`), 'mcp', mode);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe('');

        if (mode === 'tty') {
          expect(result.stderr).toContain('fixture-console-warning');
          expect(result.stderr).toContain('fixture-console-error');
          expect(result.stderr).toContain('[mcp-server] fixture-debug-log');
        } else {
          expect(result.stderr).toBe('');
        }
        expect(result.stderr).not.toContain('fixture-normal-debug-log');

        const files = (await readdir(root)).filter(name => name.startsWith(`${mode}.mcp.`) && name.endsWith('.log'));
        expect(files).toHaveLength(1);
        const log = await readFile(join(root, files[0]), 'utf8');
        expect(log).toContain('fixture-console-log');
        expect(log).toContain('[WARN] fixture-console-warning');
        expect(log).toContain('[ERROR] fixture-console-error');
        expect(log).toContain('fixture-console-info');
        expect(log).toContain('fixture-console-debug');
        expect(log).toContain('fixture-normal-debug-log');
        if (mode === 'tty') expect(log).toContain('[mcp-server] fixture-debug-log');
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('routes Docker MCP logs and startup metadata to stderr without creating log files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-docker-log-'));
    try {
      const basePath = join(root, 'custom.log');
      for (const mode of ['docker', 'docker-tty']) {
        const result = await runProcessLogFixture(basePath, 'mcp', mode);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('"role":"mcp"');
        expect(result.stderr).toContain('"version":"fixture-version"');
        expect(result.stderr).toContain(`"projectRoot":"${process.cwd()}"`);
        expect(result.stderr).toContain('"logDestination":"docker-stderr"');
        expect(result.stderr).toContain('fixture-console-log');
        expect(result.stderr).toContain('fixture-console-info');
        expect(result.stderr).toContain('fixture-console-debug');
        expect(result.stderr).toContain('fixture-normal-debug-log');
      }
      expect(await readdir(root)).toEqual([]);
      await expect(access(basePath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('does not use SEARCH_DOCS_LOG_PATH for Docker MCP and warns while retaining stderr logs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-docker-entry-'));
    const project = join(root, 'project');
    await mkdir(project);
    const customLogPath = join(root, 'custom.log');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DEBUG: '1',
      IS_DOCKER: 'true',
      SEARCH_DOCS_LOG_PATH: customLogPath,
    };
    const child = spawn(process.execPath, [
      join(process.cwd(), '../mcp-server/dist/server.js'),
      '--project-dir',
      project,
    ], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

    try {
      await vi.waitFor(() => {
        expect(stderr).toContain('Process log initialized: Docker logging driver (stderr)');
      }, { timeout: 15000 });
      expect(stdout).toBe('');
      expect(stderr).toContain('"role":"mcp"');
      expect(stderr).toContain('"logDestination":"docker-stderr"');
      expect(stderr).toContain('SEARCH_DOCS_LOG_PATH is ignored in Docker');
      expect(stderr).toContain('[mcp-server] Working directory:');
      await expect(access(customLogPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(join(project, '.search-docs'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>(resolve => child.once('close', () => resolve()));
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('uses a distinct filename even when a PID and start timestamp are reused', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-log-pid-reuse-'));
    try {
      const metadata = {
        role: 'server' as const,
        version: 'fixture-version',
        projectRoot: root,
        startedAt: '2026-11-30T00:00:00.000Z',
      };
      const first = createProcessLogStream(join(root, 'server.log'), metadata);
      const second = createProcessLogStream(join(root, 'server.log'), metadata);
      expect(first.logPath).not.toBe(second.logPath);
      expect(first.logPath).toContain(`.${process.pid}.20261130T000000000Z.`);
      expect(second.logPath).toContain(`.${process.pid}.20261130T000000000Z.`);
      await Promise.all([
        new Promise<void>(resolve => first.stream.end(resolve)),
        new Promise<void>(resolve => second.stream.end(resolve)),
      ]);

      const firstHeader = (await readFile(first.logPath, 'utf8')).split('\n')[0];
      const secondHeader = (await readFile(second.logPath, 'utf8')).split('\n')[0];
      expect(firstHeader).toContain('"instanceId":');
      expect(secondHeader).toContain('"instanceId":');
      expect(firstHeader).not.toBe(secondHeader);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps a bounded history and never prunes live-process or legacy logs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-log-retention-'));
    try {
      const basePath = join(root, 'server.log');
      const legacyPaths = [basePath, `${basePath}.1`];
      for (const legacyPath of legacyPaths) await writeFile(legacyPath, 'legacy log');

      const oldProcessPaths: string[] = [];
      for (let i = 0; i < 12; i++) {
        const logPath = join(root, `server.server.2147483000.20261001T000000000Z.${randomUUID()}.log`);
        const archivedPath = `${logPath}.1`;
        oldProcessPaths.push(logPath, archivedPath);
        await writeFile(logPath, `old-${i}`);
        await writeFile(archivedPath, `old-${i}-archive`);
        const modified = new Date(1_800_000_000_000 + i * 1000);
        await utimes(logPath, modified, modified);
        await utimes(archivedPath, modified, modified);
      }

      const liveTimestamp = new Date().toISOString().replace(/[-:.]/g, '');
      const liveLogPath = join(root, `server.mcp.${process.pid}.${liveTimestamp}.${randomUUID()}.log`);
      await writeFile(liveLogPath, 'live process');
      await writeFile(`${liveLogPath}.1`, 'live process archive');

      const result = await runProcessLogFixture(basePath, 'server');
      expect(result.code).toBe(0);
      const names = await readdir(root);
      expect(await readFile(liveLogPath, 'utf8')).toBe('live process');
      expect(await readFile(`${liveLogPath}.1`, 'utf8')).toBe('live process archive');
      expect(await readFile(basePath, 'utf8')).toBe('legacy log');
      expect(await readFile(`${basePath}.1`, 'utf8')).toBe('legacy log');
      expect(names.filter(name => /^server\.server\.2147483000\..*\.log$/.test(name))).toHaveLength(10);

      for (const oldPath of oldProcessPaths.slice(0, 4)) {
        await expect(readFile(oldPath, 'utf8')).rejects.toThrow();
      }
      for (const oldPath of oldProcessPaths.slice(4)) {
        await expect(readFile(oldPath, 'utf8')).resolves.toBeDefined();
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    ['when the PID is live again', 'reuse-pid'],
    ['when the liveness check returns EPERM', 'reuse-pid-eperm'],
  ])('prunes stale log sets left by a reused PID %s while preserving its live log', async (_label, mode) => {
    const root = await mkdtemp(join(tmpdir(), 'process-log-reused-pid-'));
    try {
      const result = await runProcessLogFixture(join(root, 'server.log'), 'server', mode);
      expect(result.code).toBe(0);

      const names = (await readdir(root)).filter(name =>
        name.startsWith('server.server.') && name.endsWith('.log'),
      );
      const currentLog = await Promise.all(names.map(async name => ({
        name,
        content: await readFile(join(root, name), 'utf8'),
      }))).then(files => files.find(file => file.content.includes('search-docs process start')));
      expect(currentLog).toBeDefined();

      const pid = Number(currentLog!.content.match(/"pid":(\d+)/)?.[1]);
      const staleNames = names.filter(name =>
        name.startsWith(`server.server.${pid}.20000101T000000000Z.`),
      );
      expect(staleNames).toHaveLength(10);

      const activeLog = await Promise.all(names.map(async name => ({
        name,
        content: await readFile(join(root, name), 'utf8'),
      }))).then(files => files.find(file => file.content === 'active synthetic log'));
      expect(activeLog).toBeDefined();
      expect(activeLog!.name).toContain(`server.server.${pid}.`);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('writes process metadata at the start of each rotated segment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'process-log-rotation-'));
    try {
      const result = await runProcessLogFixture(join(root, 'server.log'), 'server', 'rotate');
      expect(result.code).toBe(0);
      const files = (await readdir(root)).filter(name => name.startsWith('server.server.') && /\.log(?:\.[1-3])?$/.test(name));
      expect(files.length).toBeGreaterThan(1);
      for (const file of files) {
        expect((await readFile(join(root, file), 'utf8')).split('\n')[0]).toContain('"projectRoot":');
        expect((await stat(join(root, file))).size).toBeLessThanOrEqual(1024 * 1024);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30000);

  it('writes omitted and long warnings in full to the configured file, not stderr', async () => {
    const root = await mkdtemp(join(tmpdir(), 'writer-log-'));
    try {
      const log = join(root, '.search-docs', 'server.log');
      const result = await runFixture(log);
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain('candidate-25');
      expect(result.stdout).not.toContain('candidate-25');
      expect(await readFile(log, 'utf8')).toContain(`candidate-25: ${'x'.repeat(600)}`);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('retains only three rotated files and does not promise logs when the path is invalid', async () => {
    const root = await mkdtemp(join(tmpdir(), 'writer-log-rotation-'));
    try {
      const log = join(root, 'server.log');
      expect((await runFixture(log, 'rotate')).code).toBe(0);
      expect(await readFile(`${log}.3`, 'utf8')).toContain('rotation-2');
      await expect(readFile(`${log}.4`, 'utf8')).rejects.toThrow();
      const blocker = join(root, 'not-a-directory');
      await writeFile(blocker, 'x');
      expect((await runFixture(join(blocker, 'server.log'))).code).not.toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

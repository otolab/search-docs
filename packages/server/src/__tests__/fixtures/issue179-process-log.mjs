import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  setupLogRedirect,
  setupStderrLogRedirect,
  writeLogRedirect,
} from '../../../dist/utils/log-redirect.js';

const [basePath, role = 'server', mode = 'normal', projectRoot = process.cwd()] = process.argv.slice(2);
if (mode === 'tty' || mode === 'docker-tty') {
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
}
if (mode === 'reuse-pid' || mode === 'reuse-pid-eperm') {
  mkdirSync(dirname(basePath), { recursive: true });
  for (let i = 0; i < 12; i++) {
    const filePath = join(
      dirname(basePath),
      `server.server.${process.pid}.20000101T000000000Z.${randomUUID()}.log`,
    );
    writeFileSync(filePath, `stale-${i}`);
    const modified = new Date(1_700_000_000_000 + i * 1000);
    utimesSync(filePath, modified, modified);
  }

  const activeStartedAt = new Date().toISOString();
  const activeTimestamp = activeStartedAt.replace(/[-:.]/g, '');
  writeFileSync(
    join(dirname(basePath), `server.server.${process.pid}.${activeTimestamp}.${randomUUID()}.log`),
    'active synthetic log',
  );

  if (mode === 'reuse-pid-eperm') {
    const originalKill = process.kill.bind(process);
    process.kill = (pid, signal) => {
      if (Number(pid) === process.pid && signal === 0) {
        throw Object.assign(new Error('simulated permission denial'), { code: 'EPERM' });
      }
      return originalKill(pid, signal);
    };
  }
}
const metadata = {
  role,
  version: 'fixture-version',
  projectRoot,
  startedAt: new Date().toISOString(),
};
const isDockerMode = mode.startsWith('docker');
const logPath = isDockerMode
  ? setupStderrLogRedirect(metadata)
  : setupLogRedirect(basePath, metadata);

if (!isDockerMode) console.log(`actual-log-path: ${logPath}`);
console.log('fixture-console-log');
console.warn('fixture-console-warning');
console.error('fixture-console-error');
if (role === 'mcp') {
  console.info('fixture-console-info');
  console.debug('fixture-console-debug');
  writeLogRedirect('fixture-normal-debug-log');
  if (mode === 'tty') console.error('[mcp-server] fixture-debug-log');
}

if (mode === 'rotate') {
  for (let i = 0; i < 5; i++) {
    console.log(`fixture-rotation-${i}: ${'x'.repeat(1024 * 1024)}`);
  }
}

if (mode === 'hold') {
  await new Promise(resolve => process.once('SIGTERM', resolve));
}

import {
  setupLogRedirect,
  setupStderrLogRedirect,
  writeLogRedirect,
} from '../../../dist/utils/log-redirect.js';

const [basePath, role = 'server', mode = 'normal', projectRoot = process.cwd()] = process.argv.slice(2);
if (mode === 'tty' || mode === 'docker-tty') {
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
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

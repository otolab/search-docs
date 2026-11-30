import { setupLogRedirect } from '../../../dist/utils/log-redirect.js';

const [basePath, role = 'server', mode = 'normal', projectRoot = process.cwd()] = process.argv.slice(2);
const logPath = setupLogRedirect(basePath, {
  role,
  version: 'fixture-version',
  projectRoot,
  startedAt: new Date().toISOString(),
});

console.log(`actual-log-path: ${logPath}`);
console.log('fixture-console-log');
console.warn('fixture-console-warning');
console.error('fixture-console-error');

if (mode === 'rotate') {
  for (let i = 0; i < 5; i++) {
    console.log(`fixture-rotation-${i}: ${'x'.repeat(1024 * 1024)}`);
  }
}

if (mode === 'hold') {
  await new Promise(resolve => process.once('SIGTERM', resolve));
}

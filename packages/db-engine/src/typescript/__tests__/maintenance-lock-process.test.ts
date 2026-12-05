import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { MaintenanceLock } from '../maintenance-lock.js';
import { isWriteAdmissionOpen } from '../write-admission.js';

const roots: string[] = [];
const children: ChildProcess[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'maintenance-process-'));
  roots.push(root);
  const modulePath = path.join(root, 'maintenance-lock.mjs');
  const admissionPath = path.join(root, 'write-admission.js');
  const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 };
  const lockSource = await readFile(fileURLToPath(new URL('../maintenance-lock.ts', import.meta.url)), 'utf8');
  const admissionSource = await readFile(fileURLToPath(new URL('../write-admission.ts', import.meta.url)), 'utf8');
  await Promise.all([
    writeFile(modulePath, ts.transpileModule(lockSource, { compilerOptions }).outputText),
    writeFile(admissionPath, ts.transpileModule(admissionSource, { compilerOptions }).outputText),
  ]);
  return { directory: path.join(root, 'control'), moduleUrl: pathToFileURL(modulePath).href };
}
async function startHolder(moduleUrl: string, directory: string) {
  const script = `import { MaintenanceLock } from ${JSON.stringify(moduleUrl)};
const lock = new MaintenanceLock(process.argv[1]);
const held = await lock.acquireExclusive();
await held.markIncomplete();
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, directory], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', data => { stderr += String(data); });
  const [data] = await Promise.race([
    once(child.stdout!, 'data'),
    once(child, 'exit').then(([code, signal]) => {
      throw new Error(`子プロセスが取得前に終了しました (${code ?? signal}): ${stderr}`);
    }),
  ]);
  expect(String(data)).toContain('ready');
  return child;
}
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('実プロセス間の保守ロック', () => {
  it('別プロセスの保守中と強制終了後は通常利用を拒否する', async () => {
    const { directory, moduleUrl } = await fixture();
    const child = await startHolder(moduleUrl, directory);
    const lock = new MaintenanceLock(directory);
    await expect(isWriteAdmissionOpen(directory)).resolves.toBe(false);
    child.kill('SIGKILL');
    await once(child, 'exit');
    await expect(lock.acquireExclusive()).rejects.toThrow(/保守操作/);
    await rmdir(path.join(directory, 'exclusive'));
    await expect(isWriteAdmissionOpen(directory)).resolves.toBe(false);
    const retry = await lock.acquireExclusive();
    await retry.markIncomplete();
    await retry.complete();
    await retry.release();
    await expect(isWriteAdmissionOpen(directory)).resolves.toBe(true);
  }, 20000);
});

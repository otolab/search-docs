import { describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const state = vi.hoisted(() => ({ child: undefined as import('node:child_process').ChildProcess | undefined }));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    if (args[1]?.some(value => String(value).endsWith('duplicate_diagnostics.py'))) {
      state.child = actual.spawn(process.execPath, ['-e', "process.stdout.on('error', () => {}); process.stdout.write('x'.repeat(2 * 1024 * 1024)); setInterval(() => {}, 1000)"], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      return state.child;
    }
    return actual.spawn(...args);
  } };
});
import { DBEngine, hasUnconfirmedProcessStop, hasUnconfirmedWritableProcessStop } from '../index.js';
import { MaintenanceLock } from '../maintenance-lock.js';

async function cleanup(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* only the test-owned child */ }
  await exited;
}

describe.skipIf(process.platform === 'win32')('duplicate diagnostic stop boundary', () => {
  it('a parent exits naturally after reporting an unconfirmed readOnly child without SIGKILL', async () => {
    const moduleUrl = pathToFileURL(path.resolve('dist/index.js')).href;
    const script = `
      import { DBEngine } from ${JSON.stringify(moduleUrl)};
      import { spawn } from 'node:child_process';
      const engine = new DBEngine({ dbPath: '/unused' });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      engine.diagnosticGroups.add(child);
      const realKill = process.kill.bind(process);
      const signals = [];
      process.kill = (pid, signal) => {
        if (pid === -child.pid) { signals.push(signal); if (signal === 'SIGTERM') throw Object.assign(new Error('stop denied'), { code: 'EPERM' }); }
        return realKill(pid, signal);
      };
      try { await engine.disconnect(); } catch (error) { console.log(JSON.stringify({ pid: child.pid, error: error.message, signals })); }
    `;
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(parent, 'exit');
    let childPid = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const [chunk] = await once(parent.stdout!, 'data');
      const report = JSON.parse(String(chunk)) as { pid: number; error: string; signals: string[] };
      childPid = report.pid;
      expect(report.error).toContain('stop denied');
      expect(report.signals).toContain('SIGTERM');
      expect(report.signals).not.toContain('SIGKILL');
      const [code] = await Promise.race([exited, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('parent did not exit')), 5000); })]);
      expect(code).toBe(0);
      expect(() => process.kill(childPid, 0)).not.toThrow();
    } finally {
      if (timeout) clearTimeout(timeout);
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      if (childPid) { try { process.kill(-childPid, 'SIGKILL'); } catch { /* test-owned child */ } }
    }
  }, 10000);

  it('output limit attempts normal stop, reports both failures, never SIGKILLs or retains writable registration', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'duplicate-stop-'));
    await mkdir(path.join(root, 'index'));
    const lock = new MaintenanceLock(path.join(root, 'control'));
    const engine = new DBEngine({ dbPath: path.join(root, 'index'), maintenanceLock: lock });
    const internal = engine as unknown as { storageRegistrationRelease: () => Promise<void> };
    internal.storageRegistrationRelease = await lock.acquireShared();
    const originalKill = process.kill.bind(process);
    const signals: unknown[] = [];
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (state.child?.pid && pid === -state.child.pid) {
        signals.push(signal);
        if (signal === 'SIGTERM') throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' });
      }
      return originalKill(pid, signal);
    });
    try {
      let failure: unknown;
      try { await engine.diagnoseDuplicateSections(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as Error).message).toContain('大きすぎます');
      expect((failure as Error).message).toContain('injected EPERM');
      expect(hasUnconfirmedProcessStop(failure)).toBe(true);
      expect(hasUnconfirmedWritableProcessStop(failure)).toBe(false);
      await expect(engine.disconnect()).rejects.toThrow('injected EPERM');
      expect(signals).toContain('SIGTERM');
      expect(signals).not.toContain('SIGKILL');
      expect(state.child?.stdout?.destroyed).toBe(true);
      expect(state.child?.stderr?.destroyed).toBe(true);
      expect(await readdir(path.join(root, 'control', 'users'))).toEqual([]);
      const lease = await lock.acquireExclusive(); await lease.release();
    } finally {
      kill.mockRestore();
      await cleanup(state.child); state.child = undefined;
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
});

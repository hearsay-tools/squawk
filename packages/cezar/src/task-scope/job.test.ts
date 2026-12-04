import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { POWERSHELL } from '../core/process-stat.ts';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@open-mercato/cezar-contract';
import { jobCommand, probeJobs, workerJobName, type JobHelper } from './job.ts';
import type { ScopeRecord } from './scope.ts';
import { JOB_JOIN_GRACE_MS, TaskScopes, type ScopeStore } from './task-scopes.ts';

/** A job helper that records calls; each job holds `active` processes until terminated. */
function fakeJobs() {
  const calls: string[][] = [];
  const keepers: Array<EventEmitter & { stdin: { end: () => void; ended: boolean }; exitCode: null; signalCode: null }> = [];
  const active = new Map<string, number>();
  const helper: JobHelper = {
    keep: job => {
      const keeper: EventEmitter & { stdin: { ended: boolean; end: () => void }; exitCode: null; signalCode: null } =
        Object.assign(new EventEmitter(), { stdin: { ended: false, end: () => { keeper.stdin.ended = true; keeper.emit('exit', 0); } }, exitCode: null, signalCode: null });
      keepers.push(keeper); active.set(job, active.get(job) ?? 0);
      return keeper as never;
    },
    call: args => {
      calls.push(args);
      const [op, job] = args;
      if (op === 'terminate') { if (!active.has(job!)) return 'absent'; active.set(job!, 0); return 'empty'; }
      if (op === 'query') return active.has(job!) ? String(active.get(job!)) : 'absent';
      return 'ok';
    },
  };
  return { helper, calls, keepers, active };
}

function memoryStore() {
  let record: ScopeRecord | undefined;
  const store: ScopeStore = {
    readWorkerScope: () => record ?? 'absent', writeWorkerScope: (_id, next) => { record = next; },
    getRun: id => ({ id, delegation: { role: 'worker' } }) as unknown as RunRecord,
    readWorkerExecution: () => undefined, readWorkerProcesses: () => 'absent',
  };
  return { store, record: () => record };
}

describe('job backend', () => {
  it('records the worker job before starting its keeper once, and runs each command inside it', () => {
    const workerId = randomUUID(), jobs = fakeJobs(), memory = memoryStore();
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }), jobs.helper);
    const [file, args] = scopes.spawnScope(workerId).command('node.exe', ['agent.js', 'a b']);
    expect(file).toBe(POWERSHELL);
    expect(args.slice(-3, -1)).toEqual(['run', workerJobName(workerId)]);
    // The argv travels in a private file, so the wrapper's own command line stays short.
    expect(readFileSync(args.at(-1)!, 'utf8').split('\0')).toEqual(['node.exe', 'agent.js', 'a b']);
    rmSync(args.at(-1)!, { force: true });
    scopes.spawnScope(workerId).command('cmd.exe', []);
    expect(jobs.keepers).toHaveLength(1);
    expect(memory.record()).toMatchObject({ jobs: [workerJobName(workerId)] });
    expect(scopes.describe()).toEqual({ backend: 'job', guarantee: 'contained' });
  });

  it('stop terminates the job, closes its keeper and drops it from the record; empty asks the job', async () => {
    const workerId = randomUUID(), jobs = fakeJobs(), memory = memoryStore();
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }), jobs.helper);
    scopes.spawnScope(workerId).command('node.exe', []);
    jobs.active.set(workerJobName(workerId), 2);
    expect(scopes.empty(workerId)).toBe(false);
    expect(await scopes.stop(workerId, 5_000)).toEqual({ stopped: true });
    expect(jobs.keepers[0]!.stdin.ended).toBe(true);
    expect(memory.record()).toMatchObject({ jobs: [] });
    expect(jobs.calls.some(([op]) => op === 'terminate')).toBe(true);
  });

  it('kill terminates without waiting, and a job that is gone is empty', () => {
    const workerId = randomUUID(), jobs = fakeJobs(), memory = memoryStore();
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }), jobs.helper);
    scopes.spawnScope(workerId).command('node.exe', []);
    scopes.kill(workerId);
    expect(jobs.calls).toContainEqual(['terminate', workerJobName(workerId), '0']);
    jobs.active.delete(workerJobName(workerId));
    expect(scopes.stopped(workerId)).toBe(true);
  });

  it('a probe that fails names why, and the host falls back to process groups', () => {
    const failing: JobHelper = { keep: vi.fn(), call: () => { throw new Error('Access is denied.\nmore'); } };
    expect(probeJobs(failing)).toEqual({ reason: 'cannot run a process inside a job (Access is denied.)' });
  });

  it('settlement keeps the keeper while a spawn may still join its job, checks once when the window ends, and a spawn cancels that check (Codex review B1, CodeRabbit 4794215002)', async () => {
    const taskId = randomUUID(), jobs = fakeJobs(), memory = memoryStore();
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }), jobs.helper);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // A preview spawned just before the execution settles: its wrapper has not opened the job yet.
      scopes.spawnScope(taskId).command('node.exe', []);
      await scopes.releaseKeeperIfIdle(taskId);
      expect(jobs.keepers[0]!.stdin.ended).toBe(false);
      // A spawn inside the window cancels the pending check; only the next settlement releases.
      await vi.advanceTimersByTimeAsync(JOB_JOIN_GRACE_MS / 2);
      scopes.spawnScope(taskId).command('node.exe', []);
      await vi.advanceTimersByTimeAsync(JOB_JOIN_GRACE_MS);
      expect(jobs.keepers[0]!.stdin.ended).toBe(false);
      await scopes.releaseKeeperIfIdle(taskId);
      expect(jobs.keepers[0]!.stdin.ended).toBe(true);
      // Settled inside the window with no later spawn: the one check releases the idle keeper.
      scopes.spawnScope(taskId).command('node.exe', []);
      expect(jobs.keepers).toHaveLength(2);
      await scopes.releaseKeeperIfIdle(taskId);
      expect(jobs.keepers[1]!.stdin.ended).toBe(false);
      await vi.advanceTimersByTimeAsync(JOB_JOIN_GRACE_MS);
      expect(jobs.keepers[1]!.stdin.ended).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('releaseKeeperIfIdle keeps the keeper while a process runs or the job is unreadable, without rejecting (E4 C1, Codex 4794665360)', async () => {
    const taskId = randomUUID(), jobs = fakeJobs(), memory = memoryStore(), call = jobs.helper.call;
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }), jobs.helper);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      scopes.spawnScope(taskId).command('node.exe', []);
      await vi.advanceTimersByTimeAsync(JOB_JOIN_GRACE_MS);
      // A process in the job keeps the keeper (D4 KILL_ON_JOB_CLOSE).
      jobs.active.set(workerJobName(taskId), 1);
      await scopes.releaseKeeperIfIdle(taskId);
      expect(jobs.keepers[0]!.stdin.ended).toBe(false);
      jobs.active.set(workerJobName(taskId), 0);
      jobs.helper.call = () => { throw new Error('Access is denied.'); };
      await expect(scopes.releaseKeeperIfIdle(taskId)).resolves.toBeUndefined();
      jobs.helper.call = call;
      expect(jobs.keepers[0]!.stdin.ended).toBe(false);
      await scopes.releaseKeeperIfIdle(taskId);
      expect(jobs.keepers[0]!.stdin.ended).toBe(true);
    } finally { vi.useRealTimers(); jobs.helper.call = call; }
  });

  it('a spawn waits for a released keeper to exit before it starts the next keeper (Codex 4794665364)', async () => {
    const taskId = randomUUID(), jobs = fakeJobs(), memory = memoryStore(), pid = 2 ** 30;
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }), jobs.helper);
    let checks = 0;
    vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: number | string) => {
      if (target !== pid || signal !== 0) throw new Error(`unexpected kill ${target}`);
      if (++checks < 3) return true;
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    }) as typeof process.kill);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      scopes.spawnScope(taskId).command('node.exe', []);
      await vi.advanceTimersByTimeAsync(JOB_JOIN_GRACE_MS);
      const closing = Object.assign(jobs.keepers[0]!, { pid });
      closing.stdin.end = () => { closing.stdin.ended = true; };
      const released = scopes.releaseKeeperIfIdle(taskId);
      expect(closing.stdin.ended).toBe(true);
      // The released keeper has not exited, so its job still exists: the spawn waits until it is gone.
      scopes.spawnScope(taskId).command('node.exe', []);
      expect(checks).toBe(3);
      expect(jobs.keepers).toHaveLength(2);
      closing.emit('exit', 0);
      await released;
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });
});

// Native Windows: the job ends a descendant that outlived its leader, and a command whose job never
// appears does not run.
describe.runIf(process.platform === 'win32')('job backend on Windows', { timeout: 240_000 }, () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // The controller's probe compiles the helper once; every later call loads the cached DLL.
  beforeAll(() => { expect(probeJobs()).toEqual({ ok: true }); }, 240_000);

  it('the worker ends with its controller, and an unrelated process survives', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-job-controller-'));
    const pidFile = join(dir, 'worker.pid');
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const job = workerJobName(randomUUID());
    const controller = spawn(process.execPath, ['--input-type=module', '-e', `
      import { spawn } from 'node:child_process';
      const { jobCommand, realJobHelper } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'job.ts')).href)});
      realJobHelper.keep(${JSON.stringify(job)});
      const [file, args] = jobCommand(${JSON.stringify(job)}, process.execPath, ['-e', "require('fs').writeFileSync(" + JSON.stringify(${JSON.stringify(pidFile)}) + ", String(process.pid)); setInterval(() => {}, 1000)"]);
      spawn(file, args, { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `], { stdio: 'ignore' });
    try {
      await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0).toBe(true), { timeout: 120_000 }); // bound: PowerShell start and the job handshake
      const worker = Number(readFileSync(pidFile, 'utf8'));
      expect(alive(worker)).toBe(true);
      controller.kill();
      await vi.waitFor(() => expect(alive(worker)).toBe(false), { timeout: 60_000 }); // bound: keeper exit after its stdin closes, then the job's kill
      expect(alive(sibling.pid!)).toBe(true);
    } finally { controller.kill(); sibling.kill(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('stop ends a descendant that outlived its leader', async () => {
    const memory = memoryStore(), workerId = randomUUID();
    const dir = mkdtempSync(join(tmpdir(), 'cez-job-descendant-'));
    const pidFile = join(dir, 'descendant.pid');
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }));
    // The leader starts a detached descendant, records its pid and exits. Its stdio is ignored: a
    // descendant that inherits a pipe would hold it open for as long as it runs.
    const [file, args] = scopes.spawnScope(workerId).command(process.execPath, ['-e',
      `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); c.unref(); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`]);
    try {
      const run = spawnSync(file, args, { stdio: 'ignore', timeout: 180_000 });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      const descendant = Number(readFileSync(pidFile, 'utf8'));
      expect(alive(descendant)).toBe(true);
      expect(scopes.empty(workerId)).toBe(false);
      expect(await scopes.stop(workerId, 60_000)).toEqual({ stopped: true });
      await vi.waitFor(() => expect(alive(descendant)).toBe(false), { timeout: 30_000 }); // bound: process exit after TerminateJobObject is asynchronous
    } finally {
      await scopes.stop(workerId, 60_000);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a cmd.exe /s /c command keeps its own quotes inside the job', async () => {
    const memory = memoryStore(), workerId = randomUUID();
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }));
    const [file, args] = scopes.spawnScope(workerId).command(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${process.execPath}" -e "console.log('quoted ok')"`]);
    const run = spawnSync(file, args, { encoding: 'utf8', timeout: 180_000 });
    expect(run.error).toBeUndefined();
    expect(run.stdout).toContain('quoted ok');
    expect(await scopes.stop(workerId, 60_000)).toEqual({ stopped: true });
  });

  it('runs in an agent environment with its own TEMP and a PowerShell 7 module path', async () => {
    const memory = memoryStore(), workerId = randomUUID();
    const dir = mkdtempSync(join(tmpdir(), 'cez-job-agent-env-'));
    const marker = join(dir, 'ran');
    const scopes = new TaskScopes(memory.store, () => ({ backend: 'job' }));
    const [file, args] = scopes.spawnScope(workerId).command(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`]);
    // A worker's environment: scratch TEMP (no cached helper there) and PowerShell 7's modules first.
    const env = { ...process.env, TEMP: dir, TMP: dir, PSModulePath: `C:\\Program Files\\PowerShell\\7\\Modules;${process.env.PSModulePath ?? ''}` };
    try {
      const run = spawnSync(file, args, { env, stdio: 'ignore', timeout: 180_000 });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      expect(readFileSync(marker, 'utf8')).toBe('ok');
    } finally {
      await scopes.stop(workerId, 60_000);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a command whose job never appears does not run', () => {
    const [file, args] = jobCommand(workerJobName(randomUUID()), process.execPath, ['-e', 'console.log("ran")']);
    const run = spawnSync(file, args, { encoding: 'utf8', timeout: 90_000 });
    expect(run.status).not.toBe(0);
    expect(run.stdout).not.toContain('ran');
  });
});

/** Low-level Windows Job Object helpers shared by worker scopes (ADR 0032), per-session
 * containment (hearsay-tools/squawk#1345) and `hsq job start` breakaway. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POWERSHELL, powershellEnv } from './process-stat.ts';

const script = fileURLToPath(new URL('../../scripts/windows-worker-job.ps1', import.meta.url));
/** The helper assembly the probe compiled, passed by path to every later call: a worker's environment
 * has its own temp directory, where the cache is not. */
let compiled: string | undefined;
const powershellArgs = () => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...(compiled ? ['-Assembly', compiled] : [])];

export type JobKeepMode = 'keep' | 'keep-session' | 'keep-process';

/** What the backend runs; tests replace it. */
export type JobHelper = {
  /** Start the keeper that creates and holds `job`; it ends when its stdin closes. */
  keep: (job: string, mode?: JobKeepMode, handoff?: string) => ChildProcess;
  /** A synchronous helper operation's stdout. */
  call: (args: string[], timeoutMs: number) => string;
};

export const realJobHelper: JobHelper = {
  keep: (job, mode = 'keep', handoff) => {
    // Only the process keeper must survive starter exit after the stdin commit.
    const detached = mode === 'keep-process';
    const keeper = spawn(detached ? processHelper() : POWERSHELL,
      [...(detached ? [] : powershellArgs()), mode, job, ...(handoff ? [handoff] : [])],
      // A detached watcher can outlive its checkout. Its keeper must not lock the starter's cwd.
      { cwd: detached ? tmpdir() : undefined, env: powershellEnv(), stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, detached });
    keeper.on('error', () => undefined);
    keeper.unref();
    // The pipe must not hold the controller's event loop open; its end is the job's end.
    (keeper.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    return keeper;
  },
  call: (args, timeoutMs) => execFileSync(POWERSHELL, [...powershellArgs(), ...args], {
    env: powershellEnv(), encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024,
  }).trim(),
};

function processHelper(): string {
  if (!compiled) throw new Error('Windows process helper was not probed');
  return compiled;
}

function writeArgvFile(prefix: string, file: string, args: readonly string[]): string {
  const argvFile = join(tmpdir(), `${prefix}-${randomUUID()}`);
  writeFileSync(argvFile, [file, ...args].join('\0'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return argvFile;
}

/** The argv that runs `file args` inside one or more named jobs (`workerJob`, or `[workerJob, sessionJob]`).
 * The command's own argv travels in a private file the helper reads and deletes, so the wrapper's
 * command line stays short whatever the prompt. */
export function jobCommand(jobs: string | readonly string[], file: string, args: readonly string[]): [string, string[]] {
  const jobArg = typeof jobs === 'string' ? jobs : jobs.join(',');
  const argvFile = writeArgvFile('squawk-worker-argv', file, args);
  return [POWERSHELL, [...powershellArgs(), 'run', jobArg, argvFile]];
}

export interface SpawnJobProcess {
  child: ChildProcess;
  keeper: ChildProcess;
  handoff: Promise<boolean>;
  cancel: () => void;
}

function markerState(marker: string): string | undefined {
  try { return readFileSync(marker, 'utf8'); } catch { return undefined; }
}

function cleanupFiles(...files: string[]): void {
  for (const file of files) {
    try { rmSync(file, { force: true }); } catch { /* best effort; never an admission signal */ }
  }
}

/** Do not expose a descriptor, or attempt a wrapper launch, before the job exists. */
function waitForKeeper(keeper: ChildProcess, marker: string): void {
  const deadline = performance.now() + 5_000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (markerState(marker) !== 'ready') {
    if (!keeper.pid || performance.now() >= deadline) throw new Error('Windows Job Object keeper did not confirm creation');
    Atomics.wait(pause, 0, 0, 20);
  }
}

const missingTargets = new WeakMap<ChildProcess, boolean>();

/** Undefined for a direct spawn. A wrapper's own ENOENT or exit code says nothing about the target. */
export function jobTargetMissing(child: ChildProcess): boolean | undefined {
  return missingTargets.get(child);
}

function observeAdmission(child: ChildProcess, keeper: ChildProcess, marker: string, argvFile: string, signal: AbortSignal, beforeCommit?: () => void): Promise<boolean> {
  missingTargets.set(child, false);
  return new Promise(resolve => {
    let committed = false;
    let settled = false;
    const deadline = performance.now() + 30_000;
    const finish = (owned: boolean) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (!owned) {
        missingTargets.set(child, markerState(marker) === 'target-missing');
        if (!signal.aborted) console.warn(`Windows job ${committed ? 'commit' : 'admission'} failed (wrapper=${child.exitCode}, keeper=${keeper.exitCode})`);
        keeper.stdin?.destroy();
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      }
      cleanupFiles(marker, argvFile);
      resolve(owned);
    };
    const check = () => {
      if (settled) return;
      const state = markerState(marker);
      if (state === 'owned') return finish(true);
      if (performance.now() >= deadline || keeper.exitCode !== null || keeper.signalCode !== null) return finish(false);
      if (committed) return;
      if (state === 'admitted') {
        // The target already belongs to the job. A failed record write must leave
        // kill-on-close in effect rather than detach an untracked target.
        try { beforeCommit?.(); } catch { return finish(false); }
        committed = true;
        keeper.stdin!.end('commit\n');
      } else if (child.exitCode !== null || child.signalCode !== null) finish(false);
    };
    const timer = setInterval(check, 20);
    signal.addEventListener('abort', () => finish(false), { once: true });
    child.once('error', () => finish(false));
    child.once('exit', check);
    keeper.once('exit', check);
    keeper.stdin?.on('error', () => finish(false));
  });
}

/** Only failures before spawn can reach the caller's fallback. Once the wrapper exists,
 * admission failure closes the keeper instead of retrying an ambiguous start. */
export function spawnJobProcess(job: string | readonly string[], file: string, args: readonly string[], options: Parameters<typeof spawn>[2] = {}, beforeCommit?: () => void): SpawnJobProcess {
  const marker = join(tmpdir(), `squawk-worker-handoff-${randomUUID()}`);
  writeFileSync(marker, '', { mode: 0o600, flag: 'wx' });
  let keeper: ChildProcess | undefined;
  let argvFile: string | undefined;
  try {
    keeper = realJobHelper.keep(typeof job === 'string' ? job : job[job.length - 1]!, 'keep-process', marker);
    waitForKeeper(keeper, marker);
    const jobArg = typeof job === 'string' ? job : job.join(',');
    argvFile = writeArgvFile('squawk-worker-argv', file, args);
    const admission = new AbortController();
    const child = spawn(processHelper(), ['run', jobArg, argvFile, marker], { ...options, windowsHide: true });
    return { child, keeper, handoff: observeAdmission(child, keeper, marker, argvFile, admission.signal, beforeCommit), cancel: () => admission.abort() };
  } catch (error) {
    keeper?.stdin?.destroy();
    cleanupFiles(marker, ...(argvFile ? [argvFile] : []));
    throw error;
  }
}

/** Starts `file args` detached with `CREATE_BREAKAWAY_FROM_JOB`, returning the spawned PID.
 * Breaks out of a session job (`JOB_OBJECT_LIMIT_BREAKAWAY_OK`) while remaining inside any outer
 * worker job (which disallows breakaway). */
export function startBreakawayProcess(file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, helper: JobHelper = realJobHelper): number {
  const argvFile = writeArgvFile('squawk-breakaway-argv', file, args);
  const out = helper === realJobHelper
    ? execFileSync(POWERSHELL, [...powershellArgs(), 'breakaway', argvFile], {
      cwd, env: powershellEnv(env), encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
    }).trim()
    : helper.call(['breakaway', argvFile], 30_000);
  const pid = Number(out);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`unexpected breakaway pid: ${out}`);
  return pid;
}

/** Whether this host lets this user create a job and start a process inside it at creation. */
export function probeJobs(helper: JobHelper = realJobHelper): { ok: true } | { reason: string } {
  // Reuse only the real helper's successful probe. A temp cleanup requires a new
  // probe, and each launch still creates its own keeper and verifies admission.
  if (helper === realJobHelper && compiled) {
    if (existsSync(compiled)) return { ok: true };
    compiled = undefined;
  }
  try {
    const [state, ...assembly] = helper.call(['probe'], 60_000).split(' ');
    if (state !== 'ok') return { reason: 'the job probe did not confirm' };
    if (helper === realJobHelper) {
      compiled = assembly.join(' ');
      if (!compiled) return { reason: 'the job probe returned no helper path' };
    }
    return { ok: true };
  } catch (error) { return { reason: `cannot run a process inside a job (${(error as Error).message.split('\n')[0]})` }; }
}

/** End every process in `job` and wait up to `waitMs`: true when none is left or the job is gone. */
export function terminateJob(job: string, waitMs: number, helper: JobHelper = realJobHelper): boolean {
  const state = helper.call(['terminate', job, String(waitMs)], waitMs + 60_000);
  return state === 'empty' || state === 'absent';
}

/** Whether `job` holds no process (a job that is gone holds none). */
export function jobEmpty(job: string, helper: JobHelper = realJobHelper): boolean {
  const state = helper.call(['query', job], 60_000);
  return state === 'absent' || state === '0';
}

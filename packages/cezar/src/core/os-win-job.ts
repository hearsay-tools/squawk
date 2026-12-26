/** Low-level Windows Job Object helpers shared by worker scopes (ADR 0032), per-session
 * containment (hearsay-tools/squawk#1345) and `hsq job start` breakaway. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POWERSHELL, powershellEnv } from './process-stat.ts';

const script = fileURLToPath(new URL('../../scripts/windows-worker-job.ps1', import.meta.url));
/** The helper DLL the probe compiled, passed by path to every later call: a worker's environment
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
    const keeper = spawn(POWERSHELL, [...powershellArgs(), mode, job, ...(handoff ? [handoff] : [])], { env: powershellEnv(), stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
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

function writeArgvFile(prefix: string, file: string, args: readonly string[]): string {
  const argvFile = join(tmpdir(), `${prefix}-${randomUUID()}`);
  writeFileSync(argvFile, [file, ...args].join('\0'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return argvFile;
}

/** The argv that runs `file args` inside one or more named jobs (`workerJob`, or `[workerJob, sessionJob]`).
 * The command's own argv travels in a private file the helper reads and deletes, so the wrapper's
 * command line stays short whatever the prompt. */
export function jobCommand(jobs: string | readonly string[], file: string, args: readonly string[], handoff?: string): [string, string[]] {
  const jobArg = typeof jobs === 'string' ? jobs : jobs.join(',');
  const argvFile = writeArgvFile('squawk-worker-argv', file, args);
  return [POWERSHELL, [...powershellArgs(), 'run', jobArg, argvFile, ...(handoff ? [handoff] : [])]];
}

export interface SpawnJobProcess {
  child: ChildProcess;
  keeper: ChildProcess;
  handoff: Promise<boolean>;
}

/** Starts a command wrapper with a keeper-owned named job. The wrapper waits for the job to
 * appear, starts the original command inside it, and removes the marker only after admission. */
export function spawnJobProcess(job: string | readonly string[], file: string, args: readonly string[], options: Parameters<typeof spawn>[2] = {}): SpawnJobProcess {
  const marker = join(tmpdir(), `squawk-worker-handoff-${randomUUID()}`);
  writeFileSync(marker, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  let keeper: ChildProcess | undefined;
  try {
    const keeperJob = typeof job === 'string' ? job : job[job.length - 1]!;
    keeper = realJobHelper.keep(keeperJob, 'keep-process', marker);
    if (!keeper) throw new Error('Windows Job Object keeper did not start');
    const [helperFile, helperArgs] = jobCommand(job, file, args, marker);
    const child = spawn(helperFile, helperArgs, { ...options, windowsHide: true });
    let settled = false;
    let resolveHandoff!: (admitted: boolean) => void;
    const handoff = new Promise<boolean>(resolve => { resolveHandoff = resolve; });
    const settle = (admitted: boolean) => {
      if (settled) return;
      settled = true;
      try { rmSync(marker, { force: true }); } catch { /* best effort */ }
      resolveHandoff(admitted);
    };
    const timer = setInterval(() => { if (!existsSync(marker)) { clearInterval(timer); settle(true); } }, 20);
    timer.unref();
    child.once('exit', () => { if (existsSync(marker)) { clearInterval(timer); settle(false); } });
    return { child, keeper, handoff };
  } catch (error) {
    try { rmSync(marker, { force: true }); } catch { /* best effort */ }
    try { keeper?.stdin?.end(); } catch { /* best effort */ }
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
  try {
    const [state, ...dll] = helper.call(['probe'], 60_000).split(' ');
    if (state !== 'ok') return { reason: 'the job probe did not confirm' };
    if (dll.length) compiled = dll.join(' ');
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

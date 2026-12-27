import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { processStartToken, exitedStat, statFields } from './core/process-stat.ts';
import { jobEmpty, probeJobs, spawnJobProcess, terminateJob } from './core/os-win-job.ts';
import { createHash, randomUUID } from 'node:crypto';
export { jobTargetMissing } from './core/os-win-job.ts';
export { POWERSHELL, powershellEnv, processStartToken, exitedStat, parseProcStat, linuxBootId } from './core/process-stat.ts';

/**
 * Starts a process that outlives the call that started it, and later stops it
 * (hearsay-tools/cezarion#1717, hearsay-tools/cezarion#1815). It holds the Process exits cases
 * of .ai/specs/TEMPLATE.md § Case tables, so a caller that starts through it owns only its own handle and
 * the phases of its own start.
 *
 * A started process leads its own process group (on POSIX), and its start identity is recorded:
 * `stopGroup` ends every member the leader forked, and never signals a pid that now names
 * another process.
 *
 * `.ai/scripts` imports this file from source, before any build, through Node's type stripping.
 * It and its process-stat leaf use only Node builtins and TypeScript syntax that strips to JavaScript.
 */

/** A process's start identity: one incarnation, so a reused pid never matches. It reads a zombie
 *  too: a zombie leader still holds its group's id, and its start alone proves the group is its own. */
export type ReadStart = (pid: number) => string | undefined;

/** A group leader as its starter recorded it; `start` is absent where it could not be read. Such a
 *  leader is never signalled: nothing tells its incarnation from a process that reused its pid. */
export interface GroupLeader {
  readonly pid: number;
  readonly start?: string | undefined;
  /** The handle of a leader this process spawned and keeps. It proves the incarnation without
   *  `start`: until Node reaps the leader, its pid names no other process, and once Node has, a
   *  process at that pid is another one. A leader that carries it is never written to a file. */
  readonly child?: ChildProcess | undefined;
  /** Private Windows Job Object capability. It is the stop identity when the leader has exited. */
  readonly job?: string | undefined;
  /** In-process keeper handle; another process can stop by `job` without this handle. */
  readonly jobKeeper?: ChildProcess | undefined;
  /** Resolves when the wrapper has admitted the target, or false if it died first. */
  readonly handoff?: Promise<boolean> | undefined;
  readonly cancel?: () => void;
}

const POLL_MS = 100;

/** A `detached: true` spawn. On POSIX the child leads a new process group, so `stopGroup`
 *  reaches every member it forks; on Windows it gets a console of its own. */
export function spawnDetached(file: string, args: readonly string[], options: Omit<SpawnOptions, 'detached'> = {}): ChildProcess {
  return spawn(file, args, { ...options, detached: true });
}

/** Starts a process Squawk never stops, such as an editor or a browser: detached, so it outlives
 *  Squawk, with no stdio and nothing recorded. True when no spawn error arrives within `settleMs`.
 *  Neither the child nor the wait keeps the event loop alive, so a caller may drop the promise. */
export function startAndForget(file: string, args: readonly string[], { settleMs = 250 }: { settleMs?: number } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try { child = spawnDetached(file, args, { stdio: 'ignore' }); } catch { resolve(false); return; }
    // A missing binary arrives as an 'error' event, not a throw. With no listener, Node would crash the process.
    child.once('error', () => resolve(false));
    child.unref();
    setTimeout(() => resolve(true), settleMs).unref();
  });
}

export interface OwnedStartOptions extends Omit<SpawnOptions, 'detached'> {
  readStart?: ReadStart;
  /** Stop the group and throw when its start identity cannot be read: no later stop could name it. */
  requireStart?: boolean;
  /** Receives one warning when Windows job creation is unavailable and PID-tree fallback is used. */
  onWarning?: (message: string) => void;
  /** Existing Windows Job Objects that must also contain the launched process. */
  parentJobs?: readonly string[];
  /** Persist recovery identity after assignment, before the keeper can outlive us. */
  beforeJobCommit?: (leader: GroupLeader) => void;
}

/** The private descriptor carries a random capability, not a caller-selected kernel object
 * name. Knowing a worker, session or process job's public name cannot authorize its stop. */
export function isProcessJob(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
function windowsJobName(key: string): string {
  return `Local\\squawk-process-${createHash('sha256').update(key).digest('hex')}`;
}
let warnedWindowsJobFallback = false;

function warnWindowsJobFallback(onWarning: ((message: string) => void) | undefined, reason: string): void {
  if (warnedWindowsJobFallback) return;
  warnedWindowsJobFallback = true;
  (onWarning ?? console.warn)(`Windows Job Object containment unavailable; using PID-tree fallback: ${reason}`);
}

function jobLeader(pid: number, start: string | undefined, job: string, keeper: ChildProcess, handoff: Promise<boolean>, cancel: () => void): GroupLeader {
  const leader: GroupLeader = start === undefined ? { pid, job } : { pid, start, job };
  Object.defineProperties(leader, {
    jobKeeper: { value: keeper, enumerable: false, configurable: false },
    handoff: { value: handoff, enumerable: false, configurable: false },
    cancel: { value: cancel, enumerable: false, configurable: false },
  });
  return leader;
}

function copyLeader(leader: GroupLeader, extra: Partial<GroupLeader> = {}): GroupLeader {
  const copy = { ...leader, ...extra };
  for (const key of ['jobKeeper', 'handoff', 'cancel'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(leader, key);
    if (descriptor) Object.defineProperty(copy, key, descriptor);
  }
  return copy;
}

export function leaderWithChild(leader: GroupLeader, child: ChildProcess): GroupLeader {
  return copyLeader(leader, { child });
}

function spawnFallback(file: string, args: readonly string[], options: Omit<SpawnOptions, 'detached'>, readStart: ReadStart): { child: ChildProcess; leader: GroupLeader } {
  // cmd /s removes one outer pair. Match the job wrapper without applying
  // executable-argument escaping to the command's own quotes.
  const shell = process.platform === 'win32' && /^(?:cmd|cmd\.exe)$/i.test(win32.basename(file))
    && args.length === 4 && args[0] === '/d' && args[1] === '/s' && args[2] === '/c';
  const child = shell
    ? spawnDetached(file, ['/d', '/s', '/c', `"${args[3]}"`], { ...options, windowsVerbatimArguments: true })
    : spawnDetached(file, args, options);
  const pid = child.pid;
  if (!Number.isSafeInteger(pid)) return { child, leader: { pid: 0 } };
  const safePid = pid as number;
  const start = readStart(safePid);
  return { child, leader: start === undefined ? { pid: safePid } : { pid: safePid, start } };
}

/** Starts a detached command. On Windows, the wrapper creates its target in a
 * distinct named Job Object. If the host cannot create jobs, the caller
 * gets the old PID-tree fallback and one explicit warning. */
export function spawnOwnedGroup(file: string, args: readonly string[], options: OwnedStartOptions = {}): { child: ChildProcess; leader: GroupLeader } {
  const { readStart = processStartToken, onWarning, parentJobs = [], beforeJobCommit, requireStart: _requireStart, ...spawnOptions } = options;
  if (process.platform !== 'win32') return spawnFallback(file, args, spawnOptions, readStart);
  const probe = probeJobs();
  if ('reason' in probe) {
    if (parentJobs.length) throw new Error(`Windows nested Job Object containment unavailable: ${probe.reason}`);
    warnWindowsJobFallback(onWarning, probe.reason);
    return spawnFallback(file, args, spawnOptions, readStart);
  }
  const key = randomUUID();
  const job = windowsJobName(key);
  let child: ChildProcess;
  let leader: GroupLeader;
  let jobKeeper: ChildProcess;
  let handoff: Promise<boolean>;
  let cancel: () => void;
  try {
    ({ child, keeper: jobKeeper, handoff, cancel } = spawnJobProcess(parentJobs.length ? [...parentJobs, job] : job, file, args, { ...spawnOptions, detached: true }, () => beforeJobCommit?.(leader)));
  } catch (error) {
    if (parentJobs.length) throw new Error(`Windows nested Job Object creation failed: ${(error as Error).message}`);
    warnWindowsJobFallback(onWarning, `cannot create the named job (${(error as Error).message})`);
    return spawnFallback(file, args, spawnOptions, readStart);
  }
  const pid = child.pid;
  if (!Number.isSafeInteger(pid)) return { child, leader: jobLeader(0, undefined, key, jobKeeper, handoff, cancel) };
  const safePid = pid as number;
  const start = readStart(safePid);
  leader = jobLeader(safePid, start, key, jobKeeper, handoff, cancel);
  return { child, leader };
}

export async function startOwnedGroup(file: string, args: readonly string[], options: OwnedStartOptions = {}): Promise<{ child: ChildProcess; leader: GroupLeader }> {
  const { readStart = processStartToken, requireStart = false } = options;
  const started = spawnOwnedGroup(file, args, options);
  const child = started.child;
  try {
    await new Promise<void>((done, fail) => { child.once('spawn', done); child.once('error', fail); });
  } catch (error) {
    if (started.leader.job) await stopGroup(started.leader, { readStart });
    else if (Number.isSafeInteger(started.leader.pid) && started.leader.pid > 1) killNow(started.leader.pid);
    throw error;
  }
  if (started.leader.handoff && !(await started.leader.handoff)) {
    if (started.leader.job) await stopGroup(started.leader, { readStart });
    throw new Error('Windows Job Object wrapper exited before process admission');
  }
  const pid = started.leader.pid;
  const start = started.leader.start;
  if (start === undefined && requireStart) {
    // The 'spawn' event and this continuation run before the event loop polls again, so Node has
    // not reaped the child and its pid still names its group. A Job Object also owns a keeper;
    // stop it before rejecting so an interrupted start leaves no target or orphan keeper.
    if (started.leader.job) await stopGroup(started.leader, { readStart });
    else killNow(pid);
    throw new Error(`cannot read the start identity of pid ${pid}`);
  }
  return started;
}

/** SIGKILL for the group `pid` leads; on Windows, its process tree. */
function killNow(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') { killTree(pid); return; }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* the group already ended */ }
}

/** Windows has no process groups: end the leader's process tree. */
function killTree(pid: number): void {
  spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: 5_000 });
}

type ProcessState = 'gone' | 'zombie' | 'live';

/** Whether `pid` runs: an exited process its parent has not reaped yet is a zombie, not a runner. */
function processState(pid: number): ProcessState {
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'gone'; }
  if (process.platform === 'linux') {
    try { return exitedStat(statFields(readFileSync(`/proc/${pid}/stat`, 'utf8'))) ? 'zombie' : 'live'; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'live'; }
  }
  if (process.platform === 'darwin') {
    const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000 });
    if (ps.status === 0 && ps.stdout.trim().startsWith('Z')) return 'zombie';
  }
  return 'live';
}

/** What the leader's own handle proves: `held` while Node has not reaped it, so its pid is still its
 *  own; `reaped` once Node has. Node reaps a child and sets its exit fields in one callback, so no
 *  JavaScript runs between the two. Undefined for a leader without a handle. */
function handleProof(leader: GroupLeader): 'held' | 'reaped' | undefined {
  const { child } = leader;
  if (!child) return undefined;
  return child.exitCode === null && child.signalCode === null ? 'held' : 'reaped';
}

/** `running`: the recorded incarnation runs. `gone`: it exited, or its pid now names another
 *  process. `unknown`: it runs but its start identity cannot be read, which proves nothing. */
function leaderStatus(leader: GroupLeader, readStart: ReadStart): 'running' | 'gone' | 'unknown' {
  if (processState(leader.pid) !== 'live') return 'gone';
  const proof = handleProof(leader);
  if (proof) return proof === 'held' ? 'running' : 'gone';
  if (leader.start === undefined) return 'unknown';
  const current = readStart(leader.pid);
  if (current === undefined) return 'unknown';
  return current === leader.start ? 'running' : 'gone';
}

/** True while the recorded leader runs: the same incarnation, and not a zombie. */
export function leaderRunning(leader: GroupLeader, readStart: ReadStart = processStartToken): boolean {
  return leaderStatus(leader, readStart) === 'running';
}

/** Whether the group `leader` started may still have members. `unknown` when its pid names a
 *  process, live or zombie, that the record cannot verify, which may lead another group now. A
 *  leader that is gone leaves its group's id reserved while any member lives, so a group by that id
 *  is still its own. */
function groupStatus(leader: GroupLeader, readStart: ReadStart): 'exists' | 'gone' | 'unknown' {
  // Windows Job Objects are the ownership identity. A job remains ours after its wrapper leader
  // exits, and a named job can be stopped by another process that has only the descriptor.
  if (process.platform === 'win32') {
    if (leader.job !== undefined) {
      if (!isProcessJob(leader.job)) return 'unknown';
      try { return jobEmpty(windowsJobName(leader.job)) ? 'gone' : 'exists'; }
      catch { return 'unknown'; }
    }
    const status = leaderStatus(leader, readStart);
    return status === 'running' ? 'exists' : status;
  }
  const answers = () => {
    try { process.kill(-leader.pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  // A held leader is a member of its own group. Once reaped, it leaves the group's id reserved
  // while any member lives, so a process at its pid means the group ended first.
  const proof = handleProof(leader);
  if (proof) return (proof === 'held' || processState(leader.pid) === 'gone') && answers() ? 'exists' : 'gone';
  if (leader.start === undefined) return answers() ? 'unknown' : 'gone';
  if (processState(leader.pid) !== 'gone') {
    const current = readStart(leader.pid);
    if (current === undefined) return 'unknown';
    if (current !== leader.start) return 'gone';
  }
  return answers() ? 'exists' : 'gone';
}
/** True while the group `leader` started still has a member, zombies included. A group outlives
 *  its leader while any member is unreaped, and the kernel never hands out a pid that still names
 *  a group, so `-pid` reaches only this group until then. A process with the leader's pid and
 *  another start identity means the group ended and the pid was reused. */
export function groupExists(leader: GroupLeader, readStart: ReadStart = processStartToken): boolean {
  return groupStatus(leader, readStart) !== 'gone';
}

/** True when one look at the process table finds a member of group `pgid` that is not a zombie,
 *  or cannot read the table. Linux reads /proc, macOS asks ps. */
function liveMember(pgid: number): boolean {
  if (process.platform === 'darwin') {
    const ps = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout: 2_000 });
    if (ps.status !== 0) return true;
    return ps.stdout.split('\n').some((line) => {
      const [group, state] = line.trim().split(/\s+/);
      return Number(group) === pgid && !state?.startsWith('Z');
    });
  }
  if (process.platform !== 'linux') return true;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const fields = statFields(readFileSync(`/proc/${name}/stat`, 'utf8'));
      if (Number(fields[2]) === pgid && !exitedStat(fields)) return true;
    } catch (error) {
      // A process that exited after the listing is no member; one it cannot read may be.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') return true;
    }
  }
  return false;
}

/** True while the group `leader` started may still hold a running process. Zombies do not count:
 *  one whose parent never reaps it, such as a container init that does not wait, keeps the group
 *  forever. Before SIGKILL a scan can miss a member forked while it ran, by a member that exited
 *  before the scan reached it. After SIGKILL no member can fork, so a scan that finds none is
 *  final, and the answer only goes from true to false. */
export function groupRunning(leader: GroupLeader, readStart: ReadStart = processStartToken): boolean {
  return groupExists(leader, readStart) && liveMember(leader.pid);
}

export interface StopOptions {
  /** How long the group has to exit after SIGTERM. */
  graceMs?: number;
  /** How long the group has to disappear after SIGKILL, before the stop gives its verdict. */
  killWaitMs?: number;
  readStart?: ReadStart;
}

async function stopWindowsJob(leader: GroupLeader, killWaitMs: number): Promise<boolean> {
  if (!isProcessJob(leader.job)) return false;
  const job = windowsJobName(leader.job);
  // The handoff has its own deadline. A serialized descriptor has no promise: the native
  // helper distinguishes zero assignments (pending) from zero survivors (complete).
  leader.cancel?.();
  await leader.handoff;
  try { if (jobEmpty(job)) return true; } catch { /* still try to stop the known job */ }
  try { terminateJob(job, killWaitMs); } catch { /* a concurrent exit can race termination */ }
  try { return jobEmpty(job); } catch { return false; }
}

/** Stops the process group `leader` started: SIGTERM, then SIGKILL for whatever outlives the
 *  grace, the leader or any other member. True once no member runs. SIGKILL goes to every group
 *  that still exists, zombies only included, so it also reaches a member a scan missed. On
 *  Windows it ends the recorded leader's process tree at once, then waits `killWaitMs`. A live
 *  leader with no handle whose start is not recorded, or cannot be read now, is never signalled;
 *  the stop reports it stopped only once no member runs. */
export async function stopGroup(leader: GroupLeader, options: StopOptions = {}): Promise<boolean> {
  const { graceMs = 10_000, killWaitMs = 1_000, readStart = processStartToken } = options;
  if (process.platform === 'win32') {
    if (leader.job !== undefined) return stopWindowsJob(leader, killWaitMs);
    // Only the recorded incarnation's tree: an unreadable identity could be a reused pid.
    const status = leaderStatus(leader, readStart);
    if (status !== 'running') return status === 'gone';
    killTree(leader.pid);
    const deadline = performance.now() + killWaitMs;
    while (processState(leader.pid) !== 'gone' && performance.now() < deadline) await delay(POLL_MS);
    return processState(leader.pid) === 'gone';
  }
  for (const [signal, waitMs] of [['SIGTERM', graceMs], ['SIGKILL', killWaitMs]] as const) {
    const status = groupStatus(leader, readStart);
    if (status === 'gone') return true;
    // The pid may lead another group now: report, never signal.
    if (status === 'unknown') return !groupRunning(leader, readStart);
    try { process.kill(-leader.pid, signal); } catch { /* the group already ended */ }
    const deadline = performance.now() + waitMs;
    while (groupRunning(leader, readStart) && performance.now() < deadline) await delay(POLL_MS);
  }
  return !groupRunning(leader, readStart);
}

/** What a watcher decided: stop the group for `reason`, then `settle` with the stop's verdict. */
export interface WatchVerdict {
  reason: string;
  settle?: (stopped: boolean) => void | Promise<void>;
}

export interface WatchOptions {
  leader: GroupLeader;
  intervalMs: number;
  readStart?: ReadStart;
  /** While this process runs, the group's starter still owns it, and nothing is decided. */
  starter?: GroupLeader;
  /** Asked at each poll while the leader runs: a verdict stops the group. */
  decide: () => WatchVerdict | undefined | Promise<WatchVerdict | undefined>;
  stop?: Omit<StopOptions, 'readStart'>;
}

// The wrapper can prove exit, but an unreadable PID cannot veto a job-backed decision.
function watchStatus(leader: GroupLeader, readStart: ReadStart): 'running' | 'gone' | 'unknown' {
  const status = leaderStatus(leader, readStart);
  if (process.platform !== 'win32' || leader.job === undefined || status === 'gone') return status;
  const group = groupStatus(leader, readStart);
  return group === 'exists' ? 'running' : group;
}

/** Watches a group nobody else will stop, and stops it when `decide` says so. A leader that exits
 *  on its own leaves nothing behind: the rest of its group is stopped too, for the reason
 *  `exited`. A stop that fails is tried again at the next poll. Resolves with the reason. The
 *  watcher needs a verified leader or a Windows Job Object to make a decision. */
export async function watchGroup(options: WatchOptions): Promise<string> {
  const { leader, intervalMs, readStart = processStartToken, starter, decide, stop = {} } = options;
  while (true) {
    await delay(intervalMs);
    if (starter && leaderRunning(starter, readStart)) continue;
    const status = watchStatus(leader, readStart);
    // An unreadable identity proves nothing either way: look again at the next poll.
    if (status === 'unknown') continue;
    const verdict: WatchVerdict | undefined = status === 'gone' ? { reason: 'exited' } : await decide();
    if (!verdict) continue;
    const stopped = await stopGroup(leader, { ...stop, readStart });
    await verdict.settle?.(stopped);
    if (stopped) return verdict.reason;
  }
}

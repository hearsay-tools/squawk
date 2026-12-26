import { ChildProcess, execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterExitDrain, exitDrainBudget, DEFAULT_RUNNER_TIMINGS, type RunnerTimings } from './runner-runtime.ts';
import { exitedStat, statFields } from './process-stat.ts';
import {
  discardSessionContainer,
  executableReachable,
  prepareSessionContainer,
  reapSessionContainer,
  releaseSessionContainer,
  signalSessionContainer,
  type SessionContainer,
} from './session-containment.ts';
import { policyCommand, spawnWithEvidence, type ScopedCommand, type SpawnPurpose, type SpawnScope } from './spawn-scope.ts';

/**
 * Own POSIX session process groups and per-session OS containers (hearsay-tools/squawk#1345),
 * and track member incarnations before signalling after leader exit. Drain output before reaping;
 * use the owned child tree on Windows. On non-contained hosts, escaped or unprovable descendants
 * may survive rather than risk signalling reused identities.
 */

type Member = { pid: number; token: string };
type ExitState = { gracefulEnd?: boolean; forcedKill?: boolean };
type Leader = ExitState & {
  child: ChildProcess;
  timings?: Partial<RunnerTimings> | undefined;
  signalledAt?: number;
  members?: Member[];
  container?: SessionContainer | undefined;
};
/** Grouped leaders this process spawned, keyed by pgid (= the leader's pid). */
const leaders = new Map<number, Leader>();
/** Every child `spawnSessionLeader` returned, on any platform: win32's taskkill is for these only. */
const spawned = new WeakSet<ChildProcess>();
/** Exit-classification flags for every child `spawnSessionLeader` returned (POSIX and Windows). */
const exitStates = new WeakMap<ChildProcess, ExitState>();

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

// include/linux/sched.h: set at the top of do_exit(), before exit_files() closes the sockets.
const PF_EXITING = 0x4;

/** A `/proc/<pid>/stat` line of a task that is exiting or already a zombie. Field 9 (`flags`)
 * follows the last `)`, like every field after `comm`. An unparsable line reads as alive. */
export function procStatExited(stat: string): boolean {
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  if (!stat.includes(')') || fields.length < 7 || !/^\d+$/.test(fields[6]!)) return false;
  return fields[0] === 'Z' || (Number(fields[6]) & PF_EXITING) !== 0;
}

/** Exiting, exited, or a zombie Node has not reaped yet. A crashed leader closes its sockets
 * inside do_exit(), before it is a zombie: OpenCode sees its prompt's ACK drop and stops the
 * session in that window, so a zombie check alone races (harness row S19). */
function leaderExited(child: ChildProcess): boolean {
  if (exited(child)) return true;
  const pid = child.pid!;
  if (process.platform === 'linux') {
    try { return procStatExited(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
  }
  if (process.platform !== 'darwin') return false;
  // `ps` STAT: Z is a zombie, E a process trying to exit.
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000 });
  return ps.status === 0 ? /^Z|E/.test(ps.stdout.trim()) : ps.status === 1;
}
/** A state sample permits cleanup attribution; it is not proof of signal causation. */
export type LeaderState = 'exited' | 'live' | 'unknown';

/** Fast evidence only. Failed probes never turn an unknown process into a live one. */
export function leaderState(child: ChildProcess, platform: NodeJS.Platform = process.platform): LeaderState {
  if (exited(child)) return 'exited';
  const pid = child.pid;
  if (pid === undefined || !groupId(pid)) return 'unknown';
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'exited'; }
  if (platform !== 'linux') return 'unknown';
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const match = /^(\d+) \(.*\) ([RSDZTtXxKWPI]) (?:\S+ ){5}(\d+)(?: |$)/.exec(stat);
    if (!match || Number(match[1]) !== pid || !Number.isSafeInteger(Number(match[3]))) return 'unknown';
    return procStatExited(stat) || /^[Xx]$/.test(match[2]!) ? 'exited' : 'live';
  } catch { return 'unknown'; }
}

/** Read one complete ps state; diagnostics, multiple states and unknown flags are not evidence. */
export function psLeaderState(stdout: string, platform: NodeJS.Platform): LeaderState {
  const state = stdout.trim();
  const valid = platform === 'darwin' ? /^[RUSTIZE][+<>LNsXW]*$/ : /^[RSDZTtXxKWPI][<NLsl+]*$/;
  if (!valid.test(state)) return 'unknown';
  return /^[ZEXx]/.test(state) ? 'exited' : 'live';
}

/** Start fallback evidence within the last 50ms of an EXISTING grace. The caller takes
 * the sample at its unchanged signal deadline; it never awaits ps. Taking the sample,
 * or native exit, cancels the probe. A slow/missing ps keeps bounded cleanup, with unknown
 * attribution. Windows has no state fallback. Signal 0 alone cannot distinguish zombies. */
export function probeLeaderState(child: ChildProcess, graceMs: number, platform: NodeJS.Platform = process.platform): () => LeaderState {
  let sampled: LeaderState = 'unknown';
  let probe: ChildProcess | undefined;
  let stopped = false;
  let launch: NodeJS.Timeout | undefined;
  const cancel = (): void => {
    stopped = true;
    clearTimeout(launch);
    child.off('exit', cancel);
    if (probe && !exited(probe)) probe.kill('SIGKILL');
  };
  const start = (): void => {
    if (stopped || leaderState(child, platform) !== 'unknown' || !child.pid || !groupId(child.pid)) return;
    if (platform !== 'linux' && platform !== 'darwin') return;
    try {
      probe = execFile('ps', ['-o', 'stat=', '-p', String(child.pid)], {
        encoding: 'utf8', timeout: Math.min(50, graceMs), killSignal: 'SIGKILL', maxBuffer: 128,
      }, (error, stdout, stderr) => {
        if (!stopped && !error && !stderr.trim()) sampled = psLeaderState(stdout, platform);
      });
    } catch { /* unknown; the signal deadline still owns cleanup */ }
  };
  child.once('exit', cancel);
  if (graceMs <= 50) start();
  else { launch = setTimeout(start, graceMs - 50); launch.unref?.(); }
  return () => {
    cancel();
    const current = leaderState(child, platform);
    // A PID that changed state inconsistently is not positive evidence of liveness.
    if (current === 'live' && sampled === 'exited') return 'unknown';
    return current === 'unknown' ? sampled : current;
  };
}

/** Let ordinary stdout EOF/exit ordering settle; collect fallback evidence in that same budget. */
export function waitForEofExit(child: ChildProcess): Promise<LeaderState> {
  const sample = probeLeaderState(child, 50);
  return new Promise(resolve => {
    if (exited(child)) return resolve(sample());
    const done = () => { child.off('exit', done); child.off('close', done); clearTimeout(timer); resolve(sample()); };
    const timer = setTimeout(done, 50);
    timer.unref?.();
    child.once('exit', done);
    child.once('close', done);
  });
}

// -1 and 0 address every process and our own group: never a session.
const groupId = (pgid: number) => Number.isSafeInteger(pgid) && pgid > 1;

export function processGroupAlive(pgid: number): boolean {
  if (!groupId(pgid)) return false;
  try { process.kill(-pgid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  if (!groupId(pgid)) return;
  try { process.kill(-pgid, signal); } catch { /* ESRCH: empty; EPERM: no member is ours */ }
}

/** `/proc/<pid>/stat` fields 5 (`pgrp`) and 22 (`starttime`) of a live task; a zombie answers
 * undefined. */
function procIdentity(stat: string): { pgrp: number; token: string } | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  if (!stat.includes(')') || fields.length < 20 || fields[0] === 'Z' || !/^\d+$/.test(fields[2]!) || !/^\d+$/.test(fields[19]!)) return undefined;
  return { pgrp: Number(fields[2]), token: fields[19]! };
}

const psEnv = () => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC' });

/** A live process's group and incarnation; undefined when it is gone or the platform cannot say. */
function identity(pid: number): { pgrp: number; token: string } | undefined {
  if (process.platform === 'linux') {
    try { return procIdentity(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return undefined; }
  }
  if (process.platform !== 'darwin') return undefined;
  const ps = spawnSync('ps', ['-o', 'pgid=,lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000, env: psEnv() });
  const match = ps.status === 0 ? /^\s*(\d+)\s+(.+?)\s*$/.exec(ps.stdout) : null;
  return match ? { pgrp: Number(match[1]), token: match[2]! } : undefined;
}

/** The process group a live process is in, for destroy's evidence that a recorded group is ours. */
export function processGroupOf(pid: number): number | undefined {
  return identity(pid)?.pgrp;
}

/** Whether group `pgid` still has a running member. A zombie whose other threads run still holds
 * its files and sockets, so it counts (`exitedStat`); a plain zombie does not. Only this
 * controller's recorded groups are asked, after it killed them. */
export function processGroupRunning(pgid: number): boolean {
  if (!groupId(pgid)) return false;
  if (process.platform === 'linux') {
    let names: string[];
    try { names = readdirSync('/proc').filter(name => /^\d+$/.test(name)); } catch { return true; }
    return names.some(name => {
      let fields: string[];
      try { fields = statFields(readFileSync(`/proc/${name}/stat`, 'utf8')); } catch { return false; }
      return Number(fields[2]) === pgid && !exitedStat(fields);
    });
  }
  const ps = spawnSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8', timeout: 2_000, env: psEnv() });
  if (ps.status !== 0) return true;
  return ps.stdout.split('\n').some(line => {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    return !!match && Number(match[1]) === pgid && !match[2]!.startsWith('Z');
  });
}

function groupMembers(pgid: number): Member[] {
  if (process.platform === 'linux') {
    let names: string[];
    try { names = readdirSync('/proc').filter(name => /^\d+$/.test(name)); } catch { return []; }
    return names.flatMap((name) => {
      const id = identity(Number(name));
      return id?.pgrp === pgid ? [{ pid: Number(name), token: id.token }] : [];
    });
  }
  if (process.platform !== 'darwin') return [];
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,lstart='], { encoding: 'utf8', timeout: 2_000, env: psEnv() });
  if (ps.status !== 0) return [];
  return ps.stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match && Number(match[2]) === pgid ? [{ pid: Number(match[1]), token: match[3]! }] : [];
  });
}

/** An exited leader's entry that no longer names our group: none of the members recorded at its
 * exit is still the same process in the group. */
function stale(pgid: number, leader: Leader): boolean {
  if (!exited(leader.child)) return false;
  return !(leader.members ?? []).some((member) => {
    const id = identity(member.pid);
    return id?.pgrp === pgid && id.token === member.token;
  });
}

function drop(pgid: number, leader: Leader): void {
  if (leaders.get(pgid) === leader) leaders.delete(pgid);
}

function prune(): void {
  for (const [pgid, leader] of leaders) if (stale(pgid, leader)) drop(pgid, leader);
}

/** How often a group that got SIGTERM is checked for members left. */
const GROUP_POLL_MS = 50;

/** The follow-up SIGKILL for a group that got SIGTERM, while it is still ours. The timer is
 * referenced so a host with nothing else to do (a headless `cez run`) stays up to send it, and it
 * stops as soon as the group is empty, so that host exits as soon as the group is gone
 * (hearsay-tools/cezarion#1286). Each check is one `kill(-pgid, 0)`; only the SIGKILL reads the
 * members, which on darwin spawns `ps` once each. */
function scheduleKill(pgid: number, leader: Leader, signalledAt: number): void {
  const deadline = signalledAt + (leader.timings?.killGraceMs ?? DEFAULT_RUNNER_TIMINGS.killGraceMs);
  const check = (): void => {
    if (leaders.get(pgid) !== leader) return;
    if (!processGroupAlive(pgid)) { drop(pgid, leader); return; }
    const left = deadline - Date.now();
    if (left > 0) setTimeout(check, Math.min(GROUP_POLL_MS, left));
    else if (!stale(pgid, leader)) signalProcessGroup(pgid, 'SIGKILL');
  };
  setTimeout(check, Math.max(0, Math.min(GROUP_POLL_MS, deadline - Date.now())));
}

/**
 * Reap an exited leader’s group only while a recorded member still matches. Rescan before
 * SIGTERM. If all recorded members disappeared first, retain unprovable descendants rather than
 * signal a reused group.
 */
function reap(pgid: number, leader: Leader): void {
  if (leaders.get(pgid) !== leader || leader.signalledAt !== undefined) return;
  const recorded = leader.members ?? [];
  const members = groupMembers(pgid);
  if (!members.some(m => recorded.some(r => r.pid === m.pid && r.token === m.token))) { drop(pgid, leader); return; }
  leader.members = members;
  leader.signalledAt = Date.now();
  signalProcessGroup(pgid, 'SIGTERM');
  scheduleKill(pgid, leader, leader.signalledAt);
}

/** Whether a session exit is normal (detached daemons survive) vs abnormal (reap session container). */
export function isNormalSessionExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  state: ExitState = {},
): boolean {
  if (state.forcedKill) return false;
  if (code === 0 && signal === null) return true;
  if (!state.gracefulEnd) return false;
  return signal === 'SIGTERM' || (signal === null && code === 143);
}

/** Mark that a runner's normal `end()` teardown is signalling `child` (for example OpenCode's
 * HTTP server SIGTERM on `end()`). Cleared if escalation sends `SIGKILL`. */
export function markGracefulEnd(child: ChildProcess): void {
  const state = exitStates.get(child);
  if (state) state.gracefulEnd = true;
}

function finalizeContainerOnExit(
  container: SessionContainer,
  code: number | null,
  signal: NodeJS.Signals | null,
  state: ExitState,
  timings: Partial<RunnerTimings> | undefined,
  signalledAt: number | undefined,
): void {
  if (isNormalSessionExit(code, signal, state)) {
    releaseSessionContainer(container);
    return;
  }
  const graceMs = timings?.killGraceMs ?? DEFAULT_RUNNER_TIMINGS.killGraceMs;
  if (signalledAt !== undefined) {
    const remaining = Math.max(0, signalledAt + graceMs - Date.now());
    reapSessionContainer(container, remaining);
    return;
  }
  afterExitDrain(() => reapSessionContainer(container, graceMs), exitDrainBudget(code), true);
}

interface SessionSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timings?: Partial<RunnerTimings> | undefined;
  scope?: SpawnScope | undefined;
  /** What the task's execution policy is told the process is for. Default: `agent-session`. */
  purpose?: SpawnPurpose | undefined;
}

type PreparedSpawn = ScopedCommand & { cwd: string; container: SessionContainer | undefined };

/** Build the placed spawn command, nesting inside `options.scope` without double-wrapping. The
 *  task's execution policy wraps the command first, so every placement stays outside its wrapper. */
function prepareSpawn(bin: string, args: readonly string[], options: SessionSpawnOptions): PreparedSpawn {
  const { cwd, scope } = options;
  const command = policyCommand(scope, bin, args, { cwd, env: options.env, purpose: options.purpose ?? 'agent-session' });
  if (scope?.wrap) {
    // A missing CLI reports the same spawn error as without a policy. The folder does not exist, so
    // a CLI that appears after the check still never starts outside the wrapper.
    if (!executableReachable(bin, cwd, options.env)) {
      return { file: bin, argv: [...args], env: options.env, cwd: join(cwd, `.squawk-missing-${randomUUID()}`), container: undefined };
    }
    if (!executableReachable(command.file, cwd, command.env)) {
      throw new Error(`The command of the task's execution policy cannot run: ${command.file} is not an executable file.`);
    }
  }
  return { ...placeCommand(command, cwd, scope), env: command.env, cwd };
}

function placeCommand({ file: bin, argv: args, env }: ScopedCommand, cwd: string, scope: SpawnScope | undefined): Pick<PreparedSpawn, 'file' | 'argv' | 'container'> {
  const parentCgroup = scope?.cgroupDir?.();
  const parentJob = scope?.jobName?.();
  if (scope && parentCgroup === undefined && parentJob === undefined) {
    const [file, argv] = scope.command(bin, args);
    return { file, argv, container: undefined };
  }
  const prepared = prepareSessionContainer(bin, args, { cwd, env, parentCgroup, parentJob });
  if (prepared.container === undefined && scope && executableReachable(bin, cwd, env)) {
    const [file, argv] = scope.command(bin, args);
    return { file, argv, container: undefined };
  }
  return prepared;
}

/** Spawn an agent session leader. Only a real detached `ChildProcess` with a pid is registered,
 * so a test's fake child (made-up pid) never reaches `process.kill(-pid)`. */
export function spawnSessionLeader(
  bin: string,
  args: readonly string[],
  options: SessionSpawnOptions,
): ChildProcessWithoutNullStreams {
  const grouped = process.platform !== 'win32';
  const { file, argv, env, cwd, container } = prepareSpawn(bin, args, options);
  let attempt;
  try {
    attempt = spawnWithEvidence(options.scope, () => spawn(file, argv, { cwd, env, detached: grouped }));
  } catch (error) {
    discardSessionContainer(container);
    throw error;
  }
  const { child, started } = attempt;
  spawned.add(child);
  const pid = child.pid;
  const realChild = child instanceof ChildProcess && pid !== undefined;
  if (!realChild) {
    discardSessionContainer(container);
    return child;
  }
  // A process the scope could not record is not owned: end it before anything relies on it.
  try { started(pid); } catch (error) {
    try { if (grouped) process.kill(-pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* already gone */ }
    discardSessionContainer(container);
    throw error;
  }
  const exitState: ExitState = {};
  exitStates.set(child, exitState);
  if (!grouped || !groupId(pid)) {
    if (container) {
      child.once('exit', (code, signal) => finalizeContainerOnExit(container, code, signal, exitState, options.timings, undefined));
    }
    return child;
  }
  prune();
  const leader: Leader = Object.assign(exitState, { child, timings: options.timings, container });
  leaders.set(pid, leader);
  // Runners clear their own SIGKILL timers when the leader exits. A member that ignored the
  // SIGTERM Squawk sent outlives it, so the follow-up SIGKILL for the group lives here. A leader
  // Squawk never signalled is reaped after the exit drain, so a descendant's final crash
  // diagnostic still lands first (harness row S19). The drain is referenced, and bounded by
  // EXIT_DRAIN_CAP_MS, so a host with nothing else to do stays up to reap.
  child.once('exit', (code, signal) => {
    if (container) finalizeContainerOnExit(container, code, signal, leader, options.timings, leader.signalledAt);
    if (leaders.get(pid) !== leader) return;
    leader.members = processGroupAlive(pid) ? groupMembers(pid) : [];
    if (stale(pid, leader)) { drop(pid, leader); return; }
    if (leader.signalledAt === undefined) afterExitDrain(() => reap(pid, leader), exitDrainBudget(code), true);
    else scheduleKill(pid, leader, leader.signalledAt);
  });
  return child;
}

function registeredLeaderForSignal(child: ChildProcess, signal: NodeJS.Signals): Leader | undefined {
  const state = exitStates.get(child);
  // Any explicit Stop / non-graceful signal or SIGKILL escalation marks the exit abnormal even
  // if the leader handles SIGTERM and exits with code 0 (hearsay-tools/squawk#1345).
  if (state && (signal === 'SIGKILL' || !state.gracefulEnd)) state.forcedKill = true;
  const pid = child.pid;
  const leader = pid === undefined ? undefined : leaders.get(pid);
  return leader?.child === child ? leader : undefined;
}

/** Signal a session: its whole group on POSIX, its tree on win32, else the leader alone. A
 * leader that already exited on its own is not group-signalled here: its exit scheduled the reap
 * of what it left behind (hearsay-tools/cezarion#1286). */
export function signalSession(child: ChildProcess, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform): void {
  const leader = registeredLeaderForSignal(child, signal);
  const pid = child.pid;
  if (leader && !leaderExited(child)) {
    leader.signalledAt ??= Date.now();
    signalProcessGroup(pid!, signal);
    return;
  }
  if (platform === 'win32' && pid !== undefined && spawned.has(child) && !exited(child)) {
    try {
      const taskkill = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      taskkill.on('error', () => { if (!exited(child)) child.kill(signal); });
      return;
    } catch { /* fall back to the leader alone */ }
  }
  child.kill(signal);
}

/** Immediate cleanup for a no-turn probe, including members left by an exited leader.
 * Keep the same recorded-member guard as the deferred runner reap; never signal a reused group. */
export function signalOwnedSessionGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const leader = registeredLeaderForSignal(child, signal);
  if (!leader) return;
  if (leader.container) signalSessionContainer(leader.container, signal);
  const pid = child.pid!;
  if (stale(pid, leader)) return;
  leader.signalledAt ??= Date.now();
  signalProcessGroup(pid, signal);
}

/** The pgid of a registered, still-running grouped leader, for the worker process ledger. */
/** Whether `pid` leads a session this process spawned: an agent's own process, which a process
 *  wait refuses because it ends only with the session (hearsay-tools/cezarion#1446). */
export function isSessionLeader(pid: number): boolean {
  return leaders.has(pid);
}

export function sessionGroupOf(pid: number): number | undefined {
  const leader = leaders.get(pid);
  return leader && !exited(leader.child) ? pid : undefined;
}

/** Squawk's own SIGINT/SIGTERM, passed to every agent group that still has members. */
export function forwardToSessionGroups(signal: NodeJS.Signals): void {
  for (const [pgid, leader] of [...leaders]) {
    if (leader.container) signalSessionContainer(leader.container, signal);
    if (stale(pgid, leader)) drop(pgid, leader);
    else if (processGroupAlive(pgid)) signalProcessGroup(pgid, signal);
  }
}

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, truncateSync, appendFileSync, writeFileSync, fstatSync } from 'node:fs';
import { Socket } from 'node:net';
import { join, resolve } from 'node:path';
import type { PreviewServer } from '@hearsay-tools/squawk/plugin/contract';
import { buildCommandEnv } from '../../core/agent-env.ts';
import { processStartToken, recordedProcessLive } from '../../core/process-stat.ts';
import { leaderWithChild, spawnDetached, spawnOwnedGroup, stopGroup, type GroupLeader } from '../../detached-process.ts';
import { CHROMIUM_PID_FILE } from './chromium.ts';
import { legacyRunsBeside, runDataDir } from '../../legacy-runs.ts';
import { policyCommand, scopedCommand, type ScopedCommand, type SpawnScope } from '../../core/spawn-scope.ts';

/**
 * Supervisor for one cezar-owned dev server (#781, spec 2026-10-02-live-preview-v1): spawn the
 * registered command in its own process group, TCP-probe until the port answers, and kill the
 * whole group on stop so a command that forks (`npm` -> `node` -> `vite`) frees its port.
 */

export const PREVIEW_PORT_WAIT_MS = 2 * 60_000;
export const PREVIEW_PROBE_MS = 2_000;
const PROBE_CONNECT_MS = 500;
const KILL_GRACE_MS = 5_000;
/** How long a SIGKILLed group gets to disappear before the stop resolves anyway. */
const KILL_SETTLE_MS = 2_000;
/** Squawk's own shutdown exits at `STOP_SERVE_BOUND_MS`, and nothing signals a group after that:
 *  the grace, the SIGKILL and the wait after it all end well inside that bound. */
export const SHUTDOWN_STOP = { graceMs: 2_000, killWaitMs: 1_000 } as const;
const LOG_TRIM_ABOVE = 5 * 1024 * 1024;
const LOG_KEEP = 1024 * 1024;
const LOG_CHECK_MS = 60_000;
const TAIL_READ = 64 * 1024;

export type DevServerState = 'starting' | 'up' | 'stalled' | 'exited' | 'stopped';
export type DevServerStopReason = 'user' | 'idle' | 'release' | 'shutdown';

function connects(host: string, port: number): Promise<boolean> {
  return new Promise(resolveConnect => {
    const socket = new Socket();
    const done = (up: boolean) => { socket.destroy(); resolveConnect(up); };
    socket.setTimeout(PROBE_CONNECT_MS);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

/** Does anything answer on `port`? Vite resolves `localhost` to `::1` on some hosts, so both loopbacks count. */
export async function probePort(port: number): Promise<boolean> {
  return (await connects('127.0.0.1', port)) || (await connects('::1', port));
}

const windowsShell = () => process.env.ComSpec ?? 'cmd.exe';

function shellCommand(command: string): [string, string[]] {
  return process.platform === 'win32' ? [windowsShell(), ['/d', '/s', '/c', command]] : ['/bin/sh', ['-c', command]];
}

const sleep = (ms: number) => new Promise<void>(resolveSleep => setTimeout(resolveSleep, ms));

/** SIGTERM one process, SIGKILL it if it is still there after the grace period. */
async function terminatePid(pid: number): Promise<void> {
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deadline = Date.now() + KILL_GRACE_MS;
  while (alive() && Date.now() < deadline) await sleep(50);
  if (alive()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ } }
}

/** SIGTERM the group, SIGKILL whatever is still there after the grace period. SIGKILL is delivered,
 *  not done: until the kernel tears the processes down they still hold their sockets. True once no
 *  member runs; false when one still runs `KILL_SETTLE_MS` after SIGKILL. On Windows, the leader's tree. */
function terminateGroup(leader: GroupLeader, times: { graceMs: number; killWaitMs: number } = { graceMs: KILL_GRACE_MS, killWaitMs: KILL_SETTLE_MS }): Promise<boolean> {
  return stopGroup(leader, times);
}

/** Keep the last 1 MiB once the log passes 5 MiB. The child holds the file open in append mode, so it keeps writing at the end. */
export function trimLog(path: string): void {
  try {
    if (statSync(path).size <= LOG_TRIM_ABOVE) return;
    const fd = openSync(path, 'r');
    const tail = Buffer.alloc(LOG_KEEP);
    try { readSync(fd, tail, 0, LOG_KEEP, fstatSync(fd).size - LOG_KEEP); } finally { closeSync(fd); }
    truncateSync(path, 0);
    appendFileSync(path, tail);
  } catch { /* a log we cannot trim only grows */ }
}

function readTail(path: string, lines: number): string[] {
  try {
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, TAIL_READ);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8').split('\n').filter(line => line.trim()).slice(-lines);
    } finally { closeSync(fd); }
  } catch { return []; }
}

export class DevServer extends EventEmitter {
  state: DevServerState = 'starting';
  exitCode?: number;
  attempts = 0;
  stopReason?: DevServerStopReason;

  private readonly server: PreviewServer;
  private readonly worktreePath: string;
  private readonly dir: string;
  private readonly probeMs: number;
  private readonly waitMs: number;
  private readonly scope: SpawnScope | undefined;
  private child?: ChildProcess;
  private leader?: GroupLeader;
  private childExited?: Promise<void>;
  private probeTimer?: NodeJS.Timeout | undefined;
  private waitTimer?: NodeJS.Timeout | undefined;
  private logTimer?: NodeJS.Timeout;
  private probing = false;
  private stopping?: Promise<boolean> | undefined;
  /** A stop gave up while members of the group still ran: the next stop tries again. */
  private leftover = false;

  constructor(opts: { server: PreviewServer; worktreePath: string; dir: string; probeMs?: number; waitMs?: number; scope?: SpawnScope | undefined }) {
    super();
    this.scope = opts.scope;
    this.server = opts.server;
    this.worktreePath = opts.worktreePath;
    this.dir = opts.dir;
    this.probeMs = opts.probeMs ?? PREVIEW_PROBE_MS;
    this.waitMs = opts.waitMs ?? PREVIEW_PORT_WAIT_MS;
  }

  private get pidPath() { return join(this.dir, `${this.server.port}.pid.json`); }
  private get logPath() { return join(this.dir, `${this.server.port}.log`); }

  start(): void {
    if (this.child) return;
    mkdirSync(this.dir, { recursive: true });
    // One log per start: after Start again, 5.8 must show this run's failure, not the last one's tail.
    writeFileSync(this.logPath, '', { mode: 0o600 });
    const logFd = openSync(this.logPath, 'a');
    const cwd = resolve(this.worktreePath, this.server.cwd ?? '.');
    // stdin is closed: nobody can answer a prompt from the cockpit, so one fails fast into `exited` with its log.
    // The command is the agent's and runs outside its sandbox: it gets the curated env, never Squawk's secrets (#427).
    const env = buildCommandEnv();
    // A worker's server starts in its scope; a scope that refuses (its destroy has begun) or cannot
    // record the process starts nothing (ADR 0032).
    const refuse = (error: unknown) => {
      try { appendFileSync(this.logPath, `Squawk could not start the command: ${(error as Error).message}\n`); } catch { /* log is best effort */ }
      closeSync(logFd);
      this.finish('exited');
    };
    // A worker's server starts in its scope on every platform (a Windows Job Object or a cgroup,
    // ADR 0032), and the scope refuses a start once destroy has begun.
    let launch: ScopedCommand;
    let parentJobs: string[] | undefined;
    try {
      const [file, args] = shellCommand(this.server.command);
      const context = { cwd, env, purpose: 'preview' as const };
      const workerJob = process.platform === 'win32' ? this.scope?.jobName?.() : undefined;
      if (workerJob) {
        const policy = policyCommand(this.scope, file, args, context);
        launch = policy;
        parentJobs = [workerJob];
      } else launch = scopedCommand(this.scope, file, args, context);
    } catch (error) { refuse(error); return; }
    let started: { child: ChildProcess; leader: GroupLeader };
    try { started = this.spawnServer(launch, cwd, logFd, parentJobs); }
    catch (error) { refuse(error); return; }
    const child = started.child;
    this.leader = started.leader;
    const pid = started.leader.pid;
    if (process.platform !== 'win32' && this.scope && pid !== undefined) {
      try { this.scope.started(pid); } catch (error) {
        child.on('error', () => undefined);
        try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
        refuse(error); return;
      }
    }
    closeSync(logFd);
    this.child = child;
    this.childExited = new Promise<void>(resolveExit => {
      child.once('error', error => {
        try { appendFileSync(this.logPath, `Squawk could not start the command: ${error.message}\n`); } catch { /* log is best effort */ }
        resolveExit();
        this.finish('exited');
      });
      child.once('exit', (code) => {
        resolveExit();
        if (code !== null) this.exitCode = code;
        const pid = this.leader?.pid ?? child.pid;
        // A stop in progress decides the state once the whole group is gone, not when the leader is.
        if (this.stopping) return;
        if (pid === undefined) return this.finish('exited');
        // A leader that dies on its own can leave a forked server holding the port. Reap the group
        // the way a stop does (SIGKILL after the grace period, so a holder that ignores SIGTERM goes
        // too), and keep the pid record until the group is gone: `stop()` awaits the same cleanup.
        this.finish('exited', { keepRecord: true });
        this.stopping = this.settleStop(pid, terminateGroup(this.leader ?? { pid, child }));
      });
    });
    if (child.pid !== undefined) {
      writeFileSync(this.pidPath, JSON.stringify({ pid: this.leader.pid, pgid: this.leader.pid, ...(this.leader.start ? { startToken: this.leader.start } : {}), ...(this.leader.job ? { job: this.leader.job } : {}) }), { mode: 0o600 });
      this.beginWaiting();
      this.logTimer = setInterval(() => trimLog(this.logPath), LOG_CHECK_MS);
      this.logTimer.unref();
    }
  }

  private spawnServer({ file, argv, env }: ScopedCommand, cwd: string, logFd: number, parentJobs?: readonly string[]): { child: ChildProcess; leader: GroupLeader } {
    const stdio: ['ignore', number, number] = ['ignore', logFd, logFd];
    if (process.platform !== 'win32') {
      const child = spawnDetached(file, argv, { cwd, env, stdio });
      if (!Number.isSafeInteger(child.pid)) throw new Error('preview process did not provide a pid');
      const pid = child.pid as number;
      return { child, leader: { pid, child, start: processStartToken(pid) } };
    }
    // A task scope already places the command in its worker Job Object. An unscoped preview gets
    // its own named Job Object, so a later stop does not depend on the shell PID still existing.
    if (!this.scope?.wrap || parentJobs?.length) {
      const started = spawnOwnedGroup(file, argv, {
        cwd, env, stdio, ...(parentJobs ? { parentJobs } : {}),
        onWarning: message => { try { appendFileSync(this.logPath, `${message}\n`); } catch { /* best effort */ } },
      });
      return { child: started.child, leader: leaderWithChild(started.leader, started.child) };
    }
    const child = spawn(file, argv, { cwd, env, windowsHide: true, stdio });
    return { child, leader: { pid: child.pid!, child, start: processStartToken(child.pid!) } };
  }

  /** The owner pressed "keep waiting" on a stalled server: probe again for another full window. */
  keepWaiting(): void {
    if (this.state !== 'stalled') return;
    this.setState('starting');
    this.beginWaiting();
  }

  /** True once no member of the group runs. False when one outlived SIGKILL: the state stays as it
   *  was, the pid record stays for the boot sweep, the log says so, and the next stop tries again.
   *  `shutdown` ends the group within `SHUTDOWN_STOP`, also when a stop with the longer grace runs. */
  stop(reason: DevServerStopReason): Promise<boolean> {
    if (this.stopping) {
      if (reason === 'shutdown' && this.leader) void terminateGroup(this.leader, SHUTDOWN_STOP);
      return this.stopping;
    }
    if (!this.leftover && (this.state === 'exited' || this.state === 'stopped')) return Promise.resolve(true);
    this.stopping = this.terminate(reason);
    return this.stopping;
  }

  logTail(lines = 4): string[] {
    return readTail(this.logPath, lines);
  }

  private async terminate(reason: DevServerStopReason): Promise<boolean> {
    this.stopReason = reason;
    if (!this.leader) { this.finish('stopped'); return true; }
    if (!(await this.settleStop(this.leader.pid, terminateGroup(this.leader, reason === 'shutdown' ? SHUTDOWN_STOP : undefined)))) return false;
    await this.childExited;
    this.finish('stopped');
    return true;
  }

  /** The verdict of a group stop: a group that is gone takes its pid record with it; one that is
   *  not keeps the record and leaves the next stop free to try again. */
  private async settleStop(pid: number, stop: Promise<boolean>): Promise<boolean> {
    const stopped = await stop;
    this.leftover = !stopped;
    if (stopped) { this.removeRecord(pid); return true; }
    this.stopping = undefined;
    try { appendFileSync(this.logPath, 'Squawk could not stop the command: its processes still run after SIGKILL.\n'); } catch { /* log is best effort */ }
    return false;
  }

  private beginWaiting(): void {
    this.endWaiting();
    this.probeTimer = setInterval(() => { void this.probeOnce(); }, this.probeMs);
    this.waitTimer = setTimeout(() => {
      if (this.state !== 'starting') return;
      this.endWaiting();
      this.setState('stalled');
    }, this.waitMs);
  }

  private endWaiting(): void {
    clearInterval(this.probeTimer);
    clearTimeout(this.waitTimer);
    this.probeTimer = this.waitTimer = undefined;
  }

  private async probeOnce(): Promise<void> {
    if (this.probing || this.state !== 'starting') return;
    this.probing = true;
    this.attempts += 1;
    this.emit('attempt', this.attempts);
    const up = await probePort(this.server.port);
    this.probing = false;
    if (up && this.state === 'starting') {
      this.endWaiting();
      this.setState('up');
    }
  }

  /** A terminal state: the process is gone, so timers and (unless its group is still being reaped) the pid record go with it. */
  private finish(state: 'exited' | 'stopped', opts: { keepRecord?: boolean } = {}): void {
    if (this.state === 'exited' || this.state === 'stopped') return;
    this.endWaiting();
    clearInterval(this.logTimer);
    if (!opts.keepRecord && this.leader) this.removeRecord(this.leader.pid);
    this.setState(state);
  }

  /** Only our own record: a Start again on the same port may already have written its successor's. */
  private removeRecord(pid: number): void {
    try {
      if ((JSON.parse(readFileSync(this.pidPath, 'utf8')) as { pid?: unknown }).pid !== pid) return;
    } catch { /* missing or unreadable: nothing of ours to keep */ }
    rmSync(this.pidPath, { force: true });
  }

  private setState(state: DevServerState): void {
    this.state = state;
    this.emit('state', state);
  }
}

/** Each run's preview directory under `dataDir`, and those of the tasks a project move left in
 *  `.ai/cezar/` (`legacy-runs.ts`): their servers and browsers keep their records there. */
function previewRunDirectories(dataDir: string): Array<{ runId: string; directory: string }> {
  const root = join(dataDir, 'preview');
  const runs = existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).filter(run => run.isDirectory()).map(run => ({ runId: run.name, directory: join(root, run.name) }))
    : [];
  let kept: string[] = [];
  // An unreadable kept-task list: sweep only this directory, never a guessed one.
  try { kept = legacyRunsBeside(dataDir); } catch { /* none of the kept tasks' records are touched */ }
  for (const runId of kept) {
    const legacy = runDataDir(dataDir, runId);
    const directory = join(legacy, 'preview', runId);
    // Only the run's own real directory: a link at preview/ or preview/<id> could name another run's records.
    try {
      if (lstatSync(directory).isDirectory() && realpathSync(directory) === join(realpathSync(legacy), 'preview', runId)) runs.push({ runId, directory });
    } catch { /* absent or unreadable: nothing of this run's to sweep */ }
  }
  return runs;
}

/** One leftover record: the kill it starts, or undefined when the record names nothing to kill. A
 *  dev server's record stays until its group is gone, so the next boot tries a group that outlived
 *  SIGKILL again; every other record goes now. */
function sweepRecord(path: string, what: number | 'browser'): Promise<unknown> | undefined {
  let record: unknown;
  try { record = JSON.parse(readFileSync(path, 'utf8')); } catch { /* unreadable: nothing to kill */ }
  const { pid, pgid, startToken, job } = (record ?? {}) as { pid?: unknown; pgid?: unknown; startToken?: unknown; job?: unknown };
  const validJob = process.platform === 'win32' && typeof job === 'string' && /^Local\\squawk-process-[0-9a-f-]{36}$/.test(job);
  // A dev server leads its own group. The token verifies a legacy PID; the named Job Object proves
  // the new Windows record even after its wrapper leader exits.
  if (typeof pid !== 'number' || (what !== 'browser' && pgid !== pid) || (validJob ? false : typeof startToken !== 'string')) { rmSync(path, { force: true }); return undefined; }
  const live = typeof startToken === 'string' && recordedProcessLive({ pid, startToken }) && processStartToken(pid) === startToken;
  const ours = what === 'browser' ? live : validJob || live;
  if (!ours) { rmSync(path, { force: true }); return undefined; }
  if (what === 'browser') { rmSync(path, { force: true }); return terminatePid(pid); }
  return terminateGroup({ pid, ...(typeof startToken === 'string' ? { start: startToken } : {}), ...(validJob ? { job } : {}) }).then(stopped => { if (stopped) removeSweptRecord(path, pid); });
}

/** A record the sweep stopped, unless a server started meanwhile on the port wrote its own. */
function removeSweptRecord(path: string, pid: number): void {
  try {
    if ((JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }).pid !== pid) return;
  } catch { /* missing or unreadable: nothing of the swept group's to keep */ }
  rmSync(path, { force: true });
}

/**
 * Boot sweep: a crashed Squawk leaves pid records behind, `<port>.pid.json` for each dev server and
 * `chromium.pid.json` for the task's browser. Kill only when the recorded pid is still the process
 * we started (an exactly matching start token), so a reused pid is never hit; a missing or
 * unreadable token means skip. A dev server's whole group goes; Chromium shares Squawk's group, so
 * only its pid is signalled.
 * The record goes, except one `keep` claims (a server or browser the live host still runs) and one
 * whose group outlived SIGKILL. Returns how many processes it tried to kill.
 */
export async function sweepPreviewLeftovers(dataDir: string, opts: { keep?: ((runId: string, what: number | 'browser') => boolean) | undefined } = {}): Promise<number> {
  const kills: Promise<unknown>[] = [];
  for (const { runId, directory } of previewRunDirectories(dataDir)) {
    for (const file of readdirSync(directory)) {
      if (!file.endsWith('.pid.json')) continue;
      const what = file === CHROMIUM_PID_FILE ? 'browser' : Number(file.slice(0, -'.pid.json'.length));
      if (opts.keep?.(runId, what)) continue;
      const kill = sweepRecord(join(directory, file), what);
      if (kill) kills.push(kill);
    }
  }
  await Promise.all(kills);
  return kills.length;
}

import type { Readable, Writable } from 'node:stream';
import type { AgentRunSpec } from '../agent-runner.ts';
import { boundOutputDrainAfterExit, DEFAULT_RUNNER_TIMINGS } from '../runner-runtime.ts';
import { SessionDescendants } from '../session-descendants.ts';
import { signalSession, spawnSessionLeader } from '../session-process.ts';

const STDERR_TAIL = 32_768;

/** What starts one agent process. */
export interface AcpLaunch {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** A private folder of this process. The session removes it after the process ends. */
  readonly temp: string;
  /** The error when `executable` does not exist. */
  readonly missing: string;
  /** Runs once with the PID of the started process. A throw fails the session. */
  started?(pid: number): void;
}

/** The agent's process tree: spawn, stderr tail, and the end of input, SIGTERM and SIGKILL in turn. */
export class AcpProcess {
  readonly streams: { input: Writable; output: Readable };
  /** Resolves with the exit code once the process and its pipes are closed. */
  readonly exited: Promise<number | null>;
  /** `launch.started` threw: the process runs, but the session cannot use it. */
  readonly startError: Error | undefined;
  stderr = '';
  private readonly child;
  private readonly descendants;
  private readonly graceMs: number;
  private readonly killGraceMs: number;
  private term: NodeJS.Timeout | undefined;
  private kill: NodeJS.Timeout | undefined;

  constructor(launch: AcpLaunch, spec: Pick<AgentRunSpec, 'cwd' | 'scope' | 'timings'>, onError: (error: Error) => void) {
    this.graceMs = spec.timings?.eofTermGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofTermGraceMs;
    this.killGraceMs = spec.timings?.eofKillGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofKillGraceMs;
    this.child = spawnSessionLeader(launch.executable, [...launch.args], { cwd: spec.cwd, env: launch.env, scope: spec.scope, timings: spec.timings });
    try { if (this.child.pid) launch.started?.(this.child.pid); }
    catch (error) { this.startError = error instanceof Error ? error : new Error(String(error)); }
    this.descendants = new SessionDescendants(this.child);
    boundOutputDrainAfterExit(this.child);
    this.streams = { input: this.child.stdin, output: this.child.stdout };
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL); });
    this.child.on('error', error => onError((error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(launch.missing) : error));
    this.exited = new Promise(resolve => this.child.once('close', resolve));
  }

  get pid(): number | undefined { return this.child.pid; }
  /** Note the commands the agent started, while it still lists them. */
  captureTree(): void { this.descendants.capture(); }
  endInput(): void { this.child.stdin.end(); }
  /** Give the agent its grace time to exit, then run `before` and stop the tree. */
  terminateLater(before?: () => void): void {
    this.term = setTimeout(() => { before?.(); this.terminate(); }, this.graceMs);
  }
  terminate(): void {
    this.descendants.terminate(this.killGraceMs);
    signalSession(this.child, 'SIGTERM');
    this.kill = setTimeout(() => signalSession(this.child, 'SIGKILL'), this.killGraceMs);
  }
  /** The process exited: stop what it left running. */
  reap(): void {
    clearTimeout(this.term); clearTimeout(this.kill);
    this.descendants.terminate(this.killGraceMs);
  }
}

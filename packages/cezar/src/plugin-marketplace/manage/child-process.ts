import { setTimeout as delay } from 'node:timers/promises';
import type { ChildProcess } from 'node:child_process';
import { leaderWithChild, startOwnedGroup, stopGroup, type GroupLeader, type ReadStart } from '../../detached-process.ts';
import { squawkInvocation } from '../../home/squawk-command.ts';

/**
 * One `hsq plugins …` command in a cold child process (spec 2026-12-25-plugin-marketplace § Child
 * process, ADR 0092 § 3). The installer's synchronous work runs there, never in the server. git and
 * npm stay in the child's process group, so a stop reaches them too.
 */

export const MAX_OUTPUT_BYTES = 1024 * 1024;
/** `inspect` needs a moment after SIGTERM to remove its temporary folder. */
const TIMEOUT_STOP = { graceMs: 5_000, killWaitMs: 1_000 };
/** `stopServe` ends the server after 5 s, and nothing signals the group after that. */
const SHUTDOWN_STOP = { graceMs: 2_000, killWaitMs: 1_000 };
/** How long the last output may take once no process of the group runs. */
const LAST_OUTPUT_MS = 1_000;

export type CommandEnd =
  | { readonly kind: 'exited'; readonly code: number | null; readonly stdout: string }
  | { readonly kind: 'too-large' | 'timeout' | 'stopped' | 'not-started' };

/** What a test replaces. */
export interface ChildOptions {
  readonly invocation?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly readStart?: ReadStart;
}

/**
 * Run the running Squawk with `args`, without a shell and without stdin. It settles once no process
 * of the group runs; on Windows, once the command ended. An abort of `stop` ends the group within `SHUTDOWN_STOP`, also while a
 * timeout stops it.
 */
export async function runPluginCommand(args: readonly string[], timeoutMs: number, stop: AbortSignal, options: ChildOptions = {}): Promise<CommandEnd> {
  const [file, ...entry] = options.invocation ?? squawkInvocation();
  let started: Awaited<ReturnType<typeof startOwnedGroup>>;
  try {
    started = await startOwnedGroup(file!, [...entry, ...args], {
      env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      // Windows has no start identity. There the handle in `leader` proves the process.
      requireStart: process.platform !== 'win32',
      ...(options.readStart ? { readStart: options.readStart } : {}),
    });
  } catch {
    return { kind: 'not-started' };
  }
  const { child } = started;
  const leader: GroupLeader = leaderWithChild(started.leader, child);
  const output = keepOutput(child);
  const exited = new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void stopGroup(leader, TIMEOUT_STOP).catch(() => false);
  }, timeoutMs);
  const shutdown = () => { void stopGroup(leader, SHUTDOWN_STOP).catch(() => false); };
  stop.addEventListener('abort', shutdown, { once: true });
  if (stop.aborted) shutdown();
  try {
    await exited;
    clearTimeout(timer);
    // What the command left in its group ends too, so the next command never meets it.
    await stopGroup(leader, TIMEOUT_STOP);
    if (stop.aborted) return { kind: 'stopped' };
    if (timedOut) return { kind: 'timeout' };
    const stdout = await output.text();
    return stdout === undefined ? { kind: 'too-large' } : { kind: 'exited', code: child.exitCode, stdout };
  } finally {
    stop.removeEventListener('abort', shutdown);
    child.stdout!.destroy();
  }
}

/** Read stdout to its end and keep at most `MAX_OUTPUT_BYTES`. More never stops the command: it can be in the middle of a change. */
function keepOutput(child: ChildProcess): { text(): Promise<string | undefined> } {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stdout = child.stdout!;
  stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= MAX_OUTPUT_BYTES) chunks.push(chunk);
    else chunks.length = 0;
  });
  const closed = new Promise<void>(resolve => { stdout.once('close', resolve); });
  stdout.on('error', () => { /* `close` follows */ });
  return {
    async text() {
      await Promise.race([closed, delay(LAST_OUTPUT_MS, undefined, { ref: false })]);
      return bytes > MAX_OUTPUT_BYTES ? undefined : Buffer.concat(chunks).toString('utf8');
    },
  };
}

import type { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import { open, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runGit, spawnGatedGit, type RunGitError } from './git-command.ts';
import {
  acquireMutationClaim, claimFiles, mayExist, MAX_QUEUED_WAIT_MS,
  type HeldClaim, type MutationHolder, type MutationLabel,
} from './git-worktree-claims.ts';

export type { MutationHolder, MutationLabel };

/** `timedOut` is set when git was killed at the command's `timeout`; `childrenRunning` when Git
 * children it started may still be running, which also holds the lock claim until they are gone. */
export interface WorktreeGitResult { ok: boolean; stdout: string; stderr: string; timedOut?: true; childrenRunning?: true }
/** `input` is written to git's stdin — what `update-ref --stdin` needs for a multi-ref transaction. */
export type WorktreeGit = (cwd: string, args: string[], timeout?: number, input?: string) => Promise<WorktreeGitResult>;

/** The holder as one phrase: `worker-destroy for <id> (pid 42)`; a claim without a label is an unknown operation. */
export function describeMutationHolder(holder: MutationHolder): string {
  return `${holder.operation ?? 'an unknown operation'}${holder.owner ? ` for ${holder.owner}` : ''} (pid ${holder.pid})`;
}

export class WorktreeMutationLockTimeout extends Error {
  constructor(readonly holder?: MutationHolder) {
    super(`timed out waiting for worktree mutation lock${holder ? `; held by ${describeMutationHolder(holder)}` : ''}`);
  }
}

/**
 * How a caller waits for the lock. `waitMs` (at most 120 s, 120 s when absent) is the base budget;
 * `perClaimMs` adds that much for each claim queued ahead at entry, up to 10 min in all. `label`
 * names the caller in its claim, so a waiter that times out can say who holds the lock.
 */
export type WorktreeMutationOptions = { waitMs?: number; perClaimMs?: number; label?: MutationLabel };

/** The most git output a command under the lock may leave, per stream. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const CHILDREN_RUNNING = 'Git child processes of the timed-out command may still be running';

type Command = { cwd: string; args: string[]; timeout?: number | undefined; input?: string | undefined };
/** A command's result, and the process group it left running when its children survived. */
type Outcome = { result: WorktreeGitResult; survivors?: number };

/**
 * Serialize mutations by canonical Git common directory (ADR 0003, ADR 0076). The caller holds the
 * claim itself; each Git command runs in its own process group, recorded in the claim before git
 * starts, so the claim outlives a caller that dies while its git still runs.
 */
export async function withWorktreeMutation<T>(repoRoot: string, operation: (git: WorktreeGit) => Promise<T>, options: WorktreeMutationOptions = {}): Promise<T> {
  const waitMs = options.waitMs ?? 120_000;
  const perClaimMs = options.perClaimMs ?? 0;
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 120_000) throw new Error('invalid worktree mutation wait budget');
  if (!Number.isSafeInteger(perClaimMs) || perClaimMs < 0 || perClaimMs > MAX_QUEUED_WAIT_MS) throw new Error('invalid worktree mutation wait budget');
  // One deadline for finding the common directory and for the queue: `waitMs` bounds both together.
  const startedAt = Date.now();
  const common = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot, timeout: Math.max(1, Math.min(30_000, waitMs)) }).then(
    ({ stdout }) => stdout.trim(),
    (error: RunGitError) => { throw new Error(`cannot resolve Git common directory: ${error.stderr.trim() || error.message}`); },
  );
  const directory = join(await realpath(common), 'cezar-worktree-mutations');
  const acquired = await acquireMutationClaim(directory, {
    waitMs: Math.max(0, waitMs - (Date.now() - startedAt)), perClaimMs, ...(options.label ? { label: options.label } : {}),
  }).catch((error: unknown) => { throw new Error(`worktree mutation coordination failed: ${String(error)}`); });
  if ('holder' in acquired) throw new WorktreeMutationLockTimeout(acquired.holder);
  const session = mutationSession(acquired.claim);
  try {
    return await operation(session.git);
  } finally {
    await session.close();
  }
}

/** The `git` an operation gets: one command at a time, each published in the claim while it runs. */
function mutationSession(claim: HeldClaim) {
  let queue: Promise<unknown> = Promise.resolve();
  let refusal: Error | undefined;
  let survivors: number | undefined;
  const git: WorktreeGit = (cwd, args, timeout, input) => {
    const run = queue.then(async () => {
      // A command whose children may still write admits no further mutation.
      if (refusal) throw refusal;
      const outcome = await runClaimed(claim, { cwd, args, timeout, input }).catch((error: unknown) => {
        refusal = new Error(`worktree mutation command failed: ${String(error)}`);
        throw refusal;
      });
      if (outcome.survivors !== undefined) {
        survivors = outcome.survivors;
        refusal = new Error(`worktree mutation command failed: ${CHILDREN_RUNNING}`);
      }
      return outcome.result;
    });
    queue = run.catch(() => undefined);
    return run;
  };
  return {
    git,
    async close() {
      await queue;
      // The claim outlives this caller: the group probe frees it once every member is gone.
      if (survivors !== undefined) await claim.leaveToGroup(survivors);
      else await claim.release();
    },
  };
}

function runClaimed(claim: HeldClaim, command: Command): Promise<Outcome> {
  return process.platform === 'win32' ? runWindows(claim, command) : runGrouped(claim, command);
}

/** Windows has no process groups: the claim says git runs while it does, and a caller that dies
 * meanwhile leaves a claim no reader can prove free (`readMutationClaim`). */
async function runWindows(claim: HeldClaim, command: Command): Promise<Outcome> {
  await claim.write({ gitRunning: true });
  const result = await runGit(command.args, { cwd: command.cwd, maxBuffer: MAX_OUTPUT_BYTES, timeout: command.timeout, input: command.input ?? '' }).then(
    ({ stdout, stderr }): WorktreeGitResult => ({ ok: true, stdout, stderr }),
    (error: RunGitError): WorktreeGitResult => ({ ok: false, stdout: error.stdout ?? '', stderr: error.stderr || error.message || '',
      ...(error.killed && command.timeout ? { timedOut: true as const } : {}) }),
  );
  await claim.write({ gitRunning: false });
  // Its children may still run, and a kept claim could never be freed here: it is released as
  // usual, and only the caller's rollback and retry are skipped.
  return { result: result.timedOut ? { ...result, childrenRunning: true, stderr: `${result.stderr}\n${CHILDREN_RUNNING}`.trim() } : result };
}

type ClaimFiles = ReturnType<typeof claimFiles>;
type Exit = { code: number | null } | { error: Error };
type Started = { child: ChildProcess; exited: Promise<Exit>; gate: Writable | null };

/**
 * Run one Git command in its own process group. Its output goes to files beside the claim, so git
 * finishes even when this caller dies. The claim names the group before the gate opens: no git
 * runs that a reader of the claim cannot see.
 */
async function runGrouped(claim: HeldClaim, command: Command): Promise<Outcome> {
  const files = claimFiles(claim.path);
  const { child, exited, gate } = await startGated(files, command);
  const group = child.pid;
  if (group === undefined) {
    const end = await exited;
    return { result: { ok: false, stdout: '', stderr: 'error' in end ? end.error.message : `Command failed: git ${command.args.join(' ')}` } };
  }
  try {
    await claim.write({ gitRunning: true, group });
  } catch (error) {
    // The gate never opens: sh reads end of file and exits without starting git.
    gate?.destroy();
    await exited;
    throw error;
  }
  gate?.end('\n');
  const run = await superviseGroup(group, exited, files, command.timeout);
  if (run.settled === 'running') {
    // Survivors keep the group the claim already names: nothing below may release it.
    const result = await commandResult(files, command, false, run.overran);
    return { result: { ...result, childrenRunning: true, stderr: `${result.stderr}\n${CHILDREN_RUNNING}`.trim() }, survivors: group };
  }
  await claim.write({ gitRunning: false });
  return { result: await commandResult(files, command, run.ok, run.overran) };
}

/** Open the command's files and start git held at its gate; the gate is still closed. */
async function startGated(files: ClaimFiles, command: Command): Promise<Started> {
  if (command.input !== undefined) await writeFile(files.in, command.input, { mode: 0o600 });
  const handles = await Promise.all([
    command.input === undefined ? undefined : open(files.in, 'r'),
    open(files.out, 'w', 0o600),
    open(files.err, 'w', 0o600),
  ]);
  const closeAll = () => Promise.all(handles.map(handle => handle?.close()));
  let child: ChildProcess;
  try {
    child = spawnGatedGit(command.args, { cwd: command.cwd, stdin: handles[0]?.fd ?? 'ignore', stdout: handles[1].fd, stderr: handles[2].fd });
  } catch (error) {
    await closeAll();
    throw error;
  }
  // Listen before the first await: a spawn failure (a missing `cwd`) emits error, never exit, on the next tick.
  const exited = new Promise<Exit>(resolve => {
    child.once('exit', code => resolve({ code }));
    child.once('error', error => { if (child.pid === undefined) resolve({ error }); });
  });
  const gate = child.stdio[3] as Writable | null;
  // A gate closed by a sh that already exited (a failed spawn) reports EPIPE; the exit says what happened.
  gate?.on('error', () => undefined);
  // The child holds its own copies from here on.
  await closeAll();
  return { child, exited, gate };
}

/**
 * Watch a started command until its whole group is gone: stop it at its timeout, or when its
 * output passes the limit while it runs, as execFile's maxBuffer did.
 */
async function superviseGroup(group: number, exited: Promise<Exit>, files: ClaimFiles, timeout: number | undefined) {
  const deadline = timeout ? Date.now() + timeout : undefined;
  let timedOut = false;
  let overflow = false;
  // The group: git and every child it started, such as the checkout of `worktree add`.
  const stop = () => { try { process.kill(-group, 'SIGTERM'); } catch { /* already gone */ } };
  const timer = timeout ? setTimeout(() => { timedOut = true; stop(); }, timeout) : undefined;
  const watch = setInterval(() => {
    void outputOverLimit(files).then(over => { if (over && !overflow) { overflow = true; stop(); } });
  }, OUTPUT_CHECK_MS);
  const end = await exited;
  clearTimeout(timer);
  // Git's exit does not end its group: a git killed by a signal (OOM), or a hook it ran in the
  // background, can leave a child that still writes. A stopped command's group gets no more time.
  const settled = await settleGroup(group, deadline, () => overflow || timedOut);
  clearInterval(watch);
  return {
    settled,
    // A command whose group had to be signalled at its deadline overran its bound.
    overran: timedOut || (!overflow && settled !== 'exited'),
    ok: 'code' in end && end.code === 0 && settled === 'exited' && !timedOut && !overflow,
  };
}

/** How often a running command's output files are measured against the limit. */
const OUTPUT_CHECK_MS = 100;

async function outputOverLimit(files: ClaimFiles): Promise<boolean> {
  const sizes = await Promise.all([files.out, files.err].map(file => stat(file).then(info => info.size, () => 0)));
  return sizes.some(size => size > MAX_OUTPUT_BYTES);
}

const groupProbe = (pid: number) => { process.kill(pid, 0); };
const pause = () => new Promise(resolve => setTimeout(resolve, 50));

/**
 * Wait for every member of a command's group to exit: until the command's deadline, or at once for
 * a command already stopped (timed out, or over the output limit), then SIGTERM and 10 s more.
 * `exited` without that SIGTERM, `signalled` when the group ended only after it, `running` when
 * members remain. Only ESRCH from the group probe proves every member gone (ADR 0003: no PID or
 * `ps` snapshot).
 */
async function settleGroup(group: number, deadline: number | undefined, stopped: () => boolean): Promise<'exited' | 'signalled' | 'running'> {
  // Without a deadline it waits as long as git's children run, as the wait for git's output to close did before ADR 0076.
  while (mayExist(groupProbe, -group)) {
    if (stopped() || (deadline !== undefined && Date.now() >= deadline)) {
      try { process.kill(-group, 'SIGTERM'); } catch { /* already gone */ }
      for (let waited = 0; waited < 10_000; waited += 50) {
        if (!mayExist(groupProbe, -group)) return 'signalled';
        await pause();
      }
      return mayExist(groupProbe, -group) ? 'running' : 'signalled';
    }
    await pause();
  }
  return 'exited';
}

async function readOutput(path: string): Promise<string | undefined> {
  return (await stat(path)).size > MAX_OUTPUT_BYTES ? undefined : readFile(path, 'utf8');
}

/** The result of a finished command; it never rejects, so a failed read cannot drop a survivor's claim. */
async function commandResult(files: { out: string; err: string }, command: Command, ok: boolean, timedOut: boolean): Promise<WorktreeGitResult> {
  let stdout: string | undefined;
  let stderr: string | undefined;
  try { [stdout, stderr] = await Promise.all([readOutput(files.out), readOutput(files.err)]); } catch (error) {
    return { ok: false, stdout: '', stderr: `cannot read the output of git ${command.args[0] ?? ''}: ${String(error)}`, ...(timedOut ? { timedOut: true as const } : {}) };
  }
  if (stdout === undefined || stderr === undefined) {
    return { ok: false, stdout: '', stderr: `git ${command.args[0] ?? ''} output is over the ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB limit` };
  }
  if (ok) return { ok, stdout, stderr };
  return {
    ok,
    stdout,
    stderr: stderr || `Command failed: git ${command.args.join(' ')}`,
    // A git killed at its bound says so: its stderr alone reads like any other failure.
    ...(timedOut ? { timedOut: true as const } : {}),
  };
}

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { JOB_EXIT_SUFFIX, JOB_NAME, JOB_RECORD_SUFFIX } from '../../process-wait/job-exit-file.ts';
import { DatabaseSync } from 'node:sqlite';
import { groupOwned, processPredatesCurrentBoot } from '../../core/process-ownership.ts';
import { ownCgroup } from '../../core/os-cgroup.ts';
import { startBreakawayProcess } from '../../core/os-win-job.ts';
import { SESSION_CGROUP_PREFIX } from '../../core/session-containment.ts';
import { recordedProcessLive } from '../../core/process-stat.ts';
import { pidExists } from '../../core/process-stat.ts';
import { processGroupAlive } from '../../core/session-process.ts';
import { processStartToken, spawnDetached, startOwnedGroup, stopGroup } from '../../detached-process.ts';
import { ownCommand } from './command.ts';

/**
 * A long command an agent starts from its own shell and leaves running (hearsay-tools/cezarion#3097).
 * A supervisor process leads a session of its own, so the command outlives the shell call, the turn
 * and the agent session on every runner: Codex ends a command's process group when the command
 * returns, and Squawk ends a session's group when the session ends. The supervisor writes the
 * command's output to a log file and its exit code to an exit file, and its own PID is the one a
 * process wait watches. Each start has files of its own, `<name>.<run>.log` and `<name>.<run>.exit`:
 * a process wait still open on an earlier start of the name never reads a later start's exit code.
 *
 * The supervisor, not its starter, claims the name: it is the process that lives as long as the
 * job, so no starter's death leaves a claim behind or a job unclaimed. The claim is one SQLite
 * write transaction on `<name>.job.db`. The database serializes claimants, and the operating
 * system drops a dead claimant's file lock, so nothing is ever taken over by age or by guess.
 */

const RECORD_SUFFIX = JOB_RECORD_SUFFIX;
const EXIT_SUFFIX = JOB_EXIT_SUFFIX;
const NAME = JOB_NAME;
/** How long a start waits for its supervisor to claim the name before it gives up. */
const READY_TIMEOUT_MS = 30_000;
/** How long one claimant waits for another's transaction, which holds a few statements. */
const CLAIM_BUSY_MS = 10_000;

export interface JobRecord { name: string; pid: number; start?: string; command: string[]; startedAt: string; log: string; exitFile: string }
export interface JobPaths { record: string }
export type JobStatus =
  | { name: string; state: 'running'; pid: number; log: string; exitFile: string }
  | { name: string; state: 'exited'; pid: number; exitCode?: number; log: string; exitFile: string };

export class JobError extends Error {}

export function jobDirectory(dir: string | undefined, env: NodeJS.ProcessEnv): string {
  return resolve(dir ?? env.TMPDIR ?? tmpdir());
}

export function jobPaths(dir: string, name: string): JobPaths {
  if (!NAME.test(name)) throw new JobError(`Invalid job name ${JSON.stringify(name)}: use 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit.`);
  return { record: join(dir, `${name}${RECORD_SUFFIX}`) };
}

const damaged = (paths: JobPaths, why: string) => new JobError(`The job record ${paths.record} cannot be used (${why}). Check that no process of this job runs, then delete it or choose another name.`);

function parseRecord(paths: JobPaths, text: unknown): JobRecord {
  let value: Partial<JobRecord> | null = null;
  try { value = JSON.parse(String(text)) as Partial<JobRecord> | null; } catch { /* refused below */ }
  const pid = value?.pid;
  if (!value || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 2 || typeof value.name !== 'string' || !Array.isArray(value.command) || (value.start !== undefined && typeof value.start !== 'string') || typeof value.log !== 'string' || typeof value.exitFile !== 'string') {
    throw damaged(paths, 'it holds no job record');
  }
  return value as JobRecord;
}

/** Runs `use` on the record database. A file that is not one is a refusal, never an absent record:
 *  it may belong to a supervisor that still runs. */
function withRecords<T>(paths: JobPaths, options: { readOnly: boolean }, use: (db: DatabaseSync) => T): T {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(paths.record, options);
    db.exec(`PRAGMA busy_timeout = ${CLAIM_BUSY_MS}`);
    return use(db);
  } catch (error) {
    throw error instanceof JobError ? error : damaged(paths, error instanceof Error ? error.message : String(error));
  } finally { try { db?.close(); } catch { /* never opened */ } }
}

const selectRecord = (paths: JobPaths, db: DatabaseSync): JobRecord | undefined => {
  const row = db.prepare('SELECT record FROM job WHERE id = 1').get();
  return row === undefined ? undefined : parseRecord(paths, row.record);
};

function readRecord(paths: JobPaths): JobRecord | undefined {
  if (!existsSync(paths.record)) return undefined;
  return withRecords(paths, { readOnly: true }, (db) => {
    // A claimant that ended before its first commit leaves a database with nothing in it.
    if (db.prepare('SELECT count(*) AS objects FROM sqlite_master').get()?.objects === 0) return undefined;
    const record = selectRecord(paths, db);
    if (record === undefined) throw damaged(paths, 'it holds no job record');
    return record;
  });
}

/** The first line of the exit file as an integer, when the supervisor has written it. */
function readExit(record: JobRecord): number | undefined {
  try {
    const line = readFileSync(record.exitFile, 'utf8').split('\n', 1)[0]!.trim();
    return /^-?\d+$/.test(line) ? Number(line) : undefined;
  } catch { return undefined; }
}

/** A record whose supervisor still runs. Without a start identity (Windows) a live PID counts. */
function running(record: JobRecord): boolean {
  return recordedProcessLive({ pid: record.pid, ...(record.start === undefined ? {} : { startToken: record.start }) });
}

export function jobStatus(dir: string, name: string): JobStatus {
  const paths = jobPaths(dir, name);
  const record = readRecord(paths);
  if (!record) throw new JobError(`No job named ${JSON.stringify(name)} in ${dir}.`);
  const base = { name, pid: record.pid, log: record.log, exitFile: record.exitFile };
  const exitCode = readExit(record);
  if (exitCode !== undefined) return { ...base, state: 'exited', exitCode };
  return running(record) ? { ...base, state: 'running' } : { ...base, state: 'exited' };
}

/**
 * Whether a job recorded directly in one of `dirs` still runs (hearsay-tools/squawk#3138). Squawk
 * keeps a task's temp directory while one does, so the job's log and exit code outlive the task. A
 * record that cannot be read counts as running: it may belong to a supervisor that still runs. A
 * directory that cannot be listed holds no job this can find.
 */
export function jobRunsIn(dirs: readonly string[]): boolean {
  return dirs.some((dir) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return false; }
    return names.some((file) => {
      if (!file.endsWith(RECORD_SUFFIX)) return false;
      try {
        const record = readRecord({ record: join(dir, file) });
        return record !== undefined && readExit(record) === undefined && running(record);
      } catch { return true; }
    });
  });
}

export interface StoppedJob { name: string; pid: number; stopped: boolean }

/**
 * Ends the job's whole process group, which its supervisor leads: SIGTERM, then SIGKILL for what
 * outlives `graceMs` (hearsay-tools/squawk#3941). A signal to the supervisor's PID alone reaches only
 * its command, so a member that ignores SIGTERM, or a child the command started, keeps running. A
 * group whose supervisor has already exited is still the job's while any member lives, so this also
 * ends what such a signal left, where the record proves the group is still the job's. `stopped` is
 * false when a member still runs, or when the group cannot be proved the job's and still runs: such a
 * number may name another group now, and it is not signalled.
 */
export async function stopJob(dir: string, name: string, options: { graceMs?: number } = {}): Promise<StoppedJob> {
  const record = readRecord(jobPaths(dir, name));
  if (!record) throw new JobError(`No job named ${JSON.stringify(name)} in ${dir}.`);
  const entry = { pid: record.pid, pgid: record.pid, ...(record.start === undefined ? {} : { startToken: record.start }) };
  // A group whose supervisor is gone is the job's only where the record proves this boot, as for a
  // worker's groups (ADR 0032): after a reboot its number can name another group. One the record
  // cannot prove is never signalled; a record from an earlier boot proves the job's group ended.
  if (!pidExists(record.pid) && !groupOwned(entry)) {
    return { name, pid: record.pid, stopped: processPredatesCurrentBoot(entry) || !processGroupAlive(record.pid) };
  }
  const leader = record.start === undefined ? { pid: record.pid } : { pid: record.pid, start: record.start };
  const stopped = await stopGroup(leader, options.graceMs === undefined ? {} : { graceMs: options.graceMs });
  return { name, pid: record.pid, stopped };
}

/** What the supervisor tells its starter: it holds the name, or another supervisor does. */
export type ClaimAnswer = { claimed: true; replaced: boolean; log: string; exitFile: string } | { claimed: false; pid: number } | { claimed: false; error: string };

/**
 * Claims `name` for this process, or answers who holds it. Read, decide and write are one write
 * transaction, so two claimants never both find the name free. A holder that has written its exit
 * file is done even while its process is still ending. Earlier starts' files stay as they are.
 */
export function claimJob(paths: JobPaths, record: JobRecord): ClaimAnswer {
  return withRecords(paths, { readOnly: false }, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Only a database with nothing in it is a free name. One that holds anything else, or a job
      // table without its row, is not this command's record of an ended job: it is refused.
      const fresh = db.prepare('SELECT count(*) AS objects FROM sqlite_master').get()?.objects === 0;
      if (fresh) db.exec('CREATE TABLE job (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL)');
      const previous = selectRecord(paths, db);
      if (!fresh && previous === undefined) throw damaged(paths, 'it holds no job record');
      if (previous && running(previous) && readExit(previous) === undefined) { db.exec('ROLLBACK'); return { claimed: false, pid: previous.pid }; }
      db.prepare('INSERT INTO job (id, record) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record').run(JSON.stringify(record));
      db.exec('COMMIT');
      return { claimed: true, replaced: previous !== undefined, log: record.log, exitFile: record.exitFile };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no transaction is open */ }
      throw error;
    }
  });
}

export interface StartOptions { name: string; dir: string; command: string[]; cwd?: string; env?: NodeJS.ProcessEnv }
export interface StartedJob { name: string; pid: number; log: string; exitFile: string; replaced: boolean }

/** Move the supervisor out of any per-session cgroup (`squawk-session-*`) into its parent cgroup
 * (controller base for root tasks, or `squawk-worker-*` for workers) so the job survives a
 * crashed agent session while still ending on worker destroy (hearsay-tools/squawk#1345). */
export function escapeSessionCgroup(readOwn: () => string | undefined = ownCgroup, writeProcs: (path: string, pid: string) => void = writeFileSync): void {
  if (process.platform !== 'linux' && readOwn === ownCgroup) return;
  let current = readOwn();
  while (current && posix.basename(current).startsWith(SESSION_CGROUP_PREFIX)) {
    const parent = posix.dirname(current);
    if (parent === current) break;
    try { writeProcs(posix.join(parent, 'cgroup.procs'), '0'); } catch { break; }
    const next = readOwn();
    if (!next || next === current) break;
    current = next;
  }
}

/** Write the supervisor's claim answer atomically to a file (used by Windows breakaway starts). */
export async function tellAnswerFile(path: string, answer: ClaimAnswer): Promise<void> {
  try { writeAtomic(path, JSON.stringify(answer)); } catch { /* starter gave up */ }
}

/** Poll for a breakaway supervisor's answer file until it lands or the supervisor exits. */
async function waitForAnswerFile(path: string, pid: number): Promise<ClaimAnswer> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      rmSync(path, { force: true });
      return JSON.parse(text) as ClaimAnswer;
    }
    if (!pidExists(pid)) throw new JobError('The job supervisor ended before it started the command.');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  rmSync(path, { force: true });
  throw new JobError('The job supervisor did not start.');
}

async function startJobWithBreakaway(options: StartOptions): Promise<StartedJob | undefined> {
  const { name, dir, command } = options;
  const [bin, ...prefix] = ownCommand();
  const answerFile = join(dir, `${name}.${randomUUID()}.answer.tmp`);
  let pid: number;
  try {
    pid = startBreakawayProcess(
      bin!,
      [...prefix, 'job', SUPERVISE, dir, name, '--answer-file', answerFile, '--', ...command],
      options.cwd ?? process.cwd(),
      options.env ?? process.env,
    );
  } catch {
    rmSync(answerFile, { force: true });
    return undefined;
  }
  const answer = await waitForAnswerFile(answerFile, pid);
  if (!answer.claimed) {
    throw new JobError('pid' in answer ? `Job ${JSON.stringify(name)} is already running as PID ${answer.pid}. Wait for that PID, or choose another name.` : answer.error);
  }
  return { name, pid, log: answer.log, exitFile: answer.exitFile, replaced: answer.replaced };
}

/** Starts the supervisor and answers once it holds the name. Refuses while the name runs. */
export async function startJob(options: StartOptions): Promise<StartedJob> {
  const { name, dir, command } = options;
  if (command.length === 0) throw new JobError('Give the command to run after "--".');
  mkdirSync(dir, { recursive: true });
  jobPaths(dir, name);
  if (process.platform === 'win32') {
    const started = await startJobWithBreakaway(options);
    if (started) return started;
  }
  const [bin, ...prefix] = ownCommand();
  const args = [...prefix, 'job', SUPERVISE, dir, name, '--', ...command];
  const launch = {
    cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] as ['ignore', 'ignore', 'ignore', 'ipc'],
  };
  // The fallback supervisor owns its command. Its PID and IPC channel must be the direct
  // child's. Attach message and error listeners before yielding.
  const child = process.platform === 'win32' ? spawnDetached(bin!, args, launch)
    : (await startOwnedGroup(bin!, args, launch)).child;
  const answer = await supervisorAnswer(child);
  if (!answer.claimed) {
    throw new JobError('pid' in answer ? `Job ${JSON.stringify(name)} is already running as PID ${answer.pid}. Wait for that PID, or choose another name.` : answer.error);
  }
  child.disconnect();
  child.unref();
  return { name, pid: child.pid!, log: answer.log, exitFile: answer.exitFile, replaced: answer.replaced };
}

/** The supervisor's claim answer; a refusal when it ends or stays silent first. */
function supervisorAnswer(child: ChildProcess): Promise<ClaimAnswer> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new JobError('The job supervisor did not start.')); }, READY_TIMEOUT_MS);
    const settle = (act: () => void) => { clearTimeout(timer); child.removeAllListeners('message'); child.removeAllListeners('exit'); act(); };
    child.once('error', error => settle(() => fail(error)));
    child.once('message', answer => settle(() => done(answer as ClaimAnswer)));
    child.once('exit', code => settle(() => fail(new JobError(`The job supervisor ended before it started the command (exit ${code ?? 'by signal'}).`))));
  });
}

/** The hidden subcommand the supervisor runs as. */
export const SUPERVISE = '__supervise';

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

const signalNumber = (signal: NodeJS.Signals): number => constants.signals[signal] ?? 0;

/** Sends the claim answer to the starter over the channel it opened, then lets go of the channel. */
export function tellStarter(answer: ClaimAnswer): Promise<void> {
  return new Promise((sent) => {
    // A starter that has ended closed the channel: there is no one to tell.
    if (!process.send || !process.connected) { sent(); return; }
    try { process.send(answer, () => { if (process.connected) process.disconnect(); sent(); }); } catch { sent(); }
  });
}

/**
 * The supervisor: claims the name, tells its starter, runs the command and writes its exit code.
 * It answers 1 without running anything when another supervisor holds the name. The exit file is
 * renamed into place, so a reader never sees it half written. A SIGTERM or SIGINT goes on to the
 * command, and the exit file still records how it ended.
 */
export async function superviseJob(dir: string, name: string, command: string[], tell: (answer: ClaimAnswer) => Promise<void> = async () => {}): Promise<number> {
  escapeSessionCgroup();
  const paths = jobPaths(dir, name);
  const start = processStartToken(process.pid);
  const startedAt = new Date();
  // The run id is unique to this supervisor among the starts of one name in this directory.
  const run = `${startedAt.getTime().toString(36)}-${process.pid}`;
  const record: JobRecord = { name, pid: process.pid, ...(start === undefined ? {} : { start }), command, startedAt: startedAt.toISOString(),
    log: join(dir, `${name}.${run}.log`), exitFile: join(dir, `${name}.${run}${EXIT_SUFFIX}`) };
  let answer: ClaimAnswer;
  try { answer = claimJob(paths, record); }
  catch (error) { answer = { claimed: false, error: error instanceof Error ? error.message : String(error) }; }
  if (!answer.claimed) { await tell(answer); return 1; }
  const log = openSync(record.log, 'w');
  // A hangup must not end the supervisor: its starter's terminal or session may close.
  const signals: Array<[NodeJS.Signals, () => void]> = [['SIGHUP', () => {}]];
  // A starter that died gets no answer; the job runs all the same, and `status` names it.
  void tell(answer).catch(() => {});
  return new Promise((done) => {
    const finish = (code: number, note?: string) => {
      for (const [signal, handler] of signals) process.off(signal, handler);
      if (note) writeFileSync(log, `${note}\n`);
      closeSync(log);
      // The directory can be gone: deleting the task's history removes its temp directory.
      try { writeAtomic(record.exitFile, `${code}\n`); } catch { /* no one can read it there */ }
      done(code);
    };
    const child = spawn(command[0]!, command.slice(1), { stdio: ['ignore', log, log] });
    for (const signal of ['SIGTERM', 'SIGINT'] as const) signals.push([signal, () => { child.kill(signal); }]);
    for (const [signal, handler] of signals) process.on(signal, handler);
    child.once('error', error => finish(127, `hsq job: cannot run ${command[0]}: ${error.message}`));
    child.once('exit', (code, signal) => finish(code ?? 128 + (signal ? signalNumber(signal) : 0)));
  });
}

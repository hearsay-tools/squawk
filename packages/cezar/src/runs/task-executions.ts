import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { DelegationState } from '@open-mercato/cezar-contract';
import { updateWorkerIdentity, workerExecutionIdentitySchema, writeWorkerIdentity } from '../core/execution-identity.ts';
import { isCurrentProcess, pidExists, processStartToken, recordedProcessGone, recordedProcessLive, startToken, type RecordedProcess, type WorkerProcessRecord } from '../core/process-stat.ts';
import { sessionGroupOf } from '../core/session-process.ts';
import { type SpawnScope } from '../core/spawn-scope.ts';
import { groupEntry, killGroups } from '../task-scope/groups.ts';
import { scopeRecordSchema, type ScopeRecord } from '../task-scope/scope.ts';
import { TaskScopes } from '../task-scope/task-scopes.ts';
import { agentTmpDirMayExist, agentTmpDirOwnershipProven } from './agent-tmpdir.ts';
import type { TaskExecutions, WorkerExecutionRecords, WorkerExecutions, WorkerResults } from './ports.ts';
import { readPrivateRecord, writePrivateRecord } from './private-record-file.ts';
import { deletionRefusal } from './removal-slots.ts';
import type { RunRecord } from './store.ts';
import { recordedHolders, taskResourceAuthorized } from './task-resource-holders.ts';
import { admissibleExecution, holderRefusal, SPAWN_NEXT, TASK_NEXT, taskExecutionRunIds, WorkerAdmissionRefusal, workerExecutionSchema, workerIdentityFileState, type WorkerExecution } from './worker-execution.ts';

const WORKER_PROCESS_CAP = 32;
const recordedProcessSchema = z.object({ pid: z.number().int().positive(), startToken: z.string().min(1).max(128).optional(),
  pgid: z.number().int().positive().optional() }).strict();
const workerProcessRecordSchema = z.object({ generation: z.string().uuid(), controller: recordedProcessSchema,
  processes: z.array(recordedProcessSchema).max(WORKER_PROCESS_CAP), overflow: z.literal(true).optional() }).strict();

const LIVE_STATUSES = new Set(['queued', 'running', 'waiting']);
const uuidSchema = z.uuid();

function isUuid(id: string): boolean {
  return uuidSchema.safeParse(id).success;
}

function checkExecutionDirectory(dir: string): void {
  if (lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== resolve(dir)) throw new Error('Unsafe execution directory');
}

function scanDirectoryError(dir: string, checked: Map<string, Error | null>): Error | null {
  const prior = checked.get(dir);
  if (prior !== undefined) return prior;
  try {
    checkExecutionDirectory(dir);
    checked.set(dir, null);
    return null;
  } catch (error) {
    const failure = error instanceof Error ? error : new Error('Unsafe execution directory');
    checked.set(dir, failure);
    return failure;
  }
}

function readExecution(path: () => string): WorkerExecution | 'absent' | 'unknown' {
  return readPrivateRecord(path, 16384, value => workerExecutionSchema.parse(value));
}

/** An unreadable proof may also hold a crashed generation: the reprobe owns it. */
function undecided(proof: WorkerExecution | 'absent' | 'unknown'): boolean {
  return proof === 'unknown' || (proof !== 'absent' && proof.phase === 'starting');
}

/** Stop one newly spawned child/group that could not be durably recorded on a non-contained host. */
function stopUnrecordedSpawn(pid: number): void {
  if (pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    return;
  }
  const entry = groupEntry(pid);
  killGroups([entry]);
  if (entry.startToken !== undefined && pidExists(pid) && processStartToken(pid) === entry.startToken) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function resourceIdOf(run: RunRecord): string | undefined {
  if (run.delegation?.role === 'worker') return run.delegation.workspace.resourceId;
  if (run.workspace && 'resourceId' in run.workspace) return run.workspace.resourceId;
  return undefined;
}

function plainScratchPathMatches(run: RunRecord, recordedPath: string): boolean {
  if (run.workspace && 'path' in run.workspace && run.workspace.path) return run.workspace.path === recordedPath;
  if (run.worktreePath) return run.worktreePath === recordedPath;
  return true;
}

function scratchIntentMatches(
  run: RunRecord | undefined,
  proof: WorkerExecution | undefined,
  generation: string,
  resourceId: string | undefined,
): proof is WorkerExecution & { scratchCleanup: NonNullable<WorkerExecution['scratchCleanup']> } {
  return proof?.phase === 'complete' && proof.generation === generation && proof.scratchCleanup !== undefined &&
    proof.scratchCleanup.resourceId === resourceId && (!run || !LIVE_STATUSES.has(run.status));
}

type ReceiptDeletion = Extract<DelegationState, { role: 'root' }>['receipts'][number]['deletion'];

/** Keep process evidence until scratch is safe, including after an interrupted deletion. */
export function workerDeletionProof(deletion: ReceiptDeletion, revision: number, resourceId: string, access: {
  readProof: () => WorkerExecution | undefined;
  resourcesSafe: (generation: string) => boolean;
  scratchMayExist: () => boolean;
  executionExists: () => boolean;
}): boolean {
  const proof = access.readProof();
  if (proof && !access.resourcesSafe(proof.generation)) return false;
  if (!proof && access.scratchMayExist()) return false;
  if (deletion) return deletion.revision === revision && deletion.resourceId === resourceId && deletion.phase === 'pending' &&
    (proof ? proof.phase === 'complete' && proof.generation === deletion.generation : !access.executionExists());
  return proof?.phase === 'complete';
}

/** What the core task-executions topic asks of the store; no import of `store.ts`. */
export interface TaskExecutionsState {
  peek(id: string): RunRecord | undefined;
  getRun(id: string): RunRecord | undefined;
  writeDir(id: string): string;
  sourceDataDir(id: string): string;
  readonly workerResults: WorkerResults;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>): void;
  publishExecutionEnded(id: string, opts?: { generation?: string | undefined }): void;
}

/**
 * Core private execution, process, identity and scope records beside every task
 * (`runs/<id>.execution.json`, `.processes.json`, `.scope.json`, `.identity.json`), its
 * `TaskScopes` container, and `workerDeletionEvidence` (E4 S2/S5, E6 S1, ADR 0032).
 */
export class TaskExecutionsTopic implements TaskExecutions, WorkerExecutions, WorkerExecutionRecords {
  /** Every task's process scope (ADR 0032): spawn sites, Continue and removal reach it here. */
  readonly scopes: TaskScopes = new TaskScopes({
    readWorkerScope: (id) => this.readTaskScope(id), writeWorkerScope: (id, record) => this.writeTaskScope(id, record),
    getRun: (id) => this.state.getRun(id), readWorkerExecution: (id) => { const proof = this.readTaskExecutionState(id); return proof === 'absent' ? undefined : proof; },
    // A record of another generation is a torn start, which lists no processes of this one.
    readWorkerProcesses: (id, generation) => {
      const record = this.readRawTaskProcesses(id);
      return typeof record === 'string' || record.generation === generation ? record : 'absent';
    },
  });

  /** Generations whose `.processes.json` was written by this process just before `.execution.json`
   *  failed transiently and whose immediate rollback also failed; cleaned on next admission/delete. */
  private readonly failedStartGenerations = new Set<string>();

  constructor(private readonly dataDir: string, private readonly state: TaskExecutionsState) {}

  executionPath(id: string, write = false): string {
    if (!isUuid(id)) throw new Error('Invalid execution UUID');
    const dir = join(write ? this.state.writeDir(id) : this.state.sourceDataDir(id), 'runs');
    if (write) mkdirSync(dir, { recursive: true });
    checkExecutionDirectory(dir);
    return join(dir, `${id}.execution.json`);
  }

  /** Tri-state execution proof: only ENOENT is `absent`. Unreadable, malformed or symlinked is `unknown`. */
  readTaskExecutionState(id: string): WorkerExecution | 'absent' | 'unknown' {
    return readExecution(() => this.executionPath(id));
  }

  proofUndecided(id: string): boolean {
    return undecided(this.readTaskExecutionState(id));
  }

  /** Only the synchronous discovery pass shares directory checks. Legacy runs can resolve
   *  elsewhere; settlement after transcript preparation must read each proof afresh. */
  undecidedExecutionIds(ids: ReadonlySet<string>): string[] {
    const checked = new Map<string, Error | null>();
    const pending: string[] = [];
    for (const id of ids) {
      if (!isUuid(id)) continue;
      const proof = readExecution(() => {
        const dir = join(this.state.sourceDataDir(id), 'runs');
        const failure = scanDirectoryError(dir, checked);
        if (failure) throw failure;
        return join(dir, `${id}.execution.json`);
      });
      if (undecided(proof)) pending.push(id);
    }
    return pending;
  }

  readTaskExecution(id: string): WorkerExecution | undefined {
    const proof = this.readTaskExecutionState(id);
    return typeof proof === 'string' ? undefined : proof;
  }

  listExecutionRunIds(): string[] | undefined {
    return taskExecutionRunIds(this.dataDir);
  }

  workerIdentityState(id: string): 'present' | 'absent' | 'unknown' {
    if (!isUuid(id)) return 'absent';
    return workerIdentityFileState(this.state.sourceDataDir(id), id);
  }

  private readRawTaskProcesses(id: string): WorkerProcessRecord | 'absent' | 'unknown' {
    return readPrivateRecord(() => this.processesPath(id), 8192, value => workerProcessRecordSchema.parse(value));
  }

  /** Whether `.processes.json` is a torn start (generation differs from `.execution.json`, dead
   *  controller with startToken on POSIX, and all recorded processes provably dead, E4 B1 — or a
   *  locally failed start whose `.execution.json` write threw before any process spawned). */
  isTornStartProcesses(id: string, executionGeneration?: string): boolean {
    const record = this.readRawTaskProcesses(id);
    if (typeof record === 'string' || record.generation === executionGeneration || record.overflow) return false;
    if (this.failedStartGenerations.has(record.generation) && isCurrentProcess(record.controller) && record.processes.length === 0) {
      return true;
    }
    const needsToken = process.platform !== 'win32';
    if (isCurrentProcess(record.controller) || (needsToken && !record.controller.startToken) || recordedProcessLive(record.controller)) return false;
    return record.processes.every(entry => (!needsToken || Boolean(entry.startToken)) && !recordedProcessLive(entry));
  }

  private cleanTornStartProcesses(id: string, executionGeneration?: string): void {
    const record = this.readRawTaskProcesses(id);
    if (!this.isTornStartProcesses(id, executionGeneration)) return;
    rmSync(this.processesPath(id, true), { force: true });
    if (typeof record === 'object') this.failedStartGenerations.delete(record.generation);
  }

  private rollbackFailedStartProcesses(
    id: string,
    generation: string,
    priorProcesses: WorkerProcessRecord | 'absent' | 'unknown',
  ): void {
    this.failedStartGenerations.add(generation);
    try {
      // Only roll back after confirming the new execution checkpoint did not commit and the
      // process record still belongs to this failed attempt with no launched children. An
      // unreadable checkpoint may have committed: the new record and `failedStartGenerations` stay.
      const checkpoint = this.readTaskExecutionState(id);
      if (checkpoint === 'unknown') return;
      if (checkpoint !== 'absent' && checkpoint.generation === generation) {
        this.failedStartGenerations.delete(generation);
        return;
      }
      const record = this.readRawTaskProcesses(id);
      if (typeof record === 'object' && record.generation === generation && record.processes.length === 0) {
        if (typeof priorProcesses === 'object') this.writeTaskProcesses(id, priorProcesses);
        else rmSync(this.processesPath(id, true), { force: true });
        this.failedStartGenerations.delete(generation);
      }
    } catch { /* Retain `failedStartGenerations` so the next admission/delete cleans it once storage recovers. */ }
  }

  private scratchCleanupTarget(run: RunRecord): { resourceId?: string; path: string } {
    if (run.delegation?.role === 'worker') {
      return { resourceId: run.delegation.workspace.resourceId, path: run.delegation.workspace.path };
    }
    const resourceId = resourceIdOf(run);
    const rawPath = run.workspace && 'path' in run.workspace && run.workspace.path
      ? run.workspace.path
      : run.worktreePath;
    const path = rawPath && isAbsolute(rawPath) ? rawPath : resolve(this.state.sourceDataDir(run.id));
    return resourceId !== undefined ? { resourceId, path } : { path };
  }

  writeTaskExecution(id: string, proof: WorkerExecution, fresh = false): void {
    writePrivateRecord(this.executionPath(id, true), proof, { fresh });
  }

  /** Complete execution is not permission to reuse/delete persistent resources (#738).
   * Synchronous, fresh and generation/resource fenced; callers hold admission off across awaits. */
  taskResourcesSafe(id: string, generation: string, resourceId?: string): boolean {
    // Reclaim and history deletion also need an empty scope; admission does not (ADR 0032).
    return this.taskResourceHolders(id, generation, resourceId) === 'safe' && this.scopes.empty(id);
  }

  /** `taskResourcesSafe` with the refusal's live PIDs (empty when no PID explains it). */
  taskResourceHolders(id: string, generation: string, resourceId?: string,
    opts: { admittingQueued?: boolean } = {}): 'safe' | number[] {
    if (deletionRefusal(id, 'worktree', this.dataDir)) return [];
    const run = this.state.peek(id);
    const proof = this.readTaskExecution(id);
    if (!taskResourceAuthorized(run, proof, id, generation, resourceId, opts.admittingQueued)) return [];
    const record = this.readTaskProcesses(id, generation);
    if (record === 'unknown' || !agentTmpDirOwnershipProven(this.dataDir, id)) return [];
    // Only the generation's recorded processes count; an outside process blocks nothing (ADR 0032).
    const holders = recordedHolders(record);
    if (holders !== 'safe' && holders.length === 0 && typeof record === 'object' && record.overflow &&
      this.scopes.describe().guarantee === 'contained' && this.scopes.empty(id)) {
      return 'safe';
    }
    return holders;
  }

  /** Upgrade a completed checkpoint while terminal task ownership is still known.
   * No holder scan here: settlement and scheduling must never wait on cleanup proof. */
  retainTaskScratchCleanup(id: string): void {
    if (!isUuid(id)) return;
    const run = this.state.peek(id), proof = this.readTaskExecution(id);
    if (!run || run.delegation?.role === 'invalid' || LIVE_STATUSES.has(run.status) || proof?.phase !== 'complete') return;
    if (run.delegation?.role !== 'worker' && this.workerIdentityState(id) !== 'absent') return;
    const target = this.scratchCleanupTarget(run);
    if (proof.scratchCleanup?.resourceId === target.resourceId && proof.scratchCleanup?.path === target.path) return;
    this.writeTaskExecution(id, { ...proof, scratchCleanup: target });
  }

  /** Cleanup can outlive its index row, but never its generation or terminal task intent. */
  taskScratchResourcesSafe(id: string, generation: string, resourceId?: string): boolean {
    if (!isUuid(id) || deletionRefusal(id, 'worktree', this.dataDir)) return false;
    const run = this.state.peek(id), proof = this.readTaskExecution(id);
    if (!scratchIntentMatches(run, proof, generation, resourceId)) return false;
    // A process still in the task's scope may use its scratch; one outside it is not the task's.
    if (run?.delegation?.role === 'worker') {
      return resourceId !== undefined && run.delegation.workspace.path === proof.scratchCleanup.path &&
        this.taskResourceHolders(id, generation, resourceId) === 'safe' && this.scopes.empty(id);
    }
    if (run && run.delegation?.role !== 'invalid') {
      if (this.workerIdentityState(id) !== 'absent' || !plainScratchPathMatches(run, proof.scratchCleanup.path)) return false;
      return this.taskResourceHolders(id, generation, resourceId) === 'safe' && this.scopes.empty(id);
    }
    // Quarantined/missing metadata supplies no new authority; only the private terminal checkpoint authorizes scratch.
    const record = this.readTaskProcesses(id, generation);
    if (record === 'unknown' || !agentTmpDirOwnershipProven(this.dataDir, id)) return false;
    return recordedHolders(record) === 'safe' && this.scopes.empty(id);
  }

  /** Terminal plain task with `.scope.json` only (no `.execution.json`, e.g. pre-E4 task with a preview). */
  plainScopeOnlyScratchSafe(id: string): boolean {
    if (!isUuid(id) || deletionRefusal(id, 'worktree', this.dataDir)) return false;
    const run = this.state.peek(id);
    if (!run || LIVE_STATUSES.has(run.status) || run.delegation?.role === 'worker' || run.delegation?.role === 'invalid') return false;
    if (this.workerIdentityState(id) !== 'absent') return false;
    if (this.readTaskExecutionState(id) !== 'absent' || this.readTaskProcesses(id, '') !== 'absent') return false;
    if (!agentTmpDirOwnershipProven(this.dataDir, id)) return false;
    return this.scopes.empty(id);
  }

  private assertNonWorkerStartAdmissible(id: string, run: RunRecord): void {
    if (run.workspaceRemoval) {
      throw new WorkerAdmissionRefusal(`task workspace ${run.workspaceRemoval.mode} has begun`, 'retry after removal finishes');
    }
    const identityState = this.workerIdentityState(id);
    if (identityState === 'present') {
      throw new WorkerAdmissionRefusal('task has orphaned worker identity evidence', 'retry after resolving worker identity evidence');
    }
    if (identityState === 'unknown') {
      throw new WorkerAdmissionRefusal('cannot verify task identity evidence', 'retry the same command');
    }
    const priorState = this.readTaskExecutionState(id);
    if (priorState === 'unknown') {
      throw new WorkerAdmissionRefusal('the previous execution record is unreadable', 'retry the same command');
    }
    if (priorState === 'absent') {
      this.cleanTornStartProcesses(id, undefined);
      if (this.readTaskProcesses(id, '') !== 'absent') throw holderRefusal([], 'unknown', 'task');
      return;
    }
    const prior = admissibleExecution(priorState, 'task');
    this.cleanTornStartProcesses(id, prior.generation);
    const holders = this.taskResourceHolders(id, prior.generation, resourceIdOf(run), { admittingQueued: true });
    if (holders !== 'safe') throw holderRefusal(holders, this.readTaskProcesses(id, prior.generation), 'task');
  }

  commitTaskExecutionStart(id: string, opts: { subject?: 'worker' | 'task' } = {}): string {
    const run = this.state.peek(id);
    const workerCaller = opts.subject === 'worker' || run?.delegation?.role === 'worker';
    if (!run || run.delegation?.role === 'invalid') {
      throw workerCaller
        ? new WorkerAdmissionRefusal('the worker is being destroyed', SPAWN_NEXT)
        : new WorkerAdmissionRefusal('the task is unavailable', TASK_NEXT);
    }
    if (run.delegation?.role === 'worker') {
      if (run.delegation.destroy) throw new WorkerAdmissionRefusal('the worker is being destroyed', SPAWN_NEXT);
      const prior = admissibleExecution(this.readTaskExecution(id), 'worker');
      const holders = this.taskResourceHolders(id, prior.generation, run.delegation.workspace.resourceId, { admittingQueued: true });
      if (holders !== 'safe') throw holderRefusal(holders, this.readTaskProcesses(id, prior.generation), 'worker');
    } else {
      this.assertNonWorkerStartAdmissible(id, run);
    }
    const priorProcesses = this.readRawTaskProcesses(id);
    const generation = randomUUID();
    // #469: the controller is durable before `starting`, so a crash leaves a provable generation.
    this.writeTaskProcesses(id, { generation, controller: { pid: process.pid, ...startToken(process.pid) }, processes: [] });
    try {
      this.writeTaskExecution(id, { generation, phase: 'starting' });
    } catch (err) {
      this.rollbackFailedStartProcesses(id, generation, priorProcesses);
      throw err;
    }
    return generation;
  }

  /** Private process record (#469): which processes a generation spawned, never part of run JSON or SSE. */
  processesPath(id: string, write = false): string {
    return this.executionPath(id, write).replace(/\.execution\.json$/, '.processes.json');
  }

  /** Tri-state: only ENOENT is `absent` (legacy, scan-only). A present record that is unreadable,
   * wrongly permissioned, malformed or of another generation is `unknown`: never finalized or reaped. */
  readTaskProcesses(id: string, generation: string): WorkerProcessRecord | 'absent' | 'unknown' {
    const record = readPrivateRecord(() => this.processesPath(id), 8192, value => workerProcessRecordSchema.parse(value));
    return typeof record === 'string' || record.generation === generation ? record : 'unknown';
  }

  private writeTaskProcesses(id: string, record: WorkerProcessRecord): void {
    writePrivateRecord(this.processesPath(id, true), workerProcessRecordSchema.parse(record));
  }

  /** Private scope record: the cgroups and process groups the task owns (ADR 0032). */
  scopePath(id: string, write = false): string {
    return this.executionPath(id, write).replace(/\.execution\.json$/, '.scope.json');
  }

  /** Tri-state like the process record: only ENOENT is `absent`. */
  readTaskScope(id: string): ScopeRecord | 'absent' | 'unknown' {
    const record = readPrivateRecord(() => this.scopePath(id), 65_536, value => scopeRecordSchema.parse(value));
    return typeof record === 'string' || record.workerId === id ? record : 'unknown';
  }

  /** Durable before the caller acts on it. */
  writeTaskScope(id: string, record: ScopeRecord): void {
    writePrivateRecord(this.scopePath(id, true), scopeRecordSchema.parse(record));
  }

  /** Record an execution-bound child into `.processes.json`. On non-contained hosts, failing to
   *  record stops only that child and throws so recovery can never settle while it still runs
   *  (ADR 0032); on contained hosts, warn because the task container itself proves liveness. */
  private recordSpawnedExecutionProcess(id: string, isWorker: boolean, pid: number): void {
    const label = isWorker ? 'worker' : 'task';
    const proofState = this.readTaskExecutionState(id);
    if (proofState === 'absent' || (typeof proofState === 'object' && proofState.phase !== 'starting')) return;
    let reason: string | undefined;
    if (proofState === 'unknown') {
      reason = 'execution record unreadable';
    } else {
      try {
        if (!this.appendTaskProcess(id, proofState.generation, pid, sessionGroupOf(pid))) {
          reason = 'process record unavailable';
        }
      } catch {
        reason = 'process record write failed';
      }
    }
    if (!reason) return;
    if (this.scopes.describe().guarantee === 'contained') {
      console.warn(`[hsq] ${label} ${id} ${reason}; its scope still holds the process`);
      return;
    }
    stopUnrecordedSpawn(pid);
    throw new Error(`${label} ${id} ${reason}; stopped spawned process ${pid}`);
  }

  /** The scope every task's processes start in (E4 S5, ADR 0032). Legacy non-UUID IDs cannot own
   *  `.scope.json`. Execution-bound spawns (`worktreeSetup`, `check`, sessions) record started PIDs
   *  into `.processes.json` while a generation is `starting`; long-lived services (previews) pass
   *  `recordExecutionProcess: false` so they stay in `.scope.json` without blocking Continue (E4 B1/B4). */
  spawnScope(id: string, opts: { recordExecutionProcess?: boolean } = {}): SpawnScope | undefined {
    if (!isUuid(id)) return undefined;
    const run = this.state.peek(id);
    if (!run || run.delegation?.role === 'invalid') return undefined;
    const isWorker = run.delegation?.role === 'worker';
    const inner = this.scopes.spawnScope(id);
    if (opts.recordExecutionProcess === false) return inner;
    return {
      ...inner,
      started: (pid: number) => {
        inner.started(pid);
        this.recordSpawnedExecutionProcess(id, isWorker, pid);
      },
    };
  }

  /** Bound to the current generation. At the cap, prunes entries proven gone so long sequential
   *  workflows never wedge. Still full: a contained host keeps the unrecorded child in its container,
   *  so the record marks `overflow: true` and orphan/holder checks fail closed until the scope is
   *  empty; a scoped host stops that child instead, so nothing ran that the record omits (E4 B2/B4). */
  appendTaskProcess(id: string, generation: string, pid: number, pgid?: number): boolean {
    const record = this.readTaskProcesses(id, generation);
    if (typeof record === 'string' || this.readTaskExecution(id)?.generation !== generation) return false;
    const entry: RecordedProcess = { pid, ...startToken(pid), ...(pgid === undefined ? {} : { pgid }) };
    if (record.processes.some(known => known.pid === entry.pid && known.startToken === entry.startToken)) return true;
    let processes = record.processes;
    if (processes.length >= WORKER_PROCESS_CAP) {
      processes = processes.filter(known => !recordedProcessGone(known));
      if (processes.length >= WORKER_PROCESS_CAP) {
        if (!record.overflow && this.scopes.describe().guarantee === 'contained') this.writeTaskProcesses(id, { ...record, overflow: true });
        return false;
      }
    }
    this.writeTaskProcesses(id, { ...record, processes: [...processes, entry] });
    return true;
  }

  private clearResolvedOverflow(id: string, generation: string): void {
    const record = this.readTaskProcesses(id, generation);
    if (typeof record !== 'object' || !record.overflow) return;
    // Only clear overflow when the scope authoritatively proves omitted children also ended.
    if (this.scopes.describe().guarantee !== 'contained' || !this.scopes.empty(id)) return;
    const kept = record.processes.filter(known => !recordedProcessGone(known));
    if (kept.some(recordedProcessLive)) return;
    const { overflow: _overflow, ...rest } = record;
    this.writeTaskProcesses(id, { ...rest, processes: kept });
  }

  private buildCompletedProof(
    generation: string,
    proof: WorkerExecution,
    committedRun: RunRecord,
    opts: { interrupted?: boolean },
  ): WorkerExecution {
    const scratchCleanup = !LIVE_STATUSES.has(committedRun.status) ? this.scratchCleanupTarget(committedRun) : undefined;
    const executionRevision = committedRun.delegation?.role === 'worker' ? undefined : (committedRun.executionRevision ?? 0);
    return {
      generation,
      phase: 'complete',
      // Nothing abandons an execution any more (hearsay-tools/cezarion#889); keep a checkpoint that already was.
      ...(proof.abandoned ? { abandoned: true as const } : {}),
      ...(proof.interrupted || (opts.interrupted && proof.phase === 'starting') ? { interrupted: true as const } : {}),
      ...(proof.phase === 'queued' || proof.neverMaterialized ? { neverMaterialized: true as const } : {}),
      ...(executionRevision !== undefined ? { executionRevision } : {}),
      ...(scratchCleanup ? { scratchCleanup } : {}),
    };
  }

  private runWithExecutionEnded(run: RunRecord, nonWorkerCanEnd: boolean): RunRecord {
    if (!nonWorkerCanEnd) return run;
    const revision = run.executionRevision ?? 0;
    return run.executionEnded?.revision === revision
      ? run
      : { ...run, executionEnded: { revision, at: new Date().toISOString() } };
  }

  private completionTarget(id: string, publish = true): { run: RunRecord; isWorker: boolean; nonWorkerCanEnd: boolean } | undefined {
    const run = this.state.peek(id);
    if (!run || run.delegation?.role === 'invalid') return undefined;
    const isWorker = run.delegation?.role === 'worker';
    if (!isWorker) {
      const identityState = this.workerIdentityState(id);
      if (identityState === 'present') return undefined;
      if (identityState === 'unknown') throw new Error('worker identity check unavailable');
    }
    const nonWorkerCanEnd = !isWorker && publish && run.status !== 'queued' && run.status !== 'running' && !run.stopping;
    return { run, isWorker, nonWorkerCanEnd };
  }

  commitTaskExecutionComplete(id: string, generation: string, opts: { interrupted?: boolean; publish?: boolean } = {}): boolean {
    if (!isUuid(id)) return false;
    const proof = this.readTaskExecution(id);
    if (!proof || proof.generation !== generation) return false;
    if (proof.phase === 'queued' && this.state.peek(id)?.status !== 'cancelled') return false;
    try {
      const target = this.completionTarget(id, opts.publish ?? true);
      if (!target) return false;
      const committedRun = this.runWithExecutionEnded(target.run, target.nonWorkerCanEnd);
      this.state.commitIndex(new Map([[id, committedRun]]));
      if (this.readTaskExecution(id)?.generation !== generation) return false;
      if (!opts.interrupted) this.clearResolvedOverflow(id, generation);
      this.writeTaskExecution(id, this.buildCompletedProof(generation, proof, committedRun, opts));
      // The earlier index event cannot attest exit: subscribers must observe the
      // durable private proof before a terminal task can satisfy a lifecycle wait.
      // For non-workers, publish only when the run actually left queued/running.
      if (target.isWorker || target.nonWorkerCanEnd) {
        this.state.publishExecutionEnded(id, { generation });
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Private execution identity evidence; never part of run JSON or SSE. */
  identityPath(id: string, write = false): string {
    return this.executionPath(id, write).replace(/\.execution\.json$/, '.identity.json');
  }

  /** Checked against the worker identity schema, then written once (`writeWorkerIdentity`). */
  writeWorkerIdentity(id: string, identity: unknown): void {
    writeWorkerIdentity(this, id, workerExecutionIdentitySchema.parse(identity));
  }

  /** Atomically update an existing worker identity (same-runner model/effort override). */
  updateWorkerIdentity(id: string, identity: unknown): void {
    updateWorkerIdentity(this, id, workerExecutionIdentitySchema.parse(identity));
  }

  readWorkerExecution(id: string): WorkerExecution | undefined {
    return this.readTaskExecution(id);
  }

  writeWorkerExecution(id: string, proof: WorkerExecution, fresh = false): void {
    this.writeTaskExecution(id, proof, fresh);
  }

  workerResourcesSafe(id: string, generation: string, resourceId: string): boolean {
    return this.taskResourcesSafe(id, generation, resourceId);
  }

  workerResourceHolders(id: string, generation: string, resourceId: string,
    opts: { admittingQueued?: boolean } = {}): 'safe' | number[] {
    return this.taskResourceHolders(id, generation, resourceId, opts);
  }

  retainWorkerScratchCleanup(id: string): void {
    this.retainTaskScratchCleanup(id);
  }

  workerScratchResourcesSafe(id: string, generation: string, resourceId: string): boolean {
    return this.taskScratchResourcesSafe(id, generation, resourceId);
  }

  commitWorkerExecutionStart(id: string): string {
    return this.commitTaskExecutionStart(id, { subject: 'worker' });
  }

  readWorkerProcesses(id: string, generation: string): WorkerProcessRecord | 'absent' | 'unknown' {
    return this.readTaskProcesses(id, generation);
  }

  readWorkerScope(id: string): ScopeRecord | 'absent' | 'unknown' {
    return this.readTaskScope(id);
  }

  writeWorkerScope(id: string, record: ScopeRecord): void {
    this.writeTaskScope(id, record);
  }

  appendWorkerProcess(id: string, generation: string, pid: number, pgid?: number): boolean {
    return this.appendTaskProcess(id, generation, pid, pgid);
  }

  commitWorkerExecutionComplete(id: string, generation: string, opts: { interrupted?: boolean } = {}): boolean {
    return this.commitTaskExecutionComplete(id, generation, opts);
  }

  /** A deleted child's receipt replaces the private proof only after the deletion checkpoint. */
  workerDeletionEvidence(id: string): boolean {
    const child = this.state.peek(id);
    if (child?.delegation?.role !== 'worker' || child.delegation.workspace.ownerRunId !== id ||
      child.delegation.destroy?.phase !== 'complete' || child.delegation.destroy.remaining.length ||
      !['review', 'done', 'failed', 'cancelled'].includes(child.status)) return false;
    return this.workerDeletionResult(id, child as RunRecord & { delegation: Extract<DelegationState, { role: 'worker' }> });
  }

  private workerDeletionResult(id: string, child: RunRecord & { delegation: Extract<DelegationState, { role: 'worker' }> }): boolean {
    const parent = this.state.peek(child.delegation.parentRunId);
    if (parent?.delegation?.role !== 'root' || parent.delegation.historyDeletion) return false;
    const receipt = parent.delegation.receipts.find(entry => entry.workerId === id);
    const result = this.state.workerResults.readWorkerResult(parent.id, id);
    if (!receipt || !result?.settled || result.cleanup !== 'complete' || result.status !== child.status ||
      result.revision !== (child.delegation.executionRevision ?? 0)) return false;
    const { state: _state, ...workspace } = result.workspace;
    if (JSON.stringify(workspace) !== JSON.stringify(child.delegation.workspace)) return false;
    return workerDeletionProof(receipt.deletion, result.revision, workspace.resourceId, {
      readProof: () => this.readTaskExecution(id), resourcesSafe: generation => this.taskResourcesSafe(id, generation, workspace.resourceId),
      scratchMayExist: () => agentTmpDirMayExist(this.dataDir, id), executionExists: () => existsSync(this.executionPath(id)),
    });
  }
}

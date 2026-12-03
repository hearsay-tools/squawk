import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { startToken, type RecordedProcess, type WorkerProcessRecord } from '../core/process-stat.ts';
import { type SpawnScope } from '../core/spawn-scope.ts';
import { scopeRecordSchema, type ScopeRecord } from '../task-scope/scope.ts';
import { TaskScopes } from '../task-scope/task-scopes.ts';
import { agentTmpDirOwnershipProven } from './agent-tmpdir.ts';
import type { TaskExecutions } from './ports.ts';
import { readPrivateRecord, writePrivateRecord } from './private-record-file.ts';
import { deletionRefusal } from './removal-slots.ts';
import type { RunRecord } from './store.ts';
import { recordedHolders, taskResourceAuthorized } from './task-resource-holders.ts';
import { admissibleExecution, holderRefusal, SPAWN_NEXT, taskExecutionRunIds, WorkerAdmissionRefusal, workerExecutionSchema, workerIdentityRunIds, type WorkerExecution } from './worker-execution.ts';

const WORKER_PROCESS_CAP = 32;
const recordedProcessSchema = z.object({ pid: z.number().int().positive(), startToken: z.string().min(1).max(128).optional(),
  pgid: z.number().int().positive().optional() }).strict();
const workerProcessRecordSchema = z.object({ generation: z.string().uuid(), controller: recordedProcessSchema,
  processes: z.array(recordedProcessSchema).max(WORKER_PROCESS_CAP) }).strict();

const LIVE_STATUSES = new Set(['queued', 'running', 'waiting']);
const uuidSchema = z.uuid();

function isUuid(id: string): boolean {
  return uuidSchema.safeParse(id).success;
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

/** What the core task-executions topic asks of the store; no import of `store.ts`. */
export interface TaskExecutionsState {
  peek(id: string): RunRecord | undefined;
  getRun(id: string): RunRecord | undefined;
  writeDir(id: string): string;
  sourceDataDir(id: string): string;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>): void;
  publishExecutionEnded(id: string, opts?: { generation?: string | undefined }): void;
}

/**
 * Core private execution, process and scope records beside every task (`runs/<id>.execution.json`,
 * `.processes.json`, `.scope.json`) and its `TaskScopes` container (E4 S2/S5, ADR 0032).
 * `.identity.json` and `workerDeletionEvidence` remain in `delegation/worker-executions.ts` until E5.
 */
export class TaskExecutionsTopic implements TaskExecutions {
  /** Every task's process scope (ADR 0032): spawn sites, Continue and removal reach it here. */
  readonly scopes: TaskScopes = new TaskScopes({
    readWorkerScope: (id) => this.readTaskScope(id), writeWorkerScope: (id, record) => this.writeTaskScope(id, record),
    getRun: (id) => this.state.getRun(id), readWorkerExecution: (id) => this.readTaskExecution(id),
    readWorkerProcesses: (id, generation) => this.readTaskProcesses(id, generation),
  });

  constructor(private readonly dataDir: string, private readonly state: TaskExecutionsState) {}

  executionPath(id: string, write = false): string {
    z.string().uuid().parse(id);
    const dir = join(write ? this.state.writeDir(id) : this.state.sourceDataDir(id), 'runs');
    if (write) mkdirSync(dir, { recursive: true });
    if (lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== resolve(dir)) throw new Error('Unsafe execution directory');
    return join(dir, `${id}.execution.json`);
  }

  /** Tri-state execution proof: only ENOENT is `absent`. Unreadable, malformed or symlinked is `unknown`. */
  readTaskExecutionState(id: string): WorkerExecution | 'absent' | 'unknown' {
    return readPrivateRecord(() => this.executionPath(id), 16384, value => workerExecutionSchema.parse(value));
  }

  readTaskExecution(id: string): WorkerExecution | undefined {
    const proof = this.readTaskExecutionState(id);
    return typeof proof === 'string' ? undefined : proof;
  }

  listExecutionRunIds(): string[] | undefined {
    return taskExecutionRunIds(this.dataDir);
  }

  private hasOrphanWorkerIdentity(id: string): boolean {
    const identityWorkers = workerIdentityRunIds(this.dataDir);
    return !identityWorkers || identityWorkers.includes(id);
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
    return recordedHolders(record);
  }

  /** Upgrade a completed checkpoint while terminal task ownership is still known.
   * No holder scan here: settlement and scheduling must never wait on cleanup proof. */
  retainTaskScratchCleanup(id: string): void {
    if (!isUuid(id)) return;
    const run = this.state.peek(id), proof = this.readTaskExecution(id);
    if (!run || run.delegation?.role === 'invalid' || LIVE_STATUSES.has(run.status) || proof?.phase !== 'complete') return;
    if (run.delegation?.role !== 'worker' && this.hasOrphanWorkerIdentity(id)) return;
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
      if (this.hasOrphanWorkerIdentity(id) || !plainScratchPathMatches(run, proof.scratchCleanup.path)) return false;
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
    if (this.hasOrphanWorkerIdentity(id)) return false;
    if (this.readTaskExecutionState(id) !== 'absent' || this.readTaskProcesses(id, '') !== 'absent') return false;
    if (!agentTmpDirOwnershipProven(this.dataDir, id)) return false;
    return this.scopes.empty(id);
  }

  private assertNonWorkerStartAdmissible(id: string, run: RunRecord): void {
    if (run.workspaceRemoval) {
      throw new WorkerAdmissionRefusal(`task workspace ${run.workspaceRemoval.mode} has begun`, 'retry after removal finishes');
    }
    if (this.hasOrphanWorkerIdentity(id)) {
      throw new WorkerAdmissionRefusal('task has unreadable or orphaned worker identity evidence', 'retry after resolving worker identity evidence');
    }
    const priorState = this.readTaskExecutionState(id);
    if (priorState === 'unknown') {
      throw new WorkerAdmissionRefusal('the previous execution record is unreadable', 'retry the same command');
    }
    if (priorState === 'absent') {
      if (this.readTaskProcesses(id, '') !== 'absent') throw holderRefusal([], 'unknown');
      return;
    }
    const prior = admissibleExecution(priorState);
    const holders = this.taskResourceHolders(id, prior.generation, resourceIdOf(run), { admittingQueued: true });
    if (holders !== 'safe') throw holderRefusal(holders, this.readTaskProcesses(id, prior.generation));
  }

  commitTaskExecutionStart(id: string): string {
    const run = this.state.peek(id);
    if (!run || run.delegation?.role === 'invalid') throw new WorkerAdmissionRefusal('the worker is being destroyed', SPAWN_NEXT);
    if (run.delegation?.role === 'worker') {
      if (run.delegation.destroy) throw new WorkerAdmissionRefusal('the worker is being destroyed', SPAWN_NEXT);
      const prior = admissibleExecution(this.readTaskExecution(id));
      const holders = this.taskResourceHolders(id, prior.generation, run.delegation.workspace.resourceId, { admittingQueued: true });
      if (holders !== 'safe') throw holderRefusal(holders, this.readTaskProcesses(id, prior.generation));
    } else {
      this.assertNonWorkerStartAdmissible(id, run);
    }
    const generation = randomUUID();
    // #469: the controller is durable before `starting`, so a crash leaves a provable generation.
    this.writeTaskProcesses(id, { generation, controller: { pid: process.pid, ...startToken(process.pid) }, processes: [] });
    this.writeTaskExecution(id, { generation, phase: 'starting' });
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

  /** The scope every task's processes start in (E4 S5, ADR 0032). Legacy non-UUID IDs cannot own `.scope.json`. */
  spawnScope(id: string): SpawnScope | undefined {
    if (!isUuid(id)) return undefined;
    const run = this.state.peek(id);
    if (!run || run.delegation?.role === 'invalid') return undefined;
    return this.scopes.spawnScope(id);
  }

  /** Bound to the current generation. Past the cap the record never drops an entry: the
   * working-directory scan is the remaining evidence. */
  appendTaskProcess(id: string, generation: string, pid: number, pgid?: number): boolean {
    const record = this.readTaskProcesses(id, generation);
    if (typeof record === 'string' || this.readTaskExecution(id)?.generation !== generation) return false;
    const entry: RecordedProcess = { pid, ...startToken(pid), ...(pgid === undefined ? {} : { pgid }) };
    if (record.processes.some(known => known.pid === entry.pid && known.startToken === entry.startToken)) return true;
    if (record.processes.length >= WORKER_PROCESS_CAP) return false;
    this.writeTaskProcesses(id, { ...record, processes: [...record.processes, entry] });
    return true;
  }

  private buildCompletedProof(
    generation: string,
    proof: WorkerExecution,
    committedRun: RunRecord,
    opts: { interrupted?: boolean },
  ): WorkerExecution {
    const scratchCleanup = !LIVE_STATUSES.has(committedRun.status) ? this.scratchCleanupTarget(committedRun) : undefined;
    return {
      generation,
      phase: 'complete',
      // Nothing abandons an execution any more (hearsay-tools/cezarion#889); keep a checkpoint that already was.
      ...(proof.abandoned ? { abandoned: true as const } : {}),
      ...(proof.interrupted || (opts.interrupted && proof.phase === 'starting') ? { interrupted: true as const } : {}),
      ...(proof.phase === 'queued' || proof.neverMaterialized ? { neverMaterialized: true as const } : {}),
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
    if (!isWorker && this.hasOrphanWorkerIdentity(id)) return undefined;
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
      this.writeTaskExecution(id, this.buildCompletedProof(generation, proof, committedRun, opts));
      // The earlier index event cannot attest exit: subscribers must observe the
      // durable private proof before a terminal task can satisfy a lifecycle wait.
      // For non-workers, publish only when the run actually left queued/running.
      if (target.isWorker || target.nonWorkerCanEnd) {
        this.state.publishExecutionEnded(id, { generation });
      }
      return true;
    } catch { return false; }
  }
}

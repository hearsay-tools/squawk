import { randomUUID } from 'node:crypto';
import { ownsDirectory, ownedWorkspace, type WorkerDestroy, type WorkerDestroyResult, type WorkerWorkspace } from '@open-mercato/cezar-contract/delegation';
import type { Home } from '../home/home.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { hostsLiveSharedWorker, SHARED_HOST_REFUSAL } from '../runs/shared-hosts.ts';
import { supervisedWorkers } from '../runs/supervised.ts';
import { supervisorIdOf } from '../runs/task-rights.ts';
import { buildWorkerTaskResult } from '../runs/task-result-builder.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { loadConfig } from '../config.ts';
import { DESTROY_ATTENTION_ATTEMPTS, DESTROY_BACKOFF, retryDelayMs, type Backoff } from '../core/retry-backoff.ts';
import type { RunManager } from '../workflows/run.ts';
import { WORKTREE_LOCK_BUSY_PREFIX } from './workspace-removal.ts';
import { describeWork } from './workspace-work.ts';
import {
  removeTaskWorkspace,
  serializeTaskRemoval,
  taskRemovalLockKey,
  type RemovalGitContext,
  type TaskRemovalResult,
} from './task-removal.ts';

/** Destroy is idempotent, so a worker that moved under one attempt only needs another. */
const changedDuringCleanup = (workerId: string) => new DelegationPolicyError('incompatible_state', `Worker changed during cleanup; run worker destroy ${workerId} again`);

/** How long an explicit destroy waits in the worktree mutation lock queue: long enough for a
 * settling worker's own Git work to finish (hearsay-tools/squawk#3817). */
export const MANUAL_DESTROY_LOCK_WAIT_MS = 30_000;
/** The part of the CLI's 45 s request bound an explicit destroy may use before its lock wait ends,
 * so the caller reads the answer, holder and retry time included, instead of a transport timeout. */
export const MANUAL_DESTROY_ANSWER_BY_MS = 40_000;

export type TaskCleanupManager = Pick<RunManager,
  | 'awaitRunTermination' | 'claimWorkerCleanup' | 'previewHost' | 'reconcileWorkerWaits'
  | 'recoverWorkerCleanup' | 'requestWorkerStop' | 'takeWorkerTerminationBlocker'>;

export type TaskCleanupProject = { home: Home; id: string; root: string; store: RunStore; manager: TaskCleanupManager };

/** An explicit destroy's choices: `discardWork` deletes uncommitted changes and unlanded commits
 *  instead of refusing to (hearsay-tools/squawk#3553). */
export type DestroyOptions = { discardWork?: boolean | undefined };

/** Cleanup outcome returned by `TaskCleanupPort.request`, preserving any `worktreeTeardown` warning. */
export type TaskCleanupResult = WorkerDestroyResult & {
  teardownWarning?: string | undefined;
};

/** Strip `teardownWarning` for legacy `/api/v1/delegation` and `worker-destroy` responses. */
export function toLegacyWorkerDestroyResult(result: TaskCleanupResult): WorkerDestroyResult {
  const { teardownWarning: _teardownWarning, ...legacy } = result;
  return legacy;
}

/** One registered project's destroy state and retry lifecycle. */
export type TaskCleanupPort = {
  request(workerId: string, check: () => RunRecord, options?: DestroyOptions): Promise<TaskCleanupResult>;
  retryDueAt?(workerId: string): string | undefined;
  armAfterRecovery(): void;
  detach(): void;
};

/** Builds a project's cleanup when it registers. */
export type TaskCleanupFactory = (project: TaskCleanupProject, isAttached: () => boolean,
  serialized: <T>(key: string, operation: () => Promise<T>) => Promise<T>) => TaskCleanupPort;

type WorkspaceResource = Exclude<WorkerDestroy['remaining'][number], 'process'>;
function destroyResourcesOf(workspace: Pick<WorkerWorkspace, 'kind'>): readonly WorkspaceResource[] {
  return workspace.kind === 'owned-isolated' ? ['worktree', 'branch'] : [];
}

function workspaceDirectoryRemoved(workspace: Pick<WorkerWorkspace, 'kind'>, remaining: readonly WorkerDestroy['remaining'][number][]): boolean {
  return workspace.kind === 'owned-isolated' && !remaining.includes('worktree');
}

function toTaskCleanupResult(result: TaskRemovalResult): TaskCleanupResult {
  return {
    workerId: result.runId,
    state: result.state,
    remaining: result.remaining,
    ...(result.deleted ? { deleted: result.deleted } : {}),
    ...(result.work ? { work: result.work } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.teardownWarning ? { teardownWarning: result.teardownWarning } : {}),
  };
}

/** A worker that failed before any step started: no agent ran in it, so it holds no work, and its
 * resources and cap slot are released without the parent asking (hearsay-tools/squawk#3817). */
export function failedBeforeFirstStep(store: TaskCleanupProject['store'], run: RunRecord): boolean {
  return run.delegation?.role === 'worker' && run.status === 'failed' && !run.delegation.destroy &&
    !run.steps.some(step => step.startedAt) && store.taskExecutions.readTaskExecution(run.id)?.phase === 'complete';
}

/** Whether a destroy attempt may delete work: an explicit attempt of it allowed that now or
 * earlier, and the pending destroy keeps the approval (hearsay-tools/squawk#3553). */
function discardsWork(worker: RunRecord, options: DestroyOptions | undefined): boolean {
  return options?.discardWork === true || (worker.delegation?.role === 'worker' && worker.delegation.destroy?.discardWork === true);
}

/** Tests pass shorter cadences and termination waits through these constructor options. */
export type TaskCleanupOptions = {
  now?: () => number;
  backoff?: Backoff;
  attentionAttempts?: number;
  terminationTimeoutMs?: number;
  manualLockWaitMs?: number;
};

type Serialize = <T>(key: string, operation: () => Promise<T>) => Promise<T>;

/** What a process entry hands to `CoreSessionController` / `DelegationService`: one `TaskCleanup` per registered project. */
export function taskCleanups(options: TaskCleanupOptions = {}): TaskCleanupFactory {
  return (project, isAttached, serialized) => new TaskCleanup(project, isAttached, serialized, options);
}

export type WorkerCleanupOptions = TaskCleanupOptions;
export const workerCleanups = taskCleanups;

/** One registered project's destroy state and retry lifecycle. */
export class TaskCleanup implements TaskCleanupPort {
  private detached = false;
  private readonly projects: Pick<Map<string, TaskCleanupProject>, 'get'>;
  private readonly now: () => number;
  private readonly unsubscribe: () => void;

  constructor(private readonly project: TaskCleanupProject, isAttached: () => boolean,
    private readonly serialized: Serialize, options: TaskCleanupOptions = {}) {
    this.projects = { get: id => !this.detached && id === project.id && isAttached() ? project : undefined };
    this.now = options.now ?? Date.now;
    this.destroyBackoff = options.backoff ?? DESTROY_BACKOFF;
    this.destroyAttentionAttempts = options.attentionAttempts ?? DESTROY_ATTENTION_ATTEMPTS;
    this.terminationTimeoutMs = options.terminationTimeoutMs ?? 30_000;
    this.manualLockWaitMs = options.manualLockWaitMs ?? MANUAL_DESTROY_LOCK_WAIT_MS;
    // The record as it stands now, not the write's snapshot: an earlier listener's nested write of
    // the run reaches this one first. A conflict's payload is the other writer's record.
    this.unsubscribe = project.store.lifecycle.subscribe({
      'run.created': ({ run }) => this.onRun(project.store.getRun(run.id) ?? run),
      'run.updated': ({ run, source }) => this.onRun(source === 'conflict' ? run : project.store.getRun(run.id) ?? run),
      'run.execution-ended': ({ runId, run }) => {
        const current = project.store.getRun(runId) ?? run;
        if (current) this.onRun(current);
      },
    });
  }

  /** Every run change, a status change or not (a worker's execution completes in a write that
   *  changes no status): a worker that just failed before its first step is destroyed in the background. */
  private readonly onRun = (run: RunRecord): void => {
    if (failedBeforeFirstStep(this.project.store, run)) this.releaseFailedStart(run.id);
  };
  private failStartReleases = new Set<string>();
  /** One automatic destroy per fail-start worker; an incomplete one continues on the retry cadence. */
  private releaseFailedStart(workerId: string): void {
    const project = this.projects.get(this.project.id);
    if (!project || this.failStartReleases.has(workerId)) return;
    this.failStartReleases.add(workerId);
    const check = () => {
      if (this.projects.get(project.id) !== project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
      const current = project.store.getRun(workerId);
      if (current?.delegation?.role !== 'worker' || current.delegation.workspace.ownerRunId !== workerId || current.status !== 'failed' ||
        current.delegation.destroy?.phase === 'complete') throw new DelegationPolicyError('incompatible_state', 'Worker is no longer a failed start');
      // Until destroy intent is written, the worker must still be a failed start: a parent's resume
      // can queue, run and fail it again while this release waits its turn. `destroyAttempt` calls
      // this last with no await before it writes the intent; after that, a resume is refused.
      if (!current.delegation.destroy && !failedBeforeFirstStep(project.store, current)) {
        throw new DelegationPolicyError('incompatible_state', 'Worker is no longer a failed start');
      }
      return current;
    };
    // Off the store's emit: the attempt writes runs itself.
    setImmediate(() => {
      void this.serialized(`worker:${project.id}:${workerId}`, () =>
        serializeTaskRemoval(taskRemovalLockKey(project.root, workerId), async () => {
          if (!failedBeforeFirstStep(project.store, check())) return;
          await this.serialized(`destroy-retries:${project.id}`, () => this.destroyAttempt(project, workerId, check, 'scheduled', this.now()));
        }),
      ).catch(() => undefined).finally(() => {
        this.failStartReleases.delete(workerId);
        this.scheduleDestroyRetry(project, workerId);
      });
    });
  }

  request(workerId: string, check: () => RunRecord, options: DestroyOptions = {}): Promise<TaskCleanupResult> {
    const refusal = this.project.store.retention.fallbackDeleteError(workerId, 'worktree');
    if (refusal) return Promise.reject(new DelegationPolicyError('incompatible_state', refusal));
    return this.destroySerialized(this.project, workerId, check, options);
  }

  retryDueAt(workerId: string): string | undefined {
    const due = this.destroyRetryDue.get(this.project.id)?.get(workerId);
    return due === undefined ? undefined : new Date(due).toISOString();
  }

  armAfterRecovery(): void {
    this.armDestroyRetries(this.project.id);
    // A fail-start that settled while no controller ran is released now. `listRuns` holds only live
    // runs, and a settled failed worker is not one: read every worker.
    for (const id of this.project.store.queries.listWorkerIds()) {
      const run = this.project.store.getRun(id);
      if (run && failedBeforeFirstStep(this.project.store, run)) this.releaseFailedStart(id);
    }
  }

  detach(): void {
    this.clearDestroyRetries(this.project.id);
    this.unsubscribe();
    this.detached = true;
  }

  private destroyRetryTimers = new Map<string, Map<string, NodeJS.Timeout>>();
  private destroyRetryInFlight = new Map<string, Set<string>>();
  private readonly destroyBackoff: Backoff;
  private readonly destroyAttentionAttempts: number;
  private readonly terminationTimeoutMs: number;
  private readonly manualLockWaitMs: number;
  /** When each armed automatic attempt is due, so an explicit destroy's answer can say when. */
  private destroyRetryDue = new Map<string, Map<string, number>>();
  private clearDestroyRetries(projectId: string): void {
    for (const timer of this.destroyRetryTimers.get(projectId)?.values() ?? []) clearTimeout(timer);
    this.destroyRetryTimers.delete(projectId);
    this.destroyRetryInFlight.delete(projectId);
    this.destroyRetryDue.delete(projectId);
  }
  /** Called only after manager recovery, when persisted destroy intents may be retried. */
  private armDestroyRetries(projectId: string): void {
    const project = this.projects.get(projectId);
    if (!project) return;
    project.manager.recoverWorkerCleanup();
    // A pending destroy keeps its worker in the live set (`isLiveRecord`), so this is every one.
    for (const run of project.store.queries.listRuns()) this.scheduleDestroyRetry(project, run.id);
  }
  /** Arms the next automatic attempt of a pending destroy. A retry state written before a restart
   * resumes where it was; the fast cadence is the floor, and a little over the cap the ceiling, so
   * a clock that jumped cannot park a destroy for days (hearsay-tools/cezarion#879). */
  private scheduleDestroyRetry(project: TaskCleanupProject, workerId: string): void {
    if (this.projects.get(project.id) !== project || project.store.claims.isFallbackRun(workerId)) return;
    const run = project.store.getRun(workerId);
    if (run?.delegation?.role !== 'worker' || !run.delegation.destroy || run.delegation.destroy.phase === 'complete') return;
    let timers = this.destroyRetryTimers.get(project.id);
    if (!timers) { timers = new Map(); this.destroyRetryTimers.set(project.id, timers); }
    if (timers.has(workerId) || this.destroyRetryInFlight.get(project.id)?.has(workerId)) return;
    const { fastMs, capMs } = this.destroyBackoff;
    const nextAt = run.destroyRetry ? Date.parse(run.destroyRetry.nextAt) - this.now() : 0;
    const delay = Math.min(Math.max(fastMs, nextAt), capMs * 1.1);
    let due = this.destroyRetryDue.get(project.id);
    if (!due) { due = new Map(); this.destroyRetryDue.set(project.id, due); }
    due.set(workerId, this.now() + delay);
    const timer = setTimeout(() => {
      timers.delete(workerId);
      due.delete(workerId);
      if (this.projects.get(project.id) !== project) return;
      let inFlight = this.destroyRetryInFlight.get(project.id);
      if (!inFlight) { inFlight = new Set(); this.destroyRetryInFlight.set(project.id, inFlight); }
      inFlight.add(workerId);
      void this.destroyTick(project, workerId).catch(() => undefined).finally(() => {
        inFlight.delete(workerId);
        this.scheduleDestroyRetry(project, workerId);
      });
    }, delay);
    timer.unref?.();
    timers.set(workerId, timer);
  }
  /** One automatic attempt. It records the attempt and when the next is due, and from the attention
   * threshold on the cockpit says the cleanup needs attention. */
  private destroyTick(project: TaskCleanupProject, workerId: string) {
    return this.serialized(`worker:${project.id}:${workerId}`, () =>
      serializeTaskRemoval(taskRemovalLockKey(project.root, workerId), async () => {
        const check = () => {
          if (this.projects.get(project.id) !== project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
          const current = project.store.getRun(workerId);
          if (current?.delegation?.role !== 'worker' || current.delegation.workspace.ownerRunId !== workerId || !current.delegation.destroy || current.delegation.destroy.phase === 'complete') {
            throw new DelegationPolicyError('incompatible_state', 'Worker destroy is no longer pending');
          }
          return current;
        };
        check();
        // One automatic attempt at a time per project: attempts that coincide (every pending destroy
        // after a restart) would otherwise contend for the worktree mutation lock.
        await this.serialized(`destroy-retries:${project.id}`, () => this.destroyAttempt(project, workerId, check, 'scheduled', this.now())).catch(() => undefined);
        if (this.projects.get(project.id) !== project) return;
        const current = project.store.getRun(workerId);
        if (current?.delegation?.role !== 'worker' || !current.delegation.destroy || current.delegation.destroy.phase === 'complete') return;
        const attempts = (current.destroyRetry?.attempts ?? 0) + 1;
        const retry = { attempts, nextAt: new Date(this.now() + retryDelayMs(attempts, this.destroyBackoff)).toISOString(),
          ...(attempts >= this.destroyAttentionAttempts ? { needsAttention: true as const } : {}) };
        project.store.commitDestroyRetry(workerId, retry);
      }));
  }
  /** An explicit destroy's lock wait: what is left of its answer budget after termination, at least 1 s. */
  private manualLockWait(startedAt: number): number {
    return Math.max(1_000, Math.min(this.manualLockWaitMs, MANUAL_DESTROY_ANSWER_BY_MS - (this.now() - startedAt)));
  }
  /** The project's raw `worktreeTeardown` value, read fresh at each attempt. */
  private async teardownConfig(project: TaskCleanupProject): Promise<unknown> {
    return (await loadConfig(project.root, project.home)).worktreeTeardown;
  }
  /** An explicit destroy (Clean up, `cez worker destroy`, `DELETE /runs/:id`): always a full attempt, and it restarts the
   * backoff, so a timer armed for a later automatic attempt is dropped and re-armed at the fast cadence. */
  private async destroySerialized(project: TaskCleanupProject, workerId: string, check: () => RunRecord, options: DestroyOptions) {
    const rearm = () => {
      // A replaced registration owns its own timers under the same project id: leave them alone.
      if (this.projects.get(project.id) !== project) return;
      const timers = this.destroyRetryTimers.get(project.id);
      clearTimeout(timers?.get(workerId)); timers?.delete(workerId);
      this.destroyRetryDue.get(project.id)?.delete(workerId);
      this.scheduleDestroyRetry(project, workerId);
    };
    let result: TaskCleanupResult;
    // The answer budget starts when the request arrives, so time queued behind another attempt counts.
    const requestedAt = this.now();
    try {
      result = await this.serialized(`worker:${project.id}:${workerId}`, () =>
        serializeTaskRemoval(taskRemovalLockKey(project.root, workerId), async () =>
          await this.workRefusal(project, workerId, check, options) ?? this.destroyAttempt(project, workerId, check, 'manual', requestedAt, options)));
    }
    finally { rearm(); }
    // A busy lock clears by itself: say when the next automatic attempt runs (hearsay-tools/squawk#3817).
    const due = this.destroyRetryDue.get(project.id)?.get(workerId);
    return result.error?.startsWith(WORKTREE_LOCK_BUSY_PREFIX) && due !== undefined
      ? { ...result, error: `${result.error}; Squawk retries automatically at ${new Date(due).toISOString()}` } : result;
  }
  /** hearsay-tools/squawk#3553: an explicit destroy that would delete work refuses, naming it,
   * before it changes anything, so the parent can still resume or collect the worker. A failed
   * read leaves the decision to the checked removal, which reads the work again under the lock. */
  private async workRefusal(project: TaskCleanupProject, workerId: string, check: () => RunRecord, options: DestroyOptions): Promise<WorkerDestroyResult | undefined> {
    const worker = check();
    if (worker.delegation?.role !== 'worker' || discardsWork(worker, options)) return undefined;
    const workspace = worker.delegation.workspace;
    if (!ownsDirectory(workspace)) return undefined;
    const work = await (await import('./workspace-work.ts')).workspaceWork(project.root, workspace).catch(() => undefined);
    if (!work) return undefined;
    // A settled worker's processes ended with its execution: `process` is not left to destroy (hearsay-tools/squawk#4659).
    const settled = project.store.taskExecutions.readTaskExecution(workerId)?.phase === 'complete';
    const resources = destroyResourcesOf(workspace);
    const remaining = worker.delegation.destroy?.remaining ?? (settled ? [...resources] : ['process' as const, ...resources]);
    return { workerId, state: 'incomplete', remaining, work, error: describeWork(workerId, work) };
  }
  /**
   * A worker's destroy first stops and destroys the workers it started, which work in its
   * directory, and then asks whether a live worker still works there. Returns why the worker's own
   * destroy cannot go on yet, or undefined.
   */
  private async destroySupervised(project: TaskCleanupProject, workerId: string, mode: 'manual' | 'scheduled', startedAt: number): Promise<string | undefined> {
    const worker = project.store.getRun(workerId);
    for (const child of supervisedWorkers(project.store.queries, worker)) {
      const record = child.delegation?.role === 'worker' ? child.delegation : undefined;
      if (!record || (record.destroy?.phase === 'complete' && !record.destroy.remaining.length)) continue;
      const held = (error?: string) => `Worker ${child.id}, which this worker started, is not destroyed yet${error ? `: ${error}` : ''}`.slice(0, 2_000);
      if (mode === 'scheduled') {
        if (!record.destroy) {
          project.store.commitDelegation([{ id: child.id, delegation: { ...record, destroy: { requestedAt: new Date().toISOString(), phase: 'requested',
            remaining: ['process', ...destroyResourcesOf(record.workspace)] } } }]);
        }
        this.scheduleDestroyRetry(project, child.id);
        return held('its cleanup retries on its own');
      }
      const check = () => {
        const current = project.store.getRun(child.id);
        if (current?.delegation?.role !== 'worker' || supervisorIdOf(current) !== workerId) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
        return current;
      };
      const result = await this.serialized(`worker:${project.id}:${child.id}`, () =>
        serializeTaskRemoval(taskRemovalLockKey(project.root, child.id), () => this.destroyAttempt(project, child.id, check, mode, startedAt)));
      if (result.state !== 'complete') return held(result.error);
    }
    const current = project.store.getRun(workerId);
    return current && hostsLiveSharedWorker(current, rootId => project.store.queries.listWorkersOf(rootId)) ? SHARED_HOST_REFUSAL : undefined;
  }

  /** One full destroy attempt; the caller holds the worker's `task-remove:<projectId>:<workerId>` key.
   *  Delegates the seven verified-removal phases to core `workspaces/task-removal.ts`. */
  private async destroyAttempt(project: TaskCleanupProject, workerId: string, check: () => RunRecord, mode: 'manual' | 'scheduled',
    startedAt: number, options?: DestroyOptions): Promise<TaskCleanupResult> {
    const assertAttached = () => {
      if (this.projects.get(project.id) !== project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    };
    assertAttached();
    let worker = check();
    if (worker.delegation?.role !== 'worker') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const parent = project.store.getRun(worker.delegation.parentRunId);
    if (parent?.delegation?.role === 'root' && parent.delegation.receipts.some(receipt => receipt.workerId === workerId && receipt.deletion)) {
      throw new DelegationPolicyError('incompatible_state', 'Worker history deletion has begun; retry history deletion');
    }
    const teardown = await this.teardownConfig(project);
    assertAttached();
    worker = check();
    if (worker.delegation?.role !== 'worker') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const workspace = worker.delegation.workspace;
    const requestedAt = worker.delegation.destroy?.requestedAt ?? new Date().toISOString();
    const discardWork = discardsWork(worker, options);
    const persist = (phase: WorkerDestroy['phase'], remaining: WorkerDestroy['remaining'], error?: string) => {
      assertAttached();
      worker = project.store.getRun(workerId)!;
      if (worker.delegation?.role !== 'worker') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
      const nextRemaining = phase === 'requested' && worker.delegation.destroy?.remaining
        ? worker.delegation.destroy.remaining
        : remaining;
      project.store.commitDelegation([{ id: workerId, delegation: { ...worker.delegation, destroy: { requestedAt, phase, remaining: nextRemaining,
        ...(error ? { error: error.slice(0, 2_000) } : {}), ...(discardWork ? { discardWork: true as const } : {}) } } }]);
      // The retry state lives beside the delegation: an explicit destroy and a completed one both drop it.
      if (worker.destroyRetry && (phase === 'complete' || (mode === 'manual' && phase === 'requested'))) project.store.commitDestroyRetry(workerId, undefined);
    };
    const beforeGitRemoval = async (): Promise<RemovalGitContext> => {
      const snapshot = structuredClone(check());
      const proof = project.store.taskExecutions.readTaskExecution(workerId);
      const evidence = await buildWorkerTaskResult(project.root, project.store, snapshot);
      assertAttached();
      const current = check();
      if (proof?.phase !== 'complete' || project.store.taskExecutions.readTaskExecution(workerId)?.generation !== proof.generation ||
        project.store.taskExecutions.readTaskExecution(workerId)?.phase !== 'complete' || current.status !== snapshot.status ||
        JSON.stringify(current.delegation) !== JSON.stringify(snapshot.delegation)) throw changedDuringCleanup(workerId);
      // This immutable parent payload must be durable before the first destructive operation. A
      // payload already on disk is durable, whatever cleanup phase it names (hearsay-tools/cezarion#879).
      project.store.workerResults.commitWorkerResult(evidence.result.parentRunId, evidence.result, evidence.diffSnapshot, { ignoreCleanup: true });
      assertAttached();
      check();
      const release = project.manager.claimWorkerCleanup(workerId);
      const assertCurrent = () => {
        assertAttached();
        const latest = check();
        if (!release || latest.delegation?.role !== 'worker' ||
          JSON.stringify(latest.delegation.workspace) !== JSON.stringify(workspace) ||
          project.store.taskExecutions.readTaskExecution(workerId)?.generation !== proof.generation ||
          project.store.taskExecutions.readTaskExecution(workerId)?.phase !== 'complete') {
          throw changedDuringCleanup(workerId);
        }
      };
      // The worker's recorded processes ended with its scope; one still live is a new execution.
      const assertUnheld = () => {
        assertCurrent();
        if (project.store.taskExecutions.taskResourceHolders(workerId, proof.generation, workspace.resourceId) !== 'safe') {
          throw new Error('Worker processes still run; cleanup will retry');
        }
      };
      const onPostRemoval = (result: TaskRemovalResult) => {
        assertAttached();
        persist(result.state, result.remaining, result.error);
        // Preserve the captured bytes even if Git removal was only partially successful.
        const removed = workspaceDirectoryRemoved(workspace, result.remaining);
        project.store.workerResults.commitWorkerResult(evidence.result.parentRunId, { ...evidence.result, observedAt: new Date().toISOString(),
          cleanup: result.state, outcome: result.state === 'complete' ? 'destroyed' : evidence.result.lastExecutionOutcome,
          workspace: { ...workspace, state: removed ? 'deleted' : evidence.result.workspace.state },
          head: removed ? { state: 'deleted', reason: 'missing', ...('sha' in evidence.result.head ? { sha: evidence.result.head.sha } : {}) } : evidence.result.head,
          diff: evidence.result.diff.state === 'available' ? { ...evidence.result.diff, snapshotId: randomUUID() } : evidence.result.diff,
        }, evidence.diffSnapshot, { acknowledge: result.state === 'complete', retainOnParent: result.state === 'complete' });
        project.manager.reconcileWorkerWaits(evidence.result.parentRunId);
      };
      return { release, assertCurrent, assertUnheld, onPostRemoval };
    };
    const recordFailure = (error: unknown) => {
      // hearsay-tools/cezarion#879: an attempt that throws says why, instead of leaving an
      // in-progress phase with no error, as long as this is still the same pending destroy.
      try {
        const current = this.projects.get(project.id) === project ? project.store.getRun(workerId) : undefined;
        if (current?.delegation?.role === 'worker' && current.delegation.destroy?.requestedAt === requestedAt && current.delegation.destroy.phase !== 'complete') {
          persist('incomplete', current.delegation.destroy.remaining, error instanceof Error ? error.message : String(error));
        }
      } catch { /* the attempt's own error is the one to report */ }
    };
    try {
      const outcome = await removeTaskWorkspace(project.root, project.store, workerId, {
        alreadySerialized: true,
        mode: 'remove',
        teardownConfig: teardown,
        hasTeardownConfig: true,
        stopActive: true,
        stopScope: true,
        discardWork,
        allowHeadOffTaskBranch: false,
        removeBranch: workspace.kind === 'owned-isolated',
        captureResult: true,
        landedContent: true,
        recordSurvives: true,
        previewHost: project.manager.previewHost,
        ...(mode === 'manual' ? { waitMs: () => this.manualLockWait(startedAt) } : {}),
        terminationTimeoutMs: this.terminationTimeoutMs,
        skipPreWorkCheck: true,
        checkRun: check,
        assertAttached,
        persistIntent: persist,
        beforeTerminate: () => this.destroySupervised(project, workerId, mode, startedAt),
        runTeardown: async (root, raw) => ownsDirectory(workspace)
          ? (await import('./worktree-teardown.ts')).runWorktreeTeardown(root, raw, ownedWorkspace(workspace))
          : undefined,
        stopExecution: id => project.manager.requestWorkerStop(id),
        awaitTermination: (id, timeoutMs) => project.manager.awaitRunTermination(id, timeoutMs, { reapOrphans: true }),
        takeTerminationBlocker: id => project.manager.takeWorkerTerminationBlocker(id),
        beforeGitRemoval,
      });
      return toTaskCleanupResult(outcome);
    } catch (error) {
      recordFailure(error);
      throw error;
    }
  }
}

export { TaskCleanup as WorkerCleanup };

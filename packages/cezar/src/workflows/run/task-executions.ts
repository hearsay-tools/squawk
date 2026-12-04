import { z } from 'zod';
import type { AgentSession } from '../../core/agent-runner.ts';
import { sessionGroupOf } from '../../core/session-process.ts';
import type { RunModuleContext } from './types.ts';
import type { TaskOrphans } from './task-orphans.ts';
import type { RunMemory } from './run-memory.ts';
import { WorkerAdmissionRefusal } from '../../runs/worker-execution.ts';
import type { WorkerWorkspacePort } from './worker-workspace-port.ts';

interface WorkerExecutionsHost {
  maintenance(id: string): boolean;
  settleOrphanedWorkerExecution(id: string, opts?: { admitting?: boolean; fresh?: boolean }): boolean;
  reapTerminalScratch(id: string): void;
  queueWaitWake(id: string): void;
  retryWaitAdmission(id: string): void;
  releaseSlot(): void;
  /** The execution left: the run's memory goes if the run has ended (`runMemoryReleases`). */
  releaseRunMemory(id: string): void;
  workerWorkspaces(): WorkerWorkspacePort | undefined;
  retryExecutionCompletion?(id: string): void;
}

const uuidSchema = z.uuid();
function isUuid(id: string): boolean { return uuidSchema.safeParse(id).success; }

/** Bounded process-local record of generations left unfinalized when a manager disposed after all
 *  their sessions/turns/deliveries ended (or while still queued/unadmitted), so a replacement
 *  manager in the same process (project reattach or restart recovery) can settle them as orphans. */
const MAX_DISPOSED_GENERATIONS = 256;
const disposedGenerations = new Set<string>();

export function markDisposedGeneration(generation: string): void {
  disposedGenerations.delete(generation);
  disposedGenerations.add(generation);
  if (disposedGenerations.size > MAX_DISPOSED_GENERATIONS) {
    const oldest = disposedGenerations.values().next().value;
    if (oldest !== undefined) disposedGenerations.delete(oldest);
  }
}

export function isDisposedGeneration(generation: string): boolean {
  return disposedGenerations.has(generation);
}

export function clearDisposedGeneration(generation: string): void {
  disposedGenerations.delete(generation);
}

export class TaskExecutions {
  constructor(private readonly context: RunModuleContext, private readonly orphans: TaskOrphans, private readonly host: WorkerExecutionsHost,
    private readonly memory: RunMemory) {}
  /** Kept here: an entry lives for one worker generation, from `beginWorkerExecution` to
   *  `finishWorkerExecution`. `dispose` keeps it: a disposed manager's execution still settles its
   *  own sessions, turns and deliveries, and `proveRunTermination` waits on it. */
  readonly executions = new Map<string, { generation: string; admitted: boolean; promise: Promise<void>; resolve: () => void; sessions: Set<Promise<void>>; turns: Set<Promise<void>>; deliveries: Set<Promise<void>> }>();
  /** Kept here: a generation whose completion write failed, kept for one explicit retry
   *  (`proveRunTermination`); the next generation's start or a successful write clears it. */
  private readonly finalizedWorkers = new Map<string, string>();
  /** Kept here: the callbacks of `proveRunTermination` calls in flight, not per-run memory. */
  private readonly terminationWaiters = new Set<() => void>();

  private isWorkerRun(runId: string): boolean {
    return this.context.store.getRun(runId)?.delegation?.role === 'worker';
  }

  private readExecution(runId: string) {
    return this.isWorkerRun(runId)
      ? this.context.store.workerExecutions.readWorkerExecution(runId)
      : this.context.store.taskExecutions.readTaskExecution(runId);
  }

  private admitExistingExecution(runId: string, isWorker: boolean, admitted: boolean): boolean {
    const existing = this.executions.get(runId);
    if (!existing) return false;
    const proof = this.readExecution(runId);
    if (!existing.admitted && admitted && proof?.generation === existing.generation && proof.phase === 'starting') {
      existing.admitted = true;
      return true;
    }
    throw new WorkerAdmissionRefusal(
      isWorker ? "the worker's previous execution is still finishing" : "the task's previous execution is still finishing",
      'retry the same command in a few seconds',
    );
  }

  beginWorkerExecution(runId: string, admitted = true): void {
    const run = this.context.store.getRun(runId);
    if (!run || run.delegation?.role === 'invalid' || !isUuid(runId)) return;
    const isWorker = run.delegation?.role === 'worker';
    if (this.host.maintenance(runId)) {
      throw new WorkerAdmissionRefusal(
        isWorker ? 'Worker resources are being cleaned up' : 'Task resources are being cleaned up',
        'retry the same command after the cleanup ends',
      );
    }
    // #469: one site for Continue, --resume, parent replies and queued revival after a crash.
    // Fresh: admission is one-shot, so a cached "alive" must not refuse an orphan that has since died.
    // A crashed controller's leftovers end here, so Continue starts in a scope nothing old runs in.
    if (!this.executions.has(runId)) {
      this.orphans.stopCrashedGeneration(runId);
      this.host.settleOrphanedWorkerExecution(runId, { admitting: true, fresh: true });
      const refusal = this.orphans.orphanAdmissionRefusal(runId);
      if (refusal) throw refusal;
    }
    if (this.admitExistingExecution(runId, isWorker, admitted)) return;
    const generation = isWorker
      ? this.context.store.workerExecutions.commitWorkerExecutionStart(runId)
      : this.context.store.taskExecutions.commitTaskExecutionStart(runId);
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    this.executions.set(runId, { generation, admitted, promise, resolve, sessions: new Set(), turns: new Set(), deliveries: new Set() });
    this.finalizedWorkers.delete(runId);
    // #469: an earlier generation's destroy blocker never describes this one.
    this.orphans.forgetBlockers(runId);
    if (isWorker) this.memory.write(runId, 'workerStopped', undefined);
  }

  async finishWorkerExecution(runId: string): Promise<void> {
    return this.context.work.track('finishWorkerExecution', this.finishWorkerExecutionWork(runId));
  }

  private async finishWorkerExecutionWork(runId: string): Promise<void> {
    const execution = this.executions.get(runId);
    if (!execution) return;
    if (execution.sessions.size) await Promise.allSettled([...execution.sessions]);
    if (execution.turns.size) await Promise.allSettled([...execution.turns]);
    if (execution.deliveries.size) await Promise.allSettled([...execution.deliveries]);
    const isWorker = this.isWorkerRun(runId);
    if (isWorker) await this.settleWorkspace(runId, execution.generation);
    const scopes = isWorker ? this.context.store.workerExecutions.scopes : this.context.store.taskExecutions.scopes;
    if (scopes.hasKeeper(runId)) await scopes.releaseKeeperIfIdle(runId);
    // Every wrapper settles after runner result, workflow and final filesystem work.
    // A disposed manager cannot attest to the recovered generation's state; for plain tasks, mark
    // the generation disposed so a replacement manager in this process can settle it cleanly (E4 D1).
    if (this.executions.get(runId) === execution) this.executions.delete(runId);
    if (!this.context.disposed()) {
      this.finalizedWorkers.set(runId, execution.generation);
      this.persistWorkerCompletion(runId, execution.generation);
    } else if (!isWorker) {
      markDisposedGeneration(execution.generation);
    }
    execution.resolve();
    if (!this.context.disposed()) {
      try { this.host.queueWaitWake(runId); } catch { this.host.retryWaitAdmission(runId); }
    }
    if (!this.context.disposed() && this.context.store.getRun(runId)?.stopping) this.context.store.updateRun(runId, { stopping: undefined });
    if (!this.context.disposed()) this.host.releaseSlot();
    if (!this.context.disposed()) this.host.releaseRunMemory(runId);
  }

  /** Tell the worker's workspace that this execution ended, before it is recorded complete. */
  private async settleWorkspace(runId: string, generation: string): Promise<void> {
    const port = this.host.workerWorkspaces();
    if (!port || this.context.disposed()) return;
    let run;
    try { run = this.context.store.getRun(runId); } catch { return; }
    if (run?.delegation?.role !== 'worker') return;
    await port.settle({ repoRoot: this.context.repoRoot, dataDir: this.context.dataDir, run, generation }).catch(() => undefined);
  }

  /** Capture every returned process result before setup can throw. A setup
   * exception or an interrupt request cannot stand in for session termination. */
  trackWorkerSessionResult(runId: string, session: AgentSession): Promise<void> {
    const closed = session.result.then(() => undefined, () => undefined);
    this.executions.get(runId)?.sessions.add(closed);
    return this.context.work.trackSession(session, closed);
  }

  private persistWorkerCompletion(runId: string, generation: string): void {
    let committed = false;
    let isWorker = false;
    try {
      const run = this.context.store.getRun(runId);
      isWorker = run?.delegation?.role === 'worker';
      if (isWorker && this.isStopped(runId)) this.context.store.move(runId, 'stop-worker');
      if (!isWorker && run?.stopping) this.context.store.updateRun(runId, { stopping: undefined });
      committed = isWorker
        ? this.context.store.workerExecutions.commitWorkerExecutionComplete(runId, generation)
        : this.context.store.taskExecutions.commitTaskExecutionComplete(runId, generation);
      if (committed) this.finalizedWorkers.delete(runId);
    } catch { /* Finalized in this process; preserve exact generation for an explicit retry. */ }
    if (committed) {
      try { this.host.reapTerminalScratch(runId); } catch (err) {
        console.warn(`[hsq] terminal scratch reap failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    // Transient identity/storage check error on a plain task: retry rather than leaving `.execution.json` stuck (E4 B2).
    if (!isWorker && !this.context.disposed() && this.finalizedWorkers.get(runId) === generation &&
      this.context.store.taskExecutions.workerIdentityState(runId) !== 'present') {
      this.host.retryExecutionCompletion?.(runId);
    }
  }

  /** Retries a finalized plain-task completion whose earlier checkpoint hit a transient error (E4 B2). */
  retryFinalizedCompletion(runId: string): void {
    if (this.context.disposed() || this.executions.has(runId)) return;
    const generation = this.finalizedWorkers.get(runId);
    if (!generation) return;
    this.persistWorkerCompletion(runId, generation);
  }

  /** Best effort: the session's scope holds it either way (ADR 0032); the record lets a restarted
   *  controller tell whether a crashed generation's session still runs. */
  recordWorkerProcess(runId: string, pid: number): void {
    const generation = this.executions.get(runId)?.generation;
    if (!generation) return;
    const isWorker = this.isWorkerRun(runId);
    const label = isWorker ? 'worker' : 'task';
    try {
      const appended = isWorker
        ? this.context.store.workerExecutions.appendWorkerProcess(runId, generation, pid, sessionGroupOf(pid))
        : this.context.store.taskExecutions.appendTaskProcess(runId, generation, pid, sessionGroupOf(pid));
      if (!appended) console.warn(`[hsq] ${label} ${runId} process record unavailable; its scope still holds the process`);
    } catch { console.warn(`[hsq] ${label} ${runId} process record write failed; its scope still holds the process`); }
  }

  async proveRunTermination(runId: string, timeoutMs: number, opts: { reapOrphans?: boolean }): Promise<boolean> {
    const execution = this.executions.get(runId);
    if (!execution) {
      const generation = this.finalizedWorkers.get(runId);
      if (!this.context.disposed() && generation) this.persistWorkerCompletion(runId, generation);
      else if (!generation && opts.reapOrphans) await this.orphans.reapOrphanedWorker(runId, timeoutMs);
      else if (!generation) this.host.settleOrphanedWorkerExecution(runId);
      return this.readExecution(runId)?.phase === 'complete';
    }
    if (this.context.disposed()) return false;
    await new Promise<void>(resolve => {
      const settle = () => { clearTimeout(timer); this.terminationWaiters.delete(settle); resolve(); };
      // A local awaited pause of this caller, not a liveness bound of the run.
      // oxlint-disable-next-line cez/liveness-timer-outside-owner -- A local awaited pause, not a run liveness bound.
      const timer = setTimeout(settle, Math.min(30_000, Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0)));
      this.terminationWaiters.add(settle);
      void execution.promise.then(settle);
    });
    return !this.executions.has(runId) && this.readExecution(runId)?.phase === 'complete';
  }

  has(id: string) { return this.executions.has(id); }
  admitted(id: string) { return this.executions.get(id)?.admitted; }
  generation(id: string) { return this.executions.get(id)?.generation; }
  markStopped(id: string) { this.memory.write(id, 'workerStopped', true); }
  isStopped(id: string) { return this.memory.read(id, 'workerStopped') === true; }
  trackTurn(id: string, task: Promise<void>) {
    const turns = this.executions.get(id)?.turns;
    turns?.add(task);
    void task.catch(() => undefined).finally(() => turns?.delete(task));
  }
  trackDelivery(id: string, task: Promise<void>) {
    const deliveries = this.executions.get(id)?.deliveries;
    deliveries?.add(task);
    void task.then(() => deliveries?.delete(task));
  }
  dispose() {
    this.finalizedWorkers.clear();
    for (const [runId, execution] of [...this.executions]) {
      if (!execution.admitted && !this.isWorkerRun(runId)) {
        this.executions.delete(runId);
        markDisposedGeneration(execution.generation);
        execution.resolve();
      }
    }
    for (const settle of this.terminationWaiters) settle();
  }
}

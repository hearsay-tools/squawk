import { join } from 'node:path';
import { z } from 'zod';
import type { AgentSession } from '../../core/agent-runner.ts';
import { sessionGroupOf } from '../../core/session-process.ts';
import type { RunModuleContext } from './types.ts';
import type { TaskOrphans } from './task-orphans.ts';
import type { RunMemory } from './run-memory.ts';
import { readPrivateRecord } from '../../runs/private-record-file.ts';
import { WorkerAdmissionRefusal, workerExecutionSchema } from '../../runs/worker-execution.ts';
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

/** Process-local record of non-worker generations left unfinalized when a manager disposed in
 *  this process, so a replacement manager (project reattach or restart recovery) can settle them
 *  as orphans. Entries are pruned only once their durable `.execution.json` is no longer `starting`
 *  for that generation, so unsettled generations are never evicted regardless of count. */
const DISPOSED_SWEEP_THRESHOLD = 256;
const disposedGenerations = new Map<string, { dataDir: string; runId: string }>();

function disposedGenerationStillStarting(entry: { dataDir: string; runId: string }, generation: string): boolean {
  const proof = readPrivateRecord(() => join(entry.dataDir, 'runs', `${entry.runId}.execution.json`), 16384, value => workerExecutionSchema.parse(value));
  return proof === 'unknown' || (typeof proof === 'object' && proof.generation === generation && proof.phase === 'starting');
}

export function markDisposedGeneration(generation: string, dataDir?: string, runId?: string): void {
  disposedGenerations.set(generation, { dataDir: dataDir ?? '', runId: runId ?? '' });
  if (disposedGenerations.size <= DISPOSED_SWEEP_THRESHOLD) return;
  for (const [gen, entry] of disposedGenerations) {
    if (gen === generation || !entry.dataDir || !entry.runId) continue;
    if (!disposedGenerationStillStarting(entry, gen)) disposedGenerations.delete(gen);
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
  readonly executions = new Map<string, { generation: string; isWorker: boolean; admitted: boolean; promise: Promise<void>; resolve: () => void; sessions: Set<Promise<void>>; turns: Set<Promise<void>>; deliveries: Set<Promise<void>> }>();
  /** Kept here: a generation whose completion write failed, kept for one explicit retry
   *  (`proveRunTermination`); the next generation's start or a successful write clears it. */
  private readonly finalizedWorkers = new Map<string, { generation: string; isWorker: boolean }>();
  /** Kept here: the callbacks of `proveRunTermination` calls in flight, not per-run memory. */
  private readonly terminationWaiters = new Set<() => void>();

  private isWorkerRun(runId: string): boolean {
    try { return this.context.store.getRun(runId)?.delegation?.role === 'worker'; } catch { return false; }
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
    this.executions.set(runId, { generation, isWorker, admitted, promise, resolve, sessions: new Set(), turns: new Set(), deliveries: new Set() });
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
    const { generation, isWorker } = execution;
    try {
      if (execution.sessions.size) await Promise.allSettled([...execution.sessions]);
      if (execution.turns.size) await Promise.allSettled([...execution.turns]);
      if (execution.deliveries.size) await Promise.allSettled([...execution.deliveries]);
      if (isWorker) await this.settleWorkspace(runId, generation);
      const scopes = isWorker ? this.context.store.workerExecutions.scopes : this.context.store.taskExecutions.scopes;
      try { if (scopes.hasKeeper(runId)) await scopes.releaseKeeperIfIdle(runId); } catch { /* best-effort keeper release */ }
    } finally {
      // Every wrapper settles after runner result, workflow and final filesystem work.
      // A disposed manager cannot attest to the recovered generation's state; for plain tasks, mark
      // the generation disposed so a replacement manager in this process can settle it cleanly (E4 D1).
      if (this.executions.get(runId) === execution) this.executions.delete(runId);
      if (!this.context.disposed()) {
        this.finalizedWorkers.set(runId, { generation, isWorker });
        this.persistWorkerCompletion(runId, generation, isWorker);
      } else if (!isWorker) {
        markDisposedGeneration(generation, this.context.dataDir, runId);
      }
      execution.resolve();
    }
    if (!this.context.disposed()) {
      try { this.host.queueWaitWake(runId); } catch { this.host.retryWaitAdmission(runId); }
      try { if (this.context.store.getRun(runId)?.stopping) this.context.store.updateRun(runId, { stopping: undefined }); } catch { /* store may be closed */ }
      this.host.releaseSlot();
      this.host.releaseRunMemory(runId);
    }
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

  private persistWorkerCompletion(runId: string, generation: string, isWorkerHint = false): void {
    let committed = false;
    let isWorker = isWorkerHint;
    try {
      const run = this.context.store.getRun(runId);
      if (run) isWorker = run.delegation?.role === 'worker';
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
    this.schedulePlainCompletionRetry(runId, generation, isWorker);
  }

  /** Transient identity/storage check error on a plain task: retry rather than leaving `.execution.json` stuck (E4 B2). */
  private schedulePlainCompletionRetry(runId: string, generation: string, isWorker: boolean): void {
    if (isWorker || this.context.disposed() || this.finalizedWorkers.get(runId)?.generation !== generation) return;
    try {
      if (this.context.store.taskExecutions.workerIdentityState(runId) !== 'present') {
        this.host.retryExecutionCompletion?.(runId);
      }
    } catch { /* store may be closed */ }
  }

  /** Retries a finalized plain-task completion whose earlier checkpoint hit a transient error (E4 B2). */
  retryFinalizedCompletion(runId: string): void {
    if (this.context.disposed() || this.executions.has(runId)) return;
    const finalized = this.finalizedWorkers.get(runId);
    if (!finalized) return;
    this.persistWorkerCompletion(runId, finalized.generation, finalized.isWorker);
  }

  /** Secondary session-PID recording after `spawnScope.started` has already enforced spawn-time
   *  recording (fail-closed on non-contained hosts, warning on contained hosts; ADR 0032).
   *  Deduplicates against the spawn-time record and warns if a late write fails. */
  recordWorkerProcess(runId: string, pid: number): void {
    const execution = this.executions.get(runId);
    if (!execution) return;
    const { generation, isWorker } = execution;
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
      const finalized = this.finalizedWorkers.get(runId);
      if (!this.context.disposed() && finalized) this.persistWorkerCompletion(runId, finalized.generation, finalized.isWorker);
      else if (!finalized && opts.reapOrphans) await this.orphans.reapOrphanedWorker(runId, timeoutMs);
      else if (!finalized) this.host.settleOrphanedWorkerExecution(runId);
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
    for (const [runId, finalized] of this.finalizedWorkers) {
      if (!finalized.isWorker) markDisposedGeneration(finalized.generation, this.context.dataDir, runId);
    }
    this.finalizedWorkers.clear();
    for (const [runId, execution] of [...this.executions]) {
      if (!execution.admitted && !execution.isWorker) {
        this.executions.delete(runId);
        markDisposedGeneration(execution.generation, this.context.dataDir, runId);
        execution.resolve();
      }
    }
    for (const settle of this.terminationWaiters) settle();
  }
}

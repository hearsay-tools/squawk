import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import type { WorkerStopResult, WorkerWait } from '@open-mercato/cezar-contract/delegation';
import { workerWaitEntryToLegacy, type DeadlinedRequestWaitEntry, type DeadlinedTaskWaitEntry, type Wait } from '@open-mercato/cezar-contract/waits';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { RunPatchInput } from '../../runs/ports.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunExitId } from '../../runs/run-exits.ts';
import { clearIdleTimer } from './input-timers.ts';
import { WAITS_DISCARDED_NOTE, REFUSAL_DISCARDED_NOTE } from './constants.ts';
import type { RunModuleContext } from './types.ts';
import type { RunLine } from './run-line.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { TurnNudges } from './turn-nudges.ts';
import { familyWorkers, isLiveWorker, supervisedWorkers } from '../../runs/supervised.ts';
import { isFamilyRecord } from '../../runs/task-rights.ts';
import { clearBlockingCardsOnStop } from './card-barrier.ts';

interface RunCancelHost {
  waitEngine: WaitEngine;
  active: Map<string, ActiveRun>;
  cancel(id: string): boolean;
  isActive(id: string): boolean;
  cancelAutoResume(id: string): boolean;
  rootFinishRequested(id: string): boolean;
  historyDeletionPending(id: string): boolean;
  move(id: string, exit: RunExitId, patch?: Omit<RunPatchInput, 'status'>): RunRecord | undefined;
}

/** The cancellation event of a run Stop takes out of the line. */
const CANCELLED_WHILE_QUEUED = 'cancelled while queued';

export class RunCancel {
  constructor(private readonly context: RunModuleContext, private readonly line: RunLine,
    private readonly workerExecutions: TaskExecutions, private readonly waitEngine: WaitEngine,
    private readonly turnNudges: TurnNudges, private readonly host: RunCancelHost) {}

  cancel(runId: string): boolean {
    // Another process's run (#779, plan step 3): only its owner can stop it.
    if (this.context.store.claims.writeRefusal(runId)) return false;
    this.cancelWorkerExecution(runId);
    const hadWaits = !!this.context.store.getRun(runId)?.waits?.length;
    try {
      clearBlockingCardsOnStop(this.context.store, runId);
    } catch (error) {
      // Never skip mandatory Stop cancellation when card cleanup fails; leave cleanup retryable.
      console.warn('[hsq] clear blocking cards on stop failed', error);
    }
    this.waitEngine.cancelAll(runId);
    const retiredRefusal = this.turnNudges.retireCompletionRefusal(runId);
    const cancelledFinish = !!this.context.store.move(runId, 'cancel-root');
    // Still waiting in the queue: just drop it there.
    const queuedAt = this.line.indexOf(runId);
    if (queuedAt >= 0) {
      this.cancelQueuedRun(runId, queuedAt);
      return true;
    }
    const state = this.host.active.get(runId);
    if (!state) return this.cancelRunWithoutSession(runId, hadWaits, retiredRefusal, cancelledFinish);
    this.cancelActiveRun(runId, state);
    return true;
  }

  private cancelActiveRun(runId: string, state: ActiveRun): void {
    state.liveSession.cancel();
    this.context.store.updateRun(runId, { stopping: true });
    this.context.store.persistence.flush();
    state.liveSession.revokeCiTools?.(); state.liveSession.clearCiRevoker();
    state.liveSession.revokeLaunch?.(); state.liveSession.clearLaunchRevoker();
    clearIdleTimer(state);
    state.liveSession.interrupt();
  }

  private cancelWorkerExecution(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (run?.delegation?.role === 'worker') {
      const proof = this.context.store.workerExecutions.readWorkerExecution(runId);
      const queued = this.line.indexOf(runId) >= 0;
      // A settled worker keeps its status and the result its parent collects (hearsay-tools/squawk#1907).
      // A session still closing takes the late Stop a root's does.
      if (queued || !['review', 'done', 'failed', 'cancelled'].includes(run.status)) {
        // The first cancel write names the cancellation's one event, a queued worker's too (B12).
        this.context.store.move(runId, 'stop-worker', {}, queued ? { event: CANCELLED_WHILE_QUEUED } : {});
        this.workerExecutions.markStopped(runId);
      }
      if (!this.workerExecutions.has(runId) && !this.host.active.has(runId) && !this.line.hasStarting(runId) && proof?.phase === 'queued') {
        this.context.store.workerExecutions.commitWorkerExecutionComplete(runId, proof.generation);
      }
    }
  }

  private cancelQueuedRun(runId: string, queuedAt: number): void {
    this.line.takeAt(queuedAt);
    this.line.takePending(runId);
    // The exit writes the cancellation's one lifecycle event; a queued run's says so (B12).
    this.context.store.move(runId, 'cancel', {}, { event: CANCELLED_WHILE_QUEUED });
    this.context.store.persistence.flush();
    if (this.workerExecutions.admitted(runId) === false) void this.workerExecutions.finishWorkerExecution(runId);
  }

  private cancelRunWithoutSession(runId: string, hadWaits: boolean, retiredRefusal: boolean, cancelledFinish: boolean): boolean {
    if (this.line.hasStarting(runId)) {
      this.context.store.updateRun(runId, { stopping: true });
      this.context.store.persistence.flush();
      return true;
    }
    if (cancelledFinish) return true;
    const run = this.context.store.getRun(runId);
    if (run && (run.status === 'failed' || isUsageLimitHold(run)) && this.stopFailedRun(run, hadWaits, retiredRefusal)) return true;
    if (run && (run.delegation || hadWaits) && ['queued', 'running', 'waiting'].includes(run.status)) {
      this.host.move(runId, 'cancel');
      return true;
    }
    return false;
  }

  /**
   * Stop on a failed run that held wait results discards them, and the automatic resume that
   * would start a session on it later; the run stays failed. A usage-limit hold is that failed run
   * waiting for its resume (hearsay-tools/cezarion#1236), and settles failed the same way. A failed
   * or held root keeps its live workers (hearsay-tools/squawk#3337) until a human stops it, which
   * cancels the whole family. A stopped worker cancels the live workers it started. False when
   * there is nothing to stop.
   */
  private stopFailedRun(run: RunRecord, hadWaits: boolean, retiredRefusal: boolean): boolean {
    const liveWorkers = (isFamilyRecord(run) ? familyWorkers(this.context.store.queries, run) : supervisedWorkers(this.context.store.queries, run)).filter(isLiveWorker);
    if (!hadWaits && !retiredRefusal && !liveWorkers.length) return false;
    if (hadWaits || retiredRefusal) this.context.store.eventLog.appendEvent(run.id, { type: 'note', message: hadWaits ? WAITS_DISCARDED_NOTE : REFUSAL_DISCARDED_NOTE });
    this.host.cancelAutoResume(run.id);
    for (const child of liveWorkers) this.cancel(child.id);
    this.context.store.persistence.flush();
    return true;
  }

  requestWorkerStop(runId: string): WorkerStopResult {
    if (this.context.store.getRun(runId)?.delegation?.role !== 'worker') throw new Error('Worker not found');
    if (!this.workerExecutions.has(runId) && !this.host.isActive(runId) && ['done', 'failed', 'cancelled', 'review'].includes(this.context.store.getRun(runId)!.status) && this.context.store.workerExecutions.readWorkerExecution(runId)?.phase === 'complete') return { workerId: runId, state: 'terminated' };
    this.host.cancel(runId);
    return { workerId: runId, state: !this.workerExecutions.has(runId) && this.context.store.workerExecutions.readWorkerExecution(runId)?.phase === 'complete' ? 'terminated' : 'stopping' };
  }

  cancelWorkerWait(parentId: string, waitId: string): WorkerWait {
    const run = this.context.store.getRun(parentId);
    if (!run?.delegation || run.delegation.role === 'invalid') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const findDeadlined = (waits: readonly Wait[]): DeadlinedTaskWaitEntry | DeadlinedRequestWaitEntry | undefined => {
      const task = WAIT_KINDS.task?.select(waits)
        .filter((wait): wait is DeadlinedTaskWaitEntry => wait.id === waitId && wait.relation === 'supervised' && WAIT_KINDS.task.hasDeadline(wait))
        .at(-1);
      if (task) return task;
      return WAIT_KINDS.request?.select(waits)
        .filter((wait): wait is DeadlinedRequestWaitEntry => wait.id === waitId && WAIT_KINDS.request.hasDeadline(wait))
        .at(-1);
    };
    const entry = findDeadlined(run.waits ?? []);
    if (!entry) {
      const settled = findDeadlined(run.lastWaits ?? []);
      if (settled) return workerWaitEntryToLegacy(settled);
      throw new DelegationPolicyError('incompatible_state', 'Worker wait is no longer current');
    }
    if (entry.phase !== 'open') return workerWaitEntryToLegacy(entry);
    if (this.context.disposed() || !['queued', 'running', 'waiting'].includes(run.status) || this.host.rootFinishRequested(parentId) || this.host.historyDeletionPending(parentId)) {
      throw new DelegationPolicyError('incompatible_state', 'Parent cannot cancel a worker wait');
    }
    const settled = this.host.waitEngine.cancel(parentId, [waitId]);
    const cancelled = findDeadlined(settled);
    if (!cancelled) throw new DelegationPolicyError('incompatible_state', 'Worker wait is no longer current');
    return workerWaitEntryToLegacy(cancelled);
  }
}

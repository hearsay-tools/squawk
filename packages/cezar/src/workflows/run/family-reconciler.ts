import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import { holdsOwedResults } from '../waits.ts';
import { runsAwaitingPeer, runsAwaitingTaskAttention } from '../wait-scope.ts';
import type { RunModuleContext } from './types.ts';
import type { ActiveRun } from '../active-run.ts';
import type { CommitSource } from '../../runs/run-persistence.ts';
import type { RunLifecycleEvents } from '../../runs/lifecycle.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { RequestWaitEntry, TaskWaitEntry, TaskWaitOutcome } from '@open-mercato/cezar-contract/waits';
import type { RequestOutcome, WorkerOutcome } from '@open-mercato/cezar-contract';
import { historyDeletionPending, executionBlockedByRootFinish, familyOf } from './run-guards.ts';
import { repairFailedRootFinish } from '../completion-policy.ts';
import { reconcileConversationState, projectConversationEvents, rootsAwaitingPeer, settledRunFamilies } from '../../delegation/conversations.ts';
import { workerOutcomeKey } from '../../runs/transcript-facts.ts';
import { LivenessTimers } from './liveness-timers.ts';
import { familyWorkers, isLiveWorker, supervisedWorkers } from '../../runs/supervised.ts';
import { isFamilyRecord } from '../../runs/task-rights.ts';
import { isTaskExecutionEnded } from './task-execution-ended.ts';
import { allSupervisedTargetsDestroyed, reconcileTaskWait } from './task-wait-reconcile.ts';

interface FamilyReconcilerHost {
  reapTerminalScratch(id: string): void;
  waitEngine: WaitEngine;
  active(id: string): ActiveRun | undefined;
  isActive(id: string): boolean;
  recoveringRun(run: RunRecord | string | undefined): boolean;
  cancel(id: string): void;
  retireSettledQuestions(id: string): void;
  closeRoutedQuestions(id: string): void;
  reconcileWorkerWaits(id?: string): void;
}

const WORKER_EVENT_STATUSES = new Set<WorkerOutcome['status']>(['review', 'done', 'failed', 'cancelled']);

function toWorkerEventOutcome(outcome: TaskWaitOutcome): WorkerOutcome | undefined {
  if (outcome.reason !== 'settled' || !outcome.status || !WORKER_EVENT_STATUSES.has(outcome.status as WorkerOutcome['status'])) {
    return undefined;
  }
  return {
    workerId: outcome.taskId,
    revision: outcome.revision,
    status: outcome.status as WorkerOutcome['status'],
    observedAt: outcome.observedAt,
    ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
  };
}

export class FamilyReconciler {
  readonly onDelegationRun = (run: RunRecord, source?: CommitSource): void => {
    // Delegation metadata checkpoints do not change task status.
    // A republish changed nothing durable: there is nothing to reap, cancel or reconcile.
    if (source === 'live-release') return;
    // Restart recovery fails an interrupted turn just before it continues the task, so a reap
    // waits until recovery ends and then reads the run again (hearsay-tools/squawk#3909).
    if (!this.context.disposed() && source === undefined) {
      if (this.host.recoveringRun(run)) this.deferredReaps.add(run.id);
      else this.host.reapTerminalScratch(run.id);
    }
    if (!this.context.disposed() && !['queued', 'running', 'waiting'].includes(run.status) && !holdsOwedResults(run)) this.host.waitEngine.cancelAll(run.id);
    if (run.delegation && !['queued', 'running', 'waiting'].includes(run.status)) this.host.active(run.id)?.liveSession.revokeDelegation?.();
    if (this.context.disposed() || this.host.recoveringRun(run)) return;
    // A destroy retry changes nothing the family reconcile reads (#880).
    if (source === 'delegation-destroy-progress') return;
    if (run.delegation && run.delegation.role !== 'invalid' && !['queued', 'running', 'waiting'].includes(run.status)) {
      for (const id of settledRunFamilies(this.context.store, run)) this.host.reconcileWorkerWaits(id);
    }
    this.host.waitEngine.resolvePeerWaits(runsAwaitingPeer(run, () => this.context.store.queries.listRuns())); // never in recovery: an interrupted peer fails, then continues
  };

  readonly onExecutionEnded = ({ runId, run }: RunLifecycleEvents['run.execution-ended']): void => {
    if (this.context.disposed()) return;
    const current = this.context.store.getRun(runId) ?? run;
    if (!current) return;
    if (this.host.recoveringRun(current)) {
      this.deferredReaps.add(runId);
      return;
    }
    try {
      this.host.reapTerminalScratch(runId);
    } catch (err) {
      console.warn(`[hsq] terminal scratch reap failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (current.delegation && current.delegation.role !== 'invalid') {
      const reconciled = new Set<string>();
      for (const id of settledRunFamilies(this.context.store, current)) {
        reconciled.add(id);
        this.host.reconcileWorkerWaits(id);
      }
      // Then every other family still in memory (hearsay-tools/cezarion#779), skipping families
      // already reconciled above so a failed checkpoint retries via its timer instead of firing twice.
      for (const rootId of this.liveFamilyRootIds()) {
        if (!reconciled.has(rootId)) this.host.reconcileWorkerWaits(rootId);
      }
    }
    this.host.waitEngine.resolvePeerWaits(runsAwaitingPeer(current, () => this.context.store.queries.listRuns()));
  };

  readonly onRunDeleted = (runId: string): void => {
    if (this.context.disposed()) return;
    this.host.waitEngine.resolvePeerWaits(runsAwaitingPeer(runId, () => this.context.store.queries.listRuns()));
    // A peer's open requests to the deleted run settle `deleted` (spec 2026-10-27 § 5): each ledger
    // that holds one is reconciled, live or settled.
    try { for (const id of rootsAwaitingPeer(this.context.store, runId)) this.host.reconcileWorkerWaits(id); } catch { /* the next reconcile settles them */ }
  };

  readonly onAttentionChanged = ({ run }: RunLifecycleEvents['run.attention-changed']): void => {
    if (this.context.disposed() || this.host.recoveringRun(run)) return;
    const { supervised, peerIds } = runsAwaitingTaskAttention(run.id, () => this.context.store.queries.listRuns());
    for (const familyId of new Set(supervised.map((waiter) => familyOf(waiter)))) {
      this.host.reconcileWorkerWaits(familyId);
    }
    if (peerIds.length) this.host.waitEngine.resolvePeerWaits(peerIds);
  };

  /** Runs whose scratch reap waits for the recovery that holds them. */
  private readonly deferredReaps = new Set<string>();
  /** After recovery: reap the scratch of each held run that recovery left terminal. */
  reapDeferredScratch(): void {
    for (const id of [...this.deferredReaps]) {
      if (this.host.recoveringRun(id)) continue;
      this.deferredReaps.delete(id);
      if (!this.context.disposed()) this.host.reapTerminalScratch(id);
    }
  }

  private reconcilingWorkers = false;
  private reconcilingFamily: string | undefined;
  /** Family roots queued behind the reconcile pass in flight. Kept here: the pass drains it, and
   *  it names families, not one run's memory. */
  private readonly pendingReconciliations = new Set<string | undefined>();
  recoveryFactsPending = false;
  constructor(private readonly context: RunModuleContext, private readonly host: FamilyReconcilerHost,
    private readonly timers = new LivenessTimers()) {}
  setRecoveryFactsPending(value: boolean): void { this.recoveryFactsPending = value; }
  dispose(): void {
    this.timers.clearKind('request-deadline');
  }

  /** A turn of this run is executing now: a recovered run's is not, whatever it last recorded. */
  private isExecutingWorkerWaitTurn(runId: string): boolean {
    const state = this.host.active(runId);
    return !!state?.liveSession.session?.open && !state.liveSession.cancelled && !this.host.recoveringRun(runId) && state.boundary.atTurnBoundary !== state.liveSession.session;
  }

  /** Each root's earliest request deadline is one `request-deadline` bound, never a polling loop. */
  private reconcileConversations(family: readonly RunRecord[]): void {
    const now = new Date().toISOString();
    for (const root of family) {
      if (root.delegation?.role !== 'root' || !root.delegation.conversation) continue;
      const next = reconcileConversationState(root, (id) => this.context.store.getRun(id), now, run =>
        isTaskExecutionEnded(run, this.context.store, id => this.host.isActive(id)), id => this.context.store.isUnreadable(id));
      if (next && next !== root.delegation.conversation) this.context.store.commitConversation(root.id, next);
      projectConversationEvents(this.context.store, this.context.store.getRun(root.id)!);
      this.host.retireSettledQuestions(root.id);
      this.timers.clear('request-deadline', root.id);
      // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
      const deadlines = next?.messages.filter(message => message.kind === 'request' && message.deadline &&
        !next.outcomes.some(outcome => outcome.requestId === message.id)).map(message => Date.parse(message.deadline!)) ?? [];
      if (deadlines.length) {
        const arm = (delay: number) => {
          this.timers.arm({ kind: 'request-deadline', runId: root.id, delayMs: delay }, () => {
            // This root's own family by name: it may have no live member left by its deadline
            // (#779), which the pass over live families would skip.
            try { this.host.reconcileWorkerWaits(root.id); this.host.reconcileWorkerWaits(); }
            catch {
              // A failed disk checkpoint retains the obligation; a bounded retry follows the
              // same failure policy as worker wait deadlines, never drops an unhandled error.
              if (!this.context.disposed()) arm(1_000);
            }
          });
        };
        arm(Math.max(0, Math.min(...deadlines) - Date.now()));
      }
    }
  }

  /** One delegation family: its root, then every worker whose receipt the root holds (the store's
   *  `parent_run_id` query). A worker a worker started is filed under the root too, so this never recurses. */
  familyMembers(rootId: string): RunRecord[] {
    const root = this.context.store.getRun(rootId);
    return [...(root ? [root] : []), ...this.context.store.queries.listWorkersOf(rootId)];
  }

  /** Family roots with at least one member held in memory (hearsay-tools/cezarion#779). */
  private liveFamilyRootIds(): Set<string> {
    const roots = new Set<string>();
    for (const run of this.context.store.queries.listRuns()) {
      if (run.delegation?.role === 'root') roots.add(run.id);
      else if (run.delegation?.role === 'worker') roots.add(run.delegation.parentRunId);
    }
    return roots;
  }

  /** Every member of every family with a live member, each once: the families the store holds
   *  in memory (#779), which is where every delegation sweep that is not about one family looks. */
  liveFamilyMembers(): RunRecord[] {
    return [...this.liveFamilyRootIds()].flatMap(rootId => this.familyMembers(rootId));
  }

  /**
   * Recovery's full pass (#661): every family whose root carries a conversation — settled ones
   * too, so a projection or outcome a crash interrupted is repaired — then every live family.
   * Only roots with a conversation are read; a settled family without one has nothing to settle:
   * the other repair the sweep makes on a finished member (a cancelled root's Finish
   * intent) is a clause of `isLiveRecord`, so open already holds that family.
   * Everything else asks `reconcileWorkerWaits()`, which covers the live families (#779).
   */
  async reconcileRecoveryWorkerFamilies(): Promise<void> {
    for (const rootId of this.context.store.queries.listConversationRootIds()) {
      if (this.context.store.claims.writeRefusal(rootId)) continue;
      this.recoveryFactsPending = true;
      await this.context.store.transcriptFacts.prepareRecoveryFacts(rootId);
      if (this.context.disposed()) return;
      this.recoveryFactsPending = false;
      this.host.reconcileWorkerWaits(rootId);
    }
  }

  /** Authority and wait live on disk; these collections are admission/timer caches only. One
   *  family by its root's id, or (no id) every family with a live member. */
  reconcileWorkerWaits(familyRootId?: string): void {
    if (this.context.disposed()) return;
    if (this.reconcilingWorkers) {
      // The current pass already observes its own writes. A different family
      // (or an explicit global pass) must not disappear behind the recursion guard.
      if (this.reconcilingFamily !== undefined && this.reconcilingFamily !== familyRootId) {
        this.pendingReconciliations.add(familyRootId);
      }
      return;
    }
    this.pendingReconciliations.add(familyRootId);
    for (const pending of this.pendingReconciliations) {
      this.pendingReconciliations.delete(pending);
      if (this.context.disposed()) break;
      this.reconcileWorkerFamily(pending);
    }
  }

  /** One pass reads each cold run once (hearsay-tools/cezarion#2378): a family's conversation
   *  names its sender and recipient on every message. */
  private reconcileWorkerFamily(familyRootId?: string): void {
    // As the global pass: a family this store may not write (foreign, fallback) is not repaired here.
    if (familyRootId !== undefined && this.context.store.claims.writeRefusal(familyRootId)) return;
    this.context.store.queries.withReadCache(() => this.reconcileFamilyPass(familyRootId));
  }

  private reconcileFamilyPass(familyRootId?: string): void {
    this.reconcilingWorkers = true;
    this.reconcilingFamily = familyRootId;
    try {
      // One family by name, or every family with a live member (#779): a family nobody in it is
      // live has nothing left to settle, and its members are no longer in memory.
      const family = (familyRootId === undefined ? this.liveFamilyMembers() : this.familyMembers(familyRootId))
        .filter(run => !this.recoveryFactsPending || !this.host.recoveringRun(run));
      this.reconcileConversations(family);
      for (const parent of family) {
        if (!parent.delegation || parent.delegation.role === 'invalid' || historyDeletionPending(this.context.store, parent.id)) continue;
        repairFailedRootFinish(this.context.store, parent);
        if (parent.status === 'cancelled' && parent.delegation.role === 'root' && parent.delegation.finishRequestedAt) {
          this.context.store.move(parent.id, 'cancel-root');
        }
        if (this.endStoppedParent(parent)) continue;
        if (executionBlockedByRootFinish(this.context.store, parent)) continue;
        this.reconcileWorkerEntries(parent);
      }
    } finally { this.reconcilingWorkers = false; this.reconcilingFamily = undefined; }
  }

  /**
   * A parent that can no longer answer ends what its workers wait on it for
   * (hearsay-tools/cezarion#2410). A parent being stopped closes their questions now, however long its
   * stop takes. A settled one also cancels its supervised task and request waits, which lets a stored
   * wait upgraded onto a finished root go (hearsay-tools/cezarion#1301), and its live workers. A failed
   * root keeps the family's live workers (hearsay-tools/squawk#3337): they run to their own end, and
   * the root collects them after a Continue. A settled worker, failed or not, cancels the live workers
   * it started: they work in its directory. A recovering parent is left to recovery. True when the
   * parent is settled, so the pass skips the rest.
   */
  private endStoppedParent(parent: RunRecord): boolean {
    const recovering = this.host.recoveringRun(parent);
    if (parent.stopping && parent.delegation?.role === 'root' && !recovering) this.host.closeRoutedQuestions(parent.id);
    if (['queued', 'running', 'waiting'].includes(parent.status)) return false;
    if (recovering) return true;
    const waits = parent.waits ?? [];
    const stale = [
      ...(WAIT_KINDS.task?.select(waits) ?? []).filter((wait) => wait.relation === 'supervised'),
      ...(WAIT_KINDS.request?.select(waits) ?? []),
    ].filter((wait) => wait.phase === 'open' || wait.phase === 'resolved').map((wait) => wait.id);
    if (stale.length) this.host.waitEngine.cancel(parent.id, stale);
    this.host.closeRoutedQuestions(parent.id);
    for (const child of this.endedWith(parent)) this.host.cancel(child.id);
    return true;
  }

  /** The live workers a settled parent ends: the whole family of a root that did not fail, and
   *  the workers a settled worker started. */
  private endedWith(parent: RunRecord): RunRecord[] {
    const workers = isFamilyRecord(parent)
      ? (parent.status === 'failed' ? [] : familyWorkers(this.context.store.queries, parent))
      : supervisedWorkers(this.context.store.queries, parent);
    return workers.filter(isLiveWorker);
  }

  /** The outcomes of the requests a wait names, from the family conversation: they settle request waits. */
  private requestOutcomesOf(run: RunRecord, entry: RequestWaitEntry): RequestOutcome[] {
    const rootId = run.delegation?.role === 'root' ? run.id : run.delegation?.role === 'worker' ? run.delegation.parentRunId : undefined;
    return rootId === undefined ? [] : entry.requestIds.flatMap((id) => this.context.store.conversations.findOutcome(rootId, id) ?? []);
  }

  /**
   * Reconcile a run's supervised `task` waits (via core `reconcileTaskWait`) and `request` waits
   * (via `WAIT_KINDS.request.reconcileEntry`).
   */
  private reconcileWorkerEntries(parent: RunRecord): void {
    const now = new Date().toISOString();
    this.reconcileSupervisedTaskWaits(parent, now);
    this.reconcileRequestWaits(parent, now);
  }

  private reconcileSupervisedTaskWaits(parent: RunRecord, now: string): void {
    const entries = (WAIT_KINDS.task?.select(parent.waits ?? []) ?? []).filter((wait) => wait.relation === 'supervised');
    if (!entries.length) return;
    const isExecuting = (id: string) => this.isExecutingWorkerWaitTurn(id);
    const retired = entries
      .filter((entry) => entry.phase === 'resolved' && allSupervisedTargetsDestroyed(parent, entry, this.context.store, isExecuting))
      .map((entry) => entry.id);
    if (retired.length) this.host.waitEngine.cancel(parent.id, retired);
    for (const entry of entries.filter((wait) => wait.phase === 'open')) {
      const { entry: next, reason } = reconcileTaskWait(parent, entry, {
        store: this.context.store,
        isActive: (id) => this.host.isActive(id),
        now,
      });
      if (reason && allSupervisedTargetsDestroyed(parent, next, this.context.store, isExecuting)) {
        this.host.waitEngine.cancel(parent.id, [entry.id]);
      } else if (!this.applyWaitReconcile(parent.id, entry, next, reason)) {
        continue;
      }
      this.recordWorkerOutcomeEvents(parent.id, entry.id, next.outcomes);
    }
  }

  private applyWaitReconcile<T extends TaskWaitEntry | RequestWaitEntry>(
    parentId: string,
    entry: T,
    next: T,
    reason: 'outcome' | 'timeout' | undefined,
  ): boolean {
    if (reason) return this.host.waitEngine.resolveWorkerWait(parentId, entry, { ...next, result: { reason } });
    this.host.waitEngine.refresh(parentId, entry, next);
    return true;
  }

  private recordWorkerOutcomeEvents(parentId: string, waitId: string, outcomes: readonly TaskWaitOutcome[]): void {
    const recorded = this.context.store.transcriptFacts.transcriptFacts(parentId).workerOutcomeKeys;
    for (const raw of outcomes) {
      const outcome = toWorkerEventOutcome(raw);
      if (!outcome) continue;
      if (!recorded.includes(workerOutcomeKey(waitId, outcome.workerId, outcome.revision ?? 0))) {
        this.context.store.eventLog.appendEvent(parentId, { type: 'worker-outcome', waitId, outcome });
      }
    }
  }

  private reconcileRequestWaits(parent: RunRecord, now: string): void {
    const requestRow = WAIT_KINDS.request;
    if (!requestRow) return;
    const entries = requestRow.selectOpen(parent.waits ?? []);
    for (const entry of entries) {
      const { entry: next, reason } = requestRow.reconcileEntry(entry, this.requestOutcomesOf(parent, entry), now);
      this.applyWaitReconcile(parent.id, entry, next, reason);
    }
  }

}

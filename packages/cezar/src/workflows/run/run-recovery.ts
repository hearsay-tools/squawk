import { MaintenanceStateUnavailable, recoveryOrder, retryMaintenance } from '../../core/maintenance-admission.ts';
import { convertSavedAsks, demoteRecoveredNativeCards } from './saved-ask-conversion.ts';
import { restoreUnsavedAskCards } from './unsaved-ask-cards.ts';
import { isPrWait } from '../../runs/wait-helpers.ts';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import { atContinue } from './launch-read-resolver.ts';
import { hasBlockingOpenCard } from '@open-mercato/cezar-contract/cards';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { hasRegisteredRunProcess } from '../../core/process-usage.ts';
import { hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import { holdsOwedResults, isSquawkHumanWait, openWaits } from '../waits.ts';
import type { TaskScratchCleanup } from '../../runs/scratch-cleanup.ts';
import type { HumanWaits } from './human-waits.ts';
import type { InboxClaims } from './inbox-claims.ts';
import type { TaskOrphans } from './task-orphans.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { retireStaleAnswerContinuation, retireStaleQueuedAnswers } from './pending-question-answer.ts';
import { ciWorkflowResumeStepIndex } from './workflow-position.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { RunLookup } from '../../runs/ports.ts';
import { familyRecordIdOf, isFamilyRecord, supervisedByFamilyRecord, supervisorIdOf } from '../../runs/task-rights.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import { archivedMessageResults, canReconcileMessage, holdFailedMessageResults, recoverWorkerMessageAnswers, repairMessageAnswers } from './question-card-bridge.ts';
import { claimRunFamily, executionBlockedByRootFinish, familyOf, rootFinishRequested, workerExecutionStopped } from './run-guards.ts';
import type { FamilyReconciler } from './family-reconciler.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import { isSupervisorQuestionNotice, questionNoticeId, type WorkerQuestions } from './worker-questions.ts';
import type { AutoResumeScheduler } from './auto-resume.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { RunControl } from './run-control.ts';
import type { InputDelivery } from './input-delivery.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { RunFinish } from './run-finish.ts';
import type { CardController } from './card-controller.ts';
import type { RunLine } from './run-line.ts';
import { isTerminalStatus } from './task-execution-ended.ts';
import { recoverInterruptedReclaims } from '../../workspaces/task-removal.ts';

/** Layer-1 recovery scope gate shared by scheduler, input delivery, wake admission and recovery. */
export class RecoveryGate {
  /** What the recovery in progress covers: every run at boot (`family` undefined), or the one
   *  family an adoption hands it (#779, plan step 3). Undefined: no recovery in progress. */
  private recoveryScope: { family?: string } | undefined;
  /** Settles when the recovery in progress (if any) has finished. */
  private recoveryInFlight: Promise<void> | undefined;

  constructor(private readonly store: RunLookup) {}

  /** Whether any recovery is in progress: one at a time (`recover`), and `pump` waits for it. */
  get recovering(): boolean {
    return this.recoveryScope !== undefined;
  }

  /** Wait for the active recovery pass, if any, to settle. */
  async waitIdle(): Promise<void> {
    while (this.recovering && this.recoveryInFlight) await this.recoveryInFlight;
  }

  /**
   * Whether a recovery in progress holds this run, so its wakes, input flushes and delegation
   * reconciles wait for that recovery's own passes: every run during boot recovery, and only the
   * adopted family's during a recovery scoped to one. The rest of a running project stays live: a
   * wake held back for an unrelated family would be lost, since the scoped passes never revisit it.
   */
  recoveringRun(run: RunRecord | string | undefined): boolean {
    const scope = this.recoveryScope;
    if (!scope) return false;
    if (scope.family === undefined) return true;
    const record = typeof run === 'string' ? this.store.getRun(run) : run;
    return record !== undefined && familyOf(record) === scope.family;
  }

  async withScope<T>(familyRootId: string | undefined, work: () => Promise<T>): Promise<T> {
    this.recoveryScope = { ...(familyRootId === undefined ? {} : { family: familyRootId }) };
    let settled!: () => void;
    this.recoveryInFlight = new Promise<void>((resolve) => { settled = resolve; });
    try {
      return await work();
    } finally {
      this.recoveryScope = undefined;
      this.recoveryInFlight = undefined;
      settled();
    }
  }
}

export type RunRecoveryFacade = Pick<
  FacadeHost,
  | 'isActive'
  | 'cancel'
  | 'continueRun'
  | 'deliverConversationInput'
  | 'settleOrphanedWorkerExecution'
  | 'reconcileWorkerWaits'
  | 'finishNonWorkerExecution'
  | 'recover'
>;

export interface RunRecoveryPeers {
  readonly recoveryGate: RecoveryGate;
  readonly familyReconciler: Pick<FamilyReconciler, 'setRecoveryFactsPending' | 'reconcileRecoveryWorkerFamilies' | 'reapDeferredScratch' | 'liveFamilyMembers' | 'familyMembers'>;
  readonly workerQuestions: Pick<WorkerQuestions, 'recoverWorkerMessages' | 'closeRoutedQuestions' | 'supersedeWorkerFallback' | 'retireUnreadParentQuestion'>;
  readonly questionSettlement: Pick<QuestionSettlement, 'closed'>;
  readonly autoResumeScheduler: Pick<AutoResumeScheduler, 'reconcileAutoResumes'>;
  readonly waitEngine: WaitEngine;
  readonly workerScratchCleanup: Pick<TaskScratchCleanup, 'recover' | 'schedule'>;
  readonly humanWaits: Pick<HumanWaits, 'withdrawSquawkHumanWaits' | 'settleClosedQuestionWaits' | 'unsurfacedHumanWait' | 'surfaceHumanWait'>;
  readonly inboxClaims: Pick<InboxClaims, 'armInboxClaimExpiry'>;
  readonly orphans: Pick<TaskOrphans, 'armOrphanReprobe'>;
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped'>;
  readonly runControl: Pick<RunControl, 'reviveQueuedRun' | 'requeueInterruptedRun' | 'checkpointRestartContext'>;
  readonly inputDelivery: Pick<InputDelivery, 'answerRoutedQuestion'>;
  readonly wakeAdmission: Pick<WakeAdmission, 'queueWaitWake' | 'owesWake' | 'owedWakeInputIds'>;
  readonly runFinish: Pick<RunFinish, 'settleRequestedRootFinish' | 'settleSuccess'>;
  readonly cardController?: Pick<CardController, 'reconcileAll'> | undefined;
  readonly line: Pick<RunLine, 'pump' | 'reorderRecoveredQueue'>;
}

/** Delivery alone is not acknowledgement. The opening turn consumes the input
 * and clears its checkpoint together. A wake pointer never owns an agent ID. */
function workerOpeningOwner(run: RunRecord, opening: NonNullable<RunRecord['continuationMessage']>) {
  if (opening.agentInputId) {
    const input = run.agentInputs?.find(entry => entry.id === opening.agentInputId);
    if (!input || opening.waitWake || (input.conversation && input.conversation.recipientRunId !== run.id)) return 'invalid';
    return input.consumedAt ? 'consumed' : 'interrupted';
  }
  if (opening.waitWake && opening.origin !== 'human') return 'scheduler';
  return 'interrupted';
}

export class RunRecovery {
  /** Adoptions of dead processes' runs, one at a time (`adoptOrphanedRun`). */
  private adoptionTail: Promise<unknown> = Promise.resolve();
  private readonly deferredRecovery: (string | undefined)[] = [];
  private deferredRecoveryIdle: Promise<void> | undefined;
  private resolveDeferredRecoveryIdle: (() => void) | undefined;
  private recoveryRetry: (() => void) | undefined;
  private recoveryDelay = 250;

  private deferRecovery(familyRootId: string | undefined): void {
    if (!this.deferredRecoveryIdle) {
      this.deferredRecoveryIdle = new Promise(resolve => { this.resolveDeferredRecoveryIdle = resolve; });
    }
    if (!this.deferredRecovery.includes(familyRootId)) this.deferredRecovery.push(familyRootId);
    this.scheduleRecovery();
  }

  private settleDeferredRecoveryIfIdle(): void {
    if (this.deferredRecovery.length || this.peers.recoveryGate.recovering) return;
    this.resolveDeferredRecoveryIdle?.();
    this.resolveDeferredRecoveryIdle = undefined;
    this.deferredRecoveryIdle = undefined;
  }

  private scheduleRecovery(): void {
    if (this.recoveryRetry || this.context.disposed() || !this.deferredRecovery.length) return;
    if (this.recoveryDelay === 250) console.warn('[hsq] Maintenance state is unavailable; task recovery is deferred.');
    this.recoveryRetry = retryMaintenance(() => {
      this.recoveryRetry = undefined;
      if (this.context.disposed()) { this.deferredRecovery.length = 0; return; }
      if (this.peers.recoveryGate.recovering) { this.scheduleRecovery(); return; }
      const next = this.deferredRecovery.shift();
      void this.recover(next).then(() => {
        if (this.context.store.unavailable && !this.context.disposed()) this.deferRecovery(next);
      }).catch(error => {
        console.warn('[hsq] Deferred task recovery failed:', error);
        this.deferRecovery(next);
      })
        .finally(() => { this.settleDeferredRecoveryIfIdle(); this.scheduleRecovery(); });
    }, this.recoveryDelay, false);
    this.recoveryDelay = Math.min(this.recoveryDelay * 2, 30_000);
  }

  dispose(): void {
    this.recoveryRetry?.();
    this.recoveryRetry = undefined;
    this.deferredRecovery.length = 0;
    this.resolveDeferredRecoveryIdle?.();
    this.resolveDeferredRecoveryIdle = undefined;
    this.deferredRecoveryIdle = undefined;
  }

  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: RunRecoveryFacade,
    private readonly peers: RunRecoveryPeers,
    private readonly restartContinuationPrompt: string,
  ) {}

  /** Whether any recovery is in progress: one at a time (`recover`), and `pump` waits for it. */
  get recovering(): boolean {
    return this.peers.recoveryGate.recovering || this.deferredRecovery.length > 0;
  }

  /** Whether a recovery in progress holds this run. */
  recoveringRun(run: RunRecord | string | undefined): boolean {
    if (this.peers.recoveryGate.recoveringRun(run)) return true;
    if (this.deferredRecovery.includes(undefined)) return true;
    if (run === undefined || !this.deferredRecovery.length) return false;
    const record = typeof run === 'string' ? this.context.store.getRun(run) : run;
    return !!record && this.deferredRecovery.includes(familyOf(record));
  }

  private async waitForRecoveryIdle(): Promise<void> {
    while (!this.context.disposed()) {
      if (this.peers.recoveryGate.recovering) {
        await this.peers.recoveryGate.waitIdle();
        continue;
      }
      const idle = this.deferredRecoveryIdle;
      if (!idle) return;
      await idle;
    }
  }

  private workerStopped(runId: string): boolean {
    return workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id));
  }

  async recover(familyRootId?: string): Promise<void> {
    // A store that could not open (#779) knows none of its runs: recovering it would read "none".
    if (this.context.disposed() || this.peers.recoveryGate.recovering || this.context.store.unavailable) return;
    try { recoveryOrder(this.context.store, this.context.store.queries.listRuns()); } catch (error) {
      if (!(error instanceof MaintenanceStateUnavailable)) throw error;
      this.deferRecovery(familyRootId);
      return;
    }
    const inScope = (run: RunRecord) => familyRootId === undefined || familyOf(run) === familyRootId;
    let recoveredNonWorkerIds: string[] = [];
    let completed: boolean;
    try { completed = await this.peers.recoveryGate.withScope(familyRootId, async () => {
      try {
        this.peers.familyReconciler.setRecoveryFactsPending(true);
        await this.context.store.transcriptFacts.prepareRecoveryFacts(familyRootId);
        if (this.context.disposed()) return false;
        // Public terminal state can precede the private completion checkpoint. Such a family
        // has no live/deferred anchor, but orphan settlement still appends its lifecycle event.
        // Prepare only eligible starting generations' families before any repair mutation;
        // retain IDs, never an ownership or execution snapshot, across readiness.
        const { orphanIds, orphanFactIds } = this.collectOrphanGenerations(familyRootId, inScope);
        await this.context.store.transcriptFacts.prepareTranscriptFacts(orphanFactIds);
        if (this.context.disposed()) return false;
        this.peers.familyReconciler.setRecoveryFactsPending(false);
        recoveryOrder(this.context.store, this.context.store.queries.listRuns());
        // Recovery reads the live set (#779): `listRuns()` is the runs `open` loaded by the `live`
        // column, and finished runs have nothing to recover. The orphan passes below also scan
        // `runs/*.execution.json` and indexed worker IDs.
        this.recoverUnreadInputs(inScope);
        // #469: a generation whose processes died with the old controller is finalized first, so it
        // re-launches through the ordinary Continue path; live task scratch is retained.
        // Any task, finished or not, may hold a generation a dead controller left `starting`. Its
        // private proof is read first, so only those tasks' records are decoded: settling and
        // re-probing are no-ops for every other proof phase.
        // Another process's tasks are its own to settle.
        this.settleOrphanGenerations(orphanIds, inScope);
        this.facade.reconcileWorkerWaits(familyRootId);
        const byCreation = this.context.store
          .queries.listRuns()
          .filter((r) => inScope(r) && ['queued', 'waiting', 'running'].includes(r.status))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const queuedByAdmission = byCreation.filter(run => run.status === 'queued').sort(recoveryOrder(this.context.store, byCreation));
        let nextQueued = 0;
        const live = byCreation.map(run => run.status === 'queued' ? queuedByAdmission[nextQueued++]! : run);
        recoveredNonWorkerIds = live.filter((r) => r.delegation?.role !== 'worker').map((r) => r.id);
        // Scratch cleanup discovers private evidence independently of the salvageable run index.
        // Terminal worker cleanup/retries and the generic orphan sweep share this boundary. An
        // adopted family only schedules its own members: the sweep belongs to restart.
        this.recoverWorkerScratch(familyRootId);
        for (const run of live) {
          // Await only what the run hands back, so a run that settles nothing recovers without
          // yielding to the work an earlier run started.
          const settling = this.recoverLiveRun(run);
          if (settling) await settling;
        }
        if (familyRootId === undefined) {
          if (this.context.store.queries.listRunsWithWorktree().some(run => run.workspaceRemoval?.mode === 'reclaim')) {
            await recoverInterruptedReclaims(this.context.repoRoot, this.context.store).catch(() => undefined);
          }
          await this.peers.familyReconciler.reconcileRecoveryWorkerFamilies();
          this.peers.line.reorderRecoveredQueue(live.map(run => run.id));
        }
        return !this.context.disposed();
      } finally {
        this.peers.familyReconciler.setRecoveryFactsPending(false);
      }
    }); } catch (error) {
      if (!(error instanceof MaintenanceStateUnavailable)) throw error;
      this.deferRecovery(familyRootId);
      return;
    }
    if (!completed) return;
    this.recoveryDelay = 250;
    this.peers.familyReconciler.reapDeferredScratch();
    for (const id of recoveredNonWorkerIds) {
      const current = this.context.store.getRun(id);
      if (current && isTerminalStatus(current.status) && !this.facade.isActive(id)) {
        this.facade.finishNonWorkerExecution(id);
      }
    }
    // Only a family with a live member has anyone left to route to or fall back from.
    this.peers.workerQuestions.recoverWorkerMessages(familyRootId === undefined ? this.peers.familyReconciler.liveFamilyMembers() : this.peers.familyReconciler.familyMembers(familyRootId), familyRootId);
    // A parent reply accepted just before the crash still answers its worker (#505), and only a
    // live worker takes one.
    this.answerRecoveredRoutedQuestions(inScope);
    // The rest re-arms wakes from durable state and is idempotent, so it runs for every live run
    // even after one adopted family: anything the recovery window held back goes out now.
    this.rearmRecoveredWakes();
    // Re-arm usage-limit resumes (spec 2026-08-03-auto-resume-after-usage-limit): the wait is
    // routinely longer than a Squawk session, so the deadline is durable and the timer is rebuilt
    // from it. `pump()` reconciles again on every sweep, so this is the fast path, not the only
    // one — see `reconcileAutoResumes`.
    this.peers.autoResumeScheduler.reconcileAutoResumes();
    await this.peers.cardController?.reconcileAll(familyRootId);
    void this.peers.line.pump();
  }

  adoptOrphanedRun(runId: string, opts: { stop?: boolean } = {}): Promise<boolean> {
    const adoption = this.adoptionTail.then(async () => {
      await this.waitForRecoveryIdle();
      if (this.context.disposed()) return false;
      const family = this.context.store.claims.adoptFamily(runId, opts);
      if (family === undefined) return false;
      await this.facade.recover(family);
      return true;
    });
    this.adoptionTail = adoption.catch(() => undefined);
    return adoption;
  }

  /** The tasks in scope whose generation a dead controller left `starting`, and the members of
   *  their families, whose transcript facts recovery prepares before it settles them. Scans
   *  `listRuns()`, `listWorkerIds()`, and `runs/*.execution.json` (E4 S5). */
  private collectOrphanGenerations(
    familyRootId: string | undefined,
    inScope: (run: RunRecord) => boolean,
  ): { orphanIds: string[]; orphanFactIds: Set<string> } {
    const candidateIds = familyRootId === undefined
      ? new Set([
        ...this.context.store.queries.listRuns().map(run => run.id),
        ...this.context.store.queries.listWorkerIds(),
        ...(this.context.store.taskExecutions.listExecutionRunIds() ?? []),
      ])
      : new Set(this.context.store.queries.listFamilyRunIds(familyRootId));
    const orphanIds: string[] = [];
    const orphanFactIds = new Set<string>();
    for (const id of this.context.store.taskExecutions.undecidedExecutionIds(candidateIds)) {
      if (this.context.store.claims.writeRefusal(id)) continue;
      const run = this.context.store.getRun(id);
      if (!run || run.delegation?.role === 'invalid' || !inScope(run)) continue;
      orphanIds.push(id);
      const familyRoot = familyRecordIdOf(run);
      if (familyRoot !== undefined) {
        for (const member of this.context.store.queries.listFamilyRunIds(familyRoot)) orphanFactIds.add(member);
      } else {
        orphanFactIds.add(id);
      }
    }
    return { orphanIds, orphanFactIds };
  }

  /** Recovery's first pass over the live set: the input state a dead controller left behind. */
  private recoverUnreadInputs(inScope: (run: RunRecord) => boolean): void {
    for (const run of this.context.store.queries.listRuns().filter(inScope)) {
      // The first publish can synchronously cancel a failed run's open waits.
      this.repairInterruptedAnswers(run);
      // A restarted controller cannot answer an old transport's permission RPC.
      if (!this.facade.isActive(run.id) && run.hasPendingPermission) {
        // A permission wait interrupted an unfinished native turn. Route it
        // through interrupted-turn recovery, never the settled-worker fallback.
        if (run.status === 'waiting' && !run.stopping && !this.workerStopped(run.id)) {
          this.context.store.move(run.id, 'resume', {
            hasPendingPermission: false,
            ...(run.pendingFinish !== undefined ? { pendingFinish: undefined } : {}),
          });
        }
        else this.context.store.updateRun(run.id, { hasPendingPermission: false });
      }
      this.context.store.clearExpiredInboxClaims(run.id, new Date().toISOString());
      this.peers.inboxClaims.armInboxClaimExpiry(run.id);
      // #505: the session that accepted this input died before the model read it.
      // Delivery is at-least-once: the replay keeps the input's ID in its text.
      if (['queued', 'running', 'waiting'].includes(run.status) && !this.facade.isActive(run.id)) {
        const replayed = this.context.store.requeueAwaitingReadInputs(run.id);
        if (replayed.length) this.context.store.eventLog.appendEvent(run.id, { type: 'note', message: `replaying ${replayed.length} message${replayed.length === 1 ? '' : 's'} accepted before the restart but not read` });
      }
    }
  }

  /** Settles each orphaned `starting` generation, or re-probes it when its proof does not settle. */
  private settleOrphanGenerations(orphanIds: string[], inScope: (run: RunRecord) => boolean): void {
    for (const id of orphanIds) {
      const run = this.context.store.getRun(id);
      if (!run || !inScope(run)) continue;
      if (this.context.store.taskExecutions.proofUndecided(id) && !this.context.store.claims.writeRefusal(id) &&
        !this.facade.settleOrphanedWorkerExecution(id)) this.peers.orphans.armOrphanReprobe(id);
    }
  }

  /** Restart sweeps every worker's scratch; an adopted family schedules only its own members. */
  private recoverWorkerScratch(familyRootId: string | undefined): void {
    if (familyRootId === undefined) this.peers.workerScratchCleanup.recover();
    else for (const run of this.peers.familyReconciler.familyMembers(familyRootId)) this.peers.workerScratchCleanup.schedule(run.id);
  }

  /**
   * One live run of the restart loop. Returns the promise the loop must await (a root finish, a
   * re-queue or a settlement), else `undefined`.
   */
  private recoverLiveRun(found: RunRecord): Promise<void> | undefined {
    if (this.facade.isActive(found.id)) return undefined;
    if (this.workerStopped(found.id)) return undefined;
    if (this.recoveryLeavesWorkerToRoot(found)) return undefined;
    if (rootFinishRequested(this.context.store, found.id)) return this.peers.runFinish.settleRequestedRootFinish(found.id);
    // A usage-limit hold ran no process, so nothing was interrupted: its waits re-arm and resolve,
    // and `reconcileAutoResumes` re-arms the resume that delivers them (hearsay-tools/cezarion#1236).
    if (isUsageLimitHold(found)) {
      this.peers.waitEngine.rearm(found);
      return undefined;
    }
    const run = this.reconcileRecoveredAsk(found);
    if (this.parkRecoveredRun(run)) return undefined;
    // A pending question or a queued message leaves the waits open: they re-arm, and a result
    // still wakes the run.
    this.peers.waitEngine.rearm(run);
    if (run.status === 'queued') return this.peers.runControl.reviveQueuedRun(run, 'cezar restarted');
    this.facade.deliverConversationInput(run.id);
    if (run.status === 'waiting') return this.recoverClosedWaitingRun(run);
    this.recoverInterruptedRun(run);
    return undefined;
  }

  /** True when a worker's root takes no more work from it: a settled root cancels the worker
   *  (hearsay-tools/cezarion#2410), and a finishing root leaves it as it is. A failed root only
   *  closes its workers' questions: the workers recover and run on (hearsay-tools/squawk#3337). */
  private recoveryLeavesWorkerToRoot(run: RunRecord): boolean {
    if (run.delegation?.role !== 'worker') return false;
    // A worker another worker started works in that worker's directory: it ends with it, whatever
    // way that worker settled, and a supervisor whose record is gone supervises nothing.
    if (!supervisedByFamilyRecord(run)) {
      const supervisorId = supervisorIdOf(run)!;
      const supervisor = this.context.store.getRun(supervisorId);
      if (!supervisor || !['queued', 'running', 'waiting'].includes(supervisor.status)) {
        if (supervisor) this.peers.workerQuestions.closeRoutedQuestions(supervisor.id);
        else {
          const ask = this.context.store.transcriptFacts.transcriptFacts(run.id).pendingAsk;
          if (ask) this.peers.questionSettlement.closed(run.id, ask.seq, 'parent-stopped');
        }
        this.facade.cancel(run.id);
        return true;
      }
    }
    const parent = this.context.store.getRun(run.delegation.parentRunId);
    if (!isFamilyRecord(parent)) return false;
    if (parent.status === 'failed') {
      this.peers.workerQuestions.closeRoutedQuestions(parent.id);
      return false;
    }
    if (['done', 'review', 'cancelled'].includes(parent.status)) {
      // The family pass skips a parent while recovery holds it: its workers' questions close here,
      // before the cancel, an accepted reply still waiting included (hearsay-tools/cezarion#2410).
      this.peers.workerQuestions.closeRoutedQuestions(parent.id);
      this.facade.cancel(run.id);
      return true;
    }
    return Boolean(parent.delegation.finishRequestedAt);
  }

  /** A prose human gate the transcript shows with no wait gets its cardless wait, as the live gate
   *  does. Runs after `convertSavedAsks`, which closes every ask it converts, so the gate left is
   *  one without questions. Squawk's own wait not shown as that gate is replaced, as the live gate
   *  does: a crash between saving the gate and replacing it leaves that wait open (review of #1437). */
  private adoptTranscriptGate(runId: string): boolean {
    const askSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
    const human = WAIT_KINDS.human.select(openWaits(this.context.store.getRun(runId) ?? {}));
    if (askSeq === undefined || !this.context.store.getRun(runId) || human.some(wait => !isSquawkHumanWait(wait) || wait.askSeq === askSeq)) return false;
    this.peers.humanWaits.withdrawSquawkHumanWaits(runId);
    if (WAIT_KINDS.human.select(openWaits(this.context.store.getRun(runId) ?? {})).length) return false;
    return this.peers.waitEngine.open(runId, undefined, WAIT_KINDS.human.recoveredEntry(askSeq), {
      withdraw: false, onCommitFailure: { log: `[hsq] human wait checkpoint failed` }, park: false,
    }).status === 'opened';
  }

  /** The human wait upgraded from a stored `hasPendingHumanAsk` (`turnId: 'legacy'`, never shown)
   *  is settled as answered when the transcript's facts are known and hold no unanswered ask: that
   *  flag was read from the transcript, so its ask was answered after the row was last saved.
   *  Unknown facts are no evidence, and the wait stays open. */
  private settleAnsweredLegacyAsk(runId: string): boolean {
    const legacy = WAIT_KINDS.human.selectOpen(this.context.store.getRun(runId)?.waits ?? []).filter(wait => wait.turnId === 'legacy' && wait.askSeq === undefined);
    // Only facts read from a non-empty transcript are evidence of the answer (review of #1437).
    const facts = this.context.store.transcriptFacts.knownTranscriptFacts(runId);
    if (!legacy.length || !facts || facts.bytes === 0 || facts.pendingGateSeq !== undefined) return false;
    try {
      return this.context.store.commitOutcome(runId, { kind: 'answered', waitIds: legacy.map(wait => wait.id) }).answered.length > 0;
    } catch (error) {
      console.warn(`[hsq] human wait checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** The run as recovery reads it after it reconciles the run's question state. */
  private reconcileRecoveredAsk(found: RunRecord): RunRecord {
    let run = found;
    // A worker no process survived for is a closed session: Squawk's fallback question goes as at an
    // idle close, and the worker recovers as its plain park did (hearsay-tools/cezarion#1301).
    if (supervisorIdOf(run) !== undefined && run.status === 'waiting' && this.peers.workerQuestions.supersedeWorkerFallback(run.id)) run = this.context.store.getRun(run.id)!;
    if (this.peers.humanWaits.settleClosedQuestionWaits(run.id)) run = this.context.store.getRun(run.id)!;
    // A run saved with an open ask converts once into an open question card on the card barrier
    // (hearsay-tools/squawk#5226, spec §7). A question card whose ask was saved and whose card
    // write was not is restored on its barrier.
    // Squawk's own wait not replaced by that ask is withdrawn, as a live ask withdraws it.
    const converted = convertSavedAsks(this.context.store, this.peers.waitEngine, run.id);
    const demoted = demoteRecoveredNativeCards(this.context.store, this.peers.waitEngine, run.id);
    const restored = restoreUnsavedAskCards(this.context.store, run.id);
    if (converted || demoted || restored) {
      this.peers.humanWaits.withdrawSquawkHumanWaits(run.id);
      run = this.context.store.getRun(run.id)!;
    }
    if (this.adoptTranscriptGate(run.id)) run = this.context.store.getRun(run.id)!;
    // A stored pending-question flag can be stale: the answer's receipt reached the transcript and
    // the row's save did not. The wait read from it is answered (review of #1437).
    if (this.settleAnsweredLegacyAsk(run.id)) run = this.context.store.getRun(run.id)!;
    // Delivery-time guard on recovery: retire any queued question answer whose ask already closed
    // before `parkRecoveredRun` decides whether to park (hearsay-tools/squawk#4779).
    return retireStaleQueuedAnswers(this.context.store, (id, req) => this.peers.workerQuestions.retireUnreadParentQuestion(id, req), run.id).run ?? run;
  }

  /** True when the recovered run stays parked: on a human wait, a pending question or its waits. */
  private parkRecoveredRun(run: RunRecord): boolean {
    // hearsay-tools/cezarion#1234: a crash after a human wait's registration and before its turn
    // end shows the question now. The run waits on the user, its other waits re-armed.
    if (this.peers.humanWaits.unsurfacedHumanWait(run.id)) {
      this.peers.humanWaits.surfaceHumanWait(run.id, undefined);
      this.parkOnOpenWaits(run);
      return true;
    }
    if (run.delegation && run.delegation.role !== 'invalid' && hasPendingHumanAsk(run.id, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id))) {
      // A pending question leaves its waits open: they re-arm, and a result still wakes the run.
      this.parkOnOpenWaits(run);
      // Only the durable, explicitly human payload may resume an unanswered
      // question. A refused recovery leaves attention, not terminal failure.
      if (run.continuationMessage?.origin === 'human') {
        const restarted = this.peers.runControl.checkpointRestartContext(run);
        this.facade.continueRun(restarted.id, {}, true);
      }
      return true;
    }
    // No process survived. Open waits re-arm from their stored deadlines (an overdue timer
    // resolves now); resolved ones wake through a scheduler-owned continuation after recovery.
    // A human message no longer withdraws a wait, so an interrupted or queued run with queued
    // messages still owes their delivery: it recovers as below, with its waits armed
    // (hearsay-tools/cezarion#1233). A parked one stays parked; its wake folds them in.
    if (run.waits?.length && !hasPendingHumanAsk(run.id, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)) && (run.status === 'waiting' || !run.queuedMessages?.length)) {
      const replayHuman = run.status !== 'waiting' && run.continuationMessage?.origin === 'human';
      this.parkOnOpenWaits(run);
      // An accepted human continuation that crashed before opening-input delivery still owes its
      // turn beside the re-armed waits (e.g. human correction while a `kind: 'card'` barrier stays open).
      if (replayHuman) {
        const restarted = this.peers.runControl.checkpointRestartContext(this.context.store.getRun(run.id) ?? run);
        this.facade.continueRun(restarted.id, {}, true);
      }
      return true;
    }
    return false;
  }

  /** Parks a recovered run: `waiting`, with each of its open waits re-armed. Clears orphaned
   *  `pendingFinish` if its standing PR watch is no longer open, while preserving active Pending Finish. */
  private parkOnOpenWaits(run: RunRecord): void {
    const hasPendingFinishWatch = run.pendingFinish !== undefined
      && (run.waits ?? []).some(wait => wait.phase === 'open' && isPrWait(wait) && wait.watchId === run.pendingFinish?.watchId);
    this.context.store.move(run.id, 'park', run.pendingFinish !== undefined && !hasPendingFinishWatch ? { pendingFinish: undefined } : {});
    this.peers.waitEngine.rearm(run);
  }

  /**
   * A `waiting` run that did not park. Returns the settlement the loop must await, else
   * `undefined`.
   */
  private recoverClosedWaitingRun(found: RunRecord): Promise<void> | undefined {
    const store = this.context.store;
    const run = store.getRun(found.id);
    if (!run || run.delegation?.role !== 'worker' || run.status !== 'waiting' || this.workerHeld(run)) return undefined;
    if (run.invalidAsk) {
      this.failRecoveredInvalidAsk(run);
      return undefined;
    }
    if (ciWorkflowResumeStepIndex(run) >= 0) {
      // CI ACK retires the wait, but not the failed workflow source. A closed
      // worker at this boundary must resume before its remaining checks run.
      const resumed = this.facade.continueRun(run.id, { text: this.restartContinuationPrompt }, true);
      this.context.store.eventLog.appendEvent(run.id, { type: 'lifecycle', message: resumed.ok
        ? 'cezar restarted — resuming the worker CI recovery from its last session'
        : `Squawk restarted — could not resume worker CI recovery (${resumed.error ?? 'unknown'})` });
      return undefined;
    }
    const current = this.closedWorkerWork(run);
    if (!current) return undefined;
    if (atContinue.checkpoint(current) || current.queuedMessages?.length) {
      this.recoverInterruptedRun(current);
      return undefined;
    }
    return this.settleClosedWorker(current);
  }

  private workerHeld(run: RunRecord): boolean {
    const store = this.context.store;
    return !!(run.archived || run.stopping || store.unavailable || isUsageLimitHold(run) || run.waits?.length ||
      hasBlockingOpenCard(run) || hasRegisteredRunProcess(run.id) || this.facade.isActive(run.id) ||
      run.agentInputs?.some(input => hasLiveInboxClaim(input)) || this.workerStopped(run.id) ||
      executionBlockedByRootFinish(store, run) || !claimRunFamily(store, run));
  }

  /** A checkpoint owns its turn until acknowledgement. Only a scheduler pointer
   * depends on a separate wake source. Never infer work from old question cards. */
  private closedWorkerWork(run: RunRecord): RunRecord | undefined {
    const store = this.context.store;
    const opening = atContinue.checkpoint(run);
    if (opening) {
      const retired = retireStaleAnswerContinuation(store, (id, req) => this.peers.workerQuestions.retireUnreadParentQuestion(id, req), run.id, opening);
      if (!retired) {
        const owner = workerOpeningOwner(run, opening);
        if (owner === 'interrupted') return run;
        if (owner === 'invalid') {
          store.move(run.id, 'fail', { error: 'Cannot verify the worker opening input. Continue with a new instruction.' });
          return undefined;
        }
        // Clear only the pointer. The scheduler rebuilds its batch from current
        // obligations, and a consumed input must not absorb a later human message.
        store.updateRun(run.id, { continuationMessage: undefined });
      }
    }
    const current = store.getRun(run.id);
    if (!current || this.peers.wakeAdmission.owesWake(current)) return undefined;
    return current;
  }

  private settleClosedWorker(run: RunRecord): Promise<void> {
    const finishedAt = new Date().toISOString();
    for (const step of run.steps) {
      if (step.status === 'waiting' || step.status === 'running') {
        this.context.store.updateStep(run.id, step.id, { status: 'done', finishedAt });
      }
    }
    this.context.store.eventLog.appendEvent(run.id, {
      type: 'lifecycle',
      message: 'cezar restarted — the open worker session was settled',
    });
    return this.peers.runFinish.settleSuccess(run.id);
  }

  /** A recovered run whose structured question cannot be answered fails with its open steps. */
  private failRecoveredInvalidAsk(run: RunRecord): void {
    this.context.store.move(run.id, 'fail', { error: 'invalid structured question' });
  }

  /** A process died mid-turn or before delivering a parked worker’s saved input. */
  private recoverInterruptedRun(found: RunRecord): void {
    // Mark the disconnected run interrupted (the state
    // continueRun expects), then pick the work back up from the last session.
    const run = this.peers.runControl.checkpointRestartContext(found);
    const interruptedStepId = run.currentStepId;
    // The exit fails its running steps with the interrupted error and keeps a waiting one (B11).
    this.context.store.move(run.id, 'fail-interrupted');
    if (this.peers.runControl.requeueInterruptedRun(run, interruptedStepId)) return;
    const resumed = this.facade.continueRun(
      run.id,
      {
        text: atContinue.prompt(run, this.restartContinuationPrompt),
      },
      true,
    );
    this.context.store.eventLog.appendEvent(run.id, {
      type: 'lifecycle',
      message: resumed.ok
        ? 'cezar restarted — resuming the interrupted task from its last session'
        : `Squawk restarted — could not resume the interrupted task (${resumed.error ?? 'unknown'})`,
    });
  }

  /** Delivers the supervisor answers queued for each supervised task in scope. */
  private answerRecoveredRoutedQuestions(inScope: (run: RunRecord) => boolean): void {
    for (const run of this.context.store.queries.listRuns().filter(inScope)) if (supervisorIdOf(run) !== undefined) this.peers.inputDelivery.answerRoutedQuestion(run.id);
  }

  private repairInterruptedAnswers(run: RunRecord): void {
    const store = this.context.store;
    if (run.archived && run.status !== 'failed') return;
    if (!run.cards?.some(card => card.kind === 'question' && (card.submittedValues?.messageBinding || card.outcomeData?.messageBinding))) return;
    if (store.unavailable || !canReconcileMessage(run) || this.facade.isActive(run.id)) return;
    if (this.workerStopped(run.id) || executionBlockedByRootFinish(store, run) || !claimRunFamily(store, run)) return;
    if (run.status === 'failed') holdFailedMessageResults(run, this.peers.waitEngine);
    // Continue beside an unanswered card can leave it without a wait. Once submitted
    // it no longer appears in the open-card scan, so repair its history here too.
    if (run.archived) return;
    repairMessageAnswers(store, run.id);
    if (run.delegation?.role === 'worker' && run.status !== 'failed') this.repairWorkerAnswers(run);
  }

  /** Finish a live worker's answer before either family member decides how to resume.
   * Parking first would turn an interrupted running step into a closed waiting one. */
  private repairWorkerAnswers(run: RunRecord): void {
    const store = this.context.store;
    const supervisorId = supervisorIdOf(run);
    if (!supervisorId || store.claims.writeRefusal(supervisorId)) return;
    const supervisor = store.getRun(supervisorId);
    if (!supervisor || familyOf(supervisor) !== familyOf(run) || this.workerStopped(supervisorId)) return;
    if (!canReconcileMessage(supervisor) || (supervisor.status === 'failed' && !supervisedByFamilyRecord(run))) return;
    const root = store.getRun(familyOf(run));
    if (!isFamilyRecord(root) || !canReconcileMessage(root)) return;
    recoverWorkerMessageAnswers(store, this.peers.waitEngine, run.id, askSeq => {
      const id = questionNoticeId(run.id, askSeq);
      const notice = store.getRun(supervisorId)?.agentInputs?.find(input => input.id === id);
      if (notice && isSupervisorQuestionNotice(notice)) this.peers.workerQuestions.retireUnreadParentQuestion(supervisorId, id);
    });
  }

  /** Archive repair can resolve a sibling result without authorizing a Continue.
   * Leave it owed, but never suppress a different wait, message or routed answer. */
  private queueRecoveredWait(run: RunRecord): void {
    if (run.archived) {
      const held = archivedMessageResults(this.context.store, run);
      if (held.size && this.peers.wakeAdmission.owedWakeInputIds(run).every(id => held.has(id))) return;
    }
    this.peers.wakeAdmission.queueWaitWake(run.id);
  }

  /** Re-arms each live run's waits, or queues the wake it owes. */
  private rearmRecoveredWakes(): void {
    for (const run of this.context.store.queries.listRuns()) {
      // A terminal row keeps its waits (and stays live) until something cancels them. A failed run
      // that owes results keeps them for a human, and its open waits still resolve without a wake.
      if (run.waits?.length && holdsOwedResults(run)) this.peers.waitEngine.rearm(run);
      else if (run.waits?.length && !['running', 'waiting', 'queued'].includes(run.status)) this.peers.waitEngine.cancelAll(run.id);
      else if (run.waits?.length) this.queueRecoveredWait(run);
      // A message the recovery window held back is a wake of its own (hearsay-tools/cezarion#1235).
      else if (['running', 'waiting', 'queued'].includes(run.status) && this.peers.wakeAdmission.owesWake(run)) this.peers.wakeAdmission.queueWaitWake(run.id);
      // The wake above may carry the answer that closed a question: the wait it needed goes now.
      this.peers.humanWaits.settleClosedQuestionWaits(run.id);
    }
  }
}

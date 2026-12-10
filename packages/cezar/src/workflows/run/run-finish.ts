import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, waitDeliveryLabel } from './wait-kinds.ts';
import { type DoneErrorCode, type DoneOwedInput, type Wait } from '@open-mercato/cezar-contract/waits';
import { squawkDoneRequestSchema, type SquawkDoneRequest, type SquawkDoneAnswer } from '@open-mercato/cezar-contract/wait-tools';
import type { RunRecord } from '../../runs/store.ts';
import type { RunPatchInput } from '../../runs/ports.ts';
import type { RunLookup, RunWrites, TranscriptFactsPort } from '../../runs/ports.ts';
import { doneErrorMessage, doneInputPendingMessage } from '../../ci-wait/errors.ts';
import { hasFinishablePendingObligations } from '../../core/completion-obligation-registry.ts';
import { recordRequestRefusal, startCompletionCycle, type CompletionRefusal } from '../completion-policy.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunExitId, ExitCall } from '../../runs/run-exits.ts';
import { chargesBudget, openWaitList, openWaits, resolvedWaits, waitInputId } from '../waits.ts';
import { chargedIf } from '../outcome-batches.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import { clearIdleTimer, clearAutosaveTimer } from './input-timers.ts';
import { hasPendingHumanAsk } from './pending-ask-facts.ts';
import { formatAgentInput } from './input-batch.ts';
import { withFailuresCleared } from './wake-ledger.ts';
import * as completionGateReads from './completion-gate.ts';
import type { RunModuleContext, PendingContinuation } from './types.ts';
import type { RunSettlement } from './run-settlement.ts';
import { retireDoneAccepted, type TurnSettler } from './turn-settler.ts';
import { findMergeInFlightStandingWatch, prKeyOfWait } from './pr-watch-obligation.ts';
import { activeDeliveryIds, factsAtDone, owedAtDone, selectDeliverableAtDone } from './done-accepted.ts';
import type { TurnNudges } from './turn-nudges.ts';
import type { RunLine } from './run-line.ts';
import { isFamilyRecord, receiptsOf } from '../../runs/task-rights.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import type { AskCloseEvent } from './pending-question-answer.ts';

interface RunFinishHost {
  move(id: string, exit: RunExitId, patch?: Omit<RunPatchInput, 'status'>, call?: ExitCall): RunRecord | undefined;
  dropActive(id: string): void;
  waitEngine: WaitEngine;
  reconcileWorkerWaits(id?: string): void;
  executionBlockedByRootFinish(run: RunRecord): boolean;
  hasUnansweredHumanAsk(id: string): boolean;
  countAutomaticWakes(id: string): number;
  cancelAutomaticAtCap(id: string, waits: readonly Wait[]): void;
  retireEmptyWake(id: string): void;
  retireQuestionNotice?(id: string, askSeq?: number): void;
  closeAsk(id: string, close: AskCloseEvent): void;
  /** Operator Finish closes the open cards of a `closeOnFinish` kind (`question`, spec R7). */
  closeCardsOnFinish(id: string): void;
}

export class RunFinish {
  constructor(private readonly context: RunModuleContext, private readonly completionGateHost: completionGateReads.CompletionGateHost,
    private readonly runSettlement: RunSettlement, private readonly turnSettler: TurnSettler,
    private readonly turnNudges: TurnNudges, private readonly line: RunLine, private readonly host: RunFinishHost,
    private readonly maxAutoContinues = 40) {}

  /**
   * `squawk_done` (hearsay-tools/cezarion#1234). Accepted, the run records the done
   * (`doneAccepted`, hearsay-tools/squawk#2587) and finishes at the end of a turn with no new wait
   * or question, through the done branch, which cancels every open wait; in a workflow step that is
   * not the last, that branch completes the step and the next one starts
   * (hearsay-tools/cezarion#1620), and the answer says which. Input that arrives after the done is
   * delivered first, and the run finishes when that turn ends; `turn-settler.ts` retires the record.
   * Refused, the answer says what to do first, and nothing is recorded. The gate, in order: the
   * session, a root finish, the user's question, input still owed to the agent
   * (`input_pending`), then the completion gate: for a root its workers' questions, live workers
   * and uncollected results. The turn end re-checks the completion gate (`deferParentCompletion`).
   */
  acceptDone(runId: string, generation: string, request: SquawkDoneRequest, signal?: AbortSignal): SquawkDoneAnswer {
    const parsed = squawkDoneRequestSchema.parse(request);
    const state = this.completionGateHost.active.get(runId);
    const gate = this.donePreGateRefusal(runId, generation, state, signal);
    if (gate) return gate;
    const run = this.context.store.getRun(runId)!;
    const liveRun = this.cancelCappedWaitsAtDone(runId, state!, run);
    const owed = owedAtDone(liveRun, state!);
    if (owed.length) return this.deliverPendingAtDone(runId, state!, liveRun, owed);
    const refusal = this.completionRefusal(runId);
    if (refusal) {
      recordRequestRefusal(state!, refusal, true);
      // A done accepted earlier in this run no longer holds: the gate refuses it now.
      retireDoneAccepted(this.context.store, runId, 'reconsidered', `completion refused: ${refusal.code}`);
      return this.refuseDone(runId, refusal.code, refusal.message, refusal.workers);
    }
    try { recordDoneAccepted(this.context.store, this.context.store.transcriptFacts, runId, { session: generation, at: new Date().toISOString(), summary: parsed.summary }); }
    catch { return this.refuseDone(runId, 'unavailable', doneErrorMessage('unavailable')); }
    const nextStep = state!.boundary.nextStep;
    const next = nextStep && nextStep.session === state!.liveSession.session ? nextStep.label : undefined;
    const currentRun = this.context.store.getRun(runId) ?? liveRun;
    const open_waits = openWaitList(currentRun.waits ?? []);
    const mergeWatch = next === undefined ? findMergeInFlightStandingWatch(currentRun) : undefined;
    if (mergeWatch?.watchId) {
      return {
        ok: true,
        finishes: 'on_merge',
        completes: 'task',
        watch_id: mergeWatch.watchId,
        pr_key: prKeyOfWait(mergeWatch),
        open_waits,
      };
    }
    return { ok: true, finishes: 'at_turn_end', ...(next === undefined ? { completes: 'task' as const } : { completes: 'step' as const, next_step: next }), open_waits };
  }

  private refuseDone(runId: string, code: DoneErrorCode, message: string, workers: { worker_id: string; reason: 'outstanding' | 'uncollected' | 'question' }[] = [], owed: DoneOwedInput[] = []): SquawkDoneAnswer {
    // Fixed codes only, as for wait registration.
    console.warn(`[hsq] squawk_done refused: ${code}`);
    const open_waits = openWaitList(this.context.store.getRun(runId)?.waits ?? []);
    return { ok: false, code, message, ...(workers.length ? { workers: workers.slice(0, 64) } : {}), open_waits, ...(owed.length ? { owed } : {}) };
  }

  private donePreGateRefusal(runId: string, generation: string, state: ActiveRun | undefined, signal?: AbortSignal): SquawkDoneAnswer | undefined {
    const run = this.context.store.getRun(runId);
    const session = toolSessionRefusal(run, state, state, generation, signal, this.context.disposed());
    if (session || !run || !state?.liveSession.session) return this.refuseDone(runId, session ?? 'run_missing', doneErrorMessage(session ?? 'run_missing'));
    if (this.host.executionBlockedByRootFinish(run)) return this.refuseDone(runId, 'root_finish_pending', doneErrorMessage('root_finish_pending'));
    // The answer a continuation opened with is not a pending question while its turn runs.
    // A squawk_ask this turn registered is pending too, before its turn end shows it
    // (hearsay-tools/cezarion#2442).
    if (state.boundary.pendingHumanAsk || this.host.hasUnansweredHumanAsk(runId) || askedThisTurn(run)) {
      return this.refuseDone(runId, 'human_question_pending', doneErrorMessage('human_question_pending'));
    }
    return undefined;
  }

  /** Cancel resolved charging waits when the automatic-wake budget is already spent, matching
   *  `cancelCappedTimersBeforeFlush` before `acceptDone` delivers ready input. */
  private cancelCappedWaitsAtDone(runId: string, state: ActiveRun, run: RunRecord): RunRecord {
    const active = activeDeliveryIds(state);
    const charging = resolvedWaits(run).filter(wait => !active.has(waitInputId(wait)) && chargesBudget(wait));
    if (!charging.length || this.host.countAutomaticWakes(runId) < this.maxAutoContinues) return run;
    this.host.cancelAutomaticAtCap(runId, charging);
    return this.context.store.getRun(runId) ?? run;
  }

  /** Deliver ready `wait_result` and `queued` items directly inside an `input_pending` refusal
   *  (hearsay-tools/squawk#4697), committing receipts and wait retirement atomically while keeping
   *  `in_flight` and `unread` harness items guarded in `owed`. */
  private deliverPendingAtDone(runId: string, state: ActiveRun, run: RunRecord, owed: DoneOwedInput[]): SquawkDoneAnswer {
    const batch = selectDeliverableAtDone(run, state, input => formatAgentInput(input, this.context.store.conversations), { workerStatus: this.host.waitEngine.workerStatus });
    if (!batch.items.length) return this.plainInputPendingRefusal(runId, owed);
    const at = new Date().toISOString();
    const spent = batch.chargingWaits.length ? (run.automaticWakes ?? 0) + 1 : undefined;
    const outcomes = withFailuresCleared(this.context.store, runId, [
      { kind: 'delivered', inputIds: batch.inputIds, at },
      { kind: 'consumed', inputIds: batch.inputIds, at },
      ...chargedIf(spent),
    ], batch.inputIds, batch.resolvedIds.length > 0);
    try { this.context.store.commitOutcome(runId, outcomes); }
    catch { return this.plainInputPendingRefusal(runId, owed); }
    this.finishDirectDelivery(runId, state, batch, spent);
    const after = this.context.store.getRun(runId) ?? run;
    const remainingOwed = owedAtDone(after, state);
    console.warn('[hsq] squawk_done refused: input_pending');
    return {
      ok: false, code: 'input_pending', message: doneInputPendingMessage(batch.items, remainingOwed),
      open_waits: openWaitList(after.waits ?? []), delivered: batch.items,
      ...(remainingOwed.length ? { owed: remainingOwed } : {}),
    };
  }

  private plainInputPendingRefusal(runId: string, owed: DoneOwedInput[]): SquawkDoneAnswer {
    if (this.context.store.getRun(runId)?.doneAccepted) retireDoneAccepted(this.context.store, runId, 'reconsidered', 'input pending at squawk_done');
    return this.refuseDone(runId, 'input_pending', doneInputPendingMessage([], owed), [], owed);
  }

  private finishDirectDelivery(runId: string, state: ActiveRun, batch: ReturnType<typeof selectDeliverableAtDone>, spent: number | undefined): void {
    // Receipts are already durable in SQLite: post-commit bookkeeping errors must never hide the
    // committed payload from the agent or turn the refusal into `unavailable`.
    const step = (label: string, fn: () => void) => {
      try { fn(); }
      catch (error) { console.warn(`[hsq] squawk_done post-commit ${label} failed: ${error instanceof Error ? error.message : String(error)}`); }
    };
    if (spent !== undefined) {
      step('wake-note', () => {
        this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `automatic ${waitDeliveryLabel(batch.chargingWaits)} wake-up (${spent}/${this.maxAutoContinues})` });
      });
    }
    if (this.context.store.getRun(runId)?.doneAccepted) {
      step('retire-done', () => retireDoneAccepted(this.context.store, runId, 'reconsidered', 'input pending at squawk_done'));
    }
    if (batch.hasCycleResetInput) step('completion-cycle', () => startCompletionCycle(state));
    step('reconcile', () => this.host.reconcileWorkerWaits());
    step('retire-wake', () => this.host.retireEmptyWake(runId));
  }

  completionRefusal(runId: string, options?: { humanFinish?: boolean }): CompletionRefusal | undefined {
    return completionGateReads.completionRefusal(this.context, this.completionGateHost, runId, options);
  }

  /** The read-only verdict and explicit Finish share this decision. Operational failures
   * (for example a failed durable write) are still handled at execution time. */
  private finishDecision(runId: string):
    { action: 'session' | 'root' | 'waiting' | 'review' } | { reason: string; warn?: boolean } { return completionGateReads.finishDecision(this.context, this.completionGateHost, runId); }

  deferParentCompletion(runId: string, humanFinish = false): boolean {
    const gate = this.completionGate(runId, humanFinish);
    if (gate === 'accept') return false;
    const state = this.completionGateHost.active.get(runId);
    // Mid-turn, the live turn end takes its done to the gate itself, behind owed input and waits.
    if (typeof gate === 'object' && state?.liveSession.session && state.boundary.atTurnBoundary === state.liveSession.session) {
      this.turnSettler.settleTurn(runId, state, 'gate', this.turnSettler.boundaryTurn(runId, state, state.liveSession.session, true), gate);
    }
    return true;
  }

  /** The completion gate for a root's done: `accept`; a refusal a live session takes as its turn
   *  end's (`settleTurn`); or `held` when the gate settled it itself: a stopped root, a refusal
   *  queued for a closed session, or a pending human question that parks for the user. */
  completionGate(runId: string, humanFinish = false): 'accept' | 'held' | CompletionRefusal {
    let parent = this.context.store.getRun(runId);
    if (!parent) return 'accept';
    const gated = completionGateReads.gatesCompletion(this.context, parent);
    // A late success callback has no authority to reopen a stopped/reviewing root or gated supervisor.
    if (['done', 'review', 'failed', 'cancelled'].includes(parent.status)) return gated ? 'held' : 'accept';
    const state = this.completionGateHost.active.get(runId);
    const hasSupervised = receiptsOf(parent).length > 0 || supervisedRunsOf(this.context.store, runId).length > 0;
    const pendingAsk = this.familyQuestionPending(runId, hasSupervised, state);
    if (!pendingAsk && this.completionMayPass(runId, humanFinish)) return 'accept';
    if (isFamilyRecord(parent) && parent.delegation.finishRequestedAt) {
      // Legacy accepted Finish cannot strand the new gate behind an execution ban.
      const { finishRequestedAt: _intent, ...delegation } = parent.delegation;
      this.context.store.commitDelegation([{ id: runId, delegation }]);
      parent = { ...parent, delegation };
    }
    const refusal = pendingAsk ? undefined : this.completionRefusal(runId, humanFinish ? { humanFinish: true } : undefined);
    if (refusal && state?.liveSession.session?.open) return refusal;
    // A legacy accepted Finish takes the same path as a done: its refusal reopens the session.
    if (refusal) { this.turnNudges.queueCompletionRefusal(runId, refusal); return 'held'; }
    // Every blocker but the pending human question is a refusal: the question parks for the user.
    this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: 'Completion blocked: answer the pending human question.' });
    this.host.move(runId, 'park', { finishedAt: undefined }, { stepId: state?.liveSession.currentStepId });
    this.context.store.persistence.flush();
    if (state) {
      clearIdleTimer(state);
      this.line.leavePool(runId); this.line.park(runId);
      this.line.releaseSlot();
    }
    return 'held';
  }

  /** Only a task with supervised work keeps its pending question through completion
   *  (hearsay-tools/cezarion#2784): every task is a root once provisioned. */
  private familyQuestionPending(runId: string, hasSupervised: boolean, state: ActiveRun | undefined): boolean {
    if (!hasSupervised) return false;
    return hasPendingHumanAsk(runId, id => this.completionGateHost.pendingHumanAskSeq(id)) || !!state?.boundary.pendingHumanAsk;
  }

  /** Human Finish keeps the worker guarantees and bypasses obligations marked `bypassOnHumanFinish`. */
  private completionMayPass(runId: string, humanFinish = false): boolean {
    return completionGateReads.completionMayPass(this.context, this.completionGateHost, runId, humanFinish);
  }

  /** Finish can arrive during continuation preflight. Retain its accepted
   * payload in the ordinary queue, releasing the slot without opening a session. */
  holdContinuationForRootFinish(runId: string, continuation: PendingContinuation, state?: ActiveRun): boolean {
    const run = this.context.store.getRun(runId);
    if (!run || !this.host.executionBlockedByRootFinish(run)) return false;
    this.line.enqueueContinuation(runId, continuation, true);
    this.context.store.updateStep(runId, continuation.stepId, { status: 'pending' });
    this.host.move(runId, 'requeue');
    if (state) clearAutosaveTimer(state);
    this.line.unmarkStarting(runId); this.host.dropActive(runId);
    return true;
  }

  async settleRequestedRootFinish(runId: string): Promise<void> {
    return this.context.work.track('settleRequestedRootFinish', this.settleRequestedRootFinishWork(runId));
  }

  private async settleRequestedRootFinishWork(runId: string): Promise<void> {
    try {
      const status = this.context.store.getRun(runId)?.status;
      if (status === 'review') { this.finish(runId); return; }
      if (status === 'running') this.host.move(runId, 'park');
      this.host.reconcileWorkerWaits(runId);
      await this.runSettlement.settleSuccess(runId, true);
    }
    catch { console.warn(`[hsq] parent finish checkpoint failed; intent retained for retry`); }
  }

  /** Close the open session gracefully — the run then completes as `done`
   *  (or rests at `review` when the worktree holds changes, spec 009).
   *  On a run already resting at `review` (no session — the engine loop is
   *  over), "Finish" is the third review exit: accept the changes without a
   *  PR and flip straight to `done`. */
  finish(runId: string): boolean {
    const decision = this.finishDecision(runId);
    if ('reason' in decision) {
      if (decision.warn) this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: decision.reason });
      return false;
    }
    const state = this.completionGateHost.active.get(runId);
    if (decision.action === 'session' && state?.liveSession.session) {
      try {
        this.host.waitEngine.cancelAll(runId);
        this.acceptRootRequestFinish(runId);
      } catch { return false; }
      this.closeQuestionOnFinish(runId);
      state.liveSession.requestFinish();
      clearIdleTimer(state);
      this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: 'session closed by user' });
      state.liveSession.session.end();
      return true;
    }
    const run = this.context.store.getRun(runId);
    if (decision.action === 'root') {
      try { this.context.store.commitRootFinishIntent(runId); this.host.reconcileWorkerWaits(runId); }
      catch { return false; }
      // A root without workers may Finish with a question pending (hearsay-tools/cezarion#2784):
      // close it first, so the completion gate does not park the task on it again.
      this.closeQuestionOnFinish(runId);
      void this.settleRequestedRootFinish(runId);
      return true;
    }
    if (decision.action === 'waiting' && run) {
      this.closeQuestionOnFinish(runId);
      const finishedAt = new Date().toISOString();
      for (const step of run.steps) {
        if (step.status === 'waiting' || step.status === 'running') {
          this.context.store.updateStep(runId, step.id, { status: 'done', finishedAt });
        }
      }
      void this.runSettlement.settleSuccess(runId, false, undefined, true);
      return true;
    }
    if (decision.action === 'review') {
      try { this.acceptRootRequestFinish(runId); } catch { return false; }
      this.closeQuestionOnFinish(runId);
      this.host.move(runId, 'accept-review');
      this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: 'review accepted — finished without a PR' });
      return true;
    }
    return false;
  }

  /** Persist the human's authority before settling obligations or closing a live session. */
  private acceptRootRequestFinish(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (!isFamilyRecord(run) || !hasFinishablePendingObligations(this.context.store, runId)) return;
    this.context.store.commitDelegation([{ id: runId, delegation: { ...run.delegation, finishRequestedAt: new Date().toISOString() } }]);
    this.host.reconcileWorkerWaits(runId);
  }

  /** Finish ends the task, so an unanswered question is closed rather than left answerable on a
   * finished run (hearsay-tools/cezarion#1260). A root with workers never gets here with one pending:
   * its Finish is refused until the question is answered. A question card closes unanswered too
   * (`closeOnFinish`, hearsay-tools/squawk#5226). */
  private closeQuestionOnFinish(runId: string): void {
    this.host.closeCardsOnFinish(runId);
    const askSeq = this.completionGateHost.pendingHumanAskSeq(runId);
    if (askSeq !== undefined) {
      this.host.retireQuestionNotice?.(runId, askSeq);
      this.host.closeAsk(runId, { type: 'human-ask-closed', askSeq, reason: 'finish' });
    }
  }
}

/** The only writer of `doneAccepted` (ADR 0064): an accepted `squawk_done`, committed before the
 *  tool answers, so a restart still finishes the run on it. The last event, the waits and the last
 *  agent input then (`factsAtDone`) order what is new to the done. A done that replaces one still on record keeps its spent
 *  free turn, so calling done again earns no second free delivery. */
function recordDoneAccepted(store: RunWrites & RunLookup, facts: TranscriptFactsPort, runId: string, done: { session: string; at: string; summary?: string | undefined }): void {
  const run = store.getRun(runId);
  if (!run) return;
  store.commitOutcome(runId, { kind: 'done-accepted', done: { session: done.session, at: done.at, seq: facts.transcriptFacts(runId).lastSeq, ...factsAtDone(run),
    ...(done.summary === undefined ? {} : { summary: done.summary }), ...(run.doneAccepted?.freeTurn ? { freeTurn: true as const } : {}) } });
}

/** An agent question registered in this turn: open, and not yet shown (no `askSeq`). */
function askedThisTurn(run: RunRecord): boolean {
  return WAIT_KINDS.human.select(openWaits(run)).some(wait => wait.source !== 'cezar' && wait.askSeq === undefined);
}

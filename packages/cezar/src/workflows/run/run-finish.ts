import { existsSync } from 'node:fs';
import type { AgentToolCallMeta } from '../../core/agent-runner.ts';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, waitDeliveryLabel } from './wait-kinds.ts';
import { batchWakeSource, chargeWake, turnsAtStart, wakeBudgetSpent, wakeSourceOf, type WakeCharge } from './wake-budget.ts';
import { type DoneErrorCode, type DoneOwedInput } from '@open-mercato/cezar-contract/waits';
import { squawkDoneRequestSchema, type SquawkDoneRequest, type SquawkDoneAnswer } from '@open-mercato/cezar-contract/wait-tools';
import type { RunRecord } from '../../runs/store.ts';
import type { RunLookup, RunWrites, TranscriptFactsPort } from '../../runs/ports.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import { doneErrorMessage, doneInputPendingMessage, REPORT_REMINDER } from '../../ci-wait/errors.ts';
import {
  evaluateCompletionObligations,
  hasFinishablePendingObligations,
  monitorsAnyLiveObligation,
} from '../../core/completion-obligation-registry.ts';
import { projectLogins } from '../../core/project-forge-login.ts';
import { hasRegisteredRunProcess } from '../../core/process-usage.ts';
import { worktreeDiff } from '../../git-worktree.ts';
import { reviewGateEnabled } from '../../runs/review-gate.ts';
import { familyRecordOf, finishing, hasWorkers, isFamilyRecord, isRootTask, supervisorIdOf } from '../../runs/task-rights.ts';
import { completionWorkerIds, holdsCompletionGate, isLiveWorker, supervisedRunsOf } from '../../runs/supervised.ts';
import { recordRequestRefusal, rootCompletionRefusal, startCompletionCycle, type CompletionRefusal } from '../completion-policy.ts';
import type { ActiveRun } from '../active-run.ts';
import type { WorkflowDef, WorkflowStepDef } from '../types.ts';
import { chargesBudget, openWaitList, openWaits, resolvedWaits, waitInputId } from '../waits.ts';
import { chargedIf } from '../outcome-batches.ts';
import { WAKE_DELIVERY_CAP_NOTE, WAKE_SESSION_CLOSED_ERROR } from './constants.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import { clearIdleTimer, clearAutosaveTimer } from './input-timers.ts';
import { hasPendingHumanAsk, hasUnansweredHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { hasOpenAgentQuestion } from './question-cards.ts';
import { formatAgentInput } from './input-batch.ts';
import { timerWakes, withFailuresCleared } from './wake-ledger.ts';
import { parentReadiness } from './supervisor-readiness.ts';
import { isTaskExecutionEnded } from './task-execution-ended.ts';
import { atContinue, atTaskHead, narrowReviewConfig } from './launch-read-resolver.ts';
import { settlesAsDone } from './steps.ts';
import { executionBlockedByRootFinish, isDisposedDelegatedRun, preserveRunAfterDisposal } from './run-guards.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { demoteRecoveredNativeCards } from './saved-ask-conversion.ts';
import {
  ciWorkflowResumeStepIndex,
  isSyntheticContinuation,
  waitingBeforeFinalWorkflowStep,
  waitingWorkflowStepIndex,
  workflowStartIndex,
} from './workflow-position.ts';
import * as stepDecisions from './step-decisions.ts';
import { retireDoneAccepted, type TurnSettler } from './turn-settler.ts';
import { findMergeInFlightStandingWatch, prKeyOfWait } from './pr-watch-obligation.ts';
import { activeDeliveryIds, factsAtDone, owedAtDone, selectDeliverableAtDone } from './done-accepted.ts';
import { nudgeHeldRunning, type TurnNudges } from './turn-nudges.ts';
import type { ContinuationClose, FacadeHost, PendingContinuation, RunModuleContext, SessionTurn, StepLoop } from './types.ts';
import type { RunLine } from './run-line.ts';
import type { HumanWaits } from './human-waits.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import type { WorktreeAutosave } from './worktree-autosave.ts';
import type { AutoResumeScheduler } from './auto-resume.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { ContinuationAcceptance } from './continuation-acceptance.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { QuestionCards } from './question-card-actions.ts';
import { terminalScratchDisposition, type TaskCleanup } from './task-cleanup.ts';
import type { RunMemory } from './run-memory.ts';

export { terminalScratchDisposition };

const NO_OPEN_SESSION = 'no open session';

/** Settled for good: unlike `review`, these leave no Finish to accept. */
const hasEnded = (status: RunRecord['status'] | undefined): boolean => status === 'done' || status === 'failed' || status === 'cancelled';

export function sessionCloseKeepsWaiting(
  input: { readonly cancelled: boolean; readonly incomplete: boolean; readonly idleClosed: boolean | undefined },
  workflowAsk: () => boolean,
): boolean {
  return !input.cancelled && !input.incomplete && (input.idleClosed || workflowAsk());
}

/** The completion gate holds a family root, a worker that started a worker, and any task that
 *  supervises at least one run (`supervisedRunsOf`): the same gate for every supervisor. */
export function gatesCompletion(context: RunModuleContext, run: RunRecord | undefined): run is RunRecord {
  return holdsCompletionGate(run, familyRecordOf(run, id => context.store.getRun(id)), context.store);
}

export type RunFinishFacade = Pick<
  FacadeHost,
  'active' | 'isActive' | 'dropActive' | 'reconcileWorkerWaits'
>;

export interface RunFinishPeers {
  readonly waitEngine: WaitEngine;
  readonly humanWaits: Pick<HumanWaits, 'holdsAgentWaits' | 'surfaceHumanWait' | 'withdrawSquawkHumanWaits'>;
  readonly workerQuestions: Pick<WorkerQuestions, 'unansweredQuestions' | 'supersedeWorkerFallback' | 'noticeParkedWorker'>;
  readonly questionSettlement: Pick<QuestionSettlement, 'closed'>;
  readonly worktreeAutosave: Pick<WorktreeAutosave, 'saveWorktree' | 'autosaveCleanupBlocker'>;
  readonly line: Pick<RunLine, 'enqueueContinuation' | 'unmarkStarting' | 'leavePool' | 'park' | 'releaseSlot'>;
  readonly autoResumeScheduler: Pick<AutoResumeScheduler, 'holdFailure' | 'armHeldResume'>;
  readonly workerExecutions: Pick<TaskExecutions, 'has'>;
  readonly continuationAcceptance: Pick<ContinuationAcceptance, 'generation'>;
  readonly wakeAdmission: Pick<WakeAdmission, 'automaticWakes' | 'cancelAutomaticAtCap' | 'retireEmptyWake' | 'closingWakeDecision' | 'cleanCloseFailsDelivery' | 'queueWaitWake' | 'owesWake'>;
  readonly turnSettler: Pick<TurnSettler, 'settleTurn' | 'boundaryTurn'>;
  readonly turnNudges: Pick<TurnNudges, 'queueCompletionRefusal'>;
  readonly questionCards: Pick<QuestionCards, 'closeCardsOnFinish'>;
  readonly taskCleanup: Pick<TaskCleanup, 'reapTerminalScratch' | 'enforceRetention'>;
  readonly memory: Pick<RunMemory, 'forgetExecution' | 'releaseIfEnded'>;
}

export class RunFinish {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: RunFinishFacade,
    private readonly peers: RunFinishPeers,
    private readonly maxAutoContinues = 40,
    private readonly wakeSessionClosedError = WAKE_SESSION_CLOSED_ERROR,
    private readonly wakeDeliveryCapNote = WAKE_DELIVERY_CAP_NOTE,
  ) {}

  // ---- Completion gate reads ----------------------------------------------

  private pendingAskSeq(runId: string): number | undefined {
    return pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
  }

  private hasUnansweredAsk(runId: string): boolean {
    return hasUnansweredHumanAsk(runId, this.facade.active, id => this.pendingAskSeq(id));
  }

  private waitingWorkflowStepIndex(run: RunRecord): number {
    return waitingWorkflowStepIndex(run, isSyntheticContinuation, ciWorkflowResumeStepIndex);
  }

  private waitingBeforeFinalStep(run: RunRecord): boolean {
    return waitingBeforeFinalWorkflowStep(run, isSyntheticContinuation, record => this.waitingWorkflowStepIndex(record));
  }

  /** Unanswered questions on supervised tasks: routed worker questions plus any live supervised task
   *  with an open non-routed `pendingAsk` (spec 2026-12-03-task-supervisor § 4.2(a)). */
  private supervisedQuestions(runId: string): { workerId: string; askSeq?: number | undefined; messageId?: string | undefined }[] {
    const questions = [...this.peers.workerQuestions.unansweredQuestions(runId)];
    const seen = new Set(questions.map(q => q.workerId));
    for (const child of supervisedRunsOf(this.context.store, runId)) {
      if (!isLiveWorker(child) || seen.has(child.id)) continue;
      const ask = this.context.store.transcriptFacts?.transcriptFacts(child.id)?.pendingAsk;
      if (ask && ask.routedMessageId === undefined) {
        questions.push({ workerId: child.id, askSeq: ask.seq });
        seen.add(child.id);
      }
    }
    return questions;
  }

  private evaluateObligationsForRun(runId: string, run: RunRecord, humanFinish: boolean) {
    const active = this.facade.active.get(runId);
    const boundary = active?.boundary;
    const session = active?.liveSession.session;
    const stepScoped = Boolean(session && boundary?.nextStep?.session === session);
    return evaluateCompletionObligations({
      runId,
      run,
      logins: projectLogins(this.context.repoRoot, this.context.home),
      store: this.context.store,
      humanFinish,
      stepScoped,
      incomingRefused: !!boundary?.incomingRequestRefused,
      sentRefused: !!boundary?.sentRequestRefused,
      ...(boundary?.refusedOnceCodes ? { refusedOnceCodes: boundary.refusedOnceCodes } : {}),
    });
  }

  parentCompletionBlockers(runId: string) {
    const parent = this.context.store.getRun(runId);
    if (!parent || parent.delegation?.role === 'invalid') return [];
    const family = familyRecordOf(parent, id => this.context.store.getRun(id));
    const supervised = supervisedRunsOf(this.context.store, runId);
    if (!family && supervised.length === 0) return [];
    const supervisedById = new Map(supervised.map(run => [run.id, run]));
    const workerIds = [...new Set([
      ...(family ? completionWorkerIds(this.context.store.queries, parent, family) : []),
      ...supervised.map(run => run.id),
    ])];
    // A legacy snapshot is read by its reference in the family record. Without one there is nothing
    // to read, and each lookup would decode the whole family record again.
    const legacyResultIds = new Set(family?.delegation.results?.map(entry => entry.workerId));
    return parentReadiness(parent, family, workerIds.map(workerId => {
      const run = this.context.store.getRun(workerId) ?? supervisedById.get(workerId);
      const terminated = run ? isTaskExecutionEnded(run, this.context.store, id => this.facade.isActive(id)) : false;
      return {
        workerId,
        run,
        terminated,
        result: !run && family ? this.context.store.taskResults.read(workerId, { scope: 'deleted', parentId: family.id })?.result : undefined,
        legacyResult: run && family && legacyResultIds.has(workerId) ? this.context.store.taskResults.read(workerId, { scope: 'legacy', parentId: family.id })?.result : undefined,
      };
    }));
  }

  /** A settled-but-uncollected result is work for the parent, not a live worker.
   * Keep the private termination proof: a public terminal status can precede exit. */
  hasLiveWorkers(runId: string): boolean {
    return this.parentCompletionBlockers(runId).some(blocker =>
      blocker.reason === 'outstanding' && supervisorIdOf(this.context.store.getRun(blocker.workerId)) === runId,
    );
  }

  /** Live workers keep a turn end monitoring unless the agent already waits on workers: an open
   *  worker entry is the wait, so no implicit re-check timer goes beside it (hearsay-tools/cezarion#1235). */
  monitorsLiveWorkers(runId: string): boolean {
    const run = this.context.store.getRun(runId);
    const open = openWaits(run ?? {});
    const waitingOnWorkers = (WAIT_KINDS.task?.select(open) ?? []).some((wait) => wait.relation === 'supervised')
      || (run !== undefined && monitorsAnyLiveObligation(run));
    return this.hasLiveWorkers(runId) && !waitingOnWorkers;
  }

  completionRefusal(runId: string, options?: { humanFinish?: boolean }): CompletionRefusal | undefined {
    const run = this.context.store.getRun(runId);
    if (!run) return undefined;
    const humanFinish = options?.humanFinish ?? false;
    if (gatesCompletion(this.context, run)) {
      const core = rootCompletionRefusal({
        questions: this.supervisedQuestions(runId),
        blockers: this.parentCompletionBlockers(runId),
      });
      if (core) return core;
    }
    const blocker = this.evaluateObligationsForRun(runId, run, humanFinish);
    if (!blocker) return undefined;
    return {
      code: blocker.code,
      message: blocker.message,
      workers: [],
      liveWorkerIds: [],
      ...(blocker.requestIds?.length ? { requestIds: [...blocker.requestIds] } : {}),
      ...(blocker.oncePerCycle ? { oncePerCycle: true } : {}),
      ...(blocker.registerAutoWait ? { registerAutoWait: blocker.registerAutoWait } : {}),
    };
  }

  private delegationFinishBlockedReason(runId: string): string | undefined {
    const parent = this.context.store.getRun(runId);
    if (!parent) return undefined;
    // A root without workers or supervised tasks finishes like any task (hearsay-tools/cezarion#2784):
    // every task is a root once its first session is provisioned, and these rules protect supervised
    // work, not a lone task.
    const hasSupervised = hasWorkers(parent) || supervisedRunsOf(this.context.store, runId).length > 0;
    if (hasSupervised) {
      // An open question card counts as a pending question here (spec R9).
      if (hasOpenAgentQuestion(parent) || hasPendingHumanAsk(runId, id => this.pendingAskSeq(id)) || this.facade.active.get(runId)?.boundary.pendingHumanAsk) {
        return 'Answer the pending human question before finishing.';
      }
      const questions = this.supervisedQuestions(runId);
      if (questions.length) return `Answer your workers' questions before finishing: ${questions.map(q => q.workerId).join(', ')}`;
      const blockers = this.parentCompletionBlockers(runId);
      if (blockers.length) {
        return `Workers must finish or be stopped, prove termination, and have their latest results collected before finishing: ${blockers.map(b => `${b.workerId} (${b.reason})`).join(', ')}`;
      }
    }
    return this.evaluateObligationsForRun(runId, parent, true)?.message;
  }

  /** The read-only verdict and explicit Finish share this decision. Operational failures
   * (for example a failed durable write) are still handled at execution time. */
  private finishDecision(runId: string): { action: 'session' | 'root' | 'waiting' | 'review' } | { reason: string; warn?: boolean } {
    const blocked = this.delegationFinishBlockedReason(runId);
    if (blocked) return { reason: blocked, warn: true };
    if (this.facade.active.get(runId)?.liveSession.sessionLive) return { action: 'session' };
    const run = this.context.store.getRun(runId);
    if (run?.status === 'waiting' && !hasRegisteredRunProcess(runId) && !this.facade.isActive(runId) && isRootTask(run)) {
      if (this.waitingBeforeFinalStep(run)) {
        return { reason: 'Continue the remaining workflow steps before finishing.' };
      }
      return { action: isFamilyRecord(run) ? 'root' : 'waiting' };
    }
    if (run?.status === 'review' && !this.facade.isActive(runId)) return { action: 'review' };
    return { reason: NO_OPEN_SESSION };
  }

  /** The verdict every task read carries. Each cold worker is decoded once. */
  finishBlockedReason(runId: string): string | undefined {
    // An ended task has nothing to finish, whatever its workers say. Its family is not held in
    // memory, and decoding it can take half a second, so the answer comes before the worker reads.
    // An explicit `finish` still reads them: it refuses too, and logs which workers are open.
    if (hasEnded(this.context.store.getRun(runId)?.status) && !this.facade.isActive(runId)) return NO_OPEN_SESSION;
    const decision = this.context.store.queries.withReadCache(() => this.finishDecision(runId));
    return 'reason' in decision ? decision.reason : undefined;
  }

  /** Human Finish keeps the worker guarantees and bypasses obligations marked `bypassOnHumanFinish`. */
  completionMayPass(runId: string, explicitHumanFinish = false): boolean {
    const run = this.context.store.getRun(runId);
    const humanFinish = explicitHumanFinish || this.facade.active.get(runId)?.liveSession.finishRequested || finishing(run);
    if (!humanFinish) return !this.completionRefusal(runId);
    if (this.parentCompletionBlockers(runId).length > 0) return false;
    return !run || !this.evaluateObligationsForRun(runId, run, true);
  }

  /** A refusal `queueCompletionRefusal` queued and the run has not received yet. */
  owesCompletionRefusal(runId: string): boolean {
    return !!this.context.store.getRun(runId)?.agentInputs?.some(input => !input.deliveredAt && input.purpose === 'completion-refusal');
  }

  private owesDoneWake(runId: string): boolean {
    const run = this.context.store.getRun(runId);
    return !!run?.doneAccepted && this.peers.wakeAdmission.owesWake(run);
  }

  /** A closing session leaves the run something to reopen for: an agent wait, or a refusal queued
   *  for it (hearsay-tools/cezarion#1301). A refusal takes a wait's bounded delivery retry, so a
   *  session that keeps closing before it is submitted stops at `MAX_WAKE_DELIVERY_ATTEMPTS`
   *  instead of reaching the success path, which would queue the refusal again. */
  holdsClosingWakes(runId: string): boolean {
    return this.peers.humanWaits.holdsAgentWaits(runId) || this.owesCompletionRefusal(runId) || this.owesDoneWake(runId);
  }

  // ---- squawk_done & operator Finish --------------------------------------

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
   * and uncollected results, then the registered completion obligations. The turn end re-checks the completion gate (`deferParentCompletion`).
   */
  acceptDone(runId: string, generation: string, request: SquawkDoneRequest, signal?: AbortSignal): SquawkDoneAnswer {
    const parsed = squawkDoneRequestSchema.parse(request);
    const state = this.facade.active.get(runId);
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
    return doneAnswer(this.context.store.getRun(runId) ?? liveRun, state!);
  }

  /** hearsay-tools/squawk#5865: the live session decides who called from the runner's own data. A
   *  caller it cannot identify counts as the session's agent. The refusal changes nothing in the run. */
  refuseSubagentDone(runId: string, generation: string, meta: AgentToolCallMeta): SquawkDoneAnswer | undefined {
    const live = this.facade.active.get(runId)?.liveSession;
    if (live?.ciGeneration !== generation || !live.session?.isSubagentToolCall?.(meta)) return undefined;
    console.warn('[hsq] squawk_done refused: native_subagent');
    return { ok: false, code: 'native_subagent', message: doneErrorMessage('native_subagent') };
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
    if (executionBlockedByRootFinish(this.context.store, run)) return this.refuseDone(runId, 'root_finish_pending', doneErrorMessage('root_finish_pending'));
    // The answer a continuation opened with is not a pending question while its turn runs.
    // A squawk_ask this turn registered is pending too, before its turn end shows it
    // (hearsay-tools/cezarion#2442).
    if (state.boundary.pendingHumanAsk || this.hasUnansweredAsk(runId) || askedThisTurn(run)) {
      return this.refuseDone(runId, 'human_question_pending', doneErrorMessage('human_question_pending'));
    }
    return undefined;
  }

  /** Cancel resolved charging waits when the automatic-wake budget is already spent, matching
   *  `cancelCappedTimersBeforeFlush` before `acceptDone` delivers ready input. */
  private cancelCappedWaitsAtDone(runId: string, state: ActiveRun, run: RunRecord): RunRecord {
    const active = activeDeliveryIds(state);
    const charging = resolvedWaits(run).filter(wait => !active.has(waitInputId(wait)) && chargesBudget(wait));
    if (!charging.length) return run;
    const turns = this.peers.wakeAdmission.automaticWakes(runId);
    const capped = charging.filter(wait => wakeBudgetSpent(run, wakeSourceOf(wait), turns, this.maxAutoContinues, timerWakes(run, state.inputState)));
    if (!capped.length) return run;
    this.peers.wakeAdmission.cancelAutomaticAtCap(runId, capped);
    return this.context.store.getRun(runId) ?? run;
  }

  /** Deliver ready `wait_result` and `queued` items directly inside an `input_pending` refusal
   *  (hearsay-tools/squawk#4697), committing receipts and wait retirement atomically while keeping
   *  `in_flight` and `unread` harness items guarded in `owed`. */
  private deliverPendingAtDone(runId: string, state: ActiveRun, run: RunRecord, owed: DoneOwedInput[]): SquawkDoneAnswer {
    const batch = selectDeliverableAtDone(run, state, input => formatAgentInput(input, this.context.store.conversations), { workerStatus: this.peers.waitEngine.workerStatus });
    if (!batch.items.length) return this.plainInputPendingRefusal(runId, owed);
    const at = new Date().toISOString();
    const source = batchWakeSource(batch.chargingWaits);
    const charge = batch.chargingWaits.length ? chargeWake(run, source, this.maxAutoContinues, turnsAtStart(run, source)) : undefined;
    const outcomes = withFailuresCleared(this.context.store, runId, [
      { kind: 'delivered', inputIds: batch.inputIds, at },
      { kind: 'consumed', inputIds: batch.inputIds, at },
      ...chargedIf(charge),
    ], batch.inputIds, [state.inputState.openingWake, state.inputState.agentInputFlight], batch.resolvedIds.length > 0);
    try { this.context.store.commitOutcome(runId, outcomes); }
    catch { return this.plainInputPendingRefusal(runId, owed); }
    this.finishDirectDelivery(runId, state, batch, charge);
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

  private finishDirectDelivery(runId: string, state: ActiveRun, batch: ReturnType<typeof selectDeliverableAtDone>, charge: WakeCharge | undefined): void {
    // Receipts are already durable in SQLite: post-commit bookkeeping errors must never hide the
    // committed payload from the agent or turn the refusal into `unavailable`.
    const step = (label: string, fn: () => void) => {
      try { fn(); }
      catch (error) { console.warn(`[hsq] squawk_done post-commit ${label} failed: ${error instanceof Error ? error.message : String(error)}`); }
    };
    if (charge !== undefined) {
      step('wake-note', () => {
        this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `automatic ${waitDeliveryLabel(batch.chargingWaits)} wake-up (${charge.label})` });
      });
    }
    if (this.context.store.getRun(runId)?.doneAccepted) {
      step('retire-done', () => retireDoneAccepted(this.context.store, runId, 'reconsidered', 'input pending at squawk_done'));
    }
    if (batch.hasCycleResetInput) step('completion-cycle', () => startCompletionCycle(state));
    step('reconcile', () => this.facade.reconcileWorkerWaits());
    step('retire-wake', () => this.peers.wakeAdmission.retireEmptyWake(runId));
  }

  deferParentCompletion(runId: string, humanFinish = false): boolean {
    const gate = this.completionGate(runId, humanFinish);
    if (gate === 'accept') return false;
    const state = this.facade.active.get(runId);
    // Mid-turn, the live turn end takes its done to the gate itself, behind owed input and waits.
    if (typeof gate === 'object' && state?.liveSession.session && state.boundary.atTurnBoundary === state.liveSession.session) {
      this.peers.turnSettler.settleTurn(runId, state, 'gate', this.peers.turnSettler.boundaryTurn(runId, state, state.liveSession.session, true), gate);
    }
    return true;
  }

  /** The completion gate for a root's done: `accept`; a refusal a live session takes as its turn
   *  end's (`settleTurn`); or `held` when the gate settled it itself: a stopped root, a refusal
   *  queued for a closed session, or a pending human question that parks for the user. */
  completionGate(runId: string, humanFinish = false): 'accept' | 'held' | CompletionRefusal {
    let parent = this.context.store.getRun(runId);
    if (!parent) return 'accept';
    const gated = gatesCompletion(this.context, parent);
    // A late success callback has no authority to reopen a stopped/reviewing root or gated supervisor.
    if (['done', 'review', 'failed', 'cancelled'].includes(parent.status)) return gated ? 'held' : 'accept';
    const state = this.facade.active.get(runId);
    const hasSupervised = hasWorkers(parent) || supervisedRunsOf(this.context.store, runId).length > 0;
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
    if (refusal) { this.peers.turnNudges.queueCompletionRefusal(runId, refusal); return 'held'; }
    // Every blocker but the pending human question is a refusal: the question parks for the user.
    this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: 'Completion blocked: answer the pending human question.' });
    this.context.store.move(runId, 'park', { finishedAt: undefined }, { stepId: state?.liveSession.currentStepId });
    this.context.store.persistence.flush();
    if (state) {
      clearIdleTimer(state);
      this.peers.line.leavePool(runId); this.peers.line.park(runId);
      this.peers.line.releaseSlot();
    }
    return 'held';
  }

  /** Only a task with supervised work keeps its pending question through completion
   *  (hearsay-tools/cezarion#2784): every task is a root once provisioned. */
  private familyQuestionPending(runId: string, hasSupervised: boolean, state: ActiveRun | undefined): boolean {
    if (!hasSupervised) return false;
    return hasPendingHumanAsk(runId, id => this.pendingAskSeq(id)) || !!state?.boundary.pendingHumanAsk;
  }

  /** Finish can arrive during continuation preflight. Retain its accepted
   * payload in the ordinary queue, releasing the slot without opening a session. */
  holdContinuationForRootFinish(runId: string, continuation: PendingContinuation, state?: ActiveRun): boolean {
    const run = this.context.store.getRun(runId);
    if (!run || !executionBlockedByRootFinish(this.context.store, run)) return false;
    this.requeueContinuation(runId, continuation, state);
    return true;
  }

  requeueContinuation(runId: string, continuation: PendingContinuation, state?: ActiveRun): void {
    this.peers.line.enqueueContinuation(runId, continuation, true);
    this.context.store.updateStep(runId, continuation.stepId, { status: 'pending' });
    this.context.store.move(runId, 'requeue');
    if (state) clearAutosaveTimer(state);
    this.peers.line.unmarkStarting(runId); this.facade.dropActive(runId);
  }

  async settleRequestedRootFinish(runId: string): Promise<void> {
    return this.context.work.track('settleRequestedRootFinish', this.settleRequestedRootFinishWork(runId));
  }

  private async settleRequestedRootFinishWork(runId: string): Promise<void> {
    try {
      const status = this.context.store.getRun(runId)?.status;
      if (status === 'review') { this.finish(runId); return; }
      if (status === 'running') this.context.store.move(runId, 'park');
      this.facade.reconcileWorkerWaits(runId);
      await this.settleSuccess(runId, true);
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
    const state = this.facade.active.get(runId);
    if (decision.action === 'session' && state?.liveSession.session) {
      try {
        this.peers.waitEngine.cancelAll(runId);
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
      try { this.context.store.commitRootFinishIntent(runId); this.facade.reconcileWorkerWaits(runId); }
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
      void this.settleSuccess(runId, false, undefined, true);
      return true;
    }
    if (decision.action === 'review') {
      try { this.acceptRootRequestFinish(runId); } catch { return false; }
      this.closeQuestionOnFinish(runId);
      this.context.store.move(runId, 'accept-review');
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
    this.facade.reconcileWorkerWaits(runId);
  }

  /** Finish ends the task, so an unanswered question is closed rather than left answerable on a
   * finished run (hearsay-tools/cezarion#1260). A root with workers never gets here with one pending:
   * its Finish is refused until the question is answered. A question card closes unanswered too
   * (`closeOnFinish`, hearsay-tools/squawk#5226). */
  private closeQuestionOnFinish(runId: string): void {
    this.peers.questionCards.closeCardsOnFinish(runId);
    const askSeq = this.pendingAskSeq(runId);
    if (askSeq !== undefined) this.peers.questionSettlement.closed(runId, askSeq, 'finish');
  }

  // ---- Terminal settlement & post-session teardown ------------------------

  /** A detail's finish verdict reads the live registries, and a session leaves them after its
   *  last write (the final autosave), so the cockpit's refetch on that write still saw "no open
   *  session" and hid Accept. Publish a resting run again once it is out of them
   *  (hearsay-tools/cezarion#1301). */
  republishFinishVerdict(runId: string): void {
    if (this.context.disposed() || this.facade.isActive(runId)) return;
    const status = this.context.store.getRun(runId)?.status;
    if (status === 'waiting' || status === 'review') this.context.store.runPins.republish(runId);
  }

  /** A clean process exit cannot complete a workflow still blocked on a question.
   * Keep its existing durable waiting step so Continue can resume the tail. Squawk's fallback
   * question on a worker is not one: the clean exit supersedes it, so the workflow goes on as the
   * plain park it replaced did (hearsay-tools/cezarion#1301). */
  supersedeFallbackThenWorkflowAsk(runId: string, state: ActiveRun): boolean {
    if (!state.liveSession.finishRequested) this.peers.workerQuestions.supersedeWorkerFallback(runId);
    const run = this.context.store.getRun(runId);
    return !state.liveSession.finishRequested && !!run && (hasOpenAgentQuestion(run) || hasPendingHumanAsk(runId, id => this.pendingAskSeq(id))) &&
      this.waitingBeforeFinalStep(run);
  }

  /**
   * Whether a step session closed without its done while a later step waits (hearsay-tools/cezarion#1620).
   * It reads the done `closeAsDone` recorded; callers clear the consumed mark. Finish is an explicit stop, settled as before.
   */
  stepLeftOpen(state: ActiveRun, stepId: string, next: WorkflowStepDef | undefined): boolean {
    const completed = state.boundary.completedStepId === stepId;
    return !!next && !completed && !state.liveSession.finishRequested;
  }

  /** Consume the completion mark only when Continue reaches its completion check. */
  private continuationLeftOpen(state: ActiveRun, stepId: string, next: WorkflowStepDef | undefined): boolean {
    if (state.liveSession.cancelled) return false;
    const open = this.stepLeftOpen(state, stepId, next);
    transitionTurnBoundary(state, { kind: 'done-step-consumed', phase: 'consumed', session: state.liveSession.session });
    return open;
  }

  /** A resumed earlier step that closed without a done stays open: its workflow step, not the Continue's own. */
  async settleIncompleteContinuation(runId: string, stepId: string): Promise<void> {
    const resumed = this.context.store.getRun(runId);
    const source = resumed ? atContinue.resumedStep(resumed, () => this.waitingWorkflowStepIndex(resumed)) : undefined;
    await this.settleIncompleteStep(runId, source?.id ?? stepId);
  }

  /** Settle a Continue whose session closed without a fault: undelivered wakes, a Stop, a step left
   *  open, a done, or an idle close. Returns the settlement to wait for, or undefined when it
   *  completed without yielding. */
  settleClosedContinuation(
    runId: string,
    state: ActiveRun,
    stepId: string,
    sink: UiEventSink,
    resumedNext: WorkflowStepDef | undefined,
    close: ContinuationClose,
  ): Promise<void> | undefined {
    if (this.holdsClosingWakes(runId) && !state.liveSession.cancelled) {
      this.settleClosingWakes(runId, state, stepId, sink);
      return undefined;
    }
    if (!state.liveSession.cancelled) {
      this.context.store.updateRun(runId, { continuationMessage: undefined });
      this.context.store.persistence.flush();
    }
    sink.sessionEnded(state.liveSession.cancelled ? 'cancelled' : 'end_turn');
    if (this.context.store.getRun(runId)?.status === 'done') return undefined;
    const incomplete = this.continuationLeftOpen(state, stepId, resumedNext);
    const kind = stepDecisions.continuationCloseKind(state.liveSession.cancelled, incomplete,
      sessionCloseKeepsWaiting({ get cancelled() { return state.liveSession.cancelled; }, get incomplete() { return incomplete; },
        get idleClosed() { return state.boundary.idleClosed; } }, () => this.supersedeFallbackThenWorkflowAsk(runId, state)));
    if (kind === 'cancelled') {
      this.settleCancelledContinuation(runId, stepId);
      return undefined;
    }
    if (kind === 'incomplete') return this.settleIncompleteContinuation(runId, stepId);
    if (kind === 'done') return this.settleDoneContinuation(runId, state, stepId, close);
    return this.settleIdleClosedRun(runId, state);
  }

  /** The session closed with wakes it still holds: park the run, or fail it when their delivery
   *  failed. */
  settleClosingWakes(runId: string, state: ActiveRun, stepId: string, sink: UiEventSink): void {
    sink.sessionEnded('end_turn');
    // A clean close after a delivery attempt that leaves results undelivered is a failed delivery too.
    const delivery = this.peers.wakeAdmission.closingWakeDecision(
      runId,
      true,
      false,
      this.peers.wakeAdmission.cleanCloseFailsDelivery(runId, state) ? this.wakeSessionClosedError : undefined,
    );
    if (delivery === 'park') {
      // No turn end will show a human wait this session registered (hearsay-tools/cezarion#1234).
      this.peers.humanWaits.surfaceHumanWait(runId, state);
      this.context.store.move(runId, 'park-closing-wakes');
      return;
    }
    this.context.store.updateStep(runId, stepId, { status: 'failed', error: this.wakeSessionClosedError, finishedAt: new Date().toISOString() });
    this.context.store.eventLog.appendEvent(runId, { type: 'step-end', stepId, status: 'failed' });
    this.context.store.move(runId, 'fail', { error: `continue failed: ${this.wakeSessionClosedError}` });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: `continue failed — ${this.wakeSessionClosedError}` });
    this.context.store.eventLog.appendEvent(runId, { type: 'note', message: this.wakeDeliveryCapNote });
  }

  /** A Stop ended the Continue's session: cancel its step and the run. */
  settleCancelledContinuation(runId: string, stepId: string): void {
    this.context.store.updateStep(runId, stepId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    this.context.store.move(runId, 'cancel');
  }

  /** The Continue's step is done: queue the workflow from its `start` cursor (a Continue that
   *  repaired what stopped the next step, hearsay-tools/squawk#1621), settle the workflow step it
   *  resumed, or settle the run. Returns the settlement to wait for, or undefined when it queued
   *  the workflow remainder. */
  settleDoneContinuation(runId: string, state: ActiveRun, stepId: string, close: ContinuationClose): Promise<void> | undefined {
    this.context.store.updateStep(runId, stepId, { status: 'done', finishedAt: new Date().toISOString() });
    this.context.store.eventLog.appendEvent(runId, { type: 'step-end', stepId, status: 'done' });
    const completed = this.context.store.getRun(runId);
    const workflow = completed ? atContinue.storedWorkflow(completed) : undefined;
    if (!completed || !workflow) return this.succeedContinuation(runId);
    const startIndex = workflowStartIndex(completed, workflow);
    if (startIndex >= 0) return this.queueWorkflowRemainder(runId, state, completed, workflow, startIndex, close);
    const waitingIndex = this.waitingWorkflowStepIndex(completed);
    if (waitingIndex >= 0) return this.settleResumedWorkflowStep(runId, state, stepId, completed, workflow, waitingIndex, close);
    return this.succeedContinuation(runId);
  }

  /** The Continue finished the workflow step it resumed: queue the workflow remainder, or settle
   *  the run when none is left or Finish was requested. */
  settleResumedWorkflowStep(
    runId: string,
    state: ActiveRun,
    stepId: string,
    completed: RunRecord,
    workflow: WorkflowDef,
    waitingIndex: number,
    close: ContinuationClose,
  ): Promise<void> | undefined {
    const waitingStep = atContinue.workflowStep(workflow, waitingIndex)!;
    // The continuation succeeded, not the failed attempt it recovered.
    if (completed.workflowCursor?.mode !== 'resume' || waitingStep.id !== completed.workflowCursor.stepId) {
      this.context.store.updateStep(runId, waitingStep.id, { status: 'done', finishedAt: new Date().toISOString() });
      this.context.store.eventLog.appendEvent(runId, { type: 'step-end', stepId: waitingStep.id, status: 'done' });
    }
    return this.queueWorkflowRemainder(runId, state, completed, workflow, waitingIndex + 1, close);
  }

  /** Queue the workflow from step `next`, which becomes the run's `start` cursor, or settle the run
   *  when no step is left or Finish was requested. */
  queueWorkflowRemainder(
    runId: string,
    state: ActiveRun,
    completed: RunRecord,
    workflow: WorkflowDef,
    next: number,
    close: ContinuationClose,
  ): Promise<void> | undefined {
    // Finish accepts this resumed step before the async settlement gate,
    // but must not launch the remaining workflow. A later cancellation
    // may cancel still-live steps, never this completed one (R30).
    if (!state.liveSession.finishRequested && next < atContinue.workflowLength(workflow)) {
      close.resumeWorkflow = atTaskHead.resumedPayload(workflow, next, atTaskHead.recoveryInput(completed));
      // The cursor holds the position until the step loop enters that step, so a setup that fails
      // first leaves it for the next Continue (hearsay-tools/squawk#1621).
      this.context.store.move(runId, 'requeue', {}, { stepId: atContinue.workflowStep(workflow, next)!.id, cursor: 'start' });
      // The workflow remainder is a crash boundary. Persist it before the
      // finally block awaits worktree autosave and installs its in-memory job.
      this.context.store.persistence.flush();
      return undefined;
    }
    return this.succeedContinuation(runId);
  }

  /** Settle the run after a successful Continue. */
  async succeedContinuation(runId: string): Promise<void> {
    await this.settleSuccess(runId);
  }

  /** The Continue's session failed, or its settlement threw: fail its step, then park the run
   *  when it still holds wakes, else fail it. */
  settleFailedContinuation(
    runId: string,
    state: ActiveRun,
    stepId: string,
    sink: UiEventSink,
    turn: SessionTurn,
    err: unknown,
  ): void {
    // Keep the provider failure that triggered teardown, even if teardown rejects.
    const message = turn.sessionError ?? state.inputState.agentInputError ?? (err instanceof Error ? err.message : String(err));
    sink.sessionEnded('error', message);
    this.context.store.updateStep(runId, stepId, { status: 'failed', error: message, finishedAt: new Date().toISOString() });
    this.peers.humanWaits.withdrawSquawkHumanWaits(runId);
    const delivery = this.peers.wakeAdmission.closingWakeDecision(runId, this.holdsClosingWakes(runId), state.liveSession.cancelled, message);
    if (delivery === 'park') {
      // Retain the wait and scheduler wake source while closing this attempt.
      // settleSuccess only completes running/waiting steps, so its failure is durable.
      this.peers.humanWaits.surfaceHumanWait(runId, state);
      this.context.store.eventLog.appendEvent(runId, { type: 'step-end', stepId, status: 'failed' });
      this.context.store.move(runId, 'park-closing-wakes', { error: `continue failed: ${message}` });
      return;
    }
    if (this.peers.autoResumeScheduler.holdFailure(runId, `continue failed: ${message}`)) return;
    this.context.store.move(runId, 'fail-continue', { error: `continue failed: ${message}` });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: `continue failed — ${message}` });
    if (delivery === 'capped') this.context.store.eventLog.appendEvent(runId, { type: 'note', message: this.wakeDeliveryCapNote });
  }

  /**
   * Settles the run once the step loop of `execute` ended: the final autosave, then the
   * cancelled, failed, incomplete-step, idle-closed or success settlement.
   */
  async settleExecution(runId: string, state: ActiveRun, loop: StepLoop): Promise<void> {
    // Final autosave: the task branch ends holding the finished state; on a branch the
    // agent checked out, the work stays uncommitted and a note says so (#1004).
    clearAutosaveTimer(state);
    await this.peers.worktreeAutosave.saveWorktree(runId, state, 'run finalize');

    if (preserveRunAfterDisposal(this.context.store, () => this.context.disposed(), runId, state) || this.context.store.getRun(runId)?.status === 'done') {
      clearIdleTimer(state);
      this.facade.dropActive(runId);
      return;
    }
    const settlement = stepDecisions.executionSettlementKind(state.liveSession.cancelled, loop.runError, loop.incompleteStepId,
      sessionCloseKeepsWaiting({ get cancelled() { return state.liveSession.cancelled; }, get incomplete() { return !!loop.runError || !!loop.incompleteStepId; },
        get idleClosed() { return state.boundary.idleClosed; } }, () => this.supersedeFallbackThenWorkflowAsk(runId, state)));
    if (settlement.kind === 'cancelled') {
      this.settleCancelledRun(runId);
    } else if (settlement.kind === 'failed') {
      this.settleFailedRun(runId, settlement.error, loop.deliveryCapped);
    } else if (settlement.kind === 'incomplete') {
      await this.settleIncompleteStep(runId, settlement.stepId);
    } else if (settlement.kind === 'idle') {
      await this.settleIdleClosedRun(runId, state);
      this.facade.dropActive(runId);
      return;
    } else {
      await this.settleSuccess(runId);
    }
    clearIdleTimer(state);
    this.facade.dropActive(runId);
  }

  /** The cancelled settlement: the run and its running and waiting steps become cancelled. */
  settleCancelledRun(runId: string): void {
    this.context.store.move(runId, 'cancel');
  }

  /** The failed settlement. A capped wake delivery adds the cap's note. */
  settleFailedRun(runId: string, runError: string, deliveryCapped: boolean): void {
    if (this.peers.autoResumeScheduler.holdFailure(runId, runError)) return;
    this.context.store.move(runId, 'fail', { error: runError });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: `run failed — ${runError}` });
    if (deliveryCapped) this.context.store.eventLog.appendEvent(runId, { type: 'note', message: this.wakeDeliveryCapNote });
  }

  /**
   * Diff-first review gate (spec 009), shared by `execute` and
   * `runContinuation`: a *successful* run whose worktree holds changes rests
   * at `review` instead of `done` — the user inspects the diff first, then
   * sends feedback back, opens a draft PR, or just finishes. Failed/cancelled
   * runs never enter review; no worktree or an empty diff means plain `done`.
   *
   * The gate is opt-in (open-mercato/cezar#489): the review park happens only when it is enabled
   * (`reviewGateEnabled` — config toggle over the `HSQ_REVIEW_GATE` env, default
   * OFF) AND the run is not autonomous. Autonomous runs — and runs with the gate
   * off — settle straight to `done`, leaving the diff in the worktree untouched.
   */
  async settleSuccess(runId: string, durableRootFinish = false, keepStepId?: string, humanFinish = false): Promise<void> {
    return this.context.work.track('settleSuccess', this.settleSuccessWork(runId, durableRootFinish, keepStepId, humanFinish));
  }

  private async settleSuccessWork(runId: string, durableRootFinish = false, keepStepId?: string, humanFinish = false): Promise<void> {
    const state = this.facade.active.get(runId);
    const continuationGeneration = this.peers.continuationAcceptance.generation(runId);
    if (this.deferParentCompletion(runId, humanFinish)) return;
    const run = this.context.store.getRun(runId);
    let review = false;
    if (run?.worktreePath && existsSync(run.worktreePath)) {
      review = await this.successNeedsReview(run, run.worktreePath, durableRootFinish);
    }
    // Diff/config I/O can race cancellation or a replacement execution. Re-read
    // the record before touching steps, and never settle another session's work.
    const current = this.context.store.getRun(runId);
    if (!current || this.successSuperseded(runId, current.status, state, continuationGeneration)) return;
    if (state?.liveSession.cancelled) {
      this.settleCancelledSuccess(runId);
      return;
    }
    // A worker's accepted continuation or a new child can defer parent completion.
    if (this.deferParentCompletion(runId, humanFinish)) return;
    if (durableRootFinish) {
      // A later explicit cancellation wins over a slow diff. Publication/cascade
      // follows the atomic terminal/step checkpoint, never the other way around.
      if (!this.context.store.move(runId, review ? 'succeed-root-review' : 'succeed-root')) return;
    } else {
      this.commitOrdinarySuccess(runId, review, keepStepId);
    }
    this.context.store.eventLog.appendEvent(runId, {
      type: 'lifecycle',
      message: review
        ? 'changes ready for review — send feedback, open a draft PR, or finish'
        : 'run finished',
    });
  }

  /**
   * Whether a successful run rests at `review`: its worktree holds a diff, the review gate is
   * on, and the run is not autonomous. A root finish cannot settle without a diff, so a failed
   * diff throws for it.
   */
  async successNeedsReview(run: RunRecord, worktreePath: string, durableRootFinish: boolean): Promise<boolean> {
    // An unresolved autosave may still own the real index. Conservatively
    // treat its retained work as reviewable without starting `git add -N`.
    const diff = this.peers.worktreeAutosave.autosaveCleanupBlocker(run.id)
      ? 'autosave cleanup pending'
      : await worktreeDiff(worktreePath, run.baseBranch ?? 'HEAD');
    if (durableRootFinish && diff.startsWith('(diff failed')) throw new Error('parent finish diff unavailable');
    const hasDiff = diff.trim().length > 0 && !diff.startsWith('(diff failed');
    const config = await narrowReviewConfig(this.context.repoRoot, this.context.home);
    return hasDiff && reviewGateEnabled(config) && run.autonomous !== true;
  }

  /** True when the success settlement must not write: the run is no longer live, a newer
   *  continuation started, or another execution replaced the one that began settling. */
  successSuperseded(
    runId: string,
    status: RunRecord['status'],
    state: ActiveRun | undefined,
    continuationGeneration: symbol | undefined,
  ): boolean {
    const active = this.facade.active.get(runId);
    // Disposal clears active, but cannot revoke an already accepted Finish/Stop.
    // A different active state is still a replacement, even after disposal.
    const disposedWithTerminalIntent = this.context.disposed() && active === undefined && (state?.liveSession.finishRequested || state?.liveSession.cancelled);
    return !['queued', 'running', 'waiting'].includes(status) ||
      this.peers.continuationAcceptance.generation(runId) !== continuationGeneration ||
      (active !== state && !disposedWithTerminalIntent);
  }

  /** A Stop accepted while the success settlement read the diff: the run and its running and
   *  waiting steps become cancelled, and a step keeps a finish time it already has. */
  settleCancelledSuccess(runId: string): void {
    this.context.store.move(runId, 'cancel');
  }

  /** The ordinary success path (not a root finish): the run as `review` or `done`. The exit
   *  settles an idle-closed Continue's intermediate steps with it (B5); a worker's incomplete
   *  earlier step stays `waiting`, since a parent resume re-enters it (hearsay-tools/cezarion#1620). */
  commitOrdinarySuccess(runId: string, review: boolean, keepStepId: string | undefined): void {
    this.context.store.move(runId, review ? 'succeed-review' : 'succeed', {}, { stepId: keepStepId });
  }

  /** Called only after session/process settlement. A refused nudge retained its
   * slot and running status until idle close; ordinary roots must now become
   * resumable. Previously parked roots and delegated lifecycle policy stay intact. */
  async settleIdleClosedRun(runId: string, state: ActiveRun): Promise<void> {
    const run = this.context.store.getRun(runId);
    if (run?.delegation?.role === 'worker') {
      await this.settleIdleClosedWorker(runId);
      return;
    }
    if (!run || !nudgeHeldRunning(state) || run.waits?.length || hasPendingHumanAsk(runId, id => this.pendingAskSeq(id))) return;
    for (const step of run.steps) {
      if (step.status === 'running') this.context.store.updateStep(runId, step.id, { status: 'waiting' });
    }
    this.context.store.move(runId, 'park');
    this.context.store.persistence.flush();
  }

  /** An ordinary owned worker cannot accept an inactive Continue. Once its
   * idle-closed process has ended, publish the same terminal outcome recovery
   * would produce so its parent can collect it. Explicit asks and worker waits
   * remain durable attention states. */
  async settleIdleClosedWorker(runId: string, keepStepId?: string): Promise<boolean> {
    // An idle close supersedes Squawk's fallback question, so the worker settles as its plain park
    // did (hearsay-tools/cezarion#1301).
    this.peers.workerQuestions.supersedeWorkerFallback(runId);
    const run = this.context.store.getRun(runId);
    if (run?.delegation?.role !== 'worker' || hasPendingHumanAsk(runId, id => this.pendingAskSeq(id))) return false;
    if (run.invalidAsk) {
      // The exit fails its running step and keeps the waiting one a parent resume re-enters (B11).
      this.context.store.move(runId, 'fail', { error: 'invalid structured question' });
      return true;
    }
    const finishedAt = new Date().toISOString();
    for (const step of run.steps) {
      if (settlesAsDone(step, keepStepId)) {
        this.context.store.updateStep(runId, step.id, { status: 'done', finishedAt });
      }
    }
    await this.settleSuccess(runId, false, keepStepId);
    return true;
  }

  /**
   * An earlier workflow step whose session closed without a done: a clean exit, an idle close, or
   * a Continue that resumed it and closed the same way (hearsay-tools/cezarion#1620). The step stays
   * `waiting` and the tail never starts. A root waits for Continue, which resumes the step. An owned
   * worker settles as a single-step task's close does, so its parent can collect it; the step stays
   * `waiting`, and a parent resume re-enters it. A question still pending keeps either one waiting.
   */
  async settleIncompleteStep(runId: string, stepId: string): Promise<void> {
    const run = this.context.store.getRun(runId);
    if (!run) return;
    for (const step of run.steps) if (step.status === 'running') this.context.store.updateStep(runId, step.id, { status: 'waiting' });
    // A failed attempt a continuation recovers stays failed: the resume cursor finds it as it is.
    if (run.steps.find(step => step.id === stepId)?.status !== 'failed') this.context.store.updateStep(runId, stepId, { status: 'waiting' });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', stepId, message: `step "${stepId}" ended without done — Continue to resume it` });
    if (run.delegation?.role === 'worker' && await this.settleIdleClosedWorker(runId, stepId)) return;
    this.context.store.move(runId, 'park');
    this.context.store.persistence.flush();
  }

  /** What a closed session leaves to do on the run, also for a disposed manager's run. */
  private afterSessionClosed(runId: string): void {
    // A native ask lives only on the session that opened it (hearsay-tools/squawk#5233): demote
    // surviving native cards before a wake opens a replacement session.
    if (!this.context.disposed()) demoteRecoveredNativeCards(this.context.store, this.peers.waitEngine, runId);
    // Open waits keep their watch or timer: their result reopens the run when it resolves. A
    // refusal queued for the closing session reopens it now (hearsay-tools/cezarion#1301).
    // A queued wake can pump before the usage-limit schedule. This is safe because
    // canQueueWaitWake refuses failed runs, while the schedule only acts on failed runs.
    if (!this.context.disposed() && (this.context.store.getRun(runId)?.waits?.length || this.owesCompletionRefusal(runId) || this.owesDoneWake(runId))) this.peers.wakeAdmission.queueWaitWake(runId);
    if (!this.peers.workerExecutions.has(runId) && this.context.store.getRun(runId)?.stopping) this.context.store.updateRun(runId, { stopping: undefined });
    this.republishFinishVerdict(runId);
    this.peers.memory.forgetExecution(runId);
  }

  afterDropActive(runId: string): void {
    this.afterSessionClosed(runId);
    if (isDisposedDelegatedRun(this.context.store, () => this.context.disposed(), runId)) return; // teardown above, no autonomous durable side effects
    // The run's slot is gone from busySlots() as of the deletes above — hand it
    // to the workspace's oldest queued run, in ANY project. Every terminal path
    // funnels through here, so this one call covers them all.
    // Same reasoning as retention below — every terminal path funnels through here, so the
    // usage-limit question ("did this run stop because the account is out of window, and when
    // does that window reopen?") is asked once, in one place, off the record the failing path
    // has already written. Nothing to do for any other outcome.
    //
    // BEFORE releasing the slot, and that order is the whole point: `releaseSlot` pumps every
    // manager, and a pump reads the hold off the records. Publishing the schedule afterwards
    // left a window — measured as exactly one extra task — where the queue saw a free slot and
    // an account that looked healthy, and started work that was already doomed.
    this.peers.autoResumeScheduler.armHeldResume(runId);
    try {
      this.peers.workerQuestions.noticeParkedWorker(runId);
    } catch (err) {
      console.warn(`[hsq] parked worker notice failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.peers.line.releaseSlot();
    // A run leaving the active registry may have reached a terminal transition
    // (done/review/failed/cancelled), increasing the finished-worktree count.
    // Enforce count-based retention (#483) here so a single hook covers every
    // terminal path. Fire-and-forget: retention must never delay or throw into
    // the lifecycle.
    void this.peers.taskCleanup.enforceRetention();
    // The reap throws on an unsealed process or a failing removal gate; the memory slot goes anyway.
    try {
      this.peers.taskCleanup.reapTerminalScratch(runId);
    } finally {
      this.peers.memory.releaseIfEnded(runId, () => this.context.store.getRun(runId), () => this.facade.isActive(runId));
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

/** What an accepted `squawk_done` finishes, and the report a root task still owes its reader. */
function doneAnswer(run: RunRecord, state: ActiveRun): Extract<SquawkDoneAnswer, { ok: true }> {
  const { nextStep } = state.boundary;
  const rest = {
    open_waits: openWaitList(run.waits ?? []),
    ...(isRootTask(run) && !run.report ? { reminder: REPORT_REMINDER } : {}),
  };
  if (nextStep && nextStep.session === state.liveSession.session) {
    return { ok: true, finishes: 'at_turn_end', completes: 'step', next_step: nextStep.label, ...rest };
  }
  const mergeWatch = findMergeInFlightStandingWatch(run);
  if (!mergeWatch?.watchId) return { ok: true, finishes: 'at_turn_end', completes: 'task', ...rest };
  return { ok: true, finishes: 'on_merge', completes: 'task', watch_id: mergeWatch.watchId, pr_key: prKeyOfWait(mergeWatch), ...rest };
}

/** An agent question registered in this turn: open, and not yet shown (no `askSeq`). */
function askedThisTurn(run: RunRecord): boolean {
  return WAIT_KINDS.human.select(openWaits(run)).some(wait => wait.source !== 'cezar' && wait.askSeq === undefined);
}

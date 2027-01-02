import { dispatchPermit } from '../../core/maintenance-admission.ts';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, waitPolicyForWait } from './wait-kinds.ts';
import { restartWakeBudget, timerLimitReached, wakeBudgetSpent, wakeLimitOf, wakeSourceOf } from './wake-budget.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { PrWatchTrigger } from '@open-mercato/cezar-contract/ci-wait';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { Wait, WaitingOn } from '@open-mercato/cezar-contract/waits';
import { computeWaitingOn } from '@open-mercato/cezar-contract/waiting-on';
import { hasBlockingOpenCard } from '@open-mercato/cezar-contract/cards';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import type { RunRecord } from '../../runs/store.ts';
import { hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import { parseUsageLimit } from '../../core/usage-limit.ts';
import { classifyProviderError } from '../../core/provider-error.ts';
import { noJitter, retryDelayMs, WAKE_RETRY_BACKOFF, type Backoff } from '../../core/retry-backoff.ts';
import { atContinue, atTaskHead } from './launch-read-resolver.ts';
import { chargesBudgetMessage, openWaits, resolvedWaits, waitInputId, waitKeepsSlot, waitResultText } from '../waits.ts';
import type { ActiveRun } from '../active-run.ts';
import type { DeliveryAttempt, InputDelivery } from './input-delivery.ts';
import { liveSubagents } from './subagent-waits.ts';
import { clearIdleTimer } from './input-timers.ts';
import { canProceedWithRun, executionBlockedByRootFinish, workerExecutionStopped } from './run-guards.ts';
import * as wakeLedger from './wake-ledger.ts';
import * as stepDecisions from './step-decisions.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import type { RunLine } from './run-line.ts';
import { providerOwnsInboxInput } from './inbox-claims.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import { questionAnswerState } from './pending-question-answer.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { isQuestionPending, type HumanWaits } from './human-waits.ts';
import { hasLiveNativeQuestionCard } from './question-cards.ts';
import { DEFAULT_RUNNER_ID } from '../../core/runner-ids.ts';
import { LivenessTimers } from './liveness-timers.ts';
import { RunMemory } from './run-memory.ts';
import type { RecoveryGate } from './run-recovery.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { TurnSettler } from './turn-settler.ts';

type HumanAnswerBudget = { spent: number };

export type WakeAdmissionFacade = Pick<FacadeHost, 'active' | 'isActive' | 'continueRun'>;

export interface WakeAdmissionPeers {
  readonly waitEngine: WaitEngine;
  readonly line: RunLine;
  readonly workerQuestions: WorkerQuestions;
  readonly humanWaits: HumanWaits;
  readonly recoveryGate: Pick<RecoveryGate, 'recoveringRun'>;
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped'>;
  readonly turnSettler: Pick<TurnSettler, 'parkForUser' | 'armIdleTimer'>;
  readonly inputDelivery: Pick<InputDelivery, 'flushAgentInputs' | 'answerRoutedQuestion'>;
}

/** A clean close fails a wake delivery only when its session attempted one that did not reach the
 *  agent, and something is still owed. Input the scheduler has not admitted yet costs no retry
 *  (hearsay-tools/squawk#1289). An attempt reached the agent when no input any attempt of the
 *  session carried is owed again (`received`); an attempt that named no input carried nothing to
 *  fail. */
export function cleanCloseFailsDelivery(attempt: DeliveryAttempt | undefined, received: (inputIds: readonly string[]) => boolean, owesDelivery: () => boolean): boolean {
  if (!attempt || received(attempt.inputIds)) return false;
  return owesDelivery();
}

/** A cancelled wait reparks only a run already parked at its session boundary: on the waits it
 *  still has, else for the user. */
export function reparkTarget(run: RunRecord | undefined, isParked: () => boolean, state: ActiveRun): 'waits' | 'user' | undefined {
  if (run?.status !== 'waiting' || !isParked() || state.boundary.atTurnBoundary !== state.liveSession.session) return undefined;
  return run.waits?.length ? 'waits' : 'user';
}

export interface PendingFinishPark {
  readonly closed?: boolean;
  readonly pendingFinish: NonNullable<RunRecord['pendingFinish']>;
  readonly watchWaitId: string;
  readonly upgradedWakeOn?: readonly PrWatchTrigger[] | undefined;
}

export class WakeAdmission {
  // Overridable so tests need not wait out production cadence.
  wakeRetryBackoff: Backoff = WAKE_RETRY_BACKOFF;

  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: WakeAdmissionFacade,
    private readonly peers: WakeAdmissionPeers,
    private readonly maxAutoContinues: number,
    private readonly maxWakeDeliveryAttempts: number,
    private readonly memory = new RunMemory(),
    private readonly timers = new LivenessTimers(),
  ) {}

  /** A wake that could not be admitted yet, retried once a second while one is owed. */
  retryWaitAdmission(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (this.context.disposed() || this.timers.has('wake-retry', runId) || !run || !this.owesWake(run)) return;
    this.timers.arm({ kind: 'wake-retry', runId, delayMs: 1000 }, () => {
      try { this.queueWaitWake(runId); } catch { this.retryWaitAdmission(runId); }
    });
  }

  clearWakeBackoff(runId: string): void {
    this.timers.clear('wake-backoff', runId);
  }

  stopRetry(runId: string): void {
    this.timers.clear('wake-retry', runId);
  }

  /** The wait before the next automatic delivery attempt after a failed one. */
  backoff(runId: string, failures: number): void {
    this.timers.arm({ kind: 'wake-backoff', runId, delayMs: retryDelayMs(failures - 1, this.wakeRetryBackoff, noJitter) }, () => {
      try { this.queueWaitWake(runId); } catch { this.retryWaitAdmission(runId); }
    });
  }

  inBackoff(runId: string): boolean {
    return this.timers.has('wake-backoff', runId);
  }

  noteRetained(runId: string, message: string): boolean {
    if (this.memory.read(runId, 'retainedNote') !== message) {
      this.memory.write(runId, 'retainedNote', message);
      return true;
    }
    return false;
  }

  clearRetained(runId: string): void {
    this.memory.write(runId, 'retainedNote', undefined);
  }

  /** Forget the run's wake retries, retained note, delivery failure count/backoff, queued wake and admission. */
  forgetWakes(runId: string): void {
    this.timers.clear('wake-retry', runId);
    this.clearRetained(runId);
    this.resetWakeDelivery(runId);
    this.peers.line.removeWake(runId, this.facade.active.has(runId));
    this.peers.line.retireAdmission(runId);
  }

  dispose(): void {
    this.timers.clearKind('wake-retry');
    this.timers.clearKind('wake-backoff');
  }

  /** A timer, process, peer or timed-out subagent wait due, or still owed, once the automatic-wake budget is spent
   *  wakes nothing: it is cancelled with the cap note, and the run keeps whatever else it waits on
   *  (hearsay-tools/cezarion#1233, hearsay-tools/cezarion#1446, hearsay-tools/cezarion#1995). */
  cancelAutomaticAtCap(runId: string, waits: readonly Wait[]): void {
    if (!waits.length) return;
    const run = this.context.store.getRun(runId);
    const timers = wakeLedger.timerWakes(run, this.facade.active.get(runId)?.inputState);
    this.peers.waitEngine.cancel(runId, waits.map(wait => wait.id));
    for (const wait of waits) {
      this.context.store.eventLog.appendEvent(runId, { type: 'note', message: waitPolicyForWait(wait).capNote(wait, wakeLimitOf(run, wakeSourceOf(wait), this.maxAutoContinues, timers)) });
    }
  }

  /** A human answer to a question card restarts the automatic-wake budget and clears the failed
   *  delivery count, as a human message does (unified waits). */
  resetBudgetForHumanAnswer(runId: string): void {
    const run = this.context.store.getRun(runId);
    const restarted = restartWakeBudget(run);
    if (!restarted.length && run?.waitDeliveryFailures === undefined) return;
    this.context.store.commitOutcome(runId, [
      ...restarted,
      { kind: 'counted', waitDeliveryFailures: undefined },
    ], {}, { bestEffort: true });
  }

  /** A parked run whose last wait was cancelled at the budget without a wake waits on the user: a
   *  `budget` human wait opens and is shown (hearsay-tools/cezarion#1234), and the run leaves the
   *  monitoring pool and its slot, as `parkForUser` does. One with other waits left parks on those,
   *  which may keep no slot (hearsay-tools/squawk#188). A turn in progress or an admitted wake is
   *  left to its own turn end. */
  reparkAfterCancel(runId: string, state: ActiveRun): void {
    const target = reparkTarget(this.context.store.getRun(runId), () => this.peers.line.isParked(runId), state);
    if (!target) return;
    if (target === 'waits') {
      if (this.peers.line.inPool(runId) && !this.peers.line.isAdmitted(runId)) this.parkOnWaits(runId, state);
      return;
    }
    this.peers.humanWaits.surfaceHumanWait(runId, state, this.peers.humanWaits.openHumanAlias(runId, state, 'budget'));
    this.leaveMonitoringPool(runId);
    this.peers.turnSettler.armIdleTimer(runId, state);
  }

  /** The same for a parked run with no live session, as when recovery fires an overdue timer
   *  before any session exists: once no wait is left, the `budget` human wait opens and is shown,
   *  and the user's Continue answers it. */
  waitOnUserWithoutSession(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (!run || run.status !== 'waiting' || this.facade.active.has(runId) || run.waits?.length) return;
    this.peers.humanWaits.surfaceHumanWait(runId, undefined, this.peers.humanWaits.openHumanAlias(runId, undefined, 'budget'));
    this.leaveMonitoringPool(runId);
  }

  /**
   * A session failed, or closed cleanly, while the run still held waits or owed wait results
   * (hearsay-tools/cezarion#1233). Decide what the closing path does: `settle` hands a usage limit
   * or retryable provider error to the ordinary failure path (`AutoResumeScheduler.holdFailure`, or
   * `failed` when auto-resume is off or exhausted) even when open waits remain and nothing is owed,
   * so the run does not park silently behind a long-lived wait such as a standing PR watch; `park`
   * keeps the run waiting (retrying an owed delivery after backoff, or leaving open waits to wake
   * it); `capped` fails it at `MAX_WAKE_DELIVERY_ATTEMPTS`. Every settled run keeps its waits and
   * results.
   */
  failedWakeDelivery(runId: string, error: string): 'park' | 'settle' | 'capped' {
    if (parseUsageLimit(error) || classifyProviderError(error)) return 'settle';
    if (!this.owesDelivery(runId)) return 'park';
    const failures = (this.context.store.getRun(runId)?.waitDeliveryFailures ?? 0) + 1;
    if (failures >= this.maxWakeDeliveryAttempts) {
      // Nothing may wake the settled run: its admission retry goes with the count.
      this.resetWakeDelivery(runId);
      this.stopRetry(runId);
      return 'capped';
    }
    this.context.store.commitOutcome(runId, { kind: 'counted', waitDeliveryFailures: failures }, {}, { bestEffort: true });
    this.backoff(runId, failures);
    return 'park';
  }

  owesDelivery(runId: string): boolean {
    return wakeLedger.owesDelivery(this.context.store, runId, run => this.owesWake(run));
  }

  /** Both clean-close paths ask this before they count a failed wake delivery. */
  cleanCloseFailsDelivery(runId: string, state: ActiveRun): boolean {
    const received = (ids: readonly string[]) => {
      const run = this.context.store.getRun(runId);
      const owed = new Set([...resolvedWaits(run ?? {}).map(waitInputId), ...(run?.agentInputs ?? []).filter(input => !input.deliveredAt).map(input => input.id)]);
      return !ids.some(id => owed.has(id));
    };
    return cleanCloseFailsDelivery(state.inputState.deliveryAttempt, received, () => this.owesDelivery(runId));
  }

  /** Apply the pure closing-wake decision without moving delivery counters or timers. */
  closingWakeDecision(runId: string, holdsClosingWakes: boolean, cancelled: boolean, undelivered: string | undefined): 'park' | 'settle' | 'capped' {
    const decision = stepDecisions.closingWakeDecision(holdsClosingWakes, cancelled, undelivered);
    return decision.kind === 'failed-delivery' ? this.failedWakeDelivery(runId, decision.error) : decision.kind;
  }

  /** A delivery, a human or a terminal path ends a run of failed deliveries and its backoff. */
  resetWakeDelivery(runId: string): void {
    this.clearWakeDeliveryFailures(runId);
    this.clearWakeBackoff(runId);
  }

  /** An acknowledged wake spends its admission: a retry stops unless a wake is still `owed`. Pool
   *  membership changes only at a turn end or a terminal path; a worker park's idle timer belongs to
   *  the park, not to the wake turn. The run shows `running` only while the wake's turn runs
   *  (`turnRuns`); after its turn ended, the boundary settles the park (hearsay-tools/squawk#1239). */
  spendWakeAdmission(runId: string, state: ActiveRun, owed: boolean, turnRuns: boolean): void {
    if (!owed) { this.stopRetry(runId); }
    this.peers.line.unpark(runId); clearIdleTimer(state);
    if (turnRuns) {
      const clearPendingFinish = this.context.store.getRun(runId)?.pendingFinish !== undefined ? { pendingFinish: undefined } : {};
      this.context.store.move(runId, 'resume', clearPendingFinish);
    }
  }

  /** The failure count is on the run record, so a restart keeps it (hearsay-tools/cezarion#1234). */
  clearWakeDeliveryFailures(runId: string): void {
    this.context.store.commitOutcome(runId, { kind: 'counted', waitDeliveryFailures: undefined }, {}, { bestEffort: true });
  }

  automaticWakes(runId: string, beforeHumanReset?: HumanAnswerBudget): number {
    return wakeLedger.automaticWakes(this.context.store, this.facade.active, runId, beforeHumanReset);
  }

  /** Spend one automatic wake on the record; returns the count after it. */
  chargeAutomaticWake(runId: string): number {
    const next = (this.context.store.getRun(runId)?.automaticWakes ?? 0) + 1;
    // Best-effort: a refused write never stops the nudge or the cleanup that charges it.
    this.context.store.commitOutcome(runId, { kind: 'charged', automaticWakes: next }, {}, { bestEffort: true });
    return next;
  }

  /**
   * Park a session on its waits (hearsay-tools/cezarion#1233): `waiting`. A CI or
   * short timer park keeps its slot in the monitoring pool, so its wake starts at once, and needs no idle
   * timer; a resolved wait with nothing left open is a wake due now and keeps it too. Worker waits
   * rank above CI and timers (hearsay-tools/cezarion#1235): a park on them holds no slot and arms
   * the idle timer, so the session closes after `IDLE_TIMEOUT_MS` and the run stays `waiting` for
   * the next resolution or message to reopen it. Its intent reaches disk before the slot is freed.
   * An open human wait is shown and parks for the user, with no slot (hearsay-tools/cezarion#1234).
   */
  parkOnWaits(runId: string, state: ActiveRun, pendingFinishPark?: PendingFinishPark): boolean {
    const run = this.context.store.getRun(runId);
    if (!run?.waits?.length || state.liveSession.cancelled || state.boundary.pendingHumanAsk) return false;
    if (pendingFinishPark?.closed) {
      // The session has already exited. Commit the same park, but let closing-wake
      // settlement release the slot; there is no live transport to idle or resume.
      if (!run.doneAccepted || run.stopping || state.liveSession.finishRequested) return false;
      if (!run.waits.some(wait => wait.id === pendingFinishPark.watchWaitId && wait.phase === 'open')) return false;
      this.commitParkIntent(runId, state, false, pendingFinishPark);
      return true;
    }
    if (!state.liveSession.session?.open) return false;
    const human = WAIT_KINDS.human.select(openWaits(run))[0];
    if (human) {
      this.peers.humanWaits.surfaceHumanWait(runId, state, human);
      this.peers.turnSettler.parkForUser(runId, state, state.liveSession.currentStepId);
      return true;
    }
    clearIdleTimer(state);
    const top = computeWaitingOn(run)?.kind;
    if (top === 'card') {
      this.peers.turnSettler.parkForUser(runId, state, state.liveSession.currentStepId);
      return true;
    }
    const { holdsSubagents, keepsSlot: waitKeeps } = parkHold(run, state, top, Boolean(pendingFinishPark));
    const keepsSlot = pendingFinishPark ? false : waitKeeps;
    // A park that frees its slot publishes the intent first: a refused write throws and keeps it.
    this.commitParkIntent(runId, state, keepsSlot, pendingFinishPark);
    this.peers.line.park(runId);
    if (keepsSlot) this.peers.line.joinPool(runId); else this.leaveMonitoringPool(runId);
    if (shouldArmIdleAfterPark(holdsSubagents, keepsSlot, top, Boolean(pendingFinishPark), liveSubagents(state) > 0)) this.peers.turnSettler.armIdleTimer(runId, state);
    this.queueWaitWake(runId);
    this.peers.line.releaseSlot();
    return true;
  }

  private commitParkIntent(runId: string, state: ActiveRun, keepsSlot: boolean, pendingFinishPark?: PendingFinishPark): void {
    if (pendingFinishPark) {
      const receipt = this.context.store.commitOutcome(runId, {
        kind: 'pending-finish-parked',
        exit: 'park-release',
        pendingFinish: pendingFinishPark.pendingFinish,
        watchWaitId: pendingFinishPark.watchWaitId,
        upgradedWakeOn: pendingFinishPark.upgradedWakeOn,
        stepId: state.liveSession.currentStepId,
      });
      if (!receipt.committed) throw new Error('Pending finish park was not committed');
      return;
    }
    if (keepsSlot) this.context.store.move(runId, 'park', {}, { stepId: state.liveSession.currentStepId });
    else this.context.store.move(runId, 'park-release', {}, { stepId: state.liveSession.currentStepId });
  }

  /** Parked with a slotless top wait (`workers`, `peers`, `card`, a slotless standing PR watch or timer;
   *  hearsay-tools/cezarion#1235, hearsay-tools/cezarion#1995, hearsay-tools/squawk#5039, hearsay-tools/squawk#5189): the park holds no slot,
   *  so spontaneous runner activity resumes it as it resumes a monitoring park while keeping the wait. */
  parkedOnWorkers(runId: string): boolean {
    const run = this.context.store.getRun(runId);
    const top = run?.status === 'waiting' ? computeWaitingOn(run) : undefined;
    if (!top) return false;
    if (run?.pendingFinish || ['workers', 'peers', 'card'].includes(top.kind)) return true;
    if ('waitId' in top) {
      return shownWaitKeepsSlot(run!, top.waitId) === false;
    }
    return false;
  }

  /** Leave the monitoring pool. Only a turn end or a terminal path does; a member's slot
   *  goes back to the workspace. */
  leaveMonitoringPool(runId: string): void {
    if (this.peers.line.leavePool(runId)) this.peers.line.releaseSlot();
  }

  /**
   * Queue one wake for every resolved wait of a run and every message it has not received
   * (`owesWake`). A live session takes it only at a turn boundary: a turn in progress, a native
   * question included, picks it up at its own turn end. A monitoring-pool member already holds its
   * slot and is admitted at once; any other live session waits for scheduler admission; a run with
   * no session reopens through a scheduler-owned continuation. A pending question does not hold the
   * wake back: the wake turn delivers the results and the messages beside it, and the question
   * stays answerable (hearsay-tools/cezarion#1235).
   */
  queueWaitWake(runId: string): void {
    const run = this.context.store.getRun(runId);
    const resolved = run ? resolvedWaits(run) : [];
    if (!this.canQueueWaitWake(runId, run)) return;
    const state = this.facade.active.get(runId);
    this.restoreWorkerWaitInputs(runId);
    if (state && (!state.liveSession.session?.open || !this.takesWake(runId, state))) return;
    // Settlement ends the watcher. Keep a bounded-rate wake source until ACK,
    // cancellation or termination, including refusals with no runner-ready callback.
    this.retryWaitAdmission(runId);
    const permit = dispatchPermit(this.context);
    if (!permit) return;
    try {
      if (this.peers.line.isAdmitted(runId)) { this.deliverAdmittedWake(runId); return; }
      // A pool member's wake is admitted at once, unless its account is on a usage-limit hold: then
      // it waits in the line, keeping its monitoring slot, until the hold lifts (hearsay-tools/cezarion#1236).
      if (state && this.peers.line.inPool(runId) && !this.wakeHeld(run) && !this.context.semaphore.admission().reason) {
        this.peers.line.removeWake(runId);
        this.peers.line.admitWake(runId);
        this.deliverAdmittedWake(runId);
        return;
      }
      if (this.peers.line.hasWake(runId)) { this.peers.line.releaseSlot(); return; }
      if (state) {
        this.peers.line.enqueueWake(runId, Date.now());
      } else if (!this.facade.isActive(runId)) {
        if (!this.queueSessionlessWaitWake(runId, resolved)) return;
      }
      this.peers.line.releaseSlot();
    } finally { permit.release(); }
  }

  /** Reject only the same durable and manager-level holds before restoring wake inputs. */
  canQueueWaitWake(runId: string, run: RunRecord | undefined): run is RunRecord {
    // A run on a usage-limit hold is woken by its resume only, which delivers what resolved
    // meanwhile (hearsay-tools/cezarion#1236).
    if (this.context.disposed() || this.peers.recoveryGate.recoveringRun(run) || !run || isUsageLimitHold(run) || !this.owesWake(run) ||
      !['running', 'waiting', 'queued'].includes(run.status) || !canProceedWithRun(
        run,
        () => workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id)),
        record => executionBlockedByRootFinish(this.context.store, record),
      )) return false;
    // A failed delivery waits out its backoff; the backoff's own timer queues this wake again.
    if (this.inBackoff(runId)) return false;
    return true;
  }

  /** No wait remains to authorize a closed worker. Only the scheduler can
   * reopen it for current input, never a saved pointer or another owner's turn. */
  canResumeWorkerWake(run: RunRecord): boolean {
    return !run.archived && !atContinue.checkpoint(run) && !hasBlockingOpenCard(run) &&
      !run.agentInputs?.some(input => hasLiveInboxClaim(input)) && this.canQueueWaitWake(run.id, run);
  }

  queueSessionlessWaitWake(runId: string, resolved: ReturnType<typeof resolvedWaits>): boolean {
    const run = this.context.store.getRun(runId);
    const askPending = isQuestionPending(run) || hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id));
    const eligibleResolved = resolved.filter(wait => !askPending || !WAIT_KINDS.card.is(wait));
    // A routed parent answer with no waits or other messages reopens directly through the answer seam.
    if (run && !eligibleResolved.length && !this.pendingConversationWakes(run).length && this.routedAnswer(runId)) {
      this.peers.inputDelivery.answerRoutedQuestion(runId, false);
      return true;
    }
    // No live session: create a scheduler-owned continuation whose opening turn delivers the wake directly.
    this.context.store.move(runId, 'park-for-wake');
    const resumed = this.facade.continueRun(runId, { waitWake: true }, true);
    if (!resumed.ok) {
      const message = `${resolved.length ? 'Wait result' : 'Messages'} retained; continuation unavailable: ${resumed.error ?? 'unknown'}`;
      if (this.noteRetained(runId, message)) {
        this.context.store.eventLog.appendEvent(runId, { type: 'note', message });
      }
      return false;
    }
    this.clearRetained(runId);
    this.peers.line.markWake(runId, Date.now());
    return true;
  }

  /** Is this run's account on a usage-limit hold that keeps its wake in the line? */
  wakeHeld(run: RunRecord): boolean {
    const holds = this.context.semaphore.accountHolds();
    if (!holds.deadline.size && !holds.inFlight.size) return false;
    return atTaskHead.heldFor(this.withExecutionAccount(run), holds, atTaskHead.recordedRunner(run) ?? DEFAULT_RUNNER_ID, this.context);
  }

  /** The run with the account its next turn runs on (`executionAccount`): a live session's step
   *  settings, a queued continuation's account, else its latest session step. Both sides of a hold
   *  read it, so a mixed-runner step is held by the account it ran on (hearsay-tools/cezarion#1236). */
  withExecutionAccount<T extends RunRecord>(run: T): T {
    const live = this.facade.active.get(run.id)?.liveSession.delegationSettings;
    return { ...run, ...atTaskHead.accountFor(run, this.peers.line.continuation(run.id), live) };
  }

  /** A worker wait the store upgraded from the old engine as already settled may have had no wake input
   *  queued yet (hearsay-tools/cezarion#1235): the old engine wrote it on its next pass, so its
   *  result is written here, once, before the wake that delivers it. A full inbox waits. */
  restoreWorkerWaitInputs(runId: string): void {
    const run = this.context.store.getRun(runId);
    for (const wait of resolvedWaits(run ?? {})) {
      const isRestorable = (WAIT_KINDS.task?.is(wait) && wait.relation === 'supervised') || WAIT_KINDS.request?.is(wait);
      if (!run || !isRestorable || run.agentInputs?.some(input => input.id === waitInputId(wait))) continue;
      if ((this.context.store.getRun(runId)?.agentInputs ?? []).filter(input => !input.deliveredAt).length >= 32) return;
      this.context.store.commitWait(runId, wait, { id: waitInputId(wait), parentRunId: runId, source: 'lifecycle', createdAt: wait.resolvedAt ?? new Date().toISOString(),
        text: waitResultText(wait, { workerStatus: this.peers.waitEngine.workerStatus }) });
    }
  }

  pendingConversationWakes(run: RunRecord, beforeHumanReset?: HumanAnswerBudget): AgentInput[] {
    return wakeLedger.pendingConversationWakes(run, {
      routedAnswer: id => this.routedAnswer(id),
      countAutomaticWakes: (id, budget) => this.automaticWakes(id, budget),
      providerOwnsInboxInput: (id, inputId) => providerOwnsInboxInput(this.context.store, this.facade.active, id, inputId),
      questionAnswerState: (id, input) => questionAnswerState(this.context.store, id, input),
    }, this.maxAutoContinues, beforeHumanReset);
  }

  /** Peer messages the spent budget keeps from waking the run (spec § 8). A turn in progress takes
   *  them as steering, which charges nothing. A parked run waits on the user instead: Squawk's
   *  `budget` human wait opens and is shown, and a human message resets the budget. */
  holdPeerWakesAtCap(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (!run || !wakeBudgetSpent(run, 'turn', this.automaticWakes(runId), this.maxAutoContinues) ||
      !run.agentInputs?.some(input => !input.deliveredAt && !hasLiveInboxClaim(input) && chargesBudgetMessage(input))) return;
    const state = this.facade.active.get(runId);
    if (state?.liveSession.session?.open && state.boundary.atTurnBoundary !== state.liveSession.session) { if (!this.peers.recoveryGate.recoveringRun(runId)) this.peers.inputDelivery.flushAgentInputs(runId); return; }
    // A timer with its own count still wakes the run, and its turn takes the messages.
    if (run.wakeLimit !== undefined && !timerLimitReached(run) && WAIT_KINDS.timer.selectOpen(run.waits ?? []).length) return;
    if (run.status === 'waiting') this.peers.humanWaits.surfaceHumanWait(runId, state, this.peers.humanWaits.openHumanAlias(runId, state, 'budget'));
  }

  /** The parent's reply that answers a worker's pending routed question, still undelivered. */
  routedAnswer(runId: string): AgentInput | undefined {
    return this.peers.workerQuestions.pendingAnswer(runId)?.input;
  }

  owesWake(run: RunRecord, beforeHumanReset?: HumanAnswerBudget): boolean {
    return wakeLedger.owesWake(run, this.wakeReads(), beforeHumanReset);
  }

  /** What `owesWake` counts, by input id. */
  owedWakeInputIds(run: RunRecord): string[] {
    return wakeLedger.owedWakeInputIds(run, this.wakeReads());
  }

  private wakeReads() {
    return {
      routedAnswer: (id: string) => this.routedAnswer(id),
      pendingConversationWakes: (record: RunRecord, budget?: HumanAnswerBudget) => this.pendingConversationWakes(record, budget),
      hasLiveNativeAsk: (record: RunRecord) => hasLiveNativeQuestionCard(record, this.facade.active),
    };
  }

  takesWake(runId: string, state: ActiveRun): boolean {
    return wakeLedger.takesWake(runId, state, id => this.routedAnswer(id));
  }

  /** An admitted wake goes to the agent: a parent's answer through the answer seam, everything
   *  else as one submission. */
  deliverAdmittedWake(runId: string): void {
    const state = this.facade.active.get(runId);
    const run = this.context.store.getRun(runId);
    const midTurn = !!state && state.boundary.atTurnBoundary !== state.liveSession.session;
    const askPending = isQuestionPending(run) || !!state?.boundary.pendingHumanAsk
      || hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id));
    const eligibleResolved = run
      ? resolvedWaits(run).filter(wait => !askPending || !WAIT_KINDS.card.is(wait))
      : [];
    if ((midTurn || !eligibleResolved.length) && this.routedAnswer(runId)) this.peers.inputDelivery.answerRoutedQuestion(runId, true);
    else this.peers.inputDelivery.flushAgentInputs(runId);
  }

  /** An admitted or queued wake whose messages an inbox read took has nothing left to deliver: the
   *  run goes back to its park and gives up the slot the admission reserved. */
  retireEmptyWake(runId: string): void {
    const run = this.context.store.getRun(runId);
    const state = this.facade.active.get(runId);
    if (!run || this.owesWake(run) || state?.inputState.agentInputFlight || state?.inputState.openingWake) return;
    this.peers.line.removeWake(runId);
    if (this.peers.line.retireAdmission(runId) && state && run.status === 'waiting' && state.boundary.atTurnBoundary === state.liveSession.session) this.peers.line.park(runId);
    this.stopRetry(runId);
  }

  /** A deleted run's row is gone with its waits; only what they armed in memory is left. */
  readonly onRunDeleted = (runId: string): void => {
    this.peers.waitEngine.forgetRun(runId);
  };

  /** A lost runner boundary requeues the wake and ends this pass instead of spinning. */
  admitQueuedWaitWake(runId: string): 'none' | 'handled' | 'deferred' {
    if (this.peers.line.hasWake(runId) && this.facade.active.has(runId)) {
      const joined = this.peers.line.wakeAt(runId);
      this.peers.line.removeWake(runId, false);
      const state = this.facade.active.get(runId)!;
      const queued = this.context.store.getRun(runId);
      const owed = !!queued && this.owesWake(queued);
      if (owed && this.takesWake(runId, state)) {
        // The wake holds a regular slot from admission until its acknowledgement.
        this.peers.line.unpark(runId);
        this.peers.line.admitWake(runId);
        this.deliverAdmittedWake(runId);
      } else if (owed) {
        // The runner may lose its boundary between queueing and admission.
        // Retain the wake, but do not spin on it in this pump pass.
        this.peers.line.enqueueWake(runId, joined ?? Date.now(), false);
        this.retryWaitAdmission(runId);
        return 'deferred';
      }
      return 'handled';
    }
    return 'none';
  }
}

function shouldArmIdleAfterPark(holdsSubagents: boolean, keepsSlot: boolean, top: string | undefined, pendingFinish: boolean, hasLiveSubagents: boolean): boolean {
  if (pendingFinish) return !hasLiveSubagents;
  return !holdsSubagents && (top === 'workers' || top === 'peers' || ((top === 'pr' || top === 'timer') && !keepsSlot));
}

/** Native subagents live in the session, so any park with a subagent wait open keeps the session
 *  and a slot, whichever wait ranks first (hearsay-tools/cezarion#2431). */
function holdsNativeSubagents(run: RunRecord): boolean {
  return openWaits(run).some((wait) => waitPolicyForWait(wait).holdsSession);
}

/** Whether the park keeps the session and a slot. Live children hold them even when their wait
 *  could not be saved (a full wait list); a park whose own top wait keeps no slot gives it back when
 *  the last child ends (`heldForSubagents`), also after its subagent wait closed early. */
function parkHold(run: RunRecord, state: ActiveRun, top: WaitingOn['kind'] | undefined, forceSlotless = false): { holdsSubagents: boolean; keepsSlot: boolean } {
  const waited = holdsNativeSubagents(run);
  const holdsSubagents = waited || liveSubagents(state) > 0;
  const topKeepsSlot = forceSlotless ? false : parkTopKeepsSlot(run, top);
  transitionTurnBoundary(state, { kind: 'wait-wake-admitted', phase: 'hold-children', session: state.liveSession.session, held: (liveSubagents(state) > 0 && !topKeepsSlot) || undefined });
  return { holdsSubagents, keepsSlot: holdsSubagents || topKeepsSlot };
}

/** Whether the wait the park shows keeps its slot; undefined when it is not open. The park shows the
 *  earliest timer, and any open timer that keeps the session keeps it for all of them. */
function shownWaitKeepsSlot(run: RunRecord, waitId: string): boolean | undefined {
  const open = openWaits(run);
  const shown = open.find(wait => wait.id === waitId);
  if (!shown) return undefined;
  return WAIT_KINDS.timer.is(shown) ? WAIT_KINDS.timer.select(open).some(waitKeepsSlot) : waitKeepsSlot(shown);
}

/** A CI, process or short timer park keeps its slot, and so does a wake due now with nothing open. */
function parkTopKeepsSlot(run: RunRecord, top: WaitingOn['kind'] | undefined): boolean {
  if (top === undefined) return resolvedWaits(run).length > 0;
  if (top === 'human' || top === 'card' || top === 'usage-limit') return false;
  const selected = computeWaitingOn(run);
  const shownKeeps = selected && 'waitId' in selected ? shownWaitKeepsSlot(run, selected.waitId) : undefined;
  if (shownKeeps !== undefined) return shownKeeps;
  const kind = top === 'workers' || top === 'peers' ? 'task' : top === 'subagents' ? 'subagent' : top;
  const keeps = WAIT_KINDS[kind].keepsSlot;
  return typeof keeps === 'function' ? false : keeps;
}

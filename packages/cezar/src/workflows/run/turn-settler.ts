import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, waitPolicyForWait } from './wait-kinds.ts';
import { transitionTurnBoundary, type BoundaryCarry, type BoundaryCarrierEffects, type DoneRequest } from './turn-boundary.ts';
import { nudgeRefusedAt, retireNudge } from './turn-nudges.ts';
import type { PrWatchTrigger } from '@open-mercato/cezar-contract/ci-wait';
import type { HumanWaitEntry, PrWaitEntry, WaitVia } from '@open-mercato/cezar-contract/waits';
import { TIMER_MIN_SECONDS } from '@open-mercato/cezar-contract/wait-limits';
import type { AgentSession } from '../../core/agent-runner.ts';
import type { ContentBlock } from '../../core/agent-runner.ts';
import type { AskRequest } from '../../core/ask.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { RunEvent, RunRecord } from '../../runs/store.ts';
import type { RunEventInput } from '../../runs/ports.ts';
import type { RunEventLog, RunLookup, RunWrites } from '../../runs/ports.ts';
import { failedResultAfter, humanMessageAfter, instructionAfter, laterTurn, registeredAfter } from './done-accepted.ts';
import type { RunExitId, ExitCall, RunPatch } from '../../runs/run-exits.ts';
import type { ActiveRun } from '../active-run.ts';
import { completionObligationNoWaitNudges } from '../../core/completion-obligation-registry.ts';
import type { CompletionRefusal } from '../completion-policy.ts';
import { NO_WAIT_NOTE, COMPLETION_NUDGE_NOTE, decideTurnEnd, type TurnEndDecision, type TurnEndFacts, type TurnEndOutcome } from '../turn-end.ts';
import { isSquawkHumanWait, openWaits } from '../waits.ts';
import { classifyTurnEnd, discardQueuedMessagesOnAsk, emitAskRequested } from './turn-markers.ts';
import { clearHeldHumanInputTimer, clearIdleTimer, harnessOwesInput, harnessHoldsHumanInput } from './input-timers.ts';
import { canProceedWithRun } from './run-guards.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { monitorsLiveWorkers, type CompletionGateHost } from './completion-gate.ts';
import type { RunModuleContext, SettledTurn } from './types.ts';
import { LivenessTimers } from './liveness-timers.ts';
import type { HumanWaits } from './human-waits.ts';
import type { RunLine } from './run-line.ts';
import type { WaitRegistry } from './wait-registry.ts';
import { openSubagentWaitOf, type SubagentWaits } from './subagent-waits.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import { hasOpenAgentQuestion } from './question-cards.ts';
import { findMergeInFlightStandingWatch, PENDING_FINISH_REQUIRED_TRIGGERS, prKeyOfWait, upgradedPendingFinishWakeOn } from './pr-watch-obligation.ts';
import type { PendingFinishPark } from './wake-admission.ts';

const PENDING_FINISH_PARK_RETRY_MS = 1_000;
const PENDING_FINISH_PARK_MAX_RETRIES = 5;



interface TurnSettlerHost {
  waitEngine: WaitEngine;
  humanWaits: HumanWaits; line: RunLine; waitRegistry: WaitRegistry; workerQuestions: WorkerQuestions; completionGateHost: CompletionGateHost;
  subagentWaits: SubagentWaits;
  move(id: string, exit: RunExitId, patch?: RunPatch, call?: ExitCall): unknown; releaseSlot(): void; completionGate(id: string): 'accept' | 'held' | CompletionRefusal;
  countAutomaticWakes(id: string): number; workerExecutionStopped(id: string): boolean; executionBlockedByRootFinish(run: RunRecord): boolean;
  submitAgentInput(id: string, state: ActiveRun, content: ContentBlock[]): boolean; flushAgentInputs(id: string): boolean; hasQueuedAgentInputs(id: string, except?: readonly string[]): boolean;
  armUnreadInputTimer(id: string, state: ActiveRun): void; armHeldHumanInputTimer(id: string, state: ActiveRun): void;
  parkOnWaits(id: string, state: ActiveRun, pendingFinishPark?: PendingFinishPark): boolean; queueWaitWake(id: string): void; leaveMonitoringPool(id: string): void; chargeAutomaticWake(id: string): number;
  canAutoContinue(id: string, state: ActiveRun): boolean;
  sendTurnEndNudge(id: string, state: ActiveRun, step: string | undefined, text: string): boolean; awaitCompletionNudgeReply(id: string, state: ActiveRun, session: AgentSession): void;
  armAutonomousNudgeBound(id: string, state: ActiveRun): void;
  noticeParkedWorker(id: string): void; routeWorkerQuestion(id: string): void; settledTurnOutcome(id: string, entry: 'turn-end' | 'ack' | 'ready' | 'gate' | 'reply-timer', outcome: TurnEndOutcome): TurnEndOutcome | undefined;
}

export class TurnSettler {
  constructor(private readonly context: RunModuleContext, private readonly host: TurnSettlerHost,
    private readonly idleTimeoutMs: number, private readonly maxAutoContinues: number,
    private readonly completionWillWait: string, private readonly scheduleWakeupMaxSeconds: number,
    private readonly timers = new LivenessTimers(),
    private readonly releaseNativeInputs: (runId: string, state: ActiveRun) => boolean = () => false) {}

  /** The done this turn end takes to the completion gate: the run's accepted done
   *  (`doneAccepted`, hearsay-tools/squawk#2587) while it still holds (`heldDone`), or this
   *  session's second refusal for outstanding requests, which this turn end consumes. */
  private takeDoneRequest(runId: string, state: ActiveRun, scheduledWake: boolean): DoneRequest | undefined {
    const accepted = this.heldDone(runId, state, scheduledWake);
    const refused = !!state.liveSession.session && state.boundary.requestRefusedDone === state.liveSession.session;
    transitionTurnBoundary(state, { kind: 'turn-end', phase: 'consume-done', session: state.liveSession.session });
    if (accepted) return Object.freeze(accepted.summary === undefined ? {} : { summary: accepted.summary });
    return refused ? Object.freeze({}) : undefined;
  }

  /** The run's accepted done when it still holds at this turn end (`acceptedDoneHolds`); one that
   *  no longer holds is retired here as `reconsidered`, with its reason. Input that withdraws it
   *  and is not delivered yet goes first, with the withdrawal note (`acceptedDoneDelivery`): the
   *  record stays for that delivery, which this turn end takes before any done, and the next turn
   *  end retires it. */
  private heldDone(runId: string, state: ActiveRun, scheduledWake: boolean): NonNullable<RunRecord['doneAccepted']> | undefined {
    const run = this.context.store.getRun(runId);
    if (!run?.doneAccepted) return undefined;
    const decision = acceptedDoneHolds(run, this.context.store.eventLog.readEvents(runId), { scheduledWake, nativeAsk: !!state.boundary.pendingHumanAsk });
    if (decision.holds || (decision.byInput && undeliveredInput(run))) return run.doneAccepted;
    retireDoneAccepted(this.context.store, runId, 'reconsidered', decision.reason);
    return undefined;
  }

  /** The DONE boundary and close metadata; a refused DONE may retain metadata for readiness. */
  private recordDoneAtBoundary(state: ActiveRun, done: boolean, request: DoneRequest | undefined, keepClose = done): void {
    transitionTurnBoundary(state, { kind: 'turn-end', phase: 'record-done', session: state.liveSession.session, done, request, keepClose });
  }

  /** Goal achieved (agent contract, #347): the summary `squawk_done` gave as a note, the closing
   *  event naming what declared it, every open wait cancelled (DONE ranks above every wait), and
   *  the session closes instead of parking, so the run completes and frees its slot. A session
   *  whose wire can raise a permission request after the turn closes through `endWhenQuiet`, so
   *  that request still shows its card (hearsay-tools/squawk#1680). */
  private closeAsDone(runId: string, state: ActiveRun, session: AgentSession | undefined): void {
    const close = state.boundary.doneClose;
    // A workflow step that is not the last completes, and the next step starts (hearsay-tools/cezarion#1620).
    const step = !!session && state.boundary.nextStep?.session === session;
    transitionTurnBoundary(state, { kind: 'done-step-consumed', phase: 'completed', session: state.liveSession.session, stepId: state.liveSession.currentStepId });
    retireDoneAccepted(this.context.store, runId, 'completed', step ? 'step complete' : 'goal achieved');
    if (close?.summary) this.context.store.eventLog.appendEvent(runId, { type: 'note', message: close.summary });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: step ? 'step complete — session closed' : 'goal achieved — session closed', via: close?.via ?? 'squawk_done' });
    this.host.waitEngine.cancelAll(runId);
    if (session?.endWhenQuiet) session.endWhenQuiet();
    else session?.end();
  }

  /**
   * A turn end on the runner's own signal, shared by the fresh step's and the Continue's turn-end
   * handlers (hearsay-tools/cezarion#1525): read what the turn said, keep it for an acknowledgement
   * that lands after the turn end (`parkAfterAck`), then settle it (`settleTurn`). Nothing reads the
   * turn's text: only the lifecycle tools and native runner signals decide (hearsay-tools/cezarion#2397).
   */
  endTurn(runId: string, state: ActiveRun, sink: UiEventSink, turn: {
    stepId: string; scheduleWakeup: number | null | undefined;
  }): void {
    const sessionOpen = !state.liveSession.cancelled && !!state.liveSession.session?.open;
    const humanWait = this.host.humanWaits.turnEndHumanWait(runId);
    const doneRequest = this.takeDoneRequest(runId, state, turn.scheduleWakeup !== undefined);
    const read = classifyTurnEnd({
      sessionOpen, pendingHumanAsk: !!state.boundary.pendingHumanAsk,
      scheduledWake: turn.scheduleWakeup !== undefined,
      questionCardOpen: hasOpenAgentQuestion(this.context.store.getRun(runId)),
      liveWorkers: monitorsLiveWorkers(this.context, this.host.completionGateHost, runId),
      humanWait, doneRequested: !!doneRequest,
    });
    const { monitoring, humanGate, ask } = read;
    // The turn that just ended answered a nudge: one flag per cause (hearsay-tools/cezarion#1234,
    // hearsay-tools/cezarion#1301).
    const nudgedLastTurn = state.boundary.noWaitNudged === state.liveSession.session;
    transitionTurnBoundary(state, { kind: 'turn-end', phase: 'reset-nudges', session: state.liveSession.session });
    // The question is pending before the discard: a runner may signal input readiness from inside
    // it, and that input must wait for the answer (hearsay-tools/squawk#2444).
    this.prepareTurnAsk(runId, state, humanWait, read);
    discardQueuedMessagesOnAsk(state.liveSession.session, read);
    // Native subagents still running: Squawk waits on them, instead of a timer (hearsay-tools/cezarion#2431).
    this.host.subagentWaits.atTurnEnd(runId, state, { sessionOpen, done: read.done, asks: !!ask || humanGate });
    transitionTurnBoundary(state, { kind: 'turn-end', phase: 'save-ack', session: state.liveSession.session, boundary: sessionOpen && state.liveSession.session
      ? { session: state.liveSession.session, monitoring, humanGate, nudgedLastTurn, scheduleWakeup: turn.scheduleWakeup } : undefined });
    const settled = this.settleTurn(runId, state, 'turn-end', {
      stepId: turn.stepId, monitoring, humanGate, ask, humanWait, sink,
      done: read.done, doneRequest, nudgedLastTurn, scheduleWakeup: turn.scheduleWakeup,
    });
    // A turn that completed is the ONLY evidence the provider's window actually reopened, so
    // it is what retires the consecutive-resume counter — which in turn releases the account
    // hold for every other task queued behind it (spec
    // 2026-08-03-auto-resume-after-usage-limit). `settleSuccess` does the same for a run that
    // finishes outright; this covers the far more common "parked for the user" ending.
    if (settled && this.context.store.getRun(runId)?.autoResumeAttempts !== undefined) {
      this.context.store.updateRun(runId, { autoResumeAttempts: undefined });
    }
  }

  /** Prepare the turn's question before the turn end settles (`endTurn`): the card or human gate
   *  the run parks on. */
  private prepareTurnAsk(runId: string, state: ActiveRun, humanWait: HumanWaitEntry | undefined, read: { ask: AskRequest | null; humanGate: boolean }): void {
    const { humanGate, ask } = read;
    if (ask) this.host.humanWaits.prepareHumanAsk(state);
    if (humanGate && !ask && !state.boundary.pendingHumanAsk) this.host.humanWaits.raiseHumanGate(runId, state);
    if (humanGate && !ask) this.host.humanWaits.recordTurnEndQuestion(runId, humanWait, null);
  }

  /** The turn end an entry settles after it (`settleIdleBoundary`, `handleAgentInputReady`), and
   *  the completion gate's live refusal: what `parkAfterAck` kept of it. */
  boundaryTurn(runId: string, state: ActiveRun, session: AgentSession, done: boolean): SettledTurn {
    const ack = state.boundary.parkAfterAck?.session === session ? state.boundary.parkAfterAck : undefined;
    return {
      stepId: state.liveSession.currentStepId, humanGate: !!ack?.humanGate, ask: null, done,
      // A done names no monitoring, as the turn end's own reading of it does (`classifyTurnEnd`).
      monitoring: !done && !!ack && (ack.monitoring || (!ack.humanGate && monitorsLiveWorkers(this.context, this.host.completionGateHost, runId))),
      nudgedLastTurn: !!ack?.nudgedLastTurn, scheduleWakeup: ack?.scheduleWakeup,
    };
  }

  /**
   * Settle a turn end (hearsay-tools/cezarion#1525). Every entry goes through it: the turn end
   * itself (`turn-end`, a fresh step or a Continue), an acknowledgement that lands after it
   * (`ack`), input readiness for a refused autonomous nudge (`ready`), and the completion gate's
   * refusal of a live session's done outside a turn end (`gate`). It takes a done to the completion
   * gate, gathers the facts, lets the pure rule (`decideTurnEnd`) decide and carries out the
   * decision. False when nothing was settled: the done closed the session, or the input checkpoint
   * failed.
   */
  settleTurn(runId: string, state: ActiveRun, entry: 'turn-end' | 'ack' | 'ready' | 'gate', settled: SettledTurn,
    refusal?: CompletionRefusal): boolean {
    if (this.releaseNativeInputs(runId, state)) return false;
    const turn = entry === 'turn-end' ? settled : this.recheckBoundaryDone(runId, state, settled);
    const session = state.liveSession.session;
    const stepId = turn.stepId;
    // A done goes to the completion gate first (hearsay-tools/cezarion#1301). A refused done is not a done.
    const gate = refusal ?? (turn.done && session?.open ? this.host.completionGate(runId) : 'accept');
    if (gate === 'held') return this.settleHeldTurn(runId, state, entry, turn);
    const refused = typeof gate === 'object' ? gate : undefined;
    if (entry === 'ready') retireNudge(state);
    let noted = false;
    const noteRefusal = () => {
      if (!refused || noted) return;
      noted = true;
      this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', ...(stepId ? { stepId } : {}), message: `Completion blocked: ${refused.message}` });
    };
    const { decision, tried } = this.decideSettledTurn(runId, state, session, entry, turn, refused, noteRefusal);
    if (entry === 'turn-end' && !this.settleTurnEndInput(runId, state, turn, tried, decision)) return false;
    // A run an earlier entry already parked keeps that park: a second one would free its slot twice.
    if (entry !== 'turn-end' && decision.kind === 'park' && this.host.line.isParked(runId)) return true;
    const outcome = this.carryOutTurnEnd(runId, state, stepId, decision, refused, noteRefusal);
    if (outcome.kind === 'done') return false;
    // A run left running on an autonomous nudge's missing acknowledgement is bounded again
    // (hearsay-tools/squawk#2443).
    if (outcome.kind === 'running') this.host.armAutonomousNudgeBound(runId, state);
    this.host.settledTurnOutcome(runId, entry, outcome);
    return true;
  }

  /** A done a boundary kept for a later entry (an acknowledgement, readiness, the gate) is decided
   *  again there: what was recorded since may withdraw it. A refused done the boundary kept has
   *  no record, and the gate decides it as before. */
  private recheckBoundaryDone(runId: string, state: ActiveRun, turn: SettledTurn): SettledTurn {
    if (!turn.done || !this.context.store.getRun(runId)?.doneAccepted || this.heldDone(runId, state, turn.scheduleWakeup !== undefined)) return turn;
    transitionTurnBoundary(state, { kind: 'turn-end', phase: 'drop-done', session: state.liveSession.session });
    return { ...turn, done: false };
  }

  /** The completion gate held the done (`settleTurn`). A stopped root, or a question that parked
   *  for the user: the done stays at the boundary. False when the input checkpoint failed. */
  private settleHeldTurn(runId: string, state: ActiveRun, entry: 'turn-end' | 'ack' | 'ready' | 'gate', turn: SettledTurn): boolean {
    if (entry === 'turn-end') {
      this.recordDoneAtBoundary(state, true, turn.doneRequest);
      clearHeldHumanInputTimer(state);
      if (state.inputState.agentInputError) return false;
    }
    this.host.settledTurnOutcome(runId, entry, { kind: 'park', keepsSlot: this.host.line.inPool(runId) });
    return true;
  }

  /** What the turn-end rule decides for a settled turn (`settleTurn`): the timer alias the rule
   *  reads, the first decision and the done it keeps, then the owed input a `take-input` decision
   *  tries and the decision after it. `tried` is true when that input was tried. */
  private decideSettledTurn(runId: string, state: ActiveRun, session: AgentSession | undefined, entry: 'turn-end' | 'ack' | 'ready' | 'gate',
    turn: SettledTurn, refused: CompletionRefusal | undefined, noteRefusal: () => void): { decision: TurnEndDecision; tried: boolean } {
    // A turn end opens it once owed input was tried; this turn's ask keeps that input back, so its
    // timer alias opens now.
    if (entry !== 'turn-end' || turn.ask) this.openTurnTimerAlias(runId, state, session, turn);
    // The turn end and the gate deliver owed input; an acknowledgement or readiness finds it already tried.
    const decision = decideTurnEnd(this.turnEndFacts(runId, state, session, turn, refused, entry === 'turn-end' || entry === 'gate' ? undefined : false));
    this.keepSettledDone(state, entry, turn, refused, decision);
    if (decision.kind !== 'take-input') return { decision, tried: false };
    if (decision.refused) noteRefusal();
    const taken = this.takeOwedInput(runId, state, turn);
    if (!taken) this.openTurnTimerAlias(runId, state, session, turn);
    return { decision: decideTurnEnd(this.turnEndFacts(runId, state, session, turn, refused, taken)), tried: true };
  }

  /** The facts the turn-end rule reads for a settled turn (`decideSettledTurn`). `session` is the
   *  session `settleTurn` found. */
  private turnEndFacts(runId: string, state: ActiveRun, session: AgentSession | undefined, turn: SettledTurn,
    refused: CompletionRefusal | undefined, inputTaken: boolean | undefined): TurnEndFacts {
    const run = this.context.store.getRun(runId);
    const autoWait = hasRefusalAutoWait(refused);
    return {
      sessionOpen: !state.liveSession.cancelled && !!session?.open,
      done: turn.done,
      ...(refused ? { doneRefused: { liveWorkers: refused.liveWorkerIds.length > 0 || autoWait } } : {}),
      inputInFlight: !!state.inputState.agentInputFlight,
      inputQueued: this.host.hasQueuedAgentInputs(runId, state.inputState.agentInputFlight?.inputIds),
      inputTaken,
      nudgePending: nudgeRefusedAt(state, session),
      turnAsk: !!turn.ask,
      nativeAsk: !!state.boundary.pendingHumanAsk,
      question: !!turn.ask || turn.humanGate || !!state.boundary.pendingHumanAsk || hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)),
      agentWaits: this.host.humanWaits.holdsAgentWaits(runId),
      squawkHumanWait: (run?.waits ?? []).some(isSquawkHumanWait),
      stepScope: !!session && state.boundary.nextStep?.session === session,
      noWaitNudgedLastTurn: turn.nudgedLastTurn,
      completionNudgedLastTurn: (!!session && state.boundary.completionNudgeAnswered === session) || (autoWait && !!state.boundary.sentRequestRefused),
      autonomous: !!state.boundary.autonomous,
      budgetSpent: this.host.countAutomaticWakes(runId) >= this.maxAutoContinues,
    };
  }

  /** `ScheduleWakeup` and live workers open their timer before the rule reads the waits, as the
   *  `squawk_wait` timer they alias. An autonomous nudge waiting for readiness keeps precedence, and
   *  Squawk's subagent wait replaces the alias: its children wake the run (hearsay-tools/cezarion#2431). */
  private openTurnTimerAlias(runId: string, state: ActiveRun, session: AgentSession | undefined, turn: SettledTurn): void {
    if (openSubagentWaitOf(this.context.store.getRun(runId))) return;
    if (turn.monitoring && session?.open && !nudgeRefusedAt(state, session)) this.openTimerAlias(runId, state, turn.scheduleWakeup);
  }

  /** The done the first decision keeps at the boundary (`decideSettledTurn`): a turn end records
   *  it, and an acknowledgement drops a refused done the rule does not keep. */
  private keepSettledDone(state: ActiveRun, entry: 'turn-end' | 'ack' | 'ready' | 'gate', turn: SettledTurn,
    refused: CompletionRefusal | undefined, decision: TurnEndDecision): void {
    const keepDone = turn.done && (!refused || (decision.kind === 'defer' && !!decision.keepDone));
    if (entry === 'turn-end') this.recordDoneAtBoundary(state, keepDone, turn.doneRequest, turn.done);
    else if (entry === 'ack' && turn.done && !keepDone) transitionTurnBoundary(state, { kind: 'turn-end', phase: 'drop-done', session: state.liveSession.session });
  }

  /** The owed input a `take-input` decision tries (`decideSettledTurn`). True when input was taken.
   *  #505: input the harness accepted but has not read yet runs as its next turn. An in-flight
   *  submission is settled by its acknowledgement (parkAfterAck), not here. */
  private takeOwedInput(runId: string, state: ActiveRun, turn: SettledTurn): boolean {
    return this.host.flushAgentInputs(runId) || (!turn.humanGate && harnessOwesInput(state)) ||
      !!state.inputState.agentInputFlight || harnessHoldsHumanInput(state);
  }

  /** A turn end's own steps after the rule decided (`settleTurn`): the unread and held input timers,
   *  then the human wait's card. False when the input checkpoint failed. */
  private settleTurnEndInput(runId: string, state: ActiveRun, turn: SettledTurn, tried: boolean, decision: TurnEndDecision): boolean {
    if (tried) this.host.armUnreadInputTimer(runId, state);
    if (tried && harnessHoldsHumanInput(state)) this.host.armHeldHumanInputTimer(runId, state);
    else clearHeldHumanInputTimer(state);
    if (state.inputState.agentInputError) return false;
    // The human wait's card surfaces as an ask card (#473) before the rule parks on it.
    if (turn.ask && turn.sink && decision.kind !== 'closed' && decision.kind !== 'input' && !this.host.humanWaits.humanWaitShown(runId, turn.humanWait)) {
      emitAskRequested(turn.sink, turn.ask);
      this.host.humanWaits.recordTurnEndQuestion(runId, turn.humanWait, turn.ask);
      this.host.routeWorkerQuestion(runId);
    }
    return true;
  }

  /** Carry out what the turn-end rule decided, and report how it left the run. A refusal the
   *  decision follows is noted first; then the decision kind's own method runs (`boundaryEffects`). */
  private carryOutTurnEnd(runId: string, state: ActiveRun, stepId: string | undefined, decision: TurnEndDecision,
    refused: CompletionRefusal | undefined, noteRefusal: () => void): TurnEndOutcome {
    const session = state.liveSession.session;
    const decisionRefused = 'refused' in decision && !!decision.refused;
    if (decisionRefused) noteRefusal();
    // A refusal that settles the turn end replaces Squawk's own human wait, as the agent's own wait would.
    const keepsDone = decision.kind === 'defer' && !!decision.keepDone;
    const settlesRefusal = !!refused && !decisionRefused && !keepsDone;
    if (settlesRefusal) this.host.humanWaits.withdrawSquawkHumanWaits(runId);
    // The completion gate refused the done: the agent must call it again (hearsay-tools/squawk#2587).
    if (refused && !keepsDone) retireDoneAccepted(this.context.store, runId, 'reconsidered', `completion refused: ${refused.code}`);
    return transitionTurnBoundary(runId, state, { kind: 'turn-end', phase: 'carry', session,
      carry: { runId, state, session, stepId, refused, noteRefusal, settlesRefusal }, decision }, this.boundaryEffects);
  }

  private readonly boundaryEffects: BoundaryCarrierEffects = {
    defer: (carry, decision) => this.carryOutDefer(carry, decision),
    done: carry => this.carryOutDone(carry),
    park: carry => this.carryOutPark(carry),
    parkForCompletionWait: carry => this.carryOutCompletionWait(carry),
    completionHumanWait: carry => this.carryOutCompletionHumanWait(carry),
    humanWait: (carry, via) => this.carryOutHumanWait(carry, via),
    completionNudge: carry => this.carryOutCompletionNudge(carry),
    noWaitNudge: (carry, text) => this.carryOutNoWaitNudge(carry, text),
  };

  /** Every park returns this once it is carried out, so a worker's park notice goes here whichever
   *  decision parked it (hearsay-tools/cezarion#1327). */
  private parkedOutcome(runId: string): TurnEndOutcome {
    this.host.noticeParkedWorker(runId);
    return { kind: 'park', keepsSlot: this.host.line.inPool(runId) };
  }

  /** A refused autonomous nudge waits for readiness at this boundary, bounded by the idle timer. */
  private carryOutDefer({ state, session }: BoundaryCarry, decision: Extract<TurnEndDecision, { kind: 'defer' }>): TurnEndOutcome {
    return !decision.keepDone && nudgeRefusedAt(state, session) ? { kind: 'readiness' } : { kind: 'running' };
  }

  private carryOutDone({ runId, state, session, stepId }: BoundaryCarry): TurnEndOutcome {
    const isFinalStep = !(session && state.boundary.nextStep?.session === session);
    if (isFinalStep) {
      const outcome = this.tryParkPendingFinish(runId, state, session, stepId, 0);
      if (outcome === 'parked') return this.parkedOutcome(runId);
      if (outcome === 'retry' || outcome === 'exhausted') return { kind: 'running' };
    }
    this.closeAsDone(runId, state, session);
    return { kind: 'done' };
  }

  private buildPendingFinishRecord(
    run: RunRecord,
    mergeWatch: PrWaitEntry,
    state: ActiveRun,
    stepId: string | undefined,
  ): NonNullable<RunRecord['pendingFinish']> {
    const summary = state.boundary.doneClose?.summary ?? run.doneAccepted?.summary;
    return {
      watchId: mergeWatch.watchId!,
      prKey: prKeyOfWait(mergeWatch),
      ...(summary !== undefined ? { summary } : {}),
      acceptedAt: run.doneAccepted?.at ?? new Date().toISOString(),
      stepId: stepId ?? state.liveSession.currentStepId ?? run.currentStepId ?? 'task',
    };
  }

  private finalizePendingFinishPark(
    runId: string,
    state: ActiveRun,
    session: AgentSession | undefined,
    watchWaitId: string,
    pendingFinish: NonNullable<RunRecord['pendingFinish']>,
    upgradedWakeOn: readonly PrWatchTrigger[] | undefined,
    via: string,
  ): void {
    const committed = this.context.store.getRun(runId);
    if (committed?.pendingFinish?.watchId !== pendingFinish.watchId) return;
    if (session) {
      transitionTurnBoundary(state, { kind: 'turn-end', phase: 'record-done', session, done: false, request: undefined, keepClose: false });
    }
    if (upgradedWakeOn) {
      const updatedWatch = committed.waits?.find((wait) => wait.id === watchWaitId && wait.phase === 'open');
      if (updatedWatch) this.host.waitEngine.refresh(runId, updatedWatch, updatedWatch, undefined, undefined, true);
    }
    try {
      if (pendingFinish.summary) this.context.store.eventLog.appendEvent(runId, { type: 'note', message: pendingFinish.summary });
      this.context.store.eventLog.appendEvent(runId, {
        type: 'lifecycle',
        message: `pending finish — waiting for PR ${pendingFinish.prKey} to merge`,
        via,
      });
    } catch (error) {
      console.warn(`[hsq] pending finish park audit log failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Park in Pending Finish on merge instead of cancelling the standing PR watch (spec §6). */
  private tryParkPendingFinish(
    runId: string,
    state: ActiveRun,
    session: AgentSession | undefined,
    stepId: string | undefined,
    attempt: number,
  ): 'parked' | 'retry' | 'exhausted' | 'none' {
    const run = this.context.store.getRun(runId);
    const mergeWatch = run ? findMergeInFlightStandingWatch(run) : undefined;
    if (!run || !mergeWatch?.watchId) return 'none';
    const pendingFinish = this.buildPendingFinishRecord(run, mergeWatch, state, stepId);
    const supported = this.host.waitEngine.supportedStandingTriggers?.(mergeWatch.prUrl, PENDING_FINISH_REQUIRED_TRIGGERS) ?? PENDING_FINISH_REQUIRED_TRIGGERS;
    const upgradedWakeOn = upgradedPendingFinishWakeOn(mergeWatch.wakeOn, supported);
    const via = state.boundary.doneClose?.via ?? 'squawk_done';
    let parked: boolean;
    try {
      parked = this.host.parkOnWaits(runId, state, { pendingFinish, watchWaitId: mergeWatch.id, upgradedWakeOn });
    } catch (error) {
      console.warn(`[hsq] pending finish park checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
      if (attempt < PENDING_FINISH_PARK_MAX_RETRIES) {
        this.armPendingFinishParkRetry(runId, state, session, stepId, attempt + 1);
        return 'retry';
      }
      this.armIdleTimer(runId, state);
      return 'exhausted';
    }
    if (!parked) return 'none';
    this.finalizePendingFinishPark(runId, state, session, mergeWatch.id, pendingFinish, upgradedWakeOn, via);
    return 'parked';
  }

  private armPendingFinishParkRetry(
    runId: string,
    state: ActiveRun,
    session: AgentSession | undefined,
    stepId: string | undefined,
    attempt: number,
  ): void {
    const bound = session ? { session: { armed: session, current: () => state.liveSession.session } } : {};
    this.timers.arm({ kind: 'pending-finish-park-retry', runId, delayMs: PENDING_FINISH_PARK_RETRY_MS, ...bound }, () => {
      this.retryPendingFinishPark(runId, state, session, stepId, attempt);
    });
  }

  private isBoundaryOwnedElsewhere(run: RunRecord | undefined, state: ActiveRun, session: AgentSession | undefined): boolean {
    if (!run || run.pendingFinish || run.stopping || run.status !== 'running') return true;
    if (!session || state.liveSession.session !== session || !session.open) return true;
    if (state.liveSession.cancelled || state.liveSession.finishRequested || state.liveSession.pendingPermissions.size > 0) return true;
    return state.boundary.atTurnBoundary !== session || state.boundary.pendingHumanAsk || this.host.line.isParked(run.id) || Boolean(state.inputState.agentInputFlight);
  }

  private classifyPendingFinishRetryState(run: RunRecord | undefined, state: ActiveRun, session: AgentSession | undefined): 'ignore' | 'resettle' | 'retry' {
    if (this.isBoundaryOwnedElsewhere(run, state, session)) return 'ignore';
    if (!run!.doneAccepted || undeliveredInput(run!)) return 'resettle';
    const decision = acceptedDoneHolds(run!, this.context.store.eventLog.readEvents(run!.id), { nativeAsk: false });
    return decision.holds ? 'retry' : 'resettle';
  }

  private isStrandedAtBoundary(runId: string, state: ActiveRun, session: AgentSession): boolean {
    const after = this.context.store.getRun(runId);
    if (after?.status !== 'running' || this.host.line.isParked(runId)) return false;
    if (state.liveSession.session !== session || !session.open || state.boundary.atTurnBoundary !== session) return false;
    return !state.inputState.agentInputFlight && !state.boundary.idleTimer && !this.timers.has('pending-finish-park-retry', runId);
  }

  private resettledBoundary(runId: string, state: ActiveRun, session: AgentSession, done: boolean): void {
    try {
      this.settleTurn(runId, state, 'gate', this.boundaryTurn(runId, state, session, done));
    } catch (error) {
      console.warn(`[hsq] pending finish retry re-settlement failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.isStrandedAtBoundary(runId, state, session)) this.armIdleTimer(runId, state);
  }

  private retryPendingFinishPark(
    runId: string,
    state: ActiveRun,
    session: AgentSession | undefined,
    stepId: string | undefined,
    attempt: number,
  ): void {
    const run = this.context.store.getRun(runId);
    const kind = this.classifyPendingFinishRetryState(run, state, session);
    if (kind === 'ignore' || !session) return;
    if (kind === 'resettle') {
      this.resettledBoundary(runId, state, session, Boolean(run?.doneAccepted));
      return;
    }
    const outcome = this.tryParkPendingFinish(runId, state, session, stepId, attempt);
    if (outcome === 'parked') this.parkedOutcome(runId);
    else if (outcome === 'none') this.resettledBoundary(runId, state, session, true);
  }

  /** A human wait is shown and parks for the user; CI and timer waits keep their slot. A question
   *  with no wait parks for the user, and the freed slot can start a queued run. */
  private carryOutPark({ runId, state, stepId }: BoundaryCarry): TurnEndOutcome {
    if (!this.host.parkOnWaits(runId, state)) this.parkForUser(runId, state, stepId);
    return this.parkedOutcome(runId);
  }

  /** One nudge per cycle: Squawk waits on the live workers or obligation for the agent, then parks as `park` does. */
  private carryOutCompletionWait(carry: BoundaryCarry): TurnEndOutcome {
    carry.noteRefusal();
    if (carry.refused!.registerAutoWait) carry.refused!.registerAutoWait();
    else this.host.waitRegistry.registerCompletionWait(carry.runId, carry.refused!.liveWorkerIds, carry.refused!.requestIds);
    return this.carryOutPark(carry);
  }

  /** The completion cause's human wait: the refusal is its note, and Squawk's own wait shows it. */
  private carryOutCompletionHumanWait({ runId, state, stepId, refused, noteRefusal }: BoundaryCarry): TurnEndOutcome {
    noteRefusal();
    const wait = this.host.humanWaits.openHumanAlias(runId, state, 'completion');
    if (wait?.source === 'cezar' && wait.askSeq === undefined) this.host.humanWaits.showSquawkHumanWait(runId, state, wait, refused!.message);
    this.parkForUser(runId, state, stepId);
    return this.parkedOutcome(runId);
  }

  /** The no-wait and budget human waits. A refusal that settles the turn end opens the budget wait. */
  private carryOutHumanWait({ runId, state, stepId, noteRefusal, settlesRefusal }: BoundaryCarry, via: 'no-wait' | 'budget'): TurnEndOutcome {
    const capNote = state.boundary.autonomous ? `autonomous — safety cap reached (${this.maxAutoContinues}); automatic continuation paused`
      : `automatic-wake budget spent (${this.maxAutoContinues}); waiting for you`;
    if (settlesRefusal) {
      noteRefusal();
      this.openTurnEndHumanWait(runId, state, stepId, 'budget', capNote);
      return this.parkedOutcome(runId);
    }
    // Stopping, finishing, parent completion and owed input keep today's plain park.
    if (!this.host.canAutoContinue(runId, state)) this.parkForUser(runId, state, stepId);
    else this.openTurnEndHumanWait(runId, state, stepId, via, via === 'no-wait' ? NO_WAIT_NOTE : capNote, true);
    return this.parkedOutcome(runId);
  }

  /** Send the refusal nudge, or park retaining DONE for transport readiness when permitted. */
  private carryOutCompletionNudge({ runId, state, session, stepId, refused, noteRefusal }: BoundaryCarry): TurnEndOutcome {
    const text = refused!.liveWorkerIds.length ? `${refused!.message} ${this.completionWillWait}` : refused!.message;
    transitionTurnBoundary(state, { kind: 'turn-end', phase: 'reset-content', session });
    if (!session || !this.host.canAutoContinue(runId, state) || !this.host.submitAgentInput(runId, state, [{ type: 'text', text }])) {
      if (session && this.host.canAutoContinue(runId, state)) transitionTurnBoundary(state, { kind: 'turn-end', phase: 'retain-done', session });
      noteRefusal();
      this.parkForUser(runId, state, stepId);
      return this.parkedOutcome(runId);
    }
    this.host.awaitCompletionNudgeReply(runId, state, session);
    const spent = this.host.chargeAutomaticWake(runId);
    this.context.store.eventLog.appendEvent(runId, { type: 'note', ...(stepId ? { stepId } : {}), message: `${COMPLETION_NUDGE_NOTE} (${spent}/${this.maxAutoContinues}): ${refused!.code}` });
    return { kind: 'nudge', cause: 'completion', autonomous: !!state.boundary.autonomous };
  }

  /** The no-wait cause's nudge. One the wire refuses waits for input readiness when it is
   *  autonomous, else opens Squawk's no-wait human wait. */
  private carryOutNoWaitNudge({ runId, state, session, stepId }: BoundaryCarry, text: string): TurnEndOutcome {
    const run = this.context.store.getRun(runId);
    const nudges = run ? completionObligationNoWaitNudges({ runId, run, store: this.context.store }) : [];
    if (nudges.length) text += ` ${nudges.join(' ')}`;
    if (this.host.sendTurnEndNudge(runId, state, stepId, text)) return { kind: 'nudge', cause: 'no-wait', autonomous: !!state.boundary.autonomous };
    if (nudgeRefusedAt(state, session)) return { kind: 'readiness' };
    if (!this.host.canAutoContinue(runId, state)) this.parkForUser(runId, state, stepId);
    else this.openTurnEndHumanWait(runId, state, stepId, 'no-wait', NO_WAIT_NOTE, true);
    return this.parkedOutcome(runId);
  }

  /** Squawk's own human wait at a turn end (hearsay-tools/cezarion#1234): the cause as a note, the
   *  wait shown as Needs you, and the run parked for the user. A worker's `no-wait` fallback at its
   *  turn end (`turnEnd`) asks its parent instead (`askParentForWorker`, hearsay-tools/cezarion#1301);
   *  any other worker fallback stays a plain park. */
  openTurnEndHumanWait(runId: string, state: ActiveRun, stepId: string | undefined, via: 'no-wait' | 'budget', note: string, turnEnd = false): void {
    const worker = this.context.store.getRun(runId)?.delegation?.role === 'worker';
    if (worker && via === 'no-wait' && turnEnd) { this.host.workerQuestions.askParentForWorker(runId, state, stepId); this.parkForUser(runId, state, stepId); return; }
    const wait = worker ? undefined : this.host.humanWaits.openHumanAlias(runId, state, via);
    if (wait?.source === 'cezar' && wait.askSeq === undefined) this.host.humanWaits.showSquawkHumanWait(runId, state, wait, note);
    else {
      this.context.store.eventLog.appendEvent(runId, { type: 'note', ...(stepId ? { stepId } : {}), message: note });
      if (wait) this.host.humanWaits.surfaceHumanWait(runId, state, wait);
    }
    this.parkForUser(runId, state, stepId);
  }

  armIdleTimer(runId: string, state: ActiveRun): void {
    clearIdleTimer(state);
    transitionTurnBoundary(state, { kind: 'idle-expired', phase: 'reset', session: state.liveSession.session });
    // Not bound to a session: the expiry closes the session that is open when it fires.
    const timer = this.timers.arm({ kind: 'idle-close', runId, delayMs: this.idleTimeoutMs }, () => {
      this.closeIdleSession(runId, state, { type: 'lifecycle', message: `session closed after ${Math.round(this.idleTimeoutMs / 60_000)}m of inactivity` });
    });
    transitionTurnBoundary(state, { kind: 'idle-expired', phase: 'armed', session: state.liveSession.session, timer });
  }

  /** The idle path's close: `event` says why, the open session ends, and the run settles once its
   *  process has exited (`RunSettlement.settleIdleClosedRun`). Audit logging is best-effort so a
   *  persistent store/disk failure can never skip `session.end()` and leak the slot. */
  closeIdleSession(runId: string, state: ActiveRun, event: RunEventInput): void {
    const session = state.liveSession.session;
    if (!session?.open || state.liveSession.cancelled) return;
    transitionTurnBoundary(state, { kind: 'idle-expired', phase: 'close', session });
    try {
      this.context.store.eventLog.appendEvent(runId, event);
    } catch (error) {
      console.warn(`[hsq] idle close audit log failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      session.end();
    }
  }

  /** The turn-end tail's park for the user: `waiting` with the idle timer, no slot. A result
   *  already in (a pending question beside a resolved wait) still queues its wake. */
  parkForUser(runId: string, state: ActiveRun, stepId: string | undefined): void {
    this.host.move(runId, 'park', {}, { stepId });
    this.context.store.persistence.flush();
    this.host.line.park(runId);
    this.holdChildrenOrArmIdle(runId, state);
    this.host.releaseSlot();
    this.host.queueWaitWake(runId);
  }

  /** A park for the user: native subagents still running in this session keep it and its slot
   *  beside the question; with none, the run leaves the monitoring pool and its idle close is armed. */
  private holdChildrenOrArmIdle(runId: string, state: ActiveRun): void {
    transitionTurnBoundary(state, { kind: 'wait-wake-admitted', phase: 'hold-children', session: state.liveSession.session, held: this.host.subagentWaits.holdsLiveSubagents(runId) || undefined });
    if (state.boundary.heldForSubagents) this.host.line.joinPool(runId);
    else { this.host.leaveMonitoringPool(runId); this.armIdleTimer(runId, state); }
  }

  /** A native ask parks mid-turn as a park for the user; a hold for its children ends at the
   *  subagent deadline, since no turn end opens a subagent wait for them. */
  holdNativeAsk(runId: string, state: ActiveRun): void {
    this.holdChildrenOrArmIdle(runId, state);
    this.host.subagentWaits.boundNativeAskHold(runId, state);
  }

  /**
   * Claude's `ScheduleWakeup` and a turn that ends with live workers and no worker wait open a timer
   * in the wait list (hearsay-tools/cezarion#1233): `ScheduleWakeup` for its `delaySeconds` clamped
   * to 60–3,600 (the interval without one), live workers for the configured interval. The
   * live-workers timer keeps the stored `monitoring-line` via, which saved runs carry. Idempotent per
   * `via`: while one is open the alias registers nothing and the timer keeps its deadline. The
   * live-workers timer is only a fallback: any open non-human wait suppresses its registration
   * (hearsay-tools/cezarion#1268), including the off/budget human fallback. With timers off and no
   * such wait it opens a `monitoring-line` human wait instead, and with the automatic-wake budget
   * spent a `budget` one (hearsay-tools/cezarion#1234); the park shows it. An autonomous run's nudge
   * keeps precedence over the timer.
   */
  private openTimerAlias(runId: string, state: ActiveRun, scheduleWakeup: number | null | undefined): void {
    const run = this.context.store.getRun(runId);
    if (!canProceedWithRun(run, () => this.host.workerExecutionStopped(runId), value => this.host.executionBlockedByRootFinish(value))) return;
    if (state.boundary.autonomous && this.host.countAutomaticWakes(runId) < this.maxAutoContinues && this.host.canAutoContinue(runId, state)) return;
    const via: WaitVia = scheduleWakeup === undefined ? 'monitoring-line' : 'schedule-wakeup';
    const open = openWaits(run);
    // The live-workers timer is a fallback, not another poll beside a wait that already supplies
    // its wake (hearsay-tools/cezarion#1268). Keep explicit ScheduleWakeup requests and existing timers.
    if (open.some(wait => via === 'monitoring-line' && !waitPolicyForWait(wait).userAnswers)) return;
    if (WAIT_KINDS.timer.duplicateMonitoring(open, via)) return;
    const minutes = this.context.semaphore.monitoringWakeIntervalMinutes();
    if (minutes === null) {
      if (WAIT_KINDS.timer.timersDisabled) {
        this.context.store.eventLog.appendEvent(runId, { type: 'note', message: 'automatic re-checks are off; waiting for you' });
        this.host.humanWaits.openHumanAlias(runId, state, 'monitoring-line');
      }
      return;
    }
    if (this.host.countAutomaticWakes(runId) >= this.maxAutoContinues) {
      if (!state.boundary.monitoringCapNoted) {
        transitionTurnBoundary(state, { kind: 'turn-end', phase: 'monitoring-cap', session: state.liveSession.session });
        this.context.store.eventLog.appendEvent(runId, {
          type: 'note',
          message: `automatic monitoring wake-up cap reached (${this.maxAutoContinues}); session remains parked`,
        });
      }
      this.host.humanWaits.openHumanAlias(runId, state, 'budget');
      return;
    }
    if (!this.host.waitEngine.hasRoom(run)) return;
    const delay = typeof scheduleWakeup === 'number' ? Math.min(this.scheduleWakeupMaxSeconds, Math.max(TIMER_MIN_SECONDS, Math.round(scheduleWakeup))) : undefined;
    const now = Date.now();
    const wait = WAIT_KINDS.timer.monitoringEntry(via, now, delay, minutes, state.waitIdentity.ciTurnId ?? 'monitoring');
    this.host.waitEngine.open(runId, state, wait, { withdraw: true, onCommitFailure: { log: `[hsq] monitoring timer checkpoint failed` }, park: false });
  }
}

/** The only writer that retires `doneAccepted` (ADR 0064, hearsay-tools/squawk#2587): `completed`
 *  when the run or its step finishes on the done; `reconsidered` when a human message, a new
 *  instruction, a failed wait result, a wait or question the agent registers, or a completion
 *  refusal withdraws it, and the agent must call `squawk_done` again. False when none was on record. */
export function retireDoneAccepted(store: RunLookup & RunWrites & { readonly eventLog: RunEventLog }, runId: string, as: 'completed' | 'reconsidered', reason: string): boolean {
  if (!store.getRun(runId)?.doneAccepted) return false;
  store.commitOutcome(runId, { kind: 'done-retired', as, reason }, {}, { bestEffort: true });
  if (as === 'reconsidered') store.eventLog.appendEvent(runId, { type: 'note', message: `squawk_done withdrawn: ${reason}` });
  return true;
}

/** Signals of the turn that ends, beside what the run recorded: a ScheduleWakeup it asked for and
 *  a native question still pending in it. */
export type DoneTurnSignals = { scheduledWake?: boolean | undefined; nativeAsk?: boolean | undefined };

/**
 * Whether the run's accepted `squawk_done` still holds (ADR 0064, hearsay-tools/squawk#2587): the
 * one decision, made from what was recorded after the done on any path. It no longer holds after a
 * human message (its `user-message` event), an instruction among the agent inputs (a steer, an
 * inbox read, a continuation's opening input), a failed wait result, a wait or question the agent
 * registered (the tool, the CLI, a native ask; a replay registers nothing), a native question in
 * this turn, or a ScheduleWakeup in a turn after the done's own. Input still owed is not read here:
 * the call refused it (`input_pending`), and a turn end delivers owed input before any done.
 */
export function acceptedDoneHolds(run: RunRecord, events: readonly RunEvent[], turn: DoneTurnSignals = {}): { holds: true } | { holds: false; reason: string; byInput: boolean } {
  const done = run.doneAccepted;
  if (!done) return { holds: false, reason: 'no done on record', byInput: false };
  const input = humanMessageAfter(events, done.seq) ?? instructionAfter(run, done) ?? failedResultAfter(run, done);
  if (input) return { holds: false, reason: input, byInput: true };
  const agent = registeredAfter(run, done) ?? (turn.nativeAsk ? 'the agent asked the user' : undefined)
    ?? (turn.scheduledWake && laterTurn(events, done.seq) ? 'the agent scheduled a wake-up' : undefined);
  return agent === undefined ? { holds: true } : { holds: false, reason: agent, byInput: false };
}

/** The only writer that spends the accepted done's one free delivery turn (hearsay-tools/squawk#2587):
 *  later deliveries charge as wakes do, so the wake cap still holds. */
export function spendDoneFreeTurn(store: RunWrites, runId: string): void {
  store.commitOutcome(runId, { kind: 'done-free-turn' }, {}, { bestEffort: true });
}

function hasRefusalAutoWait(refused: CompletionRefusal | undefined): boolean {
  return Boolean(refused?.requestIds?.length || refused?.registerAutoWait);
}

/** Input the run has not handed to the agent yet: a queued agent input or a resolved wait result. */
function undeliveredInput(run: RunRecord): boolean {
  return !!run.agentInputs?.some(input => !input.deliveredAt) || (run.waits ?? []).some(wait => wait.phase === 'resolved');
}

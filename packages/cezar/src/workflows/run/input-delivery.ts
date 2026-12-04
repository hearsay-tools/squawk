import type { WaitEngine } from './wait-engine.ts';
import { waitDeliveryLabel, waitPolicyForWait } from './wait-kinds.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { nudgeAwaitsAcknowledgement, nudgeRefusedAt, retireNudge } from './turn-nudges.ts';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { Wait } from '@open-mercato/cezar-contract/waits';
import type { InputDelivery as InputDeliveryPolicy } from '../../core/agent-runner.ts';
import { ReadonlySetView } from './readonly-collections.ts';
import type { ContentBlock } from '../../core/agent-runner.ts';
import type { AgentSession } from '../../core/agent-runner.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import type { ActiveRun } from '../active-run.ts';
import type { PastedContent, PersistedAttachment } from '../pasted-content.ts';
import { contentBlocksOf, pastedAttachmentsNote } from '../pasted-content.ts';
import { startCompletionCycle } from '../completion-policy.ts';
import { hasPrWait, openWaitsFooter, resolvedWaits, waitInputId } from '../waits.ts';
import type { RunExitId } from '../../runs/run-exits.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { enqueueAgentInput, agentInputBatch } from '../../core/agent-input-queue.ts';
import { acknowledgedBatch } from '../outcome-batches.ts';
import { analyseAcknowledgedInput, type AcknowledgedInput } from '../input-acknowledgement.ts';
import { pendingConversationBatch, reservesAutomaticWake, formatAgentInput } from './input-batch.ts';
import { clearUnreadInputTimer, clearHeldHumanInputTimer, harnessOwesInput, harnessHoldsHumanInput, clearIdleTimer } from './input-timers.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { canProceedWithRun, historyDeletionPending } from './run-guards.ts';
import { withFailuresCleared } from './wake-ledger.ts';
import { NativeSkillInputQueue } from './native-skill-input-queue.ts';
import { RunMemory } from './run-memory.ts';
import { resolvedWaitInputBatch } from './resolved-wait-input-batch.ts';
import * as inputReceipts from './input-receipts.ts';
import type { RunModuleContext, SettledTurn } from './types.ts';
import type { RunLine } from './run-line.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { RunSkills } from './run-skills.ts';
import type { AttachmentWriter } from './attachment-writer.ts';
import { answeringAskSeq, isQuestionPending, type HumanWaits } from './human-waits.ts';
import { questionAnswerInputId, type QuestionAnswerSource, type WorkerQuestions } from './worker-questions.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import { cancelLivenessTimer, LivenessTimers } from './liveness-timers.ts';
import { spendDoneFreeTurn } from './turn-settler.ts';
import { acceptedDoneDelivery } from './done-accepted.ts';
import { DONE_KEPT_NOTE, DONE_RECONSIDERED_NOTE } from '../turn-end.ts';
import {
  acknowledgeOpeningWake as acknowledgeOpeningWakeHelper,
  prepareOpeningWake as prepareOpeningWakeHelper,
  recordOpeningWakeTurn as recordOpeningWakeTurnHelper,
  type OpeningWake,
  type OpeningWakeOps,
  type PreparedOpeningWake,
} from './opening-wake.ts';

import {
  acknowledgedExit,
  cappedTimersBeforeFlush,
  latchInputFault,
  rejectedAcknowledgement,
  type HumanAnswerBudget,
} from './input-delivery-decisions.ts';

export { acknowledgedExit, cappedTimersBeforeFlush, latchInputFault, rejectedAcknowledgement };
export type { OpeningWake, PreparedOpeningWake };

// The flight keeps its identity across asynchronous acknowledgement. Only this module can
// change the reservation or attach the settled promise; readers receive getters only.
let flightWrites: {
  reserve(flight: InputFlight, reserved: boolean): void;
  settle(flight: InputFlight, settled: Promise<void>): void;
};

export class InputFlight {
  #session: AgentSession;
  #inputIds: readonly string[];
  #settled: Promise<void> | undefined;
  #wakeReserved: boolean | undefined;
  #admittedWake: boolean | undefined;
  constructor(session: AgentSession, inputIds: readonly string[], admittedWake?: boolean) {
    this.#session = session;
    this.#inputIds = Object.freeze([...inputIds]);
    this.#admittedWake = admittedWake;
    Object.freeze(this);
  }
  get session(): AgentSession { return this.#session; }
  get inputIds(): readonly string[] { return this.#inputIds; }
  get settled(): Promise<void> | undefined { return this.#settled; }
  /** Counts one reserved automatic wake until its ACK spends or refunds it. */
  get wakeReserved(): boolean | undefined { return this.#wakeReserved; }
  /** An admitted message-only wake spends its admission too. */
  get admittedWake(): boolean | undefined { return this.#admittedWake; }
  static {
    flightWrites = {
      reserve(flight, reserved) { flight.#wakeReserved = reserved; },
      settle(flight, settled) { flight.#settled = settled; },
    };
  }
}

/** Owed input handed to the transport in one session (ADR 0064). `inputIds` holds every input
 *  the session's attempts carried; `outcome` is the latest attempt's. A clean close of that session
 *  counts a failed wake delivery only when an attempt did not reach the agent
 *  (hearsay-tools/squawk#1289). `closed`: the session closed before the attempt's acknowledgement,
 *  so its input stays owed (hearsay-tools/squawk#3508). */
export interface DeliveryAttempt {
  readonly session: AgentSession;
  readonly inputIds: readonly string[];
  readonly outcome?: 'acknowledged' | 'closed' | 'failed';
}

// Only this module records a delivery attempt and its outcome; readers receive the frozen fact.
let attemptWrites: {
  open(group: InputGroup, attempt: DeliveryAttempt | undefined): void;
  record(group: InputGroup, attempt: DeliveryAttempt): void;
  settle(group: InputGroup, session: AgentSession, inputIds: readonly string[], outcome: NonNullable<DeliveryAttempt['outcome']>): void;
};

let openingWakeWrites: {
  set(group: InputGroup, wake: OpeningWake): void;
  clear(group: InputGroup): void;
};

/** Input transport, receipt and liveness state. All mutation commands live in this module. */
export class InputGroup {
  #agentInputError: string | undefined;
  #agentInputFlight: InputFlight | undefined;
  #openingWake: OpeningWake | undefined;
  #inputDelivery: InputDeliveryPolicy | undefined;
  #unreadInputIds: Set<string> | undefined;
  #unreadView: ReadonlySetView<string> | undefined;
  #consumedBeforeAck: Set<string> | undefined;
  #consumedView: ReadonlySetView<string> | undefined;
  #bundledInputIds: readonly string[] | undefined;
  #turnOpenerIds: readonly string[] | undefined;
  #retiredInFlight: Set<string> | undefined;
  #retiredView: ReadonlySetView<string> | undefined;
  #unreadInputTimer: NodeJS.Timeout | undefined;
  #unreadRetried: Set<string> | undefined;
  #retriedView: ReadonlySetView<string> | undefined;
  #heldHumanInputTimer: NodeJS.Timeout | undefined;
  #heldHumanInputSince: number | undefined;
  #heldHumanInputExpired: boolean | undefined;
  #openingAnswerAskSeq: number | undefined;
  #openingAgentInputId: string | undefined;
  #writingInput: boolean | undefined;
  #deliveryAttempt: DeliveryAttempt | undefined;
  constructor() { Object.freeze(this); }
  get agentInputError(): string | undefined { return this.#agentInputError; }
  get agentInputFlight(): InputFlight | undefined { return this.#agentInputFlight; }
  /** Owed wake payload carried directly on this continuation's opening turn. */
  get openingWake(): OpeningWake | undefined { return this.#openingWake; }
  get inputDelivery(): InputDeliveryPolicy | undefined { return this.#inputDelivery; }
  /** Accepted by an observable harness, awaiting its read report. */
  get unreadInputIds(): ReadonlySet<string> | undefined { return this.#unreadView; }
  /** Reads reported before their acceptance checkpoint. */
  get consumedBeforeAck(): ReadonlySet<string> | undefined { return this.#consumedView; }
  /** Messages carried behind a human answer, read at that turn's end. */
  get bundledInputIds(): readonly string[] | undefined { return this.#bundledInputIds; }
  /** The input the transport accepted at the last turn boundary: it opened the turn after it,
   *  which reads it whenever its harness reports the read (hearsay-tools/squawk#2587). A later
   *  boundary send, a human message included, replaces it; an accepted send mid-turn takes its
   *  inputs out of it. */
  get turnOpenerIds(): readonly string[] | undefined { return this.#turnOpenerIds; }
  /** Unread reports received while the same submission's ACK is pending. */
  get retiredInFlight(): ReadonlySet<string> | undefined { return this.#retiredView; }
  get unreadInputTimer(): NodeJS.Timeout | undefined { return this.#unreadInputTimer; }
  get unreadRetried(): ReadonlySet<string> | undefined { return this.#retriedView; }
  get heldHumanInputTimer(): NodeJS.Timeout | undefined { return this.#heldHumanInputTimer; }
  get heldHumanInputSince(): number | undefined { return this.#heldHumanInputSince; }
  get heldHumanInputExpired(): boolean | undefined { return this.#heldHumanInputExpired; }
  /** Only the older ask answered by this continuation's opening turn. */
  get openingAnswerAskSeq(): number | undefined { return this.#openingAnswerAskSeq; }
  get openingAgentInputId(): string | undefined { return this.#openingAgentInputId; }
  /** A turn started synchronously inside Squawk's write belongs to that write. */
  get writingInput(): boolean | undefined { return this.#writingInput; }
  /** The delivery this session attempted last, if any. */
  get deliveryAttempt(): DeliveryAttempt | undefined { return this.#deliveryAttempt; }

  recordInputError(message: string): void { this.#agentInputError = message; }
  attachFlight(flight: InputFlight): void { this.#agentInputFlight = flight; }
  clearFlight(): void { this.#agentInputFlight = undefined; }
  declareDelivery(delivery: InputDeliveryPolicy): void { this.#inputDelivery = Object.freeze({ ...delivery }); }
  resetUnreadInputs(): void {
    this.#unreadInputIds = new Set(); this.#unreadView = new ReadonlySetView(this.#unreadInputIds);
  }
  resetEarlyConsumption(): void {
    this.#consumedBeforeAck = new Set(); this.#consumedView = new ReadonlySetView(this.#consumedBeforeAck);
  }
  recordEarlyConsumption(id: string): void { this.#consumedBeforeAck?.add(id); }
  forgetEarlyConsumption(id: string): void { this.#consumedBeforeAck?.delete(id); }
  recordUnreadInput(id: string): void { this.#unreadInputIds?.add(id); }
  forgetUnreadInput(id: string): void { this.#unreadInputIds?.delete(id); }
  clearUnreadInputs(): void { this.#unreadInputIds?.clear(); }
  bundleInputs(ids: readonly string[]): void {
    this.#bundledInputIds = Object.freeze([...(this.#bundledInputIds ?? []), ...ids]);
  }
  clearBundledInputs(): void { this.#bundledInputIds = undefined; }
  markTurnOpeners(ids: readonly string[], opensTurn: boolean): void {
    this.#turnOpenerIds = Object.freeze(opensTurn ? [...ids] : (this.#turnOpenerIds ?? []).filter(id => !ids.includes(id)));
  }
  retireInFlight(id: string): void {
    if (!this.#retiredInFlight) {
      this.#retiredInFlight = new Set(); this.#retiredView = new ReadonlySetView(this.#retiredInFlight);
    }
    this.#retiredInFlight.add(id);
  }
  forgetRetiredInput(id: string): void { this.#retiredInFlight?.delete(id); }
  prepareUnreadRetry(): void {
    if (!this.#unreadRetried) {
      this.#unreadRetried = new Set(); this.#retriedView = new ReadonlySetView(this.#unreadRetried);
    }
  }
  recordUnreadRetry(id: string): void { this.#unreadRetried!.add(id); }
  retainUnreadTimer(timer: NodeJS.Timeout): void { this.#unreadInputTimer = timer; }
  unreadTimerFired(): void { this.#unreadInputTimer = undefined; }
  clearUnreadTimer(): void {
    cancelLivenessTimer(this.#unreadInputTimer);
    this.#unreadInputTimer = undefined;
  }
  retainHeldTimer(timer: NodeJS.Timeout): void { this.#heldHumanInputTimer = timer; }
  heldTimerFired(): void { this.#heldHumanInputTimer = undefined; }
  clearHeldTimer(resetClock = true): void {
    cancelLivenessTimer(this.#heldHumanInputTimer);
    this.#heldHumanInputTimer = undefined;
    if (resetClock) {
      this.#heldHumanInputSince = undefined;
      this.#heldHumanInputExpired = undefined;
    }
  }
  clearHeldClock(): void { this.#heldHumanInputSince = undefined; }
  beginHeldClock(): void { this.#heldHumanInputSince ??= Date.now(); }
  expireHeldInput(): void { this.#heldHumanInputExpired = true; }
  answerOpeningAsk(seq: number | undefined): void { this.#openingAnswerAskSeq = seq; }
  clearOpeningAnswer(): void { this.#openingAnswerAskSeq = undefined; }
  selectOpeningInput(id: string | undefined): void { this.#openingAgentInputId = id; }
  writeInput<T>(write: () => T): T {
    const previous = this.#writingInput;
    this.#writingInput = true;
    try { return write(); }
    finally { this.#writingInput = previous; }
  }
  static {
    attemptWrites = {
      // A new session starts its own record.
      open(group, attempt) {
        group.#deliveryAttempt = attempt && Object.freeze({ ...attempt, inputIds: Object.freeze([...attempt.inputIds]) });
      },
      // A later attempt keeps the inputs the session's earlier attempts carried: a close may still
      // requeue one of them unread.
      record(group, attempt) {
        const earlier = group.#deliveryAttempt?.session === attempt.session ? group.#deliveryAttempt.inputIds : [];
        group.#deliveryAttempt = Object.freeze({ ...attempt, inputIds: Object.freeze([...new Set([...earlier, ...attempt.inputIds])]) });
      },
      // An attempt that carried no input has no outcome to record.
      settle(group, session, inputIds, outcome) {
        const attempt = group.#deliveryAttempt;
        if (inputIds.length && attempt?.session === session && inputIds.every(id => attempt.inputIds.includes(id))) group.#deliveryAttempt = Object.freeze({ ...attempt, outcome });
      },
    };
    openingWakeWrites = {
      set(group, wake) {
        group.#openingWake = Object.freeze({ ...wake, inputIds: Object.freeze([...wake.inputIds]) });
      },
      clear(group) {
        group.#openingWake = undefined;
      },
    };
  }
}

for (const type of [InputGroup, InputFlight]) {
  Object.freeze(type.prototype);
  Object.freeze(type);
}
export function createInputGroup(): InputGroup { return new InputGroup(); }

/** The one way input reaches a live session's transport: every send records the owed input it
 *  carries as this session's delivery attempt (hearsay-tools/squawk#1289). A session's opening
 *  prompt is the only other way, and `openDeliveryScope` records it. The
 *  `agent-session-send-outside-handoff` lint rule refuses a send anywhere else. */
function handToTransport<T>(state: ActiveRun, session: AgentSession, inputIds: readonly string[], send: (session: AgentSession) => T): T {
  const sent = state.inputState.writeInput(() => send(session));
  if (sent && inputIds.length) attemptWrites.record(state.inputState, { session, inputIds });
  return sent;
}

type RoutedAnswer = { askSeq: number; source: QuestionAnswerSource; reply: AgentInput; text: string; state: ActiveRun | undefined; fallback: boolean };
export type AnswerPendingQuestionSource = 'parent' | 'user' | 'cezar';
export interface AnswerPendingQuestionOptions {
  text: string;
  source: AnswerPendingQuestionSource;
  askSeq?: number | undefined;
  answerInputId?: string | undefined;
  images?: PastedContent[] | undefined;
}
export type AnswerPendingQuestionResult =
  | { ok: true; askSeq: number; state: 'delivered' | 'queued' }
  | { ok: false; code: 'not_found' | 'stale_question' | 'incompatible_state'; error: string };
export const HELD_HUMAN_INPUT_RECHECK_MS = 250;
interface InputDeliveryHost {
  active: ReadonlyMap<string, ActiveRun>;
  line: RunLine; workerExecutions: TaskExecutions; runSkills: RunSkills; attachments: AttachmentWriter;
  humanWaits: HumanWaits; workerQuestions: WorkerQuestions; waitEngine: WaitEngine;
  inputReceiptHost: inputReceipts.InputReceiptsHost;
  isActive(id: string): boolean; move(id: string, exit: RunExitId): unknown;
  workerExecutionStopped(id: string): boolean; executionBlockedByRootFinish(run: RunRecord): boolean;
  hasUnansweredHumanAsk(id: string): boolean; countAutomaticWakes(id: string, budget?: HumanAnswerBudget): number;
  recoveringRun(id: string): boolean; continueRun(id: string, opts: ContinueRunOptions, defer: boolean): { ok: boolean; error?: string };
  canProceedWithRun(id: string, run: RunRecord | undefined): boolean;
  parkForUser(id: string, state: ActiveRun, step: string | undefined): void;
  settleTurn(id: string, state: ActiveRun, entry: 'ack' | 'ready', turn: SettledTurn): boolean;
  boundaryTurn(id: string, state: ActiveRun, session: AgentSession, done: boolean): SettledTurn;
  canAutoContinue(id: string, state: ActiveRun): boolean; armNoWaitNudgeReplyTimer(id: string, state: ActiveRun): void;
  awaitCompletionNudgeReply(id: string, state: ActiveRun, session: AgentSession, armTimer?: boolean): void;
  queueWaitWake(id: string): void; owesWake(run: RunRecord, budget?: HumanAnswerBudget): boolean; owedWakeInputIds(run: RunRecord): string[];
  pendingConversationWakes(run: RunRecord, budget?: HumanAnswerBudget): AgentInput[]; routedAnswer(id: string): AgentInput | undefined;
  spendWakeAdmission(id: string, state: ActiveRun, owed: boolean, turnRuns: boolean): void; cancelAutomaticAtCap(id: string, waits: readonly Wait[]): void;
  restoreWorkerWaitInputs(id: string): void;
  reparkWithoutWaits(id: string, state: ActiveRun): void; holdPeerWakesAtCap(id: string): void;
  reconcileWorkerWaits(): void; unreadInputGraceMs(): number;
  submitAgentInput(id: string, state: ActiveRun, content: ContentBlock[], inputs?: readonly string[], budget?: HumanAnswerBudget): boolean;
  /** `SubagentWaits.endParkHold`: a park's hold for native subagents ends when the run leaves it. */
  endParkHold(id: string, state: ActiveRun): void;
  /** `TurnNudges.acknowledgeNudge`: the harness acknowledged the nudge `session` was sent. */
  acknowledgeNudge(id: string, state: ActiveRun, session: AgentSession): void;
}

function unreadInputUnconfirmedNote(count: number): string {
  return `delivered ${count} message${count === 1 ? '' : 's'}; the agent did not confirm reading ${count === 1 ? 'it' : 'them'}`;
}

export class InputDelivery {
  private readonly nativeInputs: NativeSkillInputQueue;

  constructor(private readonly context: RunModuleContext, private readonly host: InputDeliveryHost, private readonly maxAutoContinues: number, private readonly routedQuestionRefusal: string,
    private readonly timers = new LivenessTimers(), memory = new RunMemory()) {
    this.nativeInputs = new NativeSkillInputQueue(context, {
      get active() { return host.active; }, get attachments() { return host.attachments; },
      get runSkills() { return host.runSkills; }, get line() { return host.line; },
      canProceedWithRun: (id, run) => host.canProceedWithRun(id, run),
      questionPending: (id, state) => this.questionPending(id, state, this.context.store.getRun(id)),
      parkForUser: (id, state, step) => host.parkForUser(id, state, step),
      authorizeHumanMessage: id => this.authorizeHumanMessage(id),
      recordHumanMessage: (id, state, content, persisted) => this.recordHumanMessage(id, state, content, persisted),
      latchAgentInputError: (id, state, session, message) => this.latchAgentInputError(id, state, session, message),
      deliverMessage: (id, content, messageId, blocks, persisted) => this.deliverMessage(id, content, messageId, blocks, persisted),
      handleAgentInputReady: (id, state, session) => this.handleAgentInputReady(id, state, session),
    }, memory);
  }

  /** Returning true keeps turn settlement behind accepted human input. */
  releaseNativeInputs(runId: string, state: ActiveRun): boolean { return this.nativeInputs.release(runId, state); }
  clearNativeInputs(runId: string): void { this.nativeInputs.clear(runId); }

  steerWorker(runId: string, input: AgentInput): 'queued' | 'delivered' {
    const run = this.context.store.getRun(runId);
    if (!run || run.delegation?.role !== 'worker' || run.delegation.parentRunId !== input.parentRunId) {
      throw new DelegationPolicyError('denied_scope', 'not an owned worker');
    }
    if (this.host.executionBlockedByRootFinish(run)) throw new DelegationPolicyError('incompatible_state', 'parent finish is pending');
    const queue = enqueueAgentInput(run, input);
    this.context.store.commitAgentInputs(runId, queue);
    this.context.store.eventLog.appendEvent(runId, { type: 'agent-input', input: queue[queue.length - 1] });
    this.flushAgentInputs(runId);
    const error = this.host.active.get(runId)?.inputState.agentInputError;
    if (error) throw new DelegationPolicyError('incompatible_state', error);
    return this.context.store.getRun(runId)?.agentInputs?.find(entry => entry.id === input.id)?.deliveredAt ? 'delivered' : 'queued';
  }

  sendMessage(runId: string, content: PastedContent[], messageId?: string): boolean {
    const state = this.host.active.get(runId);
    // An answer unblocks this turn; a held skill starts only after that turn ends.
    if (state && this.questionPending(runId, state, this.context.store.getRun(runId))) return this.deliverMessage(runId, content, messageId);
    if (this.nativeInputs.handles(runId, content)) return this.nativeInputs.enqueue(runId, content, messageId);
    return this.deliverMessage(runId, content, messageId);
  }

  respondPermission(runId: string, requestId: string, optionId: string): boolean {
    const state = this.host.active.get(runId);
    const run = this.context.store.getRun(runId);
    if (this.context.disposed() || !state?.liveSession.sessionLive || state.liveSession.cancelled || state.liveSession.finishRequested || !this.host.canProceedWithRun(runId, run) ||
        !state.liveSession.pendingPermissions?.has(requestId)) return false;
    return state.liveSession.session!.respondPermission?.(requestId, optionId) ?? false;
  }

  /** Latch an agent input error, then interrupt: a transport failure the interrupt causes is secondary. */
  latchAgentInputError(runId: string, state: ActiveRun, session: AgentSession, message: string): void {
    state.inputState.recordInputError(message);
    try { transitionTurnBoundary(runId, state, { kind: 'input-error', phase: 'interrupt', session }, { interruptSession: wire => wire.interrupt() }); } finally {
      try { this.context.store.eventLog.appendEvent(runId, { type: 'error', message }); }
      catch { console.error(`[hsq] ${message}`); }
    }
  }

  deliverConversationInput(runId: string): void {
    if (this.context.disposed()) return;
    const run = this.context.store.getRun(runId);
    if (!run?.delegation || run.delegation.role === 'invalid' || historyDeletionPending(this.context.store, runId) ||
      this.host.executionBlockedByRootFinish(run) || !['queued', 'running', 'waiting'].includes(run.status) ||
      this.host.workerExecutionStopped(runId)) return;
    // Only the parent's reply to a routed question answers it (#505), through the answer seam.
    // An answer already executing keeps its checkpoint until turn-end but holds no input (#935).
    if (this.host.hasUnansweredHumanAsk(runId)) this.answerRoutedQuestion(runId);
    this.host.waitEngine.resolvePeerWaits([runId]); // The one exception: a named peer's message ends a peer wait (hearsay-tools/cezarion#1995).
    // Messages are not waits (hearsay-tools/cezarion#1235): one the run has not received wakes it
    // through the wait list's admission, beside every open wait and a pending question, and ends
    // none of them. A turn in progress takes it at once, as steering.
    const current = this.context.store.getRun(runId);
    if (!current || !this.host.pendingConversationWakes(current).length) { this.host.holdPeerWakesAtCap(runId); return; }
    const state = this.host.active.get(runId);
    if (current.status === 'waiting' && (!state || state.boundary.atTurnBoundary === state.liveSession.session)) this.host.queueWaitWake(runId);
    else if (!this.host.recoveringRun(runId)) this.flushAgentInputs(runId);
  }

  /** Shared core answer operation (hearsay-tools/squawk#4779): binds to one open ask (`askSeq`
   *  checked when given), delivers via live wire or scheduler continuation, records
   *  `human-input-delivered`, resolves `HumanWaitEntry`, and retires any unread supervisor notice. */
  answerPendingQuestion(taskId: string, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const validated = this.validatePendingAnswerTarget(taskId, opts.askSeq);
    if (!validated.ok) return validated;
    const { run, pendingSeq } = validated;
    if (opts.source === 'user') return this.deliverOperatorAnswer(taskId, pendingSeq, opts);
    return this.deliverSupervisorAnswer(taskId, run, pendingSeq, opts);
  }

  private validatePendingAnswerTarget(
    taskId: string,
    askSeq: number | undefined,
  ): { ok: true; run: RunRecord; pendingSeq: number } | Extract<AnswerPendingQuestionResult, { ok: false }> {
    const run = this.context.store.getRun(taskId);
    if (!run) return { ok: false, code: 'not_found', error: 'Task not found' };
    if (!this.acceptsPendingAnswer(taskId, run)) {
      return { ok: false, code: 'incompatible_state', error: 'Task is no longer accepting answers' };
    }
    const pendingSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, taskId);
    if (pendingSeq === undefined) {
      return { ok: false, code: 'stale_question', error: 'Question is no longer open' };
    }
    if (askSeq !== undefined && pendingSeq !== askSeq) {
      return { ok: false, code: 'stale_question', error: `Question ${askSeq} is no longer open (current open question is ${pendingSeq})` };
    }
    return { ok: true, run, pendingSeq };
  }

  private acceptsPendingAnswer(taskId: string, run: RunRecord): boolean {
    const destroyed = run.delegation?.role === 'worker' && Boolean(run.delegation.destroy);
    return !this.context.disposed() &&
      !historyDeletionPending(this.context.store, taskId) &&
      ['queued', 'running', 'waiting'].includes(run.status) &&
      !run.stopping &&
      !destroyed &&
      !this.host.workerExecutionStopped(taskId);
  }

  private deliverOperatorAnswer(taskId: string, pendingSeq: number, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const content: PastedContent[] = [
      ...(opts.images ?? []),
      ...(opts.text.trim() ? [{ type: 'text' as const, text: opts.text }] : []),
    ];
    if (this.sendMessage(taskId, content)) return { ok: true, askSeq: pendingSeq, state: 'delivered' };
    const resumed = this.host.continueRun(taskId, {
      text: opts.text,
      ...(opts.images?.length ? { images: opts.images } : {}),
    }, false);
    if (!resumed.ok) return { ok: false, code: 'incompatible_state', error: resumed.error ?? 'Answer could not be delivered' };
    this.host.workerQuestions.retireQuestionNotice(taskId, pendingSeq);
    return { ok: true, askSeq: pendingSeq, state: 'queued' };
  }

  private deliverSupervisorAnswer(taskId: string, run: RunRecord, pendingSeq: number, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const supervisorId = supervisorIdOf(run) ?? taskId;
    const isCezar = opts.source === 'cezar';
    const storedId = isCezar ? this.host.workerQuestions.undeliveredAnswerId(taskId, pendingSeq) : questionAnswerInputId(taskId, pendingSeq);
    if (!run.agentInputs?.some(entry => entry.id === storedId)) {
      const input: AgentInput = isCezar
        ? { id: storedId, parentRunId: taskId, source: 'lifecycle', purpose: 'undelivered-question', text: opts.text, createdAt: new Date().toISOString() }
        : { id: storedId, source: 'agent', parentRunId: supervisorId, text: opts.text, createdAt: new Date().toISOString() };
      this.context.store.commitAgentInputs(taskId, [...(run.agentInputs ?? []), input]);
    }
    this.host.workerQuestions.retireQuestionNotice(taskId, pendingSeq, supervisorId);
    this.answerRoutedQuestion(taskId);
    const delivered = !!this.context.store.getRun(taskId)?.agentInputs?.find(entry => entry.id === storedId)?.deliveredAt;
    return { ok: true, askSeq: pendingSeq, state: delivered ? 'delivered' : 'queued' };
  }

  /** The parent's reply answers the routed question like a human answer would: through the
   * live session's native answer seam, or by reopening a session that is gone (#505). */
  answerRoutedQuestion(runId: string, admitted = false): void {
    const answer = this.pendingRoutedAnswer(runId);
    if (!answer) return;
    const { state } = answer;
    if (!state) this.reopenRoutedAnswer(runId, answer);
    else this.deliverRoutedAnswer(runId, state, answer, admitted);
  }

  private pendingRoutedAnswer(runId: string) {
    const answer = this.host.workerQuestions.pendingAnswer(runId);
    const run = this.context.store.getRun(runId);
    // A stopped worker is the human's to continue; a parent answer never revives it.
    if (!answer || run?.delegation?.role !== 'worker' || !['queued', 'running', 'waiting'].includes(run.status)) return undefined;
    // Verbatim: a native answer seam parses `Header: label` lines, exactly as a human's.
    const reply = answer.input;
    const text = reply.text;
    const state = this.host.active.get(runId);
    const fallback = this.host.workerQuestions.isWorkerFallbackAsk(runId, answer.askSeq);
    return { askSeq: answer.askSeq, source: answer.source, reply, text, state, fallback };
  }

  private reopenRoutedAnswer(runId: string, answer: RoutedAnswer): void {
    const { text, reply, fallback } = answer;
    // An automated answer is not a human override: the reopened session waits for capacity.
    // It withdraws no wait (hearsay-tools/cezarion#1235).
    if (this.host.isActive(runId)) return;
    const result = this.host.continueRun(runId, { text, answerInputId: reply.id }, true);
    if (!result.ok) this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: `parent answer not delivered: ${result.error}` });
    else if (fallback) this.host.workerQuestions.chargeWorkerFallbackReply(runId);
  }

  private deliverRoutedAnswer(runId: string, state: ActiveRun, answer: RoutedAnswer, admitted: boolean): void {
    const { askSeq, source, reply, text, fallback } = answer;
    if (!state.liveSession.session?.open || state.liveSession.cancelled || state.inputState.openingAgentInputId === reply.id) return;
    // Already waiting for admission: only the admission itself may deliver it.
    if (!admitted && (this.host.line.hasWake(runId) || this.host.line.isAdmitted(runId))) return;
    if (!admitted && this.host.line.isParked(runId)) {
      // The parked worker released its slot: the answer is a wake (`owesWake`), which the
      // scheduler's admission delivers here (`deliverAdmittedWake`). It withdraws no wait the
      // worker registered before asking (hearsay-tools/cezarion#1235).
      this.host.queueWaitWake(runId);
      return;
    }
    const bundle = state.boundary.atTurnBoundary === state.liveSession.session ? pendingConversationBatch(this.context.store.getRun(runId), state, input => formatAgentInput(input, this.context.store.conversations), reply.id) : undefined;
    const session = state.liveSession.session;
    const content = [{ type: 'text' as const, text }, ...(bundle ? [{ type: 'text' as const, text: bundle.text }] : [])];
    const delivered = [reply.id, ...(bundle?.inputs.map(input => input.id) ?? [])];
    const opensTurn = state.boundary.atTurnBoundary === session;
    if (!handToTransport(state, session, delivered, wire => wire.sendMessage(content))) return;
    state.inputState.markTurnOpeners(delivered, opensTurn);
    this.context.store.eventLog.appendEvent(runId, { type: 'human-input-delivered', askSeq, source });
    this.host.workerQuestions.retireQuestionNotice(runId, askSeq);
    inputReceipts.commitRoutedAnswer(this.context, runId, state, { askSeq, delivered: [reply.id, ...(bundle?.inputs.map(input => input.id) ?? [])] }, fallback, this.maxAutoContinues);
    // Spend the answer's admission now so later messages can steer before its turn ends.
    if (this.host.line.retireAdmission(runId)) transitionTurnBoundary(state, { kind: 'input-ack', phase: 'wake-turn', session: state.liveSession.session });
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'refresh-question', session: state.liveSession.session, pending: hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)) });
    if (!state.boundary.pendingHumanAsk) this.flushAgentInputs(runId);
    this.resumeParkedRun(runId, state);
  }

  /** Accepted input may be temporarily refused while a backend HTTP ack is
   * outstanding. That is not an empty queue and must not trigger automatic DONE. `except` leaves
   * out inputs already submitted, such as an acknowledgement still in flight. */
  hasQueuedAgentInputs(runId: string, except: readonly string[] = []): boolean {
    const run = this.context.store.getRun(runId);
    return !!run && ['queued', 'running', 'waiting'].includes(run.status) &&
      !(run.delegation?.role === 'worker' && run.delegation.destroy) &&
      (!!run.agentInputs?.some(input => !input.deliveredAt && !except.includes(input.id)) || harnessOwesInput(this.host.active.get(runId)));
  }

  /** An idle, open boundary with nothing left to deliver: DONE closes, otherwise the
   * run parks as waiting or monitoring. Shared by acknowledgements that land after a
   * turn ended and by the unread-input grace timer (#505). */
  settleIdleBoundary(runId: string, state: ActiveRun, session: AgentSession): void {
    // An in-flight acknowledgement still owns this boundary; its .then re-settles.
    if (harnessHoldsHumanInput(state) || state.inputState.agentInputFlight) return;
    const proseGate = state.boundary.parkAfterAck?.session === session && state.boundary.parkAfterAck.humanGate;
    if (this.reparkPendingQuestion(runId, state, session, proseGate)) return;
    if (state.boundary.atTurnBoundary !== session || (state.boundary.pendingHumanAsk && !proseGate) || (!proseGate && this.hasQueuedAgentInputs(runId))) return;
    // The turn end deferred to this acknowledgement (OpenCode HTTP/SSE): the turn that answered an
    // input finished before the input's acknowledgement. Its done, the waits still owed (a wake
    // acknowledged after its turn ended) or the turn end it kept (`parkAfterAck`) settle now, with
    // queued and accepted input still taking priority above (hearsay-tools/cezarion#1234, #1525).
    // Squawk's own human wait is not owed: the rule decides, and the agent's wait replaces it.
    const done = state.boundary.doneAtBoundary === session;
    if (!done && (this.host.line.isParked(runId) ||
      (state.boundary.parkAfterAck?.session !== session && (proseGate || !this.host.humanWaits.holdsAgentWaits(runId))))) return;
    this.host.settleTurn(runId, state, 'ack', this.host.boundaryTurn(runId, state, session, done));
  }

  private reparkPendingQuestion(runId: string, state: ActiveRun, session: AgentSession, proseGate: boolean | undefined): boolean {
    // A wake beside a pending question can be acknowledged after its turn ended, and its
    // checkpoint takes the run out of the question's park: park for the question again
    // (hearsay-tools/cezarion#1233).
    if (state.boundary.pendingHumanAsk && !proseGate && state.boundary.atTurnBoundary === session && session.open &&
      !this.host.line.isParked(runId) && state.liveSession.currentStepId) {
      this.host.parkForUser(runId, state, state.liveSession.currentStepId);
      return true;
    }
    return false;
  }

  /** #505 liveness bound: a harness that accepted input and then neither read it nor ran
   * another turn must not hold the run and its slot forever. After a quiet grace window the
   * input is resubmitted once; after a second it is left delivered but unconfirmed. */
  armUnreadInputTimer(runId: string, state: ActiveRun): void {
    clearUnreadInputTimer(state);
    const session = state.liveSession.session;
    if (!session?.open || state.boundary.pendingHumanAsk || !harnessOwesInput(state) || state.inputState.agentInputFlight) return;
    const timer = this.timers.arm({ kind: 'unread-input', runId, delayMs: this.host.unreadInputGraceMs(),
      session: { armed: session, current: () => state.liveSession.session }, forget: () => state.inputState.unreadTimerFired() }, () => {
      if (this.context.disposed() || this.host.active.get(runId) !== state || !session.open || state.liveSession.cancelled ||
        state.boundary.pendingHumanAsk || state.inputState.agentInputFlight || !harnessOwesInput(state)) return;
      const ids = [...state.inputState.unreadInputIds!];
      const retried = ids.filter(id => state.inputState.unreadRetried?.has(id));
      const fresh = ids.filter(id => !state.inputState.unreadRetried?.has(id));
      if (retried.length) {
        for (const id of retried) state.inputState.forgetUnreadInput(id);
        try { this.context.store.commitAgentInputsUnconfirmed(runId, retried); } catch { /* receipt stays awaiting; a restart replays it */ }
        this.context.store.eventLog.appendEvent(runId, { type: 'note', message: unreadInputUnconfirmedNote(retried.length) });
      }
      if (fresh.length) {
        state.inputState.prepareUnreadRetry();
        for (const id of fresh) state.inputState.recordUnreadRetry(id);
        inputReceipts.retireUnreadInputs(this.context, this.host.inputReceiptHost, runId, state, fresh, true);
      }
      // No content since the last turn ended: the harness is idle, whatever turn it announced.
      if (!harnessOwesInput(state) && !state.inputState.agentInputFlight) {
        transitionTurnBoundary(state, { kind: 'unread-expired', phase: 'restore-boundary', session });
        if (state.boundary.parkAfterAck?.session !== session) transitionTurnBoundary(state, { kind: 'unread-expired', phase: 'restore-ack', session });
        this.settleIdleBoundary(runId, state, session);
      }
    });
    state.inputState.retainUnreadTimer(timer);
  }

  /** #486: a turn-end deferred close/park only because the harness still held a human follow-up. */
  armHeldHumanInputTimer(runId: string, state: ActiveRun): void {
    clearHeldHumanInputTimer(state, false);
    const session = state.liveSession.session;
    if (!session?.open || !harnessHoldsHumanInput(state)) {
      state.inputState.clearHeldClock();
      return;
    }
    state.inputState.beginHeldClock();
    const timer = this.timers.arm({ kind: 'held-human-input', runId, delayMs: HELD_HUMAN_INPUT_RECHECK_MS,
      session: { armed: session, current: () => state.liveSession.session }, forget: () => state.inputState.heldTimerFired() }, () => {
      if (this.context.disposed() || this.host.active.get(runId) !== state || !session.open ||
        state.liveSession.cancelled || state.boundary.idleClosed || state.boundary.atTurnBoundary !== session) return;
      if (harnessHoldsHumanInput(state)) {
        // An in-flight ACK still owns this boundary; its .then re-settles.
        if (state.inputState.agentInputFlight) {
          this.armHeldHumanInputTimer(runId, state);
          return;
        }
        if (Date.now() - (state.inputState.heldHumanInputSince ?? 0) >= this.host.unreadInputGraceMs()) {
          const held = session.heldHumanInputCount?.() ?? 0;
          this.context.store.eventLog.appendEvent(runId, {
            type: 'note',
            message: held > 0
              ? unreadInputUnconfirmedNote(held)
              : 'delivered held messages; the agent did not confirm reading them',
          });
          transitionTurnBoundary(runId, state, { kind: 'held-input-expired', phase: 'expire', session }, { expireHeldInput: () => state.inputState.expireHeldInput() });
          this.settleIdleBoundary(runId, state, session);
          return;
        }
        this.armHeldHumanInputTimer(runId, state);
        return;
      }
      this.settleIdleBoundary(runId, state, session);
    });
    state.inputState.retainHeldTimer(timer);
  }

  private inputReadyAuthorized(runId: string, state: ActiveRun, session: AgentSession | undefined): session is AgentSession {
    return !(!session || this.context.disposed() || this.host.active.get(runId) !== state || state.liveSession.session !== session ||
      !session.open || state.boundary.idleClosed || state.liveSession.cancelled || state.liveSession.finishRequested || state.inputState.agentInputError || state.liveSession.agentSessionError);
  }

  /** A callback from an old/replaced/disposed session carries no authority. */
  handleAgentInputReady(runId: string, state: ActiveRun, session: AgentSession | undefined): void {
    if (!this.inputReadyAuthorized(runId, state, session)) return;
    if (this.nativeInputs.markReady(runId, state, session)) return;
    if (this.releaseNativeInputs(runId, state)) return;
    // Durable input always gets the first opportunity. Only the same refused,
    // completed boundary may retry; ordinary/native question parks are not wakes.
    if (this.flushAgentInputs(runId)) return;
    // #486: held human input drained at this still-current boundary with no new turn.
    // Runners fire onAgentInputReady from the transport ACK finally/callback while
    // agentInputFlight is still set; settling here parks before the ACK .then can nudge.
    const idle = state.boundary.atTurnBoundary === session && !harnessHoldsHumanInput(state) &&
      !state.inputState.agentInputFlight && !harnessOwesInput(state);
    // The refused autonomous nudge retries at the boundary it waited at: the turn-end rule decides it
    // again (hearsay-tools/cezarion#1525).
    // It keeps tryAutonomousNudge's own guards: a run that may not continue on its own keeps the
    // retry pending, bounded by the idle timer.
    if (idle && nudgeRefusedAt(state, session) && state.boundary.doneAtBoundary !== session && state.liveSession.currentStepId &&
      state.boundary.autonomous && this.host.canAutoContinue(runId, state)) {
      this.host.settleTurn(runId, state, 'ready', { ...this.host.boundaryTurn(runId, state, session, false), monitoring: false });
      return;
    }
    if (idle) this.settleIdleBoundary(runId, state, session);
  }

  /** A session opens with its opening prompt as its only delivery attempt: the opening input a
   *  continuation carries, any sessionless opening wake payload, and, when an admitted wake
   *  reopened it, everything that wake owes (hearsay-tools/squawk#1289, hearsay-tools/squawk#4689).
   *  Any other session opens with none. */
  openDeliveryScope(runId: string, state: ActiveRun, session: AgentSession): void {
    const opening = state.inputState.openingAgentInputId;
    const wakeIds = state.inputState.openingWake?.inputIds ?? [];
    const run = this.host.line.isAdmitted(runId) ? this.context.store.getRun(runId) : undefined;
    const owed = run ? this.host.owedWakeInputIds(run) : [];
    const inputIds = [...new Set([...(opening ? [opening] : []), ...wakeIds, ...owed])];
    attemptWrites.open(state.inputState, inputIds.length ? { session, inputIds } : undefined);
  }

  private openingWakeOps(): OpeningWakeOps {
    return {
      maxAutoContinues: this.maxAutoContinues,
      supersedeFallbackBeforeFlush: (id, state, run) => this.supersedeFallbackBeforeFlush(id, state, run),
      questionPending: (id, state, run) => this.questionPending(id, state, run),
      noteAcceptedDone: (id, ids) => this.noteAcceptedDone(id, ids),
      latchAgentInputError: (id, state, session, message) => this.latchAgentInputError(id, state, session, message),
      setOpeningWake: (state, wake) => openingWakeWrites.set(state.inputState, wake),
      clearOpeningWake: state => openingWakeWrites.clear(state.inputState),
      settleAttempt: (state, session, ids) => attemptWrites.settle(state.inputState, session, ids, 'acknowledged'),
    };
  }

  prepareOpeningWake(runId: string, state: ActiveRun, checkpoint: RunRecord['continuationMessage'], prompt: string): PreparedOpeningWake {
    return prepareOpeningWakeHelper(this.context, this.host, this.openingWakeOps(), runId, state, checkpoint, prompt);
  }

  recordOpeningWakeTurn(runId: string, state: ActiveRun, session: AgentSession): void {
    recordOpeningWakeTurnHelper(this.host, runId, state, session);
  }

  acknowledgeOpeningWake(runId: string, state: ActiveRun, session: AgentSession): boolean {
    return acknowledgeOpeningWakeHelper(this.context, this.host, this.openingWakeOps(), runId, state, session);
  }

  clearOpeningWake(state: ActiveRun): void {
    openingWakeWrites.clear(state.inputState);
  }

  acknowledgeSilentOpeningWake(runId: string, state: ActiveRun, session: AgentSession): void {
    if (!state.inputState.openingWake?.refusal) return;
    this.acknowledgeOpeningWake(runId, state, session);
  }

  /** Reservation is synchronous; only an acknowledged transport may checkpoint delivery. */
  submitAgentInput(runId: string, state: ActiveRun, content: ContentBlock[], inputIds: readonly string[] = [], beforeHumanReset?: HumanAnswerBudget): boolean {
    if (this.nativeInputs.pending(runId)) return false;
    const session = state.liveSession.session;
    if (!session?.open || state.inputState.agentInputFlight || state.liveSession.cancelled || state.liveSession.finishRequested || state.inputState.agentInputError) return false;
    if (!this.admitsAgentInput(runId, state, session, inputIds, beforeHumanReset)) return false;
    const done = this.noteAcceptedDone(runId, inputIds);
    content = this.withTurnNotes(runId, content, done);
    // A refusal queued for a closed session (hearsay-tools/cezarion#1301): this turn is the nudge's.
    const refusal = !!this.context.store.getRun(runId)?.agentInputs?.some(input => input.purpose === 'completion-refusal' && inputIds.includes(input.id));
    const atBoundary = state.boundary.atTurnBoundary === session;
    const flight = new InputFlight(session, inputIds, this.host.line.isAdmitted(runId) && atBoundary ? true : undefined);
    // A batch with timer results is an automatic wake: it reserves one unit of the budget now, so a timer that comes due before this acknowledgement counts it, and gives it back if the batch is refused or its acknowledgement rejects (hearsay-tools/cezarion#1233).
    // The accepted done's one free delivery turn costs no wake: the run finishes when it ends (hearsay-tools/squawk#2587).
    if (done !== 'free' && reservesAutomaticWake(this.context.store.getRun(runId), flight, inputIds, () => this.host.countAutomaticWakes(runId, beforeHumanReset), this.maxAutoContinues)) flightWrites.reserve(flight, true);
    state.inputState.attachFlight(flight);
    const settled = this.sendAgentInput(runId, state, flight, content, refusal);
    if (!settled) return false;
    // Only a send the transport accepted at a boundary opens the turn after it (hearsay-tools/squawk#2587).
    state.inputState.markTurnOpeners(inputIds, atBoundary);
    this.host.workerExecutions.trackDelivery(runId, settled);
    this.resumeParkedRun(runId, state, beforeHumanReset);
    this.recordAgentInputTurn(runId, state, flight, refusal);
    return true;
  }

  /** Every delivered turn ends with the waits still open, then the accepted done's note
   *  (`noteAcceptedDone`, hearsay-tools/squawk#2587). */
  private withTurnNotes(runId: string, content: ContentBlock[], delivery: ReturnType<typeof acceptedDoneDelivery>): ContentBlock[] {
    const footer = openWaitsFooter(this.context.store.getRun(runId)?.waits ?? []);
    const done = delivery === undefined ? undefined : delivery === 'withdrawn' ? DONE_RECONSIDERED_NOTE : DONE_KEPT_NOTE;
    return [...content, ...[footer, done].flatMap(note => note ? [{ type: 'text' as const, text: `\n\n${note}` }] : [])];
  }

  /** Input delivered while a `cezar_done` is on record (hearsay-tools/squawk#2587): how it goes
   *  (`acceptedDoneDelivery`). The turn end decides whether the done still holds; delivery spends
   *  only its one free turn. */
  private noteAcceptedDone(runId: string, inputIds: readonly string[]): ReturnType<typeof acceptedDoneDelivery> {
    const run = this.context.store.getRun(runId);
    if (!run?.doneAccepted) return undefined;
    const delivery = acceptedDoneDelivery(run, this.context.store.eventLog.readEvents(runId), inputIds);
    if (delivery === 'free') spendDoneFreeTurn(this.context.store, runId);
    return delivery;
  }

  private recordAgentInputTurn(runId: string, state: ActiveRun, flight: NonNullable<ActiveRun['inputState']['agentInputFlight']>, refusal: boolean): void {
    const { session, inputIds } = flight;
    if (flight.admittedWake || resolvedWaits(this.context.store.getRun(runId) ?? {}).some(wait => inputIds.includes(waitInputId(wait)))) transitionTurnBoundary(state, { kind: 'input-ack', phase: 'wake-turn', session });
    // A refusal queued while the session was gone makes this the nudge's turn; any other input is a wake, which starts a fresh cycle (hearsay-tools/cezarion#1301). A live nudge carries no input.
    if (refusal) this.host.awaitCompletionNudgeReply(runId, state, session);
    else if (inputIds.length) startCompletionCycle(state);
  }

  private admitsAgentInput(runId: string, state: ActiveRun, session: NonNullable<ActiveRun['liveSession']['session']>, inputIds: readonly string[], beforeHumanReset?: HumanAnswerBudget): boolean {
    // A pending question admits only a wake made of resolved-wait results and messages, at a turn boundary: it stays answerable, and nothing else is delivered until it is answered (hearsay-tools/cezarion#1233, #1235).
    const run = this.context.store.getRun(runId);
    if (this.questionPending(runId, state, run)) {
      const owed = new Set(run ? [...resolvedWaits(run).map(waitInputId), ...this.host.pendingConversationWakes(run, beforeHumanReset).map(input => input.id)] : []);
      if (state.boundary.atTurnBoundary !== session || !inputIds.length || !inputIds.every(id => owed.has(id))) return false;
    }
    return true;
  }

  private sendAgentInput(runId: string, state: ActiveRun, flight: NonNullable<ActiveRun['inputState']['agentInputFlight']>, content: ContentBlock[], refusal: boolean): Promise<void> | false {
    const { session, inputIds } = flight;
    const refund = (): void => { flightWrites.reserve(flight, false); };
    const current = (): boolean => !this.context.disposed() && this.host.active.get(runId) === state && state.liveSession.session === session &&
      state.inputState.agentInputFlight === flight && !state.liveSession.cancelled && !state.liveSession.finishRequested && !this.host.workerExecutionStopped(runId) &&
      !!this.context.store.getRun(runId) && !this.host.executionBlockedByRootFinish(this.context.store.getRun(runId)!);
    const faults = { current, sessionFault: () => state.liveSession.agentSessionError, inputFault: () => state.inputState.agentInputError };
    const fail = (error: unknown, checkpoint: boolean): void => {
      if (!latchInputFault(faults)) return;
      this.latchAgentInputError(runId, state, session, `${checkpoint ? 'agent input delivery checkpoint failed' : 'agent input delivery failed'}: ${error instanceof Error ? error.message : String(error)}`);
    };
    let acknowledgement: false | Promise<void>;
    // A wake beside a pending question (`admitsAgentInput`) is not its answer: the question stays Squawk's and its card stays answerable, because only a human delivery settles it. The provider's acknowledgement is still the checkpoint, and a rejected one fails the session like any other, leaving the waits resolved for a continuation.
    try { acknowledgement = handToTransport(state, session, inputIds, wire => wire.sendAgentMessage(content, inputIds)); }
    catch (error) { refund(); fail(error, false); state.inputState.clearFlight(); return false; }
    // A refused submission drops its flight, and its reservation with it.
    if (!acknowledgement) { state.inputState.clearFlight(); return false; }
    // Attach rejection handling before any persistence/capacity work can throw.
    flightWrites.settle(flight, acknowledgement.then(() => {
      // A positive command ACK can precede a provider-close frame in the same read batch. Closing the transport afterwards does not revoke that ACK; explicit stop/disposal/replacement still revoke authority via current().
      if (!current()) return;
      try {
        if (inputIds.length) {
          const batch = analyseAcknowledgedInput(runId, state, flight, inputIds, this.context.store, this.host.line.admissions(), run => this.host.owesWake(run));
          if (!batch) return;
          const { accepted, resolvedIds, early, spent, observable, at } = batch;
          const turnEnded = state.boundary.atTurnBoundary === session;
          // One commit (hearsay-tools/cezarion#1805): the messages, then each wait's delivery (a message a wait carries keeps its read receipt), the charge, the early reads, the cleared failure count and the resume (hearsay-tools/cezarion#1235).
          this.context.store.commitOutcome(runId, withFailuresCleared(this.context.store, runId, acknowledgedBatch({ accepted, resolvedIds, early, spent, observable, at }), accepted, resolvedIds.length > 0),
            acknowledgedExit(batch, turnEnded, state.liveSession.currentStepId));
          attemptWrites.settle(state.inputState, session, inputIds, 'acknowledged');
          this.applyAcknowledgedInput(runId, state, flight, batch, refusal, turnEnded);
        } else this.host.acknowledgeNudge(runId, state, session);
      } catch (error) { fail(error, true); }
    }, error => {
      refund();
      // The close path counts a closed attempt as a failed delivery; its input stays owed.
      const outcome = rejectedAcknowledgement(faults, error);
      if (outcome !== 'ignored') attemptWrites.settle(state.inputState, session, inputIds, outcome);
      if (outcome === 'failed') fail(error, false);
    }).then(() => {
      if (state.inputState.agentInputFlight !== flight) return;
      const authorized = current();
      state.inputState.clearFlight();
      if (!authorized || !session.open || state.liveSession.agentSessionError || state.inputState.agentInputError) return;
      // A liveness resubmission gets its own quiet window, and so does input acknowledged after its turn already ended: no later turn-end would arm one (#505 review).
      if (inputIds.some(id => state.inputState.unreadRetried?.has(id)) || state.boundary.atTurnBoundary === session) this.armUnreadInputTimer(runId, state);
      if (this.flushAgentInputs(runId)) return;
      this.settleIdleBoundary(runId, state, session);
    }).catch(error => {
      // Bookkeeping failures cannot become unhandled promise rejections.
      if (state.inputState.agentInputFlight === undefined) state.inputState.attachFlight(flight);
      try { fail(error, true); } finally { if (state.inputState.agentInputFlight === flight) state.inputState.clearFlight(); }
    }));
    return flight.settled!;
  }

  /** A nudge's bound expired before its acknowledgement (hearsay-tools/squawk#2443): its flight
   *  carries no input, so it is dropped, and a later acknowledgement or a rejection from the closing
   *  session settles nothing. */
  abandonNudgeFlight(state: ActiveRun, session: AgentSession): void {
    const flight = state.inputState.agentInputFlight;
    if (flight?.session === session && !flight.inputIds.length) state.inputState.clearFlight();
  }

  /** Apply the acknowledgement's effects only after its outcome commit succeeds. */
  private applyAcknowledgedInput(runId: string, state: ActiveRun, flight: NonNullable<ActiveRun['inputState']['agentInputFlight']>, batch: AcknowledgedInput, refusal: boolean, turnEnded: boolean): void {
    const { accepted, resolvedIds, early, spent, observable, timers, peers, resumes, owedBefore } = batch;
    const { session } = flight;
    if (spent !== undefined) {
      flightWrites.reserve(flight, false);
      const kind = !timers.length && peers.length ? 'peer message' : waitDeliveryLabel(timers);
      this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `automatic ${kind} wake-up (${spent}/${this.maxAutoContinues})` });
    }
    // A wake of results always spends its admission; a wake of messages alone, only one it holds.
    if (resumes && (this.host.line.retireAdmission(runId) || resolvedIds.length > 0)) {
      this.host.spendWakeAdmission(runId, state, resolvedIds.length ? resolvedWaits(this.context.store.getRun(runId) ?? {}).length > 0 : owedBefore, !turnEnded);
    }
    // Rearm the refusal turn's bound after the wake checkpoint cleared the park's timers.
    if (refusal && state.boundary.completionNudged === session) this.host.armNoWaitNudgeReplyTimer(runId, state);
    // Until observed read, a failed steering session requeues the input and counts a failure.
    for (const id of observable ? accepted : []) { if (early.includes(id)) state.inputState.forgetEarlyConsumption(id); else state.inputState.recordUnreadInput(id); }
    this.host.reconcileWorkerWaits();
  }

  /** False leaves the durable entry untouched. The answer commits its reset before this flush,
   *  but this one synchronous flush keeps the budget decisions it made before that reset
   *  (hearsay-tools/cezarion#1906). Later acknowledgements read the restarted budget normally. */
  flushAgentInputs(runId: string, beforeHumanReset?: HumanAnswerBudget): boolean {
    if (this.nativeInputs.pending(runId)) return false;
    const state = this.host.active.get(runId);
    let run = this.context.store.getRun(runId);
    if (!state?.liveSession.session?.open || state.liveSession.cancelled || state.inputState.agentInputError || state.inputState.agentInputFlight || !run ||
      !['queued', 'running', 'waiting'].includes(run.status) || this.host.executionBlockedByRootFinish(run) ||
      (run.delegation?.role === 'worker' && run.delegation.destroy)) return false;
    run = this.supersedeFallbackBeforeFlush(runId, state, run, beforeHumanReset);
    // A question pending at a turn boundary still takes an admitted wake of resolved-wait results
    // and messages; one pending mid-turn (a native ask) takes nothing until its turn ends.
    const askPending = this.questionPending(runId, state, run);
    if (askPending && state.boundary.atTurnBoundary !== state.liveSession.session) return false;
    run = this.cancelCappedTimersBeforeFlush(runId, state, run, beforeHumanReset);
    return this.flushAgentInputBatch(runId, state, run, askPending, beforeHumanReset);
  }

  /** A question waits for its answer (hearsay-tools/squawk#2444): an open human wait the agent
   *  raised, from the moment it registers, other than the one whose answer is in flight; or the
   *  question this live session shows or the transcript records. A runner callback inside the turn
   *  end therefore finds it pending before the turn end prepares its card. */
  private questionPending(runId: string, state: ActiveRun, run: RunRecord | undefined): boolean {
    return isQuestionPending(run, answeringAskSeq(state)) || state.boundary.pendingHumanAsk || this.host.hasUnansweredHumanAsk(runId);
  }

  private supersedeFallbackBeforeFlush(runId: string, state: ActiveRun, run: RunRecord, beforeHumanReset?: HumanAnswerBudget): RunRecord {
    // A parent's input to a worker supersedes Squawk's fallback question, charged as its reply would
    // be (hearsay-tools/cezarion#1301); the parent's reply to it goes through the answer seam.
    const answer = this.host.routedAnswer(runId)?.id;
    const wakeIds = new Set(state.inputState.openingWake?.inputIds ?? []);
    if (run.agentInputs?.some(input => !input.deliveredAt && input.source === 'agent' && input.id !== answer && input.id !== state.inputState.openingAgentInputId && !wakeIds.has(input.id)) &&
      this.host.workerQuestions.supersedeWorkerFallback(runId)) {
      // The old post-flush reset erased this charge. Keep its decision and note, without writing
      // an old charge over the reset already committed with the human answer.
      this.host.workerQuestions.chargeWorkerFallbackReply(runId, beforeHumanReset);
      run = this.context.store.getRun(runId)!;
    }
    return run;
  }

  private cancelCappedTimersBeforeFlush(runId: string, state: ActiveRun, run: RunRecord, beforeHumanReset?: HumanAnswerBudget): RunRecord {
    // A timer result still owed when the budget is spent is cancelled before its batch is sent; the
    // CI results beside it are delivered.
    const owedTimers = cappedTimersBeforeFlush(run, beforeHumanReset, {
      countAutomaticWakes: before => this.host.countAutomaticWakes(runId, before),
      isAdmitted: () => this.host.line.isAdmitted(runId),
      atTurnBoundary: () => beforeHumanReset?.atTurnBoundary ?? state.boundary.atTurnBoundary === state.liveSession.session,
    }, this.maxAutoContinues);
    if (owedTimers.length) {
      this.host.cancelAutomaticAtCap(runId, owedTimers);
      run = this.context.store.getRun(runId)!;
      // Nothing left to wake for: the admission ends here, and a parked run becomes a plain park.
      if (!resolvedWaits(run).length) { this.host.line.retireAdmission(runId); this.host.reparkWithoutWaits(runId, state); }
    }
    return run;
  }

  private flushAgentInputBatch(runId: string, state: ActiveRun, run: RunRecord, askPending: boolean, beforeHumanReset?: HumanAnswerBudget): boolean {
    // The opening prompt already carries its own input; later input steers the
    // opening turn instead of waiting for it to end (#505).
    const wakeIds = new Set(state.inputState.openingWake?.inputIds ?? []);
    const allResolved = resolvedWaits(run);
    const resolved = allResolved.filter(wait => !wakeIds.has(waitInputId(wait)));
    const owed = new Set(allResolved.map(waitInputId));
    // A resolved wait's input is delivered only by its admitted wake, never as ordinary input.
    // Beside a pending question only messages go with it (hearsay-tools/cezarion#1235).
    const beside = new Set(this.host.pendingConversationWakes(run, beforeHumanReset).map(input => input.id));
    // A refusal queued for a closed session waits for the reopened session's turn boundary: the
    // turn that answers it is the nudge's (hearsay-tools/cezarion#1301), not the opening turn.
    const boundary = state.boundary.atTurnBoundary === state.liveSession.session;
    const queue = (run.agentInputs ?? []).filter(input => input.id !== state.inputState.openingAgentInputId && !wakeIds.has(input.id) && !owed.has(input.id) &&
      (!askPending || beside.has(input.id)) && (boundary || input.purpose !== 'completion-refusal'));
    const admitted = this.host.line.isAdmitted(runId) && state.boundary.atTurnBoundary === state.liveSession.session;
    if (resolved.length && admitted) {
      const batch = resolvedWaitInputBatch(run, resolved, queue, input => formatAgentInput(input, this.context.store.conversations), { workerStatus: this.host.waitEngine.workerStatus });
      if (!batch) return false;
      return this.host.submitAgentInput(runId, state, [{ type: 'text', text: batch.text }], batch.inputIds, beforeHumanReset);
    }
    // Messages beside a pending question go only with an admitted wake (hearsay-tools/cezarion#1235).
    if (askPending && !admitted) return false;
    // An open or owed CI wait holds conversation input for its own admitted wake (#476); a message
    // is a wake of its own, so an admitted one goes beside it (hearsay-tools/cezarion#1235).
    // An accepted done cancels the CI wait at its turn end, so it holds nothing (hearsay-tools/squawk#2587).
    if (!admitted && ((hasPrWait(run) && !run.doneAccepted) || (resolved.length && !queue.some(input => !input.deliveredAt)))) return false;
    const batch = agentInputBatch(queue, input => formatAgentInput(input, this.context.store.conversations));
    if (!batch) return false;
    const text = batch.inputs.map(input => formatAgentInput(input, this.context.store.conversations)).join('\n\n');
    return this.host.submitAgentInput(runId, state, [{ type: 'text', text }], batch.inputs.map(input => input.id), beforeHumanReset);
  }

  /** Restore active lifecycle/accounting when either Squawk or the backend
   * resumes work in a parked session. */
  resumeParkedRun(runId: string, state: ActiveRun, beforeHumanReset?: HumanAnswerBudget): void {
    clearHeldHumanInputTimer(state);
    // A resume supersedes a refused nudge. The nudge this submission carries stays until its
    // acknowledgement (hearsay-tools/squawk#2443).
    if (!nudgeAwaitsAcknowledgement(state, state.liveSession.session)) retireNudge(state);
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'resume', session: state.liveSession.session });
    clearIdleTimer(state);
    this.host.endParkHold(runId, state);
    // A wake command can emit activity before its transport ACK. Keep its park
    // until the durable delivery checkpoint; admission already reserves capacity.
    const owing = this.context.store.getRun(runId);
    if (owing && this.host.owesWake(owing, beforeHumanReset) && this.host.line.isAdmitted(runId)) return;
    // Its waits stay open and a pool member keeps its slot: only a turn end or a terminal path
    // changes either (hearsay-tools/cezarion#1233).
    this.host.line.unpark(runId);
    this.host.move(runId, 'resume');
    if (state.liveSession.currentStepId) {
      this.context.store.updateStep(runId, state.liveSession.currentStepId, { status: 'running' });
    }
  }

  /** A human message into the live session. */
  private deliverMessage(runId: string, content: PastedContent[], messageId?: string, nativeBlocks?: ContentBlock[], saved?: PersistedAttachment[]): boolean {
    const state = this.host.active.get(runId);
    if (!state?.liveSession.session?.open || state.liveSession.cancelled || state.liveSession.pendingPermissions?.size) return false;
    const run = this.context.store.getRun(runId);
    if (!canProceedWithRun(run, () => this.host.workerExecutionStopped(runId), run => this.host.executionBlockedByRootFinish(run))) return false;

    if (!this.authorizeHumanMessage(runId)) return false;
    const prepared = this.prepareMessageContent(runId, state, content, nativeBlocks, saved);
    const { deliverable } = prepared;
    const session = state.liveSession.session;
    const atTurnBoundary = state.boundary.atTurnBoundary === session;
    // A human message withdraws an accepted done: its turn end reads the message (hearsay-tools/squawk#2587).
    const sent = this.context.store.getRun(runId)?.doneAccepted ? [...deliverable, { type: 'text' as const, text: `\n\n${DONE_RECONSIDERED_NOTE}` }] : deliverable;
    const bundled = prepared.bundle?.inputs.map(input => input.id) ?? [];
    const delivered = handToTransport(state, session, bundled, wire => wire.sendMessage(sent));
    if (delivered) state.inputState.markTurnOpeners(bundled, atTurnBoundary);
    if (delivered) {
      this.applyHumanMessageDelivery(runId, state, prepared, messageId, atTurnBoundary);
      transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'monitoring-reset', session: state.liveSession.session });
    }
    return delivered;
  }

  private authorizeHumanMessage(runId: string): boolean {
    // A human may supersede Squawk's fallback question. The worker's own question belongs to
    // its parent, so refuse it before accepting a held message as well as before delivery.
    this.host.workerQuestions.supersedeWorkerFallback(runId);
    if (!this.host.workerQuestions.answeredElsewhere(runId)) return true;
    this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: this.routedQuestionRefusal });
    return false;
  }

  private prepareMessageContent(runId: string, state: ActiveRun, content: PastedContent[], nativeBlocks?: ContentBlock[], saved?: PersistedAttachment[]) {
    // Persist human attachments before the user-message event so the thread can render them.
    const persisted = saved ?? this.host.attachments.persistPastedAttachments(runId, content);
    if (nativeBlocks === undefined) this.recordHumanMessage(runId, state, content, persisted);

    // Send paths beside image blocks: backends that drop images still receive usable files.
    const blocks = contentBlocksOf(content);
    const expanded = nativeBlocks ?? blocks;
    const attached: ContentBlock[] = persisted.length
      ? [...expanded, pastedAttachmentsNote(persisted)]
      : expanded.length ? expanded : [{ type: 'text', text: 'The user attached a document, but it could not be saved. Ask them to attach it again before discussing its contents.' }];
    const answeringAskSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
    // An answer opening a turn carries held conversation messages after the answer.
    const bundle = answeringAskSeq !== undefined && state.boundary.atTurnBoundary === state.liveSession.session
      ? pendingConversationBatch(this.context.store.getRun(runId), state, input => formatAgentInput(input, this.context.store.conversations)) : undefined;
    // Human input answers all human waits. Agent input gets its footer in submitAgentInput.
    const footer = openWaitsFooter((this.context.store.getRun(runId)?.waits ?? []).filter(wait => !waitPolicyForWait(wait).userAnswers));
    const deliverable = [...attached, ...(bundle ? [{ type: 'text' as const, text: bundle.text }] : []),
      ...(footer ? [{ type: 'text' as const, text: `\n\n${footer}` }] : [])];
    return { blocks, expanded, deliverable, answeringAskSeq, bundle };
  }

  private recordHumanMessage(runId: string, state: ActiveRun, content: PastedContent[], persisted: PersistedAttachment[]): void {
    this.context.store.eventLog.appendEvent(runId, {
      type: 'user-message', stepId: state.liveSession.currentStepId,
      text: content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
      imageCount: content.filter(block => block.type === 'image').length,
      images: persisted.map(saved => saved.url),
    });
  }

  private applyHumanMessageDelivery(runId: string, state: ActiveRun, prepared: ReturnType<InputDelivery['prepareMessageContent']>, messageId: string | undefined, atTurnBoundary: boolean): void {
    const { answeringAskSeq, bundle } = prepared;
    const beforeHumanReset = { spent: this.context.store.getRun(runId)?.automaticWakes ?? 0, atTurnBoundary };
    // The turn that would have finished now answers the user (hearsay-tools/cezarion#1234).
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'human-delivered', session: state.liveSession.session });
    // A human message starts a fresh completion cycle (hearsay-tools/cezarion#1301).
    startCompletionCycle(state);
    if (answeringAskSeq !== undefined) {
      this.context.store.eventLog.appendEvent(runId, { type: 'human-input-delivered', askSeq: answeringAskSeq });
      this.host.workerQuestions.retireQuestionNotice(runId, answeringAskSeq);
    }
    inputReceipts.commitAnswer(this.context, runId, state, { askSeq: answeringAskSeq, bundle }, messageId);
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'refresh-question', session: state.liveSession.session, pending: hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)) });
    // A native answer or a full bundle leaves remaining messages to steer behind the answer.
    if (answeringAskSeq !== undefined && !state.boundary.pendingHumanAsk) this.flushAgentInputs(runId, beforeHumanReset);
    this.resumeParkedRun(runId, state, beforeHumanReset);
  }
}

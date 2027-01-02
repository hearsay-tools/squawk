import { randomUUID } from 'node:crypto';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, waitDeliveryLabel, waitPolicyForWait } from './wait-kinds.ts';
import { chargeWake, runBudgetSpent, wakeSourceOf } from './wake-budget.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { nudgeAwaitsAcknowledgement, nudgeRefusedAt, retireNudge, type TurnNudges } from './turn-nudges.ts';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { InputDelivery as InputDeliveryPolicy, AgentEvent, AgentSession, ContentBlock } from '../../core/agent-runner.ts';
import type { NativeQuestionAnswerResult } from '../../core/card-kind-registry.ts';
import { registerRunProcess, replaceRunProcess } from '../../core/process-usage.ts';
import { isNativeQuestionCard, questionCardAskSeq } from '../../core/question-card.ts';
import { RUNNER_FACTS } from '../../core/runner-facts.ts';
import type { UiEvent } from '../../core/ui-events.ts';
import type { QueuedMessage, RunRecord } from '../../runs/store.ts';
import type { RunOutcome } from '../../runs/outcome-commit.ts';
import { stripTaskMarkers } from '../../runs/task-markers.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { ActiveRun } from '../active-run.ts';
import type { PastedContent, PersistedAttachment } from '../pasted-content.ts';
import { contentBlocksOf, pastedAttachmentsNote, pastedAttachmentsText } from '../pasted-content.ts';
import { startCompletionCycle } from '../completion-policy.ts';
import { chargesBudget, chargesBudgetMessage, hasPrWait, runOpenWaitsFooter, resolvedWaits, waitInputId } from '../waits.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { enqueueAgentInput, agentInputBatch, hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import { acknowledgedBatch, answerOutcomes, chargedIf, retryDeliveryCheckpoint } from '../outcome-batches.ts';
import { analyseAcknowledgedInput, type AcknowledgedInput } from '../input-acknowledgement.ts';
import { liveNotices, withNotices, type InputNotices } from './input-notices.ts';
import { DONE_KEPT_NOTE, DONE_RECONSIDERED_NOTE, WORKER_FALLBACK_REPLY_NOTE } from '../turn-end.ts';
import { ReadonlySetView } from './readonly-collections.ts';
import { pendingConversationBatch, reservesAutomaticWake, formatAgentInput } from './input-batch.ts';
import { clearHeldHumanInputTimer, clearUnreadInputTimer, harnessOwesInput, harnessHoldsHumanInput, clearIdleTimer } from './input-timers.ts';
import { hasPendingHumanAsk, hasUnansweredHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { canProceedWithRun, executionBlockedByRootFinish, historyDeletionPending, workerExecutionStopped } from './run-guards.ts';
import { commitTurnStart, withFailuresCleared } from './wake-ledger.ts';
import { RunMemory, type RunSlot } from './run-memory.ts';
import { resolvedWaitInputBatch } from './resolved-wait-input-batch.ts';
import { atContinue, atLiveInput } from './launch-read-resolver.ts';
import { leadingSlashSkillName } from './prompts.ts';
import { appendTurnText } from './turn-markers.ts';
import type { ExecutionEmit, FacadeHost, RunModuleContext, SessionTurn } from './types.ts';
import type { RunLine } from './run-line.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { RunSkills } from './run-skills.ts';
import type { AttachmentWriter } from './attachment-writer.ts';
import { answeringAskSeq, isQuestionPending, type HumanWaits } from './human-waits.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import { hasLiveNativeQuestionCard, questionCardTarget, type QuestionCardTarget } from './question-cards.ts';
import type { QuestionCardMessageDelivery, QuestionCards } from './question-card-actions.ts';
import type { RecoveryGate } from './run-recovery.ts';
import type { SubagentWaits } from './subagent-waits.ts';
import type { TurnSettler } from './turn-settler.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { QueuedInput } from './queued-input.ts';
import {
  canHandOffMessage,
  messageReceiptPatch,
  type CardMessageAttempt,
  bindAnswerInputId,
  boundAskSeqForAnswerInput,
  isOpenQuestionAnswer,
  LIVE_SESSION_PICK_REFUSAL,
  questionAnswerInputId,
  recordQuestionAnswerBinding,
  retireStaleQueuedAnswers,
  type AnswerPendingQuestionOptions,
  type AnswerPendingQuestionResult,
  type RoutedAnswer,
} from './pending-question-answer.ts';
export { LIVE_SESSION_PICK_REFUSAL };
export type { AnswerPendingQuestionOptions, AnswerPendingQuestionResult, AnswerPendingQuestionSource } from './pending-question-answer.ts';
import { cancelLivenessTimer, LivenessTimers } from './liveness-timers.ts';
import { spendDoneFreeTurn } from './turn-settler.ts';
import { acceptedDoneDelivery } from './done-accepted.ts';

import {
  acknowledgedExit,
  cappedTimersBeforeFlush,
  latchInputFault,
  rejectedAcknowledgement,
  type HumanAnswerBudget,
} from './input-delivery-decisions.ts';

export { acknowledgedExit, cappedTimersBeforeFlush, latchInputFault, rejectedAcknowledgement };

export const HELD_HUMAN_INPUT_RECHECK_MS = 250;

export function unreadInputUnconfirmedNote(count: number): string {
  return `delivered ${count} message${count === 1 ? '' : 's'}; the agent did not confirm reading ${count === 1 ? 'it' : 'them'}`;
}

/** Owed wake payload carried directly on a sessionless continuation's opening turn
 *  (hearsay-tools/squawk#4689). Committed once that opening turn ends; until then a
 *  clean close or failure counts as a failed wake delivery and leaves every input owed. */
export interface OpeningWake {
  readonly inputIds: readonly string[];
  readonly wakeReserved: boolean;
  readonly refusal: boolean;
}

export type PreparedOpeningWake =
  | { readonly kind: 'none' }
  | { readonly kind: 'empty'; readonly capped: boolean; readonly blocked: boolean }
  | { readonly kind: 'wake'; readonly text: string; readonly carriedDone?: RunSlot['liveDone'] };

export type NativeInput = { session: AgentSession; content: PastedContent[]; messageId: string; persisted: PersistedAttachment[] };
export type NativeInputRead = { state: ActiveRun; entry: NativeInput; ready: boolean };
type NativeInputResult = 'sent' | 'held' | 'refused' | 'stale';

/** Bundled messages and answer outcomes commit together. A refused write retries its
 *  accounting best effort; `retryDeliveryCheckpoint` preserves a deferred message's replay
 *  policy (hearsay-tools/cezarion#1805). Returns why the first write was refused. */
export function commitBundledDelivery(
  context: RunModuleContext,
  runId: string,
  state: ActiveRun,
  ids: readonly string[],
  also: readonly RunOutcome[] = [],
  clearPendingFinish = false,
): string | undefined {
  const deliveredAt = new Date().toISOString();
  const awaiting = state.inputState.inputDelivery?.consumption === 'observable' ? { awaitingRead: true as const } : {};
  const outcomes = [...also, ...(ids.length ? [{ kind: 'delivered' as const, inputIds: ids, at: deliveredAt, ...awaiting }] : [])];
  const deps = clearPendingFinish ? { patch: { pendingFinish: undefined } } : {};
  let refused: string | undefined;
  try { context.store.commitOutcome(runId, outcomes, deps); } catch (error) {
    refused = error instanceof Error ? error.message : String(error);
    console.warn(`[hsq] bundled delivery checkpoint failed: ${refused}`);
    const retry = retryDeliveryCheckpoint(context.store, runId, outcomes, deps);
    if (retry.outcomes !== outcomes) return refused;
    if (retry.committed) refused = undefined;
  }
  if (ids.length) state.inputState.bundleInputs(ids);
  return refused;
}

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

export type InputDeliveryFacade = Pick<
  FacadeHost,
  'active' | 'isActive' | 'continueRun' | 'reconcileWorkerWaits' | 'unreadInputGraceMs'
>;

export interface InputDeliveryPeers {
  readonly line: RunLine;
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped' | 'trackDelivery' | 'recordWorkerProcess'>;
  readonly runSkills: RunSkills;
  readonly attachments: AttachmentWriter;
  readonly humanWaits: HumanWaits;
  readonly workerQuestions: WorkerQuestions;
  readonly questionSettlement: Pick<QuestionSettlement, 'answered' | 'accepted'>;
  readonly waitEngine: WaitEngine;
  readonly questionCards: Pick<QuestionCards, 'answerQuestionCard' | 'reconcileAnswerTarget'>;
  readonly recoveryGate: Pick<RecoveryGate, 'recoveringRun'>;
  readonly subagentWaits: Pick<SubagentWaits, 'endParkHold'>;
  readonly turnSettler: Pick<TurnSettler, 'parkForUser' | 'settleTurn' | 'boundaryTurn'>;
  readonly turnNudges: Pick<TurnNudges, 'canAutoContinue' | 'armNoWaitNudgeReplyTimer' | 'awaitCompletionNudgeReply' | 'acknowledgeNudge' | 'noteNudgeActivity' | 'noteNoWaitNudgeContent'>;
  readonly wakeAdmission: Pick<WakeAdmission, 'automaticWakes' | 'queueWaitWake' | 'owesWake' | 'owedWakeInputIds' | 'pendingConversationWakes' | 'routedAnswer' | 'spendWakeAdmission' | 'cancelAutomaticAtCap' | 'restoreWorkerWaitInputs' | 'reparkAfterCancel' | 'holdPeerWakesAtCap'>;
  readonly queuedInput: Pick<QueuedInput, 'flushDeferred'>;
}

export class InputDelivery {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: InputDeliveryFacade,
    private readonly peers: InputDeliveryPeers,
    private readonly maxAutoContinues: number,
    private readonly timers = new LivenessTimers(),
    private readonly memory = new RunMemory(),
  ) {}

  private workerStopped(runId: string): boolean {
    return workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id));
  }

  private canProceed(runId: string, run: RunRecord | undefined): run is RunRecord {
    return canProceedWithRun(run, () => this.workerStopped(runId), record => executionBlockedByRootFinish(this.context.store, record));
  }

  private hasUnansweredAsk(runId: string): boolean {
    return hasUnansweredHumanAsk(runId, this.facade.active, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id));
  }

  // ---- Native skill input queue -------------------------------------------

  private handlesNativeSkill(runId: string, content: PastedContent[]): boolean {
    const first = content.find(block => block.type === 'text');
    return !!this.memory.read(runId, 'nativeSkillInputs')?.length ||
      !!atLiveInput.queuedMessages(this.context.store.getRun(runId))?.some(message => message.replayAfterOpen) ||
      !!(first?.type === 'text' && leadingSlashSkillName(first.text));
  }

  /** Accepted human input owns the next delivery until it reaches its transport. */
  private pendingNativeInputs(runId: string): boolean {
    return !!this.memory.read(runId, 'nativeSkillInputs')?.length ||
      !!atLiveInput.queuedMessages(this.context.store.getRun(runId))?.some(message => message.replayAfterOpen);
  }

  /** Readiness during a synchronous send belongs to that read until it finishes. */
  private markNativeInputReady(runId: string, state: ActiveRun, session: AgentSession): boolean {
    const read = this.memory.read(runId, 'nativeSkillRead');
    if (read?.state !== state || read.entry.session !== session) return false;
    read.ready = true;
    return true;
  }

  /** A held trigger stays durable and is resolved only when it can reach the transport. */
  private enqueueNativeSkillInput(runId: string, content: PastedContent[], messageId?: string): boolean {
    const state = this.facade.active.get(runId);
    const session = state?.liveSession.session;
    const run = this.context.store.getRun(runId);
    if (this.context.disposed() || !state || !session?.open || state.liveSession.cancelled || state.liveSession.finishRequested || state.liveSession.pendingPermissions?.size || !this.canProceed(runId, run)) return false;
    const id = messageId ?? randomUUID();
    const queued = atLiveInput.queuedMessages(this.context.store.getRun(runId)) ?? [];
    const pending = this.restorePendingNativeInputs(runId, session, queued);
    if (pending.some(entry => entry.messageId === id)) { this.releaseNativeInputs(runId, state); return true; }
    if (!this.authorizeHumanMessage(runId)) return false;
    const snapshot = structuredClone(content);
    const persisted = this.peers.attachments.persistPastedAttachments(runId, snapshot);
    this.recordHumanMessage(runId, state, snapshot, persisted);
    const existing = queued.find(message => message.id === id);
    const message: QueuedMessage = existing ? { ...existing, replayAfterOpen: true } : {
      id, text: snapshot.filter(block => block.type === 'text').map(block => block.text).join('\n'),
      images: persisted.map(file => file.url), createdAt: new Date().toISOString(), replayAfterOpen: true,
    };
    this.context.store.updateRun(runId, {
      queuedMessages: existing
        ? queued.map(entry => entry.id === id ? message : entry) : [...queued, message],
      ...(run?.pendingFinish !== undefined ? { pendingFinish: undefined } : {}),
    });
    this.context.store.persistence.flush();
    pending.push({ session, content: snapshot, messageId: id, persisted });
    this.memory.write(runId, 'nativeSkillInputs', pending);
    this.releaseNativeInputs(runId, state);
    return true;
  }

  /** Restore before accepting later live input, including the session-open → deferred-flush gap. */
  private restorePendingNativeInputs(runId: string, session: AgentSession, queued: QueuedMessage[]): NativeInput[] {
    const current = this.memory.read(runId, 'nativeSkillInputs');
    if (current?.length && current.every(entry => entry.session === session)) return current;
    const restored = queued.filter(message => message.replayAfterOpen).map(message => {
      const persisted = atLiveInput.attachments(this.context, runId, message.images ?? [], 'queued');
      return { session, messageId: message.id, content: [{ type: 'text' as const, text: message.text }, ...persisted.blocks],
        persisted: persisted.attachments };
    });
    this.memory.write(runId, 'nativeSkillInputs', restored.length ? restored : undefined);
    return restored;
  }

  private holdsNativeSkill(state: ActiveRun, content: PastedContent[]): boolean {
    const query = state.skills.query;
    if (!query || RUNNER_FACTS[query.runner]!.skillTriggerMidTurn) return false;
    const first = content.find(block => block.type === 'text');
    const id = first?.type === 'text' ? leadingSlashSkillName(first.text) : undefined;
    return !!id && this.peers.runSkills.enabledSkills(state).some(skill => skill.id === id) && state.boundary.atTurnBoundary !== state.liveSession.session;
  }

  /** Returning true keeps turn settlement behind accepted human input. */
  releaseNativeInputs(runId: string, state: ActiveRun): boolean {
    const pending = this.memory.read(runId, 'nativeSkillInputs');
    const entry = pending?.[0];
    if (!entry || !this.nativeInputCurrent(runId, state, entry) || state.inputState.agentInputError || state.liveSession.agentSessionError) return false;
    // Surface the turn's question before starting any held follow-up.
    if (this.questionPending(runId, state, this.context.store.getRun(runId))) return false;
    if (this.memory.read(runId, 'nativeSkillRead') || this.holdsNativeSkill(state, entry.content)) return true;
    const read: NativeInputRead = { state, entry, ready: false };
    this.memory.write(runId, 'nativeSkillRead', read);
    const work = this.sendNativeInput(runId, state, entry)
      .then(result => this.finishNativeRead(runId, read, result))
      .catch(error => {
        if (this.nativeInputCurrent(runId, state, entry)) this.latchAgentInputError(runId, state, entry.session,
          `human skill input failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { if (this.memory.read(runId, 'nativeSkillRead') === read) this.memory.write(runId, 'nativeSkillRead', undefined); });
    void this.context.work.track('nativeSkillInput', work);
    return true;
  }

  clearNativeInputs(runId: string): void {
    this.memory.write(runId, 'nativeSkillInputs', undefined);
    this.memory.write(runId, 'nativeSkillRead', undefined);
  }

  private nativeInputCurrent(runId: string, state: ActiveRun, entry: NativeInput): boolean {
    return !this.context.disposed() && this.facade.active.get(runId) === state && state.liveSession.session === entry.session &&
      entry.session.open && !state.liveSession.cancelled && !state.liveSession.finishRequested && this.memory.read(runId, 'nativeSkillInputs')?.[0] === entry;
  }

  private async sendNativeInput(runId: string, state: ActiveRun, entry: NativeInput): Promise<NativeInputResult> {
    const blocks = await this.peers.runSkills.nativeInput(runId, state, contentBlocksOf(entry.content));
    if (!this.nativeInputCurrent(runId, state, entry)) return 'stale';
    // A live-list runner may discover a name that was absent at enqueue time.
    if (this.questionPending(runId, state, this.context.store.getRun(runId))) return 'held';
    if (blocks[0]?.type === 'skill' && this.nativeTriggerBusy(state)) return 'held';
    return this.deliverMessage(runId, entry.content, entry.messageId, blocks, entry.persisted) ? 'sent' : 'refused';
  }

  private finishNativeRead(runId: string, read: NativeInputRead, result: NativeInputResult): void {
    if (this.memory.read(runId, 'nativeSkillRead') !== read) return;
    this.memory.write(runId, 'nativeSkillRead', undefined);
    const { state, entry } = read;
    if (!this.nativeInputCurrent(runId, state, entry)) return;
    if (result === 'sent') {
      const pending = this.memory.read(runId, 'nativeSkillInputs')!;
      pending.shift();
      if (!pending.length) this.memory.write(runId, 'nativeSkillInputs', undefined);
      if (pending.length) this.releaseNativeInputs(runId, state);
      if (read.ready) this.handleAgentInputReady(runId, state, entry.session);
      return;
    }
    // A refused transport may become ready later. Keep the durable message, release the slot,
    // and let its readiness callback retry; retrying from this promise would spin without input.
    if (result === 'refused' && state.boundary.atTurnBoundary === entry.session && !this.peers.line.isParked(runId)) {
      this.peers.turnSettler.parkForUser(runId, state, state.liveSession.currentStepId);
    }
  }

  private nativeTriggerBusy(state: ActiveRun): boolean {
    const runner = state.skills.query?.runner;
    return !!runner && !RUNNER_FACTS[runner]!.skillTriggerMidTurn && state.boundary.atTurnBoundary !== state.liveSession.session;
  }

  // ---- Input receipts & runner session hooks ------------------------------

  /** Only the current session's observation writes consumedAt (hearsay-tools/cezarion#505). An ID reported
   * before its acceptance checkpoint lands is applied when that checkpoint commits. */
  handleAgentInputConsumed(runId: string, state: ActiveRun, session: AgentSession | undefined, ids: readonly string[]): void {
    if (!session || this.facade.active.get(runId) !== state || state.liveSession.session !== session) return;
    const inFlight = state.inputState.agentInputFlight?.inputIds ?? [];
    for (const id of ids) if (inFlight.includes(id)) state.inputState.recordEarlyConsumption(id);
    const read = ids.filter(id => !inFlight.includes(id));
    for (const id of read) state.inputState.forgetUnreadInput(id);
    if (!harnessOwesInput(state)) clearUnreadInputTimer(state);
    try {
      if (!read.length) return;
      // The read and the failure count it ends are one commit (hearsay-tools/cezarion#1805).
      this.context.store.commitOutcome(runId, withFailuresCleared(this.context.store, runId, [{ kind: 'consumed', inputIds: read, at: new Date().toISOString() }], read,
        [state.inputState.openingWake, state.inputState.agentInputFlight]));
      this.facade.reconcileWorkerWaits(); // projects the consumed receipt
    } catch (error) { console.warn(`[hsq] agent input consumption checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** hearsay-tools/cezarion#505: input the harness accepted but will never read returns to the queue, so
   * DONE, auto-end and park see queued work. Out of a turn (an OpenCode lost wake)
   * it is submitted right away; at a turn-end the handler's own flush submits it. */
  retireUnreadInputs(runId: string, state: ActiveRun, ids: readonly string[], outOfTurn: boolean): void {
    if (!ids.length || state.liveSession.cancelled || this.facade.active.get(runId) !== state) return;
    // Durable first: a failed checkpoint must never let this boundary finish (DONE, park)
    // over input that is still marked delivered but was never read.
    try { this.context.store.commitOutcome(runId, { kind: 'requeued', inputIds: ids }); }
    catch (error) {
      if (state.inputState.agentInputError) return;
      state.inputState.recordInputError(`agent input requeue checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
      try { state.liveSession.session?.interrupt(); } finally {
        try { this.context.store.eventLog.appendEvent(runId, { type: 'error', message: state.inputState.agentInputError }); }
        catch { console.error(`[hsq] ${state.inputState.agentInputError}`); }
      }
      return;
    }
    for (const id of ids) state.inputState.forgetUnreadInput(id);
    // Reported before its own acknowledgement landed: that acknowledgement must not
    // mark it delivered again.
    for (const id of ids) if (state.inputState.agentInputFlight?.inputIds.includes(id)) state.inputState.retireInFlight(id);
    this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `resubmitting ${ids.length} message${ids.length === 1 ? '' : 's'} the agent did not read` });
    if (outOfTurn) this.flushAgentInputs(runId);
  }

  /** hearsay-tools/cezarion#505: the harness started the opening turn, so the opening input was accepted.
   * Its replay-prompt retirement still waits for that turn's successful end. */
  recordOpeningAccepted(runId: string, state: ActiveRun): void {
    const id = state.inputState.openingAgentInputId;
    if (!id || state.liveSession.cancelled || this.facade.active.get(runId) !== state) return;
    const inputs = this.context.store.getRun(runId)?.agentInputs ?? [];
    if (!inputs.some(input => input.id === id && !input.deliveredAt)) return;
    const deliveredAt = new Date().toISOString();
    try {
      this.context.store.commitOutcome(runId, { kind: 'delivered', inputIds: [id], at: deliveredAt });
      this.facade.reconcileWorkerWaits();
    } catch (error) { console.warn(`[hsq] opening input acceptance checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** The turn that carried bundled messages has ended: the model read them. */
  readBundledInputs(runId: string, state: ActiveRun): void {
    const ids = state.inputState.bundledInputIds ?? [];
    state.inputState.clearBundledInputs();
    if (!ids.length || state.liveSession.cancelled) return;
    try { this.context.store.commitOutcome(runId, { kind: 'consumed', inputIds: ids, at: new Date().toISOString() }); this.facade.reconcileWorkerWaits(); }
    catch (error) { console.warn(`[hsq] bundled read checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** hearsay-tools/cezarion#505: the session closed without reporting it read (failure, stop, exit): the input
   * goes back to the queue so a later session delivers it; never shown as delivered. */
  requeueUnreadAtClose(runId: string, state: ActiveRun, session: AgentSession | undefined): void {
    clearUnreadInputTimer(state);
    clearHeldHumanInputTimer(state);
    // Everything this session accepted but never saw read: steered input, messages bundled
    // behind a human answer, and an opening instruction whose turn never succeeded.
    const opening = state.inputState.openingAgentInputId && this.context.store.getRun(runId)?.agentInputs?.some(input =>
      input.id === state.inputState.openingAgentInputId && input.deliveredAt && !input.consumedAt) ? [state.inputState.openingAgentInputId] : [];
    const ids = [...new Set([...(state.inputState.unreadInputIds ?? []), ...(state.inputState.bundledInputIds ?? []), ...opening])];
    if (!session || !ids.length || this.facade.active.get(runId) !== state || state.liveSession.session !== session) return;
    state.inputState.clearUnreadInputs();
    state.inputState.clearBundledInputs();
    try { this.context.store.commitOutcome(runId, { kind: 'requeued', inputIds: ids }); }
    catch (error) { console.warn(`[hsq] agent input requeue failed: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Both launch entries process images, text, unread receipts and tool activity in this order. */
  handleReceiptEvent(runId: string, state: ActiveRun, turn: SessionTurn, event: AgentEvent, stepId: string, emit: ExecutionEmit, emitting: AgentSession | undefined): boolean {
    if (event.type === 'image') {
      this.noteNudgeActivity(runId, state, event, emitting);
      const saved = this.peers.attachments.persistAttachment(runId, event.mediaType, event.data);
      if (saved) emit({ type: 'image', stepId, ...saved });
      return true;
    }
    if (event.type === 'text') {
      clearUnreadInputTimer(state); // real content: the harness is working
      clearHeldHumanInputTimer(state);
      this.noteNudgeActivity(runId, state, event, emitting);
      turn.text = appendTurnText(turn.text, event.text);
      const text = stripTaskMarkers(event.text);
      if (text) emit({ type: 'text', text, stepId });
      return true;
    }
    if (event.type === 'input-unconsumed') { this.retireUnreadInputs(runId, state, event.inputIds, true); return true; }
    if (event.type === 'tool-call' || event.type === 'tool-result') {
      clearUnreadInputTimer(state);
      clearHeldHumanInputTimer(state);
      this.noteNudgeActivity(runId, state, event, emitting);
    }
    return false;
  }

  private noteNudgeActivity(runId: string, state: ActiveRun, event: AgentEvent, emitting: AgentSession | undefined): void {
    this.peers.turnNudges.noteNudgeActivity(runId, state, emitting, event);
    this.peers.turnNudges.noteNoWaitNudgeContent(runId, state, emitting, event);
  }

  /** Read the session when the runner calls back; startSession has not returned at setup. */
  inputReceiptCallbacks(
    runId: string,
    state: ActiveRun,
    session: () => AgentSession | undefined,
    sink: UiEventSink,
    openingAccepted: boolean,
    onUi: (id: string, active: ActiveRun, uiSink: UiEventSink, event: UiEvent, emitting: AgentSession | undefined) => void,
    turnClosed: () => boolean,
  ) {
    return {
      onUiEvent: (event: UiEvent) => {
        if (openingAccepted && event.type === 'turn.started') this.recordOpeningAccepted(runId, state);
        onUi(runId, state, sink, event, session());
      },
      onThinkingProgress: () => {
        // A frame can still arrive after the result, after a stop, or after another session took over.
        const emitting = session();
        if (turnClosed() || this.context.disposed() || state.liveSession.cancelled || this.facade.active.get(runId) !== state ||
          (emitting && state.liveSession.session !== emitting)) return;
        this.context.store.progress.note(runId);
      },
      onAgentInputReady: () => this.handleAgentInputReady(runId, state, session()),
      onAgentInputConsumed: (ids: readonly string[]) => this.handleAgentInputConsumed(runId, state, session(), ids),
      onPidChange: (pid: number) => {
        replaceRunProcess(runId, pid);
        this.peers.workerExecutions.recordWorkerProcess(runId, pid);
      },
    };
  }

  /** Setup precedes the result wait; close waits for acknowledgement before unread requeue. */
  sessionResultWithReceipts(runId: string, state: ActiveRun, session: AgentSession, prepared: () => void): Promise<{ result: Awaited<AgentSession['result']> } | { rejection: unknown }> {
    this.openDeliveryScope(runId, state, session);
    this.peers.queuedInput.flushDeferred(runId);
    this.flushAgentInputs(runId);
    if (session.pid !== undefined) {
      registerRunProcess(runId, session.pid);
      this.peers.workerExecutions.recordWorkerProcess(runId, session.pid);
    }
    prepared();
    // Only the runner's own rejection is a runner fault. A receipt failure still rejects.
    return session.result.then(result => ({ result }), (rejection: unknown) => ({ rejection }))
      .finally(() => state.inputState.agentInputFlight?.settled)
      .finally(() => {
        this.requeueUnreadAtClose(runId, state, session);
        this.rememberClosingDone(runId, state, session);
      });
  }

  /** A delivery continuation can inherit the accepting generation's identity, but never
   * manufacture one from a saved row at restart or from another session's callback. */
  private rememberClosingDone(runId: string, state: ActiveRun, session: AgentSession): void {
    if (this.context.disposed() || this.facade.active.get(runId) !== state || state.liveSession.session !== session) return;
    const done = this.context.store.getRun(runId)?.doneAccepted;
    if (!done || done.session !== state.liveSession.ciGeneration) return;
    this.memory.write(runId, 'liveDone', { session: done.session, at: done.at, seq: done.seq });
  }

  /** The fallback reply's charge, the question it answers and the reply it delivers are one commit
   *  (hearsay-tools/cezarion#1805): no restart reads the charge without the reply. */
  private commitRoutedAnswer(runId: string, state: ActiveRun, answer: { askSeq: number; delivered: readonly string[] }, fallback: boolean): void {
    const charge = fallback ? chargeWake(this.context.store.getRun(runId), 'turn', this.maxAutoContinues) : undefined;
    commitBundledDelivery(this.context, runId, state, answer.delivered, [{ kind: 'answered', askSeq: answer.askSeq }, ...chargedIf(charge)]);
    if (charge) this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `${WORKER_FALLBACK_REPLY_NOTE} (${charge.label})` });
  }

  /** One commit (hearsay-tools/cezarion#1805): the human waits a message answers, the messages bundled
   *  with it, a deferred message's queue entry, and retiring any active `pendingFinish`. A refused
   *  queue entry interrupts the session: stdin and disk cannot transact, so it stays for conservative recovery. */
  commitAnswer(runId: string, state: ActiveRun, answer: { askSeq: number | undefined; bundle: { inputs: AgentInput[] } | undefined }, messageId: string | undefined): void {
    const { askSeq, bundle } = answer;
    const current = this.context.store.getRun(runId);
    const clearPendingFinish = current?.pendingFinish !== undefined;
    const refused = commitBundledDelivery(this.context, runId, state, bundle?.inputs.map(input => input.id) ?? [], answerOutcomes(messageId, current, askSeq), clearPendingFinish);
    if (!refused || !messageId) return;
    state.inputState.recordInputError(`human input delivery checkpoint failed: ${refused}`);
    state.liveSession.session?.interrupt();
  }

  // ---- Steering, human messages & pending question answers ----------------

  steerWorker(runId: string, input: AgentInput): 'queued' | 'delivered' {
    const run = this.context.store.getRun(runId);
    if (!run || run.delegation?.role !== 'worker' || run.delegation.parentRunId !== input.parentRunId) {
      throw new DelegationPolicyError('denied_scope', 'not an owned worker');
    }
    if (executionBlockedByRootFinish(this.context.store, run)) throw new DelegationPolicyError('incompatible_state', 'parent finish is pending');
    const queue = enqueueAgentInput(run, input);
    this.context.store.commitAgentInputs(runId, queue);
    this.context.store.eventLog.appendEvent(runId, { type: 'agent-input', input: queue[queue.length - 1] });
    this.flushAgentInputs(runId);
    const error = this.facade.active.get(runId)?.inputState.agentInputError;
    if (error) throw new DelegationPolicyError('incompatible_state', error);
    return this.context.store.getRun(runId)?.agentInputs?.find(entry => entry.id === input.id)?.deliveredAt ? 'delivered' : 'queued';
  }

  sendMessage(runId: string, content: PastedContent[], messageId?: string): boolean {
    const state = this.facade.active.get(runId);
    // An answer unblocks this turn; a held skill starts only after that turn ends.
    if (state && this.questionPending(runId, state, this.context.store.getRun(runId))) return this.deliverMessage(runId, content, messageId);
    if (this.handlesNativeSkill(runId, content)) return this.enqueueNativeSkillInput(runId, content, messageId);
    return this.deliverMessage(runId, content, messageId);
  }

  respondPermission(runId: string, requestId: string, optionId: string): boolean {
    const state = this.facade.active.get(runId);
    const run = this.context.store.getRun(runId);
    if (this.context.disposed() || !state?.liveSession.sessionLive || state.liveSession.cancelled || state.liveSession.finishRequested || !this.canProceed(runId, run) ||
        !state.liveSession.pendingPermissions?.has(requestId)) return false;
    return state.liveSession.session!.respondPermission?.(requestId, optionId) ?? false;
  }

  /** True when `runId` holds a live open runner session (not cancelled or closing). */
  isLiveNativeSession(runId: string): boolean {
    const state = this.facade.active.get(runId);
    return !!state?.liveSession.session?.open && !state.liveSession.cancelled;
  }

  /** Deliver a native question card's answer directly to its live runner tool call (spec R5). */
  answerNativeQuestion(runId: string, requestId: string, answer: string): NativeQuestionAnswerResult {
    const state = this.facade.active.get(runId);
    const session = state?.liveSession.session;
    if (!state || !session?.open || state.liveSession.cancelled || !session.respondQuestion) {
      return { status: 'no_live_session' };
    }
    if (state.liveSession.pendingPermissions?.size) {
      return { status: 'refused', error: 'Resolve the pending permission request before answering this question.' };
    }
    const run = this.context.store.getRun(runId);
    if (this.context.disposed() || !this.canProceed(runId, run)) {
      return { status: 'refused', error: 'Task is no longer accepting answers.' };
    }
    const accepted = handToTransport(state, session, [], wire => wire.respondQuestion!(requestId, answer));
    return accepted ? { status: 'delivered' } : { status: 'stale' };
  }

  private budgetBeforeReset(runId: string, atTurnBoundary: boolean): HumanAnswerBudget {
    const run = this.context.store.getRun(runId);
    return { spent: run?.automaticWakes ?? 0, timersSpent: run?.timerWakes, atTurnBoundary };
  }

  /** Post-commit lifecycle transition after a live native question card is submitted and detached. */
  afterNativeQuestionAnswered(runId: string): void {
    const state = this.facade.active.get(runId);
    const session = state?.liveSession.session;
    if (!state || !session?.open || state.liveSession.cancelled) return;
    const beforeHumanReset = this.budgetBeforeReset(runId, state.boundary.atTurnBoundary === session);
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'human-delivered', session });
    startCompletionCycle(state);
    transitionTurnBoundary(state, {
      kind: 'input-submitted',
      phase: 'refresh-question',
      session,
      pending: hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)),
    });
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'monitoring-reset', session });
    this.resumeParkedRun(runId, state, beforeHumanReset);
    if (!state.boundary.pendingHumanAsk) this.flushAgentInputs(runId, beforeHumanReset);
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
    if (!run || run.delegation?.role === 'invalid' || historyDeletionPending(this.context.store, runId) ||
      executionBlockedByRootFinish(this.context.store, run) || !['queued', 'running', 'waiting'].includes(run.status) ||
      this.workerStopped(runId)) return;
    this.retireStaleAnswers(runId);
    // Only the parent's reply to a routed question answers it (#505), through the answer seam.
    // An answer already executing keeps its checkpoint until turn-end but holds no input (#935).
    if (this.hasUnansweredAsk(runId)) this.answerRoutedQuestion(runId);
    this.peers.waitEngine.resolvePeerWaits([runId]); // The one exception: a named peer's message ends a peer wait (hearsay-tools/cezarion#1995).
    // Messages are not waits (hearsay-tools/cezarion#1235): one the run has not received wakes it
    // through the wait list's admission, beside every open wait and a pending question, and ends
    // none of them. A turn in progress takes it at once, as steering.
    const current = this.context.store.getRun(runId);
    if (!current || !this.peers.wakeAdmission.pendingConversationWakes(current).length) { this.peers.wakeAdmission.holdPeerWakesAtCap(runId); return; }
    const state = this.facade.active.get(runId);
    if (current.status === 'waiting' && (!state || state.boundary.atTurnBoundary === state.liveSession.session)) this.peers.wakeAdmission.queueWaitWake(runId);
    else if (!this.peers.recoveryGate.recoveringRun(runId)) this.flushAgentInputs(runId);
  }

  /** Shared core answer operation (hearsay-tools/squawk#4779): binds to one open ask (`askSeq`
   *  checked when given), delivers via live wire or scheduler continuation, records
   *  `human-input-delivered`, resolves `HumanWaitEntry`, and retires any unread supervisor notice. */
  answerPendingQuestion(taskId: string, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    if (opts.source === 'user' && opts.askSeq !== undefined) this.peers.questionCards.reconcileAnswerTarget(taskId, opts.askSeq);
    const target = questionCardTarget(this.context.store.getRun(taskId), opts.askSeq);
    if (target) return this.answerQuestionCardTarget(taskId, target, opts);
    return this.executeAnswerPendingQuestion(taskId, opts);
  }

  private executeAnswerPendingQuestion(taskId: string, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const validated = this.validatePendingAnswerTarget(taskId, opts.askSeq, opts.answerInputId);
    if (!validated.ok) return validated;
    const { run, pendingSeq } = validated;
    if (opts.source === 'user') return this.deliverOperatorAnswer(taskId, pendingSeq, opts);
    return this.deliverSupervisorAnswer(taskId, run, pendingSeq, opts);
  }

  private validatePendingAnswerTarget(
    taskId: string,
    askSeq: number | undefined,
    answerInputId: string | undefined,
  ): { ok: true; run: RunRecord; pendingSeq: number } | Extract<AnswerPendingQuestionResult, { ok: false }> {
    const run = this.context.store.getRun(taskId);
    if (!run) return { ok: false, code: 'not_found', error: 'Task not found' };
    if (!this.acceptsPendingAnswer(taskId, run)) {
      return { ok: false, code: 'incompatible_state', error: 'Task is no longer accepting answers' };
    }
    const facts = this.context.store.transcriptFacts.transcriptFacts(taskId);
    const pendingSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, taskId);
    if (pendingSeq === undefined) {
      return { ok: false, code: 'stale_question', error: 'Question is no longer open' };
    }
    if (askSeq !== undefined && pendingSeq !== askSeq) {
      return { ok: false, code: 'stale_question', error: `Question ${askSeq} is no longer open (current open question is ${pendingSeq})` };
    }
    if (answerInputId !== undefined) {
      const boundSeq = boundAskSeqForAnswerInput(facts.projectionIds, answerInputId);
      if (boundSeq !== undefined && boundSeq !== pendingSeq) {
        return { ok: false, code: 'stale_question', error: `Answer ID ${answerInputId} is bound to question ${boundSeq}, not ${pendingSeq}` };
      }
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
      !this.workerStopped(taskId);
  }

  private answerQuestionCardTarget(taskId: string, target: QuestionCardTarget, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const run = this.context.store.getRun(taskId);
    if (!run) return { ok: false, code: 'not_found', error: 'Task not found' };
    if (!this.acceptsPendingAnswer(taskId, run)) return { ok: false, code: 'incompatible_state', error: 'Task is no longer accepting answers' };
    const replay = this.answerIdReplay(taskId, target, opts);
    if (replay) return replay;
    if ('stale' in target) return { ok: false, code: 'stale_question', error: `Question ${opts.askSeq} is no longer open` };
    if ('several' in target) return { ok: false, code: 'incompatible_state', error: 'Several questions are open: answer each by its askSeq' };
    if (opts.continueWith !== undefined && this.facade.isActive(taskId)) return { ok: false, code: 'incompatible_state', error: LIVE_SESSION_PICK_REFUSAL };
    const nativeAttachments = this.prepareNativeAnswerAttachments(taskId, target.card, opts);
    const asMessage = Boolean(opts.images?.length) || opts.continueWith !== undefined;
    const answered = this.peers.questionCards.answerQuestionCard(
      taskId,
      target.card.id,
      nativeAttachments?.text ?? opts.text,
      opts.source,
      asMessage ? attempt => this.deliverCardAnswerMessage(taskId, opts, attempt) : undefined,
      nativeAttachments?.images,
      opts.answerInputId,
    );
    if (!answered.ok) return answered;
    if (opts.answerInputId !== undefined && answered.askSeq !== undefined) bindAnswerInputId(this.context.store, taskId, opts.answerInputId, answered.askSeq);
    return { ok: true, askSeq: answered.askSeq ?? 0, state: answered.state };
  }

  private prepareNativeAnswerAttachments(
    taskId: string,
    card: Pick<SupervisorCard, 'kind' | 'payload'>,
    opts: AnswerPendingQuestionOptions,
  ): { text: string; images: string[] } | undefined {
    if (!opts.images?.length || !isNativeQuestionCard(card) || !this.facade.isActive(taskId)) return undefined;
    const saved = this.peers.attachments.persistPastedAttachments(taskId, opts.images);
    const note = saved.length
      ? pastedAttachmentsText(saved)
      : 'The user attached a document, but it could not be saved. Ask them to attach it again before discussing its contents.';
    const trimmed = opts.text.trim();
    return { text: trimmed ? `${trimmed}\n\n${note}` : note, images: saved.map((entry) => entry.url) };
  }

  private answerIdReplay(taskId: string, target: QuestionCardTarget, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult | undefined {
    if (opts.answerInputId === undefined) return undefined;
    const boundSeq = boundAskSeqForAnswerInput(this.context.store.transcriptFacts.transcriptFacts(taskId).projectionIds, opts.answerInputId);
    if (boundSeq === undefined) return undefined;
    const askSeq = 'card' in target ? questionCardAskSeq(target.card) : opts.askSeq;
    if (askSeq !== boundSeq) return { ok: false, code: 'stale_question', error: `Answer ID ${opts.answerInputId} is bound to question ${boundSeq}, not ${askSeq}` };
    return 'stale' in target ? { ok: true, askSeq: boundSeq, state: 'delivered' } : undefined;
  }

  /** The message that answers a question card, delivered as itself: live, or by a Continue. A
   *  Continue's pick goes only by that Continue, so the pick is never dropped. */
  private deliverCardAnswerMessage(taskId: string, opts: AnswerPendingQuestionOptions, attempt: CardMessageAttempt): ReturnType<QuestionCardMessageDelivery> {
    if (!canHandOffMessage(this.context.store, attempt)) return { ok: false, error: 'Question is no longer open' };
    const content: PastedContent[] = [...(opts.images ?? []), ...(opts.text.trim() ? [{ type: 'text' as const, text: opts.text }] : [])];
    if (!opts.continueWith && this.deliverMessage(taskId, content, undefined, undefined, undefined, attempt)) return { ok: true, state: 'delivered' };
    if (!canHandOffMessage(this.context.store, attempt)) return { ok: false, error: 'Question is no longer open' };
    const resumed = this.facade.continueRun(taskId, { text: opts.text, ...(opts.images?.length ? { images: opts.images } : {}), ...opts.continueWith, cardMessage: attempt }, false);
    if (!resumed.ok) return { ok: false, error: resumed.error ?? 'Answer could not be delivered' };
    return { ok: true, state: 'queued' };
  }

  private deliverOperatorAnswer(taskId: string, pendingSeq: number, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const content: PastedContent[] = [
      ...(opts.images ?? []),
      ...(opts.text.trim() ? [{ type: 'text' as const, text: opts.text }] : []),
    ];
    if (this.sendMessage(taskId, content)) return { ok: true, askSeq: pendingSeq, state: 'delivered' };
    const resumed = this.facade.continueRun(taskId, {
      text: opts.text,
      ...(opts.images?.length ? { images: opts.images } : {}),
    }, false);
    if (!resumed.ok) return { ok: false, code: 'incompatible_state', error: resumed.error ?? 'Answer could not be delivered' };
    const continuationId = atContinue.checkpoint(this.context.store.getRun(taskId))?.id;
    if (continuationId) recordQuestionAnswerBinding(this.context.store, taskId, continuationId, pendingSeq);
    this.peers.questionSettlement.accepted(taskId, pendingSeq);
    return { ok: true, askSeq: pendingSeq, state: 'queued' };
  }

  private deliverSupervisorAnswer(taskId: string, run: RunRecord, pendingSeq: number, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult {
    const supervisorId = supervisorIdOf(run) ?? taskId;
    const isCezar = opts.source === 'cezar';
    const storedId = isCezar ? this.peers.workerQuestions.undeliveredAnswerId(taskId, pendingSeq) : questionAnswerInputId(taskId, pendingSeq);
    // The binding goes first: an answer input is never on the queue without the ask it answers.
    recordQuestionAnswerBinding(this.context.store, taskId, storedId, pendingSeq);
    if (!run.agentInputs?.some(entry => entry.id === storedId)) {
      const input: AgentInput = isCezar
        ? { id: storedId, parentRunId: taskId, source: 'lifecycle', purpose: 'undelivered-question', text: opts.text, createdAt: new Date().toISOString() }
        : { id: storedId, source: 'agent', parentRunId: supervisorId, text: opts.text, createdAt: new Date().toISOString() };
      this.context.store.commitAgentInputs(taskId, [...(run.agentInputs ?? []), input]);
    }
    if (opts.answerInputId !== undefined) bindAnswerInputId(this.context.store, taskId, opts.answerInputId, pendingSeq);
    this.peers.questionSettlement.accepted(taskId, pendingSeq);
    this.answerRoutedQuestion(taskId);
    const delivered = !!this.context.store.getRun(taskId)?.agentInputs?.find(entry => entry.id === storedId)?.deliveredAt;
    return { ok: true, askSeq: pendingSeq, state: delivered ? 'delivered' : 'queued' };
  }

  /** The parent's reply answers the routed question like a human answer would: through the
   * live session's native answer seam, or by reopening a session that is gone (#505). */
  answerRoutedQuestion(runId: string, admitted = false): void {
    const answer = this.resolvePendingRoutedAnswer(runId);
    if (!answer) return;
    const { state } = answer;
    if (!state) this.reopenRoutedAnswerSession(runId, answer);
    else this.deliverRoutedAnswer(runId, state, answer, admitted);
  }

  private resolvePendingRoutedAnswer(runId: string): RoutedAnswer | undefined {
    const answer = this.peers.workerQuestions.pendingAnswer(runId);
    const run = this.context.store.getRun(runId);
    // A stopped task is the human's to continue; a supervisor answer never revives it.
    if (!answer || !run || supervisorIdOf(run) === undefined || !['queued', 'running', 'waiting'].includes(run.status)) return undefined;
    // Verbatim: a native answer seam parses `Header: label` lines, exactly as a human's.
    const reply = answer.input;
    const text = reply.text;
    const state = this.facade.active.get(runId);
    const fallback = this.peers.workerQuestions.isWorkerFallbackAsk(runId, answer.askSeq);
    return { askSeq: answer.askSeq, source: answer.source, reply, text, state, fallback };
  }

  private reopenRoutedAnswerSession(runId: string, answer: RoutedAnswer): void {
    const { text, reply, fallback } = answer;
    // An automated answer is not a human override: the reopened session waits for capacity.
    // It withdraws no wait (hearsay-tools/cezarion#1235).
    if (this.facade.isActive(runId)) return;
    const result = this.facade.continueRun(runId, { text, answerInputId: reply.id }, true);
    if (!result.ok) this.context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: `parent answer not delivered: ${result.error}` });
    else if (fallback) this.peers.workerQuestions.chargeWorkerFallbackReply(runId);
  }

  private deliverRoutedAnswer(runId: string, state: ActiveRun, answer: RoutedAnswer, admitted: boolean): void {
    const { askSeq, source, reply, text, fallback } = answer;
    if (!state.liveSession.session?.open || state.liveSession.cancelled || state.inputState.openingAgentInputId === reply.id) return;
    // Already waiting for admission: only the admission itself may deliver it.
    if (!admitted && (this.peers.line.hasWake(runId) || this.peers.line.isAdmitted(runId))) return;
    if (!admitted && this.peers.line.isParked(runId)) {
      // The parked worker released its slot: the answer is a wake (`owesWake`), which the
      // scheduler's admission delivers here (`deliverAdmittedWake`). It withdraws no wait the
      // worker registered before asking (hearsay-tools/cezarion#1235).
      this.peers.wakeAdmission.queueWaitWake(runId);
      return;
    }
    const bundle = state.boundary.atTurnBoundary === state.liveSession.session ? pendingConversationBatch(this.context.store.getRun(runId), state, input => formatAgentInput(input, this.context.store.conversations), reply.id, input => isOpenQuestionAnswer(this.context.store, runId, input)) : undefined;
    const session = state.liveSession.session;
    const content = [{ type: 'text' as const, text }, ...(bundle ? [{ type: 'text' as const, text: bundle.text }] : [])];
    const delivered = [reply.id, ...(bundle?.inputs.map(input => input.id) ?? [])];
    const opensTurn = state.boundary.atTurnBoundary === session;
    if (!this.sendMessageWithNotices(runId, state, session, delivered, content)) return;
    state.inputState.markTurnOpeners(delivered, opensTurn);
    this.peers.questionSettlement.answered(runId, askSeq, { source, closingInputId: reply.id }, () => {
      this.commitRoutedAnswer(runId, state, { askSeq, delivered }, fallback);
      // Spend the answer's admission now so later messages can steer before its turn ends.
      if (this.peers.line.retireAdmission(runId)) transitionTurnBoundary(state, { kind: 'input-ack', phase: 'wake-turn', session: state.liveSession.session });
    });
    if (!state.boundary.pendingHumanAsk) this.flushAgentInputs(runId);
    this.resumeParkedRun(runId, state);
  }

  /** A send that the transport takes is accepted: `sendMessage` has no acknowledgement. */
  private sendMessageWithNotices(runId: string, state: ActiveRun, session: AgentSession, inputIds: readonly string[], content: ContentBlock[], attempt?: CardMessageAttempt): boolean {
    const added = liveNotices(this.context, runId, session);
    if (!handToTransport(state, session, inputIds, wire => {
      if (attempt && !canHandOffMessage(this.context.store, attempt)) return false;
      const accepted = wire.sendMessage(withNotices(content, added));
      if (accepted && attempt) {
        const store = this.context.store;
        store.updateRun(runId, messageReceiptPatch(store.getRun(runId), attempt, 'live'));
      }
      return accepted;
    })) return false;
    added?.sent(session);
    added?.accepted();
    return true;
  }

  /** Accepted input may be temporarily refused while a backend HTTP ack is
   * outstanding. That is not an empty queue and must not trigger automatic DONE. `except` leaves
   * out inputs already submitted, such as an acknowledgement still in flight. */
  hasQueuedAgentInputs(runId: string, except: readonly string[] = []): boolean {
    const run = this.context.store.getRun(runId);
    return !!run && ['queued', 'running', 'waiting'].includes(run.status) &&
      !(run.delegation?.role === 'worker' && run.delegation.destroy) &&
      (!!run.agentInputs?.some(input => !input.deliveredAt && !except.includes(input.id)) || harnessOwesInput(this.facade.active.get(runId)));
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
    if (!done && (this.peers.line.isParked(runId) ||
      (state.boundary.parkAfterAck?.session !== session && (proseGate || !this.peers.humanWaits.holdsAgentWaits(runId))))) return;
    this.peers.turnSettler.settleTurn(runId, state, 'ack', this.peers.turnSettler.boundaryTurn(runId, state, session, done));
  }

  private reparkPendingQuestion(runId: string, state: ActiveRun, session: AgentSession, proseGate: boolean | undefined): boolean {
    // A wake beside a pending question can be acknowledged after its turn ended, and its
    // checkpoint takes the run out of the question's park: park for the question again
    // (hearsay-tools/cezarion#1233).
    if (state.boundary.pendingHumanAsk && !proseGate && state.boundary.atTurnBoundary === session && session.open &&
      !this.peers.line.isParked(runId) && state.liveSession.currentStepId) {
      this.peers.turnSettler.parkForUser(runId, state, state.liveSession.currentStepId);
      return true;
    }
    return false;
  }

  // ---- Input liveness timers ----------------------------------------------

  /** #505 liveness bound: a harness that accepted input and then neither read it nor ran
   * another turn must not hold the run and its slot forever. After a quiet grace window the
   * input is resubmitted once; after a second it is left delivered but unconfirmed. */
  armUnreadInputTimer(runId: string, state: ActiveRun): void {
    clearUnreadInputTimer(state);
    const session = state.liveSession.session;
    if (!session?.open || state.boundary.pendingHumanAsk || !harnessOwesInput(state) || state.inputState.agentInputFlight) return;
    const timer = this.timers.arm({ kind: 'unread-input', runId, delayMs: this.facade.unreadInputGraceMs(),
      session: { armed: session, current: () => state.liveSession.session }, forget: () => state.inputState.unreadTimerFired() }, () => {
      if (this.context.disposed() || this.facade.active.get(runId) !== state || !session.open || state.liveSession.cancelled ||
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
        this.retireUnreadInputs(runId, state, fresh, true);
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

  /** hearsay-tools/squawk#486: a turn-end deferred close/park only because the harness still held a human follow-up. */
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
      if (this.context.disposed() || this.facade.active.get(runId) !== state || !session.open ||
        state.liveSession.cancelled || state.boundary.idleClosed || state.boundary.atTurnBoundary !== session) return;
      if (harnessHoldsHumanInput(state)) {
        // An in-flight ACK still owns this boundary; its .then re-settles.
        if (state.inputState.agentInputFlight) {
          this.armHeldHumanInputTimer(runId, state);
          return;
        }
        if (Date.now() - (state.inputState.heldHumanInputSince ?? 0) >= this.facade.unreadInputGraceMs()) {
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
    return !(!session || this.context.disposed() || this.facade.active.get(runId) !== state || state.liveSession.session !== session ||
      !session.open || state.boundary.idleClosed || state.liveSession.cancelled || state.liveSession.finishRequested || state.inputState.agentInputError || state.liveSession.agentSessionError);
  }

  /** A callback from an old/replaced/disposed session carries no authority. */
  handleAgentInputReady(runId: string, state: ActiveRun, session: AgentSession | undefined): void {
    if (!this.inputReadyAuthorized(runId, state, session)) return;
    if (this.markNativeInputReady(runId, state, session)) return;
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
      state.boundary.autonomous && this.peers.turnNudges.canAutoContinue(runId, state)) {
      this.peers.turnSettler.settleTurn(runId, state, 'ready', { ...this.peers.turnSettler.boundaryTurn(runId, state, session, false), monitoring: false });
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
    const run = this.peers.line.isAdmitted(runId) ? this.context.store.getRun(runId) : undefined;
    const owed = run ? this.peers.wakeAdmission.owedWakeInputIds(run) : [];
    const inputIds = [...new Set([...(opening ? [opening] : []), ...wakeIds, ...owed])];
    attemptWrites.open(state.inputState, inputIds.length ? { session, inputIds } : undefined);
  }

  // ---- Opening wake delivery (sessionless continuations) ------------------

  /** Assemble a sessionless wake's payload directly into its reopening turn
   *  (hearsay-tools/squawk#4689). Returns `none` when the continuation is not a sessionless wake,
   *  `empty` when nothing remains to deliver before launch, or `wake` with the opening prompt text. */
  prepareOpeningWake(runId: string, state: ActiveRun, checkpoint: RunRecord['continuationMessage'], prompt: string): PreparedOpeningWake {
    if (checkpoint?.origin !== 'lifecycle' || !checkpoint.waitWake) return { kind: 'none' };
    this.peers.wakeAdmission.restoreWorkerWaitInputs(runId);
    let run = this.context.store.getRun(runId);
    if (!run) return { kind: 'empty', capped: false, blocked: false };
    run = this.supersedeFallbackBeforeFlush(runId, state, run);
    const cappedWaits = this.cancelCappedOpeningWaits(runId, run);
    if (cappedWaits) run = this.context.store.getRun(runId)!;
    const selected = this.selectOpeningWakeBatch(runId, state, run);
    if (!selected.batch) {
      if (prompt.trim()) return { kind: 'none' };
      const askPending = this.questionPending(runId, state, run);
      const eligibleResolved = resolvedWaits(run).filter(wait => !askPending || !WAIT_KINDS.card.is(wait));
      const blocked = eligibleResolved.length > 0 || this.peers.wakeAdmission.pendingConversationWakes(run).length > 0;
      return { kind: 'empty', capped: cappedWaits || selected.cappedMessage, blocked };
    }
    const done = this.noteAcceptedDone(runId, selected.batch.inputIds);
    const doneNote = done === undefined ? undefined : done === 'withdrawn' ? DONE_RECONSIDERED_NOTE : DONE_KEPT_NOTE;
    const text = doneNote ? `${selected.batch.text}\n\n${doneNote}` : selected.batch.text;
    const refusal = (run.agentInputs ?? []).some(input => input.purpose === 'completion-refusal' && selected.batch!.inputIds.includes(input.id));
    const wakeReserved = done !== 'free' && reservesAutomaticWake(run, { admittedWake: true }, selected.batch.inputIds, () => this.peers.wakeAdmission.automaticWakes(runId), this.maxAutoContinues);
    const carriedDone = done === 'kept' || done === 'free' ? this.memory.read(runId, 'liveDone') : undefined;
    openingWakeWrites.set(state.inputState, { inputIds: selected.batch.inputIds, wakeReserved, refusal });
    if (wakeReserved) commitTurnStart(this.context.store, runId, selected.batch.inputIds);
    return { kind: 'wake', text, carriedDone };
  }

  private cancelCappedOpeningWaits(runId: string, run: RunRecord): boolean {
    const owedTimers = resolvedWaits(run).filter(wait => chargesBudget(wait) && runBudgetSpent(this.context.store, this.peers.wakeAdmission, runId, wakeSourceOf(wait), this.maxAutoContinues));
    if (!owedTimers.length) return false;
    this.peers.wakeAdmission.cancelAutomaticAtCap(runId, owedTimers);
    return true;
  }

  private selectOpeningWakeBatch(runId: string, state: ActiveRun, run: RunRecord): { batch?: { text: string; inputIds: string[] } | undefined; cappedMessage: boolean } {
    const allResolved = resolvedWaits(run);
    const askPending = this.questionPending(runId, state, run);
    const resolved = allResolved.filter(wait => !askPending || !WAIT_KINDS.card.is(wait));
    const owed = new Set(allResolved.map(waitInputId));
    const routedId = this.peers.wakeAdmission.routedAnswer(runId)?.id;
    const beside = new Set(this.peers.wakeAdmission.pendingConversationWakes(run).map(input => input.id));
    const atCap = runBudgetSpent(this.context.store, this.peers.wakeAdmission, runId, 'turn', this.maxAutoContinues);
    const format = (input: AgentInput) => formatAgentInput(input, this.context.store.conversations);
    const queue = (run.agentInputs ?? []).filter(input => !owed.has(input.id) && input.id !== routedId &&
      (!askPending || beside.has(input.id)) && (resolved.length > 0 || !atCap || !chargesBudgetMessage(input)));
    if (resolved.length) {
      const waitBatch = resolvedWaitInputBatch(run, resolved, queue, format, { workerStatus: this.peers.waitEngine.workerStatus });
      if (waitBatch) return { batch: waitBatch, cappedMessage: false };
    }
    const batch = agentInputBatch(queue, format);
    if (batch) {
      return { batch: { text: batch.inputs.map(format).join('\n\n'), inputIds: batch.inputs.map(input => input.id) }, cappedMessage: false };
    }
    const cappedMessage = !askPending && atCap &&
      (run.agentInputs ?? []).some(input => !input.deliveredAt && !hasLiveInboxClaim(input) && chargesBudgetMessage(input));
    return { cappedMessage };
  }

  /** Record opening-turn boundary state for a sessionless wake right after its session attaches.
   *  When a runner exposes `openingReady` (async startup before opening acceptance), arm the
   *  silent-refusal reply bound only after that promise resolves so a stalled startup never
   *  commits receipts before the provider accepted the prompt. */
  recordOpeningWakeTurn(runId: string, state: ActiveRun, session: AgentSession): void {
    const wake = state.inputState.openingWake;
    if (!wake) return;
    transitionTurnBoundary(state, { kind: 'input-ack', phase: 'wake-turn', session });
    if (!wake.refusal) {
      startCompletionCycle(state);
      return;
    }
    this.peers.turnNudges.awaitCompletionNudgeReply(runId, state, session, !session.openingReady);
    if (session.openingReady) {
      void session.openingReady.then(() => {
        if (state.liveSession.session !== session || !session.open || !state.inputState.openingWake?.refusal) return;
        this.peers.turnNudges.armNoWaitNudgeReplyTimer(runId, state);
      }, () => {});
    }
  }

  /** Commit an opening wake once its opening turn finishes (`turn-end`). Uses the same atomic
   *  outcome commit as `sendAgentInput` (messages, wait results, automatic-wake charge, cleared
   *  delivery failures) together with clearing `continuationMessage`. Returns false when the
   *  checkpoint failed and latched an input error. */
  acknowledgeOpeningWake(runId: string, state: ActiveRun, session: AgentSession): boolean {
    const wake = state.inputState.openingWake;
    if (!wake) return true;
    const batch = analyseAcknowledgedInput(runId, state, { admittedWake: true, wakeReserved: wake.wakeReserved },
      wake.inputIds, this.context.store, this.peers.line.admissions(), run => this.peers.wakeAdmission.owesWake(run), this.maxAutoContinues);
    const outcomes = batch
      ? withFailuresCleared(this.context.store, runId,
        acknowledgedBatch({ accepted: batch.accepted, resolvedIds: batch.resolvedIds, early: batch.accepted, charge: batch.charge, observable: false, at: batch.at }),
        batch.accepted, [state.inputState.agentInputFlight], batch.resolvedIds.length > 0)
      : [];
    try {
      this.context.store.commitOutcome(runId, outcomes, { patch: { continuationMessage: undefined } });
    } catch (error) {
      this.latchAgentInputError(runId, state, session, `agent input delivery checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    openingWakeWrites.clear(state.inputState);
    attemptWrites.settle(state.inputState, session, wake.inputIds, 'acknowledged');
    this.applyAcknowledgedOpeningWake(runId, state, batch);
    return true;
  }

  private applyAcknowledgedOpeningWake(runId: string, state: ActiveRun, batch: AcknowledgedInput | undefined): void {
    if (batch?.charge) {
      const kind = !batch.timers.length && batch.peers.length ? 'peer message' : waitDeliveryLabel(batch.timers);
      this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `automatic ${kind} wake-up (${batch.charge.label})` });
    }
    this.peers.line.removeWake(runId, false);
    this.peers.line.retireAdmission(runId);
    const current = this.context.store.getRun(runId);
    this.peers.wakeAdmission.spendWakeAdmission(runId, state, !!current && this.peers.wakeAdmission.owesWake(current), false);
    this.facade.reconcileWorkerWaits();
  }

  clearOpeningWake(state: ActiveRun): void {
    openingWakeWrites.clear(state.inputState);
  }

  acknowledgeSilentOpeningWake(runId: string, state: ActiveRun, session: AgentSession): void {
    if (!state.inputState.openingWake?.refusal) return;
    this.acknowledgeOpeningWake(runId, state, session);
  }

  // ---- Agent input submission & flush -------------------------------------

  /** Reservation is synchronous; only an acknowledged transport may checkpoint delivery. */
  submitAgentInput(runId: string, state: ActiveRun, content: ContentBlock[], inputIds: readonly string[] = [], beforeHumanReset?: HumanAnswerBudget): boolean {
    if (this.pendingNativeInputs(runId)) return false;
    const session = state.liveSession.session;
    if (!session?.open || state.inputState.agentInputFlight || state.liveSession.cancelled || state.liveSession.finishRequested || state.inputState.agentInputError) return false;
    if (!this.admitsAgentInput(runId, state, session, inputIds, beforeHumanReset)) return false;
    const done = this.noteAcceptedDone(runId, inputIds);
    // A nudge carries no input, so it takes no notice either.
    const added = inputIds.length ? liveNotices(this.context, runId, session) : undefined;
    content = withNotices(this.withTurnNotes(runId, content, done), added);
    // A refusal queued for a closed session (hearsay-tools/cezarion#1301): this turn is the nudge's.
    const refusal = !!this.context.store.getRun(runId)?.agentInputs?.some(input => input.purpose === 'completion-refusal' && inputIds.includes(input.id));
    const atBoundary = state.boundary.atTurnBoundary === session;
    const flight = new InputFlight(session, inputIds, this.peers.line.isAdmitted(runId) && atBoundary ? true : undefined);
    // A batch with timer results is an automatic wake: it reserves one unit of the budget now, so a timer that comes due before this acknowledgement counts it, and gives it back if the batch is refused or its acknowledgement rejects (hearsay-tools/cezarion#1233).
    // The accepted done's one free delivery turn costs no wake: the run finishes when it ends (hearsay-tools/squawk#2587).
    if (done !== 'free' && reservesAutomaticWake(this.context.store.getRun(runId), flight, inputIds, () => this.peers.wakeAdmission.automaticWakes(runId, beforeHumanReset), this.maxAutoContinues)) flightWrites.reserve(flight, true);
    state.inputState.attachFlight(flight);
    const settled = this.sendAgentInput(runId, state, flight, content, refusal, added);
    if (!settled) return false;
    if (flight.wakeReserved) commitTurnStart(this.context.store, runId, inputIds);
    added?.sent(session);
    // Only a send the transport accepted at a boundary opens the turn after it (hearsay-tools/squawk#2587).
    state.inputState.markTurnOpeners(inputIds, atBoundary);
    this.peers.workerExecutions.trackDelivery(runId, settled);
    this.resumeParkedRun(runId, state, beforeHumanReset);
    this.recordAgentInputTurn(runId, state, flight, refusal);
    return true;
  }

  /** Every delivered turn ends with the waits still open, then the accepted done's note
   *  (`noteAcceptedDone`, hearsay-tools/squawk#2587). */
  private withTurnNotes(runId: string, content: ContentBlock[], delivery: ReturnType<typeof acceptedDoneDelivery>): ContentBlock[] {
    const footer = runOpenWaitsFooter(this.context.store.getRun(runId));
    const done = delivery === undefined ? undefined : delivery === 'withdrawn' ? DONE_RECONSIDERED_NOTE : DONE_KEPT_NOTE;
    return [...content, ...[footer, done].flatMap(note => note ? [{ type: 'text' as const, text: `\n\n${note}` }] : [])];
  }

  /** Input delivered while a `squawk_done` is on record (hearsay-tools/squawk#2587): how it goes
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
    if (refusal) this.peers.turnNudges.awaitCompletionNudgeReply(runId, state, session);
    else if (inputIds.length) startCompletionCycle(state);
  }

  private admitsAgentInput(runId: string, state: ActiveRun, session: NonNullable<ActiveRun['liveSession']['session']>, inputIds: readonly string[], beforeHumanReset?: HumanAnswerBudget): boolean {
    // A pending question admits only a wake made of resolved-wait results and messages, at a turn boundary: it stays answerable, and nothing else is delivered until it is answered (hearsay-tools/cezarion#1233, #1235).
    // A live native ask holds a live tool call and takes nothing but its answer (spec R5, R6).
    const run = this.context.store.getRun(runId);
    if (hasLiveNativeQuestionCard(run, this.facade.active)) return false;
    if (this.questionPending(runId, state, run)) {
      const owed = new Set(run ? [...resolvedWaits(run).map(waitInputId), ...this.peers.wakeAdmission.pendingConversationWakes(run, beforeHumanReset).map(input => input.id)] : []);
      if (state.boundary.atTurnBoundary !== session || !inputIds.length || !inputIds.every(id => owed.has(id))) return false;
    }
    return true;
  }

  private sendAgentInput(runId: string, state: ActiveRun, flight: NonNullable<ActiveRun['inputState']['agentInputFlight']>, content: ContentBlock[], refusal: boolean, added: InputNotices | undefined): Promise<void> | false {
    const { session, inputIds } = flight;
    const refund = (): void => { flightWrites.reserve(flight, false); };
    const current = (): boolean => !this.context.disposed() && this.facade.active.get(runId) === state && state.liveSession.session === session &&
      state.inputState.agentInputFlight === flight && !state.liveSession.cancelled && !state.liveSession.finishRequested && !this.workerStopped(runId) &&
      !!this.context.store.getRun(runId) && !executionBlockedByRootFinish(this.context.store, this.context.store.getRun(runId)!);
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
          const batch = analyseAcknowledgedInput(runId, state, flight, inputIds, this.context.store, this.peers.line.admissions(), run => this.peers.wakeAdmission.owesWake(run), this.maxAutoContinues);
          if (!batch) return;
          const { accepted, resolvedIds, early, charge, observable, at } = batch;
          const turnEnded = state.boundary.atTurnBoundary === session;
          // One commit (hearsay-tools/cezarion#1805): the messages, then each wait's delivery (a message a wait carries keeps its read receipt), the charge, the early reads, the cleared failure count and the resume (hearsay-tools/cezarion#1235).
          this.context.store.commitOutcome(runId, withFailuresCleared(this.context.store, runId, acknowledgedBatch({ accepted, resolvedIds, early, charge, observable, at }), accepted,
            [state.inputState.openingWake], resolvedIds.length > 0),
            acknowledgedExit(batch, turnEnded, state.liveSession.currentStepId));
          attemptWrites.settle(state.inputState, session, inputIds, 'acknowledged');
          this.applyAcknowledgedInput(runId, state, flight, batch, refusal, turnEnded);
          added?.accepted();
        } else this.peers.turnNudges.acknowledgeNudge(runId, state, session);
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
    const { accepted, resolvedIds, early, charge, observable, timers, peers, resumes, owedBefore } = batch;
    const { session } = flight;
    if (charge) {
      flightWrites.reserve(flight, false);
      const kind = !timers.length && peers.length ? 'peer message' : waitDeliveryLabel(timers);
      this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `automatic ${kind} wake-up (${charge.label})` });
    }
    // A wake of results always spends its admission; a wake of messages alone, only one it holds.
    if (resumes && (this.peers.line.retireAdmission(runId) || resolvedIds.length > 0)) {
      this.peers.wakeAdmission.spendWakeAdmission(runId, state, resolvedIds.length ? resolvedWaits(this.context.store.getRun(runId) ?? {}).length > 0 : owedBefore, !turnEnded);
    }
    // Rearm the refusal turn's bound after the wake checkpoint cleared the park's timers.
    if (refusal && state.boundary.completionNudged === session) this.peers.turnNudges.armNoWaitNudgeReplyTimer(runId, state);
    // Until observed read, a failed steering session requeues the input and counts a failure.
    for (const id of observable ? accepted : []) { if (early.includes(id)) state.inputState.forgetEarlyConsumption(id); else state.inputState.recordUnreadInput(id); }
    this.facade.reconcileWorkerWaits();
  }

  /** False leaves the durable entry untouched. The answer commits its reset before this flush,
   *  but this one synchronous flush keeps the budget decisions it made before that reset
   *  (hearsay-tools/cezarion#1906). Later acknowledgements read the restarted budget normally. */
  flushAgentInputs(runId: string, beforeHumanReset?: HumanAnswerBudget): boolean {
    if (this.pendingNativeInputs(runId)) return false;
    const state = this.facade.active.get(runId);
    let run = this.context.store.getRun(runId);
    if (!state?.liveSession.session?.open || state.liveSession.cancelled || state.inputState.agentInputError || state.inputState.agentInputFlight || !run ||
      !['queued', 'running', 'waiting'].includes(run.status) || executionBlockedByRootFinish(this.context.store, run) ||
      (run.delegation?.role === 'worker' && run.delegation.destroy)) return false;
    run = this.retireStaleAnswers(runId) ?? run;
    run = this.supersedeFallbackBeforeFlush(runId, state, run, beforeHumanReset);
    // A live native ask takes nothing but its own answer (spec R5, R6), even on runners whose
    // native ask ends the turn (Antigravity).
    if (hasLiveNativeQuestionCard(run, this.facade.active)) return false;
    // A question pending at a turn boundary still takes an admitted wake of resolved-wait results
    // and messages; one pending mid-turn takes nothing until its turn ends.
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
    return isQuestionPending(run, answeringAskSeq(state))
      || hasLiveNativeQuestionCard(run, this.facade.active)
      || state.boundary.pendingHumanAsk
      || this.hasUnansweredAsk(runId);
  }

  private supersedeFallbackBeforeFlush(runId: string, state: ActiveRun, run: RunRecord, beforeHumanReset?: HumanAnswerBudget): RunRecord {
    // A parent's input to a worker supersedes Squawk's fallback question, charged as its reply would
    // be (hearsay-tools/cezarion#1301); the parent's reply to it goes through the answer seam.
    const answer = this.peers.wakeAdmission.routedAnswer(runId)?.id;
    const wakeIds = new Set(state.inputState.openingWake?.inputIds ?? []);
    if (run.agentInputs?.some(input => !input.deliveredAt && input.source === 'agent' && input.id !== answer && input.id !== state.inputState.openingAgentInputId && !wakeIds.has(input.id)) &&
      this.peers.workerQuestions.supersedeWorkerFallback(runId)) {
      // The old post-flush reset erased this charge. Keep its decision and note, without writing
      // an old charge over the reset already committed with the human answer.
      this.peers.workerQuestions.chargeWorkerFallbackReply(runId, beforeHumanReset);
      run = this.context.store.getRun(runId)!;
    }
    return run;
  }

  private cancelCappedTimersBeforeFlush(runId: string, state: ActiveRun, run: RunRecord, beforeHumanReset?: HumanAnswerBudget): RunRecord {
    // A timer result still owed when the budget is spent is cancelled before its batch is sent; the
    // CI results beside it are delivered.
    const owedTimers = cappedTimersBeforeFlush(run, beforeHumanReset, {
      countAutomaticWakes: before => this.peers.wakeAdmission.automaticWakes(runId, before),
      isAdmitted: () => this.peers.line.isAdmitted(runId),
      atTurnBoundary: () => beforeHumanReset?.atTurnBoundary ?? state.boundary.atTurnBoundary === state.liveSession.session,
    }, this.maxAutoContinues);
    if (owedTimers.length) {
      this.peers.wakeAdmission.cancelAutomaticAtCap(runId, owedTimers);
      run = this.context.store.getRun(runId)!;
      // Nothing left to wake for: the admission ends here, and a parked run becomes a plain park.
      if (!resolvedWaits(run).length) { this.peers.line.retireAdmission(runId); this.peers.wakeAdmission.reparkAfterCancel(runId, state); }
    }
    return run;
  }

  private flushAgentInputBatch(runId: string, state: ActiveRun, run: RunRecord, askPending: boolean, beforeHumanReset?: HumanAnswerBudget): boolean {
    // The opening prompt already carries its own input; later input steers the
    // opening turn instead of waiting for it to end (#505).
    const wakeIds = new Set(state.inputState.openingWake?.inputIds ?? []);
    const allResolved = resolvedWaits(run);
    const resolved = allResolved.filter(wait => !wakeIds.has(waitInputId(wait)) && (!askPending || !WAIT_KINDS.card.is(wait)));
    const owed = new Set(allResolved.map(waitInputId));
    // A resolved wait's input is delivered only by its admitted wake, never as ordinary input.
    // Beside a pending question only messages go with it (hearsay-tools/cezarion#1235).
    const beside = new Set(this.peers.wakeAdmission.pendingConversationWakes(run, beforeHumanReset).map(input => input.id));
    // A refusal queued for a closed session waits for the reopened session's turn boundary: the
    // turn that answers it is the nudge's (hearsay-tools/cezarion#1301), not the opening turn.
    const boundary = state.boundary.atTurnBoundary === state.liveSession.session;
    const queue = (run.agentInputs ?? []).filter(input => input.id !== state.inputState.openingAgentInputId && !wakeIds.has(input.id) && !owed.has(input.id) &&
      (!askPending || beside.has(input.id)) && (boundary || input.purpose !== 'completion-refusal'));
    const admitted = this.peers.line.isAdmitted(runId) && state.boundary.atTurnBoundary === state.liveSession.session;
    if (resolved.length && admitted) {
      const batch = resolvedWaitInputBatch(run, resolved, queue, input => formatAgentInput(input, this.context.store.conversations), { workerStatus: this.peers.waitEngine.workerStatus });
      if (!batch) return false;
      return this.submitAgentInput(runId, state, [{ type: 'text', text: batch.text }], batch.inputIds, beforeHumanReset);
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
    return this.submitAgentInput(runId, state, [{ type: 'text', text }], batch.inputs.map(input => input.id), beforeHumanReset);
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
    this.peers.subagentWaits.endParkHold(runId, state);
    // A wake command can emit activity before its transport ACK. Keep its park
    // until the durable delivery checkpoint; admission already reserves capacity.
    const owing = this.context.store.getRun(runId);
    if (owing && this.peers.wakeAdmission.owesWake(owing, beforeHumanReset) && this.peers.line.isAdmitted(runId)) return;
    // Its waits stay open and a pool member keeps its slot: only a turn end or a terminal path
    // changes either (hearsay-tools/cezarion#1233). Resuming out of waiting clears any Pending Finish.
    this.peers.line.unpark(runId);
    this.context.store.move(runId, 'resume', owing?.pendingFinish !== undefined ? { pendingFinish: undefined } : {});
    if (state.liveSession.currentStepId) {
      this.context.store.updateStep(runId, state.liveSession.currentStepId, { status: 'running' });
    }
  }

  /** A human message into the live session. */
  private deliverMessage(runId: string, content: PastedContent[], messageId?: string, nativeBlocks?: ContentBlock[], saved?: PersistedAttachment[], attempt?: CardMessageAttempt): boolean {
    const state = this.facade.active.get(runId);
    if (!state?.liveSession.session?.open || state.liveSession.cancelled || state.liveSession.pendingPermissions?.size) return false;
    const run = this.context.store.getRun(runId);
    if (hasLiveNativeQuestionCard(run, this.facade.active)) return false;
    if (!this.canProceed(runId, run)) return false;

    if (!this.authorizeHumanMessage(runId)) return false;
    const prepared = this.prepareMessageContent(runId, state, content, nativeBlocks, saved);
    const { deliverable } = prepared;
    const session = state.liveSession.session;
    const atTurnBoundary = state.boundary.atTurnBoundary === session;
    // A human message withdraws an accepted done: its turn end reads the message (hearsay-tools/squawk#2587).
    const sent = this.context.store.getRun(runId)?.doneAccepted ? [...deliverable, { type: 'text' as const, text: `\n\n${DONE_RECONSIDERED_NOTE}` }] : deliverable;
    const bundled = prepared.bundle?.inputs.map(input => input.id) ?? [];
    const delivered = this.sendMessageWithNotices(runId, state, session, bundled, sent, attempt);
    if (delivered) {
      state.inputState.markTurnOpeners(bundled, atTurnBoundary);
      this.applyHumanMessageDelivery(runId, state, prepared, messageId, atTurnBoundary);
      transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'monitoring-reset', session: state.liveSession.session });
    }
    return delivered;
  }

  private authorizeHumanMessage(runId: string): boolean {
    // Operators can answer any pending ask directly (hearsay-tools/squawk#4779, P2 Option 1);
    // Squawk's fallback question is superseded first so it closes cleanly.
    this.peers.workerQuestions.supersedeWorkerFallback(runId);
    return true;
  }

  private prepareMessageContent(runId: string, state: ActiveRun, content: PastedContent[], nativeBlocks?: ContentBlock[], saved?: PersistedAttachment[]) {
    // Persist human attachments before the user-message event so the thread can render them.
    const persisted = saved ?? this.peers.attachments.persistPastedAttachments(runId, content);
    if (nativeBlocks === undefined) this.recordHumanMessage(runId, state, content, persisted);

    // Send paths beside image blocks: backends that drop images still receive usable files.
    const blocks = contentBlocksOf(content);
    const expanded = nativeBlocks ?? blocks;
    const attached: ContentBlock[] = persisted.length
      ? [...expanded, pastedAttachmentsNote(persisted)]
      : expanded.length ? expanded : [{ type: 'text', text: 'The user attached a document, but it could not be saved. Ask them to attach it again before discussing its contents.' }];
    const answeringAskSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
    // An answer opening a turn carries held conversation messages after the answer (never queued question answers).
    const bundle = answeringAskSeq !== undefined && state.boundary.atTurnBoundary === state.liveSession.session
      ? pendingConversationBatch(this.context.store.getRun(runId), state, input => formatAgentInput(input, this.context.store.conversations), undefined, input => isOpenQuestionAnswer(this.context.store, runId, input)) : undefined;
    // Human input answers all human waits. Agent input gets its footer in submitAgentInput.
    const footer = runOpenWaitsFooter(this.context.store.getRun(runId), wait => !waitPolicyForWait(wait).userAnswers);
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
    const beforeHumanReset = this.budgetBeforeReset(runId, atTurnBoundary);
    // The turn that would have finished now answers the user (hearsay-tools/cezarion#1234).
    transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'human-delivered', session: state.liveSession.session });
    // A human message starts a fresh completion cycle (hearsay-tools/cezarion#1301).
    startCompletionCycle(state);
    const commit = () => this.commitAnswer(runId, state, { askSeq: answeringAskSeq, bundle }, messageId);
    if (answeringAskSeq !== undefined) {
      const answer = prepared.blocks.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n').trim() || undefined;
      this.peers.questionSettlement.answered(runId, answeringAskSeq, { closingInputId: messageId, answer }, commit);
    } else {
      commit();
      transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'refresh-question', session: state.liveSession.session, pending: hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)) });
    }
    // A native answer or a full bundle leaves remaining messages to steer behind the answer.
    if (answeringAskSeq !== undefined && !state.boundary.pendingHumanAsk) this.flushAgentInputs(runId, beforeHumanReset);
    this.resumeParkedRun(runId, state, beforeHumanReset);
  }

  private retireStaleAnswers(runId: string): RunRecord | undefined {
    return retireStaleQueuedAnswers(this.context.store, (id, req) => this.peers.workerQuestions.retireUnreadParentQuestion(id, req), runId).run;
  }
}

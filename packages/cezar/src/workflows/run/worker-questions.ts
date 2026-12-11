import { commandText } from '../../home/command.ts';
import { randomUUID } from 'node:crypto';
import type { RunModuleContext } from './types.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunRecord } from '../../runs/store.ts';
import { familyWorkers, isLiveWorker, supervisedRunsOf } from '../../runs/supervised.ts';
import { familyRecordOf, supervisedReceipts, supervisorIdOf } from '../../runs/task-rights.ts';
import type { RequestOutcome } from '@open-mercato/cezar-contract';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { HumanWaitEntry, WaitVia } from '@open-mercato/cezar-contract/waits';
import { formatAskRequestLines, type AskRequest } from '../../core/ask.ts';
import { askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import { enqueueAgentInput, hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { INBOX_LIMIT, uuidFrom } from '../../core/uuid-from.ts';
import { usageLimitHoldOf } from '@open-mercato/cezar-contract/usage-limit-hold';
import {
  contactedSupervisorSince,
  holdNoticeId,
  holdNoticeInput,
  isOwnSupervisorNotice,
  noticeIdInUseProjectionId,
  noticeProjectionId,
  parkedByTurn,
  parkNoticeId,
  parkNoticeIdInUse,
  parkNoticeInput,
  parkNoticeWait,
  parkingTurn,
  recordParkNoticeSkipped,
  type SupervisorNoticeKind,
} from './supervisor-notices.ts';
import { workerQuestionRouting } from '../question-routing.ts';
import { WORKER_FALLBACK_NOTE, WORKER_FALLBACK_REPLY_NOTE } from '../turn-end.ts';
import { historyDeletionPending, rootFinishRequested } from './run-guards.ts';
import { atContinue } from './launch-read-resolver.ts';
import { pendingHumanAskSeq, hasPendingHumanAsk } from './pending-ask-facts.ts';
import {
  boundAskSeqOfInput,
  closeAsk,
  isAskClosed,
  questionAnswerInputId,
  recordQuestionAnswerBinding,
  undeliveredQuestionAnswerId,
  type AskCloseEvent,
} from './pending-question-answer.ts';
export { questionAnswerInputId };
import { settleQuestionCardOnAcceptedAnswer, settleQuestionCardOnAskClose } from './question-card-bridge.ts';
import type { RunMemory } from './run-memory.ts';
import { closeQuestionCard, isAgentQuestionCard, isNativeQuestionCard, openQuestionCards, questionCardAskSeq, questionCardOfAsk } from './question-cards.ts';
import type { NativeQuestionAnswerResult } from '../../core/card-kind-registry.ts';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { WaitEngine } from './wait-engine.ts';

interface WorkerQuestionsHost {
  waitEngine?: WaitEngine | undefined;
  active(id: string): ActiveRun | undefined;
  deliverConversationInput(id: string): void;
  chargeAutomaticWake(id: string): number;
  countAutomaticWakes(id: string): number;
  hasQueuedAgentInputs(id: string): boolean;
  providerOwnsInboxInput(id: string, input: string): boolean;
  reconcileWorkerWaits(id?: string): void;
  openHumanAlias(id: string, state: ActiveRun | undefined, via: WaitVia, card?: AskRequest): HumanWaitEntry | undefined;
  prepareHumanAsk(state: ActiveRun): void;
  markHumanWaitSurfaced(id: string, wait: HumanWaitEntry, card?: AskRequest): void;
  withdrawSquawkHumanWaits(id: string): void;
  withdrawQuestionWaits(id: string, askSeq: number): void;
  routeWorkerQuestion(id: string): void;
  noticeParkedWorker(id: string): void;
  retireUnreadParentQuestion(id: string, request: string): void;
  deleteUnreadInput(id: string, input: string): void;
  updatePendingHumanAsk(id: string, value: boolean): void;
  answerNativeQuestion?(runId: string, requestId: string, answer: string): NativeQuestionAnswerResult;
  afterNativeQuestionAnswered?(runId: string): void;
}
type HumanAnswerBudget = { spent: number };
/** Who answers a supervised task's pending question: its supervisor, or Squawk when a live
 *  supervisor cannot take the notice (hearsay-tools/cezarion#2410, hearsay-tools/squawk#4779). */
export type QuestionAnswerSource = 'parent' | 'cezar';
/** Why a supervised task's question closed unanswered (hearsay-tools/cezarion#2410). */
export type QuestionCloseReason = 'parent-stopped' | 'worker-stopped' | 'undeliverable';
/** The undelivered input that answers a supervised task's pending question, and who sent it. */
export interface QuestionAnswer { askSeq: number; input: AgentInput; source: QuestionAnswerSource }

/** A supervised task's unanswered question: new E5 questions carry `askSeq`; pre-E5 routed
 *  questions also carry their legacy conversation `messageId`. */
export interface UnansweredSupervisedQuestion {
  workerId: string;
  askSeq: number;
  messageId?: string | undefined;
}

/** A worker's second turn end with no wait or done asks its supervisor, as an open question
 *  (hearsay-tools/cezarion#1301). */
export const WORKER_FALLBACK_QUESTION = (workerId: string) => `Worker ${workerId} ended its turn without waiting on anything or finishing. Reply with what it should do next.`;
export const WORKER_FALLBACK_HEADER = 'Worker idle';

/** Prefix of a `source: 'lifecycle'` supervisor question notice (hearsay-tools/squawk#4779). */
export const SUPERVISOR_QUESTION_NOTICE_PREFIX = 'Your supervised task ';

/** Deterministic ID of the supervisor's `source: 'lifecycle'` inbox notice for an ask. */
export function questionNoticeId(taskId: string, askSeq: number): string {
  return uuidFrom(`supervisor-question:${taskId}:${askSeq}`);
}

const QUESTION_NOTICE_PROJECTION_PREFIX = 'supervisor-question-notified:';

/** Indexed projection ID on the asking task once its supervisor notice is recorded. */
export function questionNoticeProjectionId(askSeq: number): string {
  return `${QUESTION_NOTICE_PROJECTION_PREFIX}${askSeq}`;
}

/** Format the supervisor notice carried in an existing `source: 'lifecycle'` AgentInput. */
export function formatSupervisorQuestionNotice(taskId: string, askSeq: number, request: AskRequest): string {
  const lines = [
    `${SUPERVISOR_QUESTION_NOTICE_PREFIX}${taskId} is waiting for your answer (ask ${askSeq}):`,
    ...formatAskRequestLines(request, 'the task'),
    commandText(`Answer it with: cez worker answer ${taskId} --ask ${askSeq} '<answer>'`),
    'If you cannot decide, ask the human with your own question, then answer with their decision.',
  ];
  return lines.join('\n');
}

/** True when `input` is a lifecycle notice for a supervised task's pending ask. */
export function isSupervisorQuestionNotice(input: AgentInput): boolean {
  return input.source === 'lifecycle' && input.purpose === undefined && input.text.startsWith(SUPERVISOR_QUESTION_NOTICE_PREFIX);
}

export class WorkerQuestions {
  constructor(
    private readonly context: RunModuleContext,
    private readonly host: WorkerQuestionsHost,
    private readonly maxAutoContinues: number,
    private readonly memory?: RunMemory,
  ) {}

  private recordActiveNotice(taskId: string, supervisorId: string, noticeId: string): void {
    this.memory?.write(taskId, 'questionNotice', { supervisorId, noticeId });
  }

  /** Each question card has its own notice: the tracked notice goes only with its own ask. */
  private trackedNoticeOf(taskId: string, askSeq: number | undefined, routedMessageId: string | undefined): { supervisorId: string; noticeId: string } | undefined {
    const tracked = this.memory?.read(taskId, 'questionNotice');
    if (!tracked || askSeq === undefined) return tracked;
    return tracked.noticeId === questionNoticeId(taskId, askSeq) || tracked.noticeId === routedMessageId ? tracked : undefined;
  }

  /** The unread notices a retire names: the tracked one, the ask's own, and a pre-E5 routed request. */
  private questionNoticeIds(taskId: string, askSeq: number | undefined, tracked: { supervisorId: string; noticeId: string } | undefined, supervisorId: string | undefined): Set<string> {
    const pendingAsk = this.context.store.transcriptFacts.transcriptFacts(taskId).pendingAsk;
    const seq = askSeq ?? pendingAsk?.seq;
    const noticeIds = new Set<string>();
    if (tracked && (!supervisorId || tracked.supervisorId === supervisorId)) noticeIds.add(tracked.noticeId);
    if (seq !== undefined) noticeIds.add(questionNoticeId(taskId, seq));
    if (pendingAsk?.routedMessageId !== undefined && (askSeq === undefined || pendingAsk.seq === askSeq)) noticeIds.add(pendingAsk.routedMessageId);
    return noticeIds;
  }

  /** Retire an unread supervisor question notice for `taskId` (and optionally a specific `askSeq`). */
  retireQuestionNotice(taskId: string, askSeq?: number, supervisorId?: string): void {
    const pendingAsk = this.context.store.transcriptFacts.transcriptFacts(taskId).pendingAsk;
    const tracked = this.trackedNoticeOf(taskId, askSeq, pendingAsk?.seq === askSeq ? pendingAsk?.routedMessageId : undefined);
    const targetSupervisorId = supervisorId ?? supervisorIdOf(this.context.store.getRun(taskId)) ?? tracked?.supervisorId;
    if (targetSupervisorId) {
      for (const noticeId of this.questionNoticeIds(taskId, askSeq, tracked, targetSupervisorId)) {
        try { this.host.retireUnreadParentQuestion(targetSupervisorId, noticeId); }
        catch (error) { console.warn(`[hsq] supervisor question notice not retired: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    if (tracked || !this.memory?.read(taskId, 'questionNotice')) this.memory?.write(taskId, 'questionNotice', undefined);
  }

  /** Retire any unread supervisor notice left behind when an asking task row is deleted. */
  onRunDeleted(runId: string): void {
    const tracked = this.memory?.read(runId, 'questionNotice');
    if (tracked) {
      try { this.host.retireUnreadParentQuestion(tracked.supervisorId, tracked.noticeId); }
      catch (error) { console.warn(`[hsq] deleted task question notice not retired: ${error instanceof Error ? error.message : String(error)}`); }
      this.memory?.write(runId, 'questionNotice', undefined);
      return;
    }
    // Fallback after a restart before recovery populated `questionNotice`: scan live runs for an
    // unread lifecycle notice naming this deleted task.
    const prefix = `${SUPERVISOR_QUESTION_NOTICE_PREFIX}${runId} is waiting for your answer`;
    for (const candidate of this.context.store.queries.listRuns()) {
      for (const input of candidate.agentInputs ?? []) {
        if (input.source === 'lifecycle' && input.purpose === undefined && !input.consumedAt && input.text.startsWith(prefix)) {
          try { this.host.retireUnreadParentQuestion(candidate.id, input.id); }
          catch (error) { console.warn(`[hsq] deleted task question notice not retired: ${error instanceof Error ? error.message : String(error)}`); }
        }
      }
    }
  }

  /** A supervised task's pending question notifies its direct supervisor (`supervisorIdOf`) through
   *  an existing `source: 'lifecycle'` inbox notice with deterministic `questionNoticeId`
   *  (hearsay-tools/squawk#4779). No conversation ledger write occurs. Saved pre-E5 asks carrying
   *  `routedMessageId` keep their existing routing without re-notifying. */
  routeWorkerQuestion(taskId: string): void {
    const task = this.context.store.getRun(taskId);
    const supervisorId = supervisorIdOf(task);
    if (!task || supervisorId === undefined) return;
    this.routeQuestionCards(task, supervisorId);
    const ask = this.context.store.transcriptFacts.transcriptFacts(taskId).pendingAsk;
    if (!ask || ask.fallback) return;
    // A stopped or destroyed asker's question closes first, retiring any queued answer.
    if (!['queued', 'running', 'waiting'].includes(task.status) || task.stopping || (task.delegation?.role === 'worker' && task.delegation.destroy)) {
      this.closeQuestion(taskId, ask.seq, 'worker-stopped');
      return;
    }
    if (this.undeliveredAnswer(taskId, ask.seq)) { this.recordUndelivered(taskId, ask.seq, undefined); return; }
    // Pre-E5 saved routed ask: preserve its existing routing and unreadable-parent fallback.
    if (ask.routedMessageId !== undefined) { this.answerForUnreadableParent(taskId, supervisorId, ask.seq); return; }
    const noticeId = questionNoticeId(taskId, ask.seq);
    const projectionId = questionNoticeProjectionId(ask.seq);
    if (this.context.store.eventLog.hasProjection(taskId, projectionId)) {
      this.recordActiveNotice(taskId, supervisorId, noticeId);
      this.answerForUnreadableParent(taskId, supervisorId, ask.seq);
      return;
    }
    const request = askRequestOf(ask);
    if (!request) { this.answerUndelivered(taskId, ask.seq, 'the question is not a valid request'); return; }
    this.notifySupervisor(task, supervisorId, ask.seq, request, noticeId, projectionId);
  }

  /** Each open question card of a supervised task notifies its direct supervisor once, with its own
   *  `askSeq` (hearsay-tools/squawk#5226): the parent answers each with `--ask N`. */
  private routeQuestionCards(task: RunRecord, supervisorId: string): void {
    const cards = openQuestionCards(task).filter(card => card.phase === 'open' && isAgentQuestionCard(card));
    if (!cards.length) return;
    if (!['queued', 'running', 'waiting'].includes(task.status) || task.stopping || (task.delegation?.role === 'worker' && task.delegation.destroy)) {
      for (const card of cards) this.closeQuestion(task.id, questionCardAskSeq(card)!, 'worker-stopped');
      return;
    }
    for (const card of cards) {
      const askSeq = questionCardAskSeq(card)!;
      const noticeId = questionNoticeId(task.id, askSeq);
      const projectionId = questionNoticeProjectionId(askSeq);
      if (this.context.store.eventLog.hasProjection(task.id, projectionId)) {
        this.answerForUnreadableParent(task.id, supervisorId, askSeq);
        continue;
      }
      const request = askRequestOf({ questions: card.payload.questions, ...(card.context !== undefined ? { context: card.context } : {}) });
      if (!request) { this.answerUndelivered(task.id, askSeq, 'the question is not a valid request'); continue; }
      this.notifySupervisor(this.context.store.getRun(task.id) ?? task, supervisorId, askSeq, request, noticeId, projectionId);
    }
  }

  private notifySupervisor(
    task: RunRecord,
    supervisorId: string,
    askSeq: number,
    request: AskRequest,
    noticeId: string,
    projectionId: string,
  ): void {
    const supervisor = this.context.store.getRun(supervisorId);
    // Crash recovery: notice already landed in the supervisor's inbox before the projection appended.
    if (supervisor?.agentInputs?.some(entry => entry.id === noticeId)) {
      this.recordActiveNotice(task.id, supervisorId, noticeId);
      this.context.store.eventLog.appendEvent(task.id, { type: 'supervisor-question-notified', projectionId, askSeq, supervisorRunId: supervisorId, noticeId });
      this.host.deliverConversationInput(supervisorId);
      return;
    }
    const routing = workerQuestionRouting(task, supervisor, {
      unreadable: id => this.context.store.isUnreadable(id),
      supervisorEnding: sup => rootFinishRequested(this.context.store, sup.id) || historyDeletionPending(this.context.store, sup.id),
    });
    if ('close' in routing) { this.closeQuestion(task.id, askSeq, routing.close); return; }
    if ('undeliverable' in routing) { this.answerUndelivered(task.id, askSeq, routing.undeliverable); return; }
    // Another process owns the supervisor row: keep the ask un-notified for the owner or retry.
    if (this.context.store.claims.writeRefusal(supervisorId)) return;
    const notice: AgentInput = {
      id: noticeId,
      source: 'lifecycle',
      parentRunId: supervisorId,
      text: formatSupervisorQuestionNotice(task.id, askSeq, request),
      createdAt: new Date().toISOString(),
    };
    try {
      const nextInputs = enqueueAgentInput(supervisor!, notice);
      this.context.store.commitAgentInputs(supervisorId, nextInputs);
    } catch (error) {
      if (error instanceof DelegationPolicyError && error.code === 'capacity_limit') {
        this.answerUndelivered(task.id, askSeq, 'the supervisor inbox is full');
        return;
      }
      if (error instanceof DelegationPolicyError && error.code === 'invalid_input') {
        this.answerUndelivered(task.id, askSeq, 'its notice ID is already in use in the supervisor inbox');
        return;
      }
      console.warn(`[hsq] supervisor question notice not queued: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.recordActiveNotice(task.id, supervisorId, noticeId);
    this.context.store.eventLog.appendEvent(task.id, { type: 'supervisor-question-notified', projectionId, askSeq, supervisorRunId: supervisorId, noticeId });
    this.host.deliverConversationInput(supervisorId);
  }

  /** A question whose supervisor record can no longer be read gets Squawk's answer. Any unread
   *  supervisor reply is retired first so the task takes one answer. A reply held by a live inbox
   *  claim stays, and Squawk does not answer beside it. */
  private answerForUnreadableParent(workerId: string, parentId: string, askSeq: number): void {
    if (!this.context.store.isUnreadable(parentId)) return;
    try { for (const id of this.queuedAnswerIds(workerId)) this.host.retireUnreadParentQuestion(workerId, id); }
    catch (error) { console.warn(`[hsq] parent reply not retired: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (this.queuedAnswerIds(workerId).length) return;
    this.answerUndelivered(workerId, askSeq, 'the parent record cannot be read');
  }

  /** The ID of Squawk's answer to a question that could not reach its supervisor: one per ask, so
   *  a restart that routes again finds it instead of answering twice. */
  undeliveredAnswerId(workerId: string, askSeq: number): string {
    return undeliveredQuestionAnswerId(workerId, askSeq);
  }

  /** Squawk's answer to this ask, when one was queued (hearsay-tools/cezarion#2410). */
  private undeliveredAnswer(workerId: string, askSeq: number): AgentInput | undefined {
    const id = this.undeliveredAnswerId(workerId, askSeq);
    return this.context.store.getRun(workerId)?.agentInputs?.find(input => input.id === id && input.purpose === 'undelivered-question');
  }

  /**
   * A live supervisor cannot take the task's question (hearsay-tools/cezarion#2410): Squawk answers
   * it with the reason through the answer seam so the task decides what to do next. The answer is
   * queued with its automatic-wake charge so asking again cannot loop past the budget. Squawk's own
   * "Worker idle" question, a spent budget or a queue that refuses the answer closes it instead.
   */
  answerUndelivered(workerId: string, askSeq: number, reason: string): void {
    const run = this.context.store.getRun(workerId);
    const card = questionCardOfAsk(run, askSeq);
    if (card) { this.answerUndeliveredCard(workerId, card, reason); return; }
    if (!run || this.undeliveredAnswer(workerId, askSeq)) return;
    const ask = this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk;
    if (ask?.seq !== askSeq) return;
    const spent = this.host.countAutomaticWakes(workerId) + 1;
    if (this.isWorkerFallbackAsk(workerId, askSeq) || spent > this.maxAutoContinues) { this.closeQuestion(workerId, askSeq, 'undeliverable', reason); return; }
    const parentId = supervisorIdOf(run) ?? workerId;
    const notice = `Not delivered to your parent task ${parentId}: ${reason}. Decide without its answer, ${commandText('or message your parent later with cez message request.')}`;
    const questions = askRequestOf(ask)?.questions;
    // One `Header: answer` line per question, as a native answer seam parses a supervisor's answer.
    const text = questions?.length ? questions.map(question => `${question.header}: ${notice}`).join('\n') : notice;
    const input: AgentInput = { id: this.undeliveredAnswerId(workerId, askSeq), parentRunId: workerId, source: 'lifecycle', purpose: 'undelivered-question', text, createdAt: new Date().toISOString() };
    try {
      enqueueAgentInput(run, input);
      recordQuestionAnswerBinding(this.context.store, workerId, input.id, askSeq);
      this.context.store.commitOutcome(workerId, { kind: 'charged', automaticWakes: spent }, { enqueue: [input] });
    } catch (error) {
      console.warn(`[hsq] undelivered question answer not queued: ${error instanceof Error ? error.message : String(error)}`);
      this.closeQuestion(workerId, askSeq, 'undeliverable', reason);
      return;
    }
    this.recordUndelivered(workerId, askSeq, reason);
    this.host.deliverConversationInput(workerId);
  }

  /** Squawk's answer to a question card that cannot reach the parent: it submits the card with the
   *  reason, charged as an automatic wake; past the budget the card closes unanswered. */
  private answerUndeliveredCard(workerId: string, card: SupervisorCard, reason: string): void {
    const askSeq = questionCardAskSeq(card)!;
    if (card.phase !== 'open') return;
    const parentId = supervisorIdOf(this.context.store.getRun(workerId)) ?? workerId;
    const spent = this.host.countAutomaticWakes(workerId) + 1;
    if (spent > this.maxAutoContinues) { this.closeQuestion(workerId, askSeq, 'undeliverable', reason); return; }
    const notice = `Not delivered to your parent task ${parentId}: ${reason}. Decide without its answer, ${commandText('or message your parent later with cez message request.')}`;
    const questions = askRequestOf({ questions: card.payload.questions })?.questions;
    const text = questions?.length ? questions.map(question => `${question.header}: ${notice}`).join('\n') : notice;
    let deliveredLiveNative = false;
    if (isNativeQuestionCard(card) && typeof card.payload.askRequestId === 'string' && this.host.answerNativeQuestion) {
      const delivery = this.host.answerNativeQuestion(workerId, card.payload.askRequestId, text);
      if (delivery.status === 'delivered') deliveredLiveNative = true;
      else if (delivery.status !== 'no_live_session') return;
    }
    try { this.context.store.commitOutcome(workerId, { kind: 'charged', automaticWakes: spent }); }
    catch (error) {
      console.warn(`[hsq] undelivered question answer not charged: ${error instanceof Error ? error.message : String(error)}`);
      if (!deliveredLiveNative) return;
    }
    closeQuestionCard(this.context.store, this.host.waitEngine, workerId, card.id, {
      phase: 'submitted', resolvedBy: 'auto-clear', answer: text, barrier: deliveredLiveNative ? 'detach' : 'outcome',
    });
    this.retireQuestionNotice(workerId, askSeq);
    this.recordUndelivered(workerId, askSeq, reason);
    if (deliveredLiveNative) this.host.afterNativeQuestionAnswered?.(workerId);
  }

  /** The answers queued for the task's pending question that it has not taken: a supervisor
   *  `worker answer` input, a legacy `message reply`, and Squawk's undelivered-question answer. */
  private queuedAnswerIds(workerId: string): string[] {
    const ask = this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk;
    if (!ask) return [];
    return (this.context.store.getRun(workerId)?.agentInputs ?? [])
      .filter(input => !input.consumedAt && boundAskSeqOfInput(this.context.store, workerId, input) === ask.seq)
      .map(input => input.id);
  }

  /** The transcript shows the question as not delivered once, after the answer that settles it is queued. */
  private recordUndelivered(workerId: string, askSeq: number, reason: string | undefined): void {
    if (this.context.store.eventLog.readEvents(workerId).some(event => event.type === 'worker-question-undelivered' && event.askSeq === askSeq)) return;
    this.context.store.eventLog.appendEvent(workerId, { type: 'worker-question-undelivered', askSeq, reason: reason ?? 'the parent could not take it' });
  }

  /** The task's pending question closes unanswered (hearsay-tools/cezarion#2410): queued answers,
   *  unread supervisor notices, the agent's wait shown for it and Squawk's human wait all go. */
  closeQuestion(workerId: string, askSeq: number, reason: QuestionCloseReason, detail?: string): void {
    const card = questionCardOfAsk(this.context.store.getRun(workerId), askSeq);
    if (card) {
      if (card.phase !== 'open') return;
      if (detail) this.context.store.eventLog.appendEvent(workerId, { type: 'note', tone: 'warning', message: `Question not delivered to the parent: ${detail}.` });
      closeQuestionCard(this.context.store, this.host.waitEngine, workerId, card.id, { phase: 'cleared', resolvedBy: reason === 'undeliverable' ? 'auto-clear' : 'stop', barrier: 'detach', askClosed: reason });
      this.retireQuestionNotice(workerId, askSeq);
      return;
    }
    if (this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk?.seq !== askSeq) return;
    // The wait shown for it goes before the close (hearsay-tools/squawk#4797). A failed write
    // leaves the question pending for the next sweep. The close retires every queued answer.
    try {
      this.retireQuestionNotice(workerId, askSeq);
      this.host.withdrawQuestionWaits(workerId, askSeq);
    } catch (error) { console.warn(`[hsq] worker question not closed: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (detail) this.context.store.eventLog.appendEvent(workerId, { type: 'note', tone: 'warning', message: `Question not delivered to the parent: ${detail}.` });
    this.closeAsk(workerId, { type: 'human-ask-closed', askSeq, reason });
    this.host.withdrawSquawkHumanWaits(workerId);
    this.host.updatePendingHumanAsk(workerId, hasPendingHumanAsk(workerId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)));
  }

  /**
   * A supervised task parked before finishing while its supervisor waits on it tells the supervisor
   * why through an existing `source: 'lifecycle'` inbox notice (hearsay-tools/cezarion#1327,
   * hearsay-tools/squawk#4780). No conversation ledger write occurs.
   */
  noticeParkedWorker(workerId: string): void {
    const task = this.context.store.getRun(workerId);
    const supervisorId = supervisorIdOf(task);
    if (!task || supervisorId === undefined || (task.delegation?.role === 'worker' && task.delegation.destroy)) return;
    const hold = usageLimitHoldOf(task);
    if (hold) { this.noticeHeldWorker(task, supervisorId, hold); return; }
    if (!this.parkedBeforeFinishing(task)) return;
    const target = this.parkNoticeTarget(task, supervisorId, 'park');
    if (!target) return;
    const { supervisor, wait, noticeId, projectionId } = target;
    if (this.recoverOrConflictNotice(task.id, supervisorId, supervisor, wait.id, 'park', noticeId, projectionId)) return;
    const events = this.context.store.eventLog.readEvents(workerId);
    const turn = parkingTurn(events);
    if (contactedSupervisorSince(events, supervisorId, turn.startedAt) || this.parkNoticeAtCapacity(workerId, wait.id, supervisor)) return;
    const notice = parkNoticeInput({
      workerRunId: workerId, supervisorRunId: supervisorId, waitId: wait.id, waits: task.waits ?? [],
      ...(turn.text === undefined ? {} : { lastText: turn.text }),
      now: new Date().toISOString(), redact: text => this.context.store.redaction.redactText(text),
    });
    this.enqueueSupervisorNotice(task.id, supervisorId, supervisor, wait.id, 'park', projectionId, notice);
  }

  /** A supervised task that entered a usage-limit or provider-error hold tells its waiting
   *  supervisor so the supervisor can wait for auto-resume or resume it with another model/effort. */
  private noticeHeldWorker(task: RunRecord, supervisorId: string, hold: NonNullable<ReturnType<typeof usageLimitHoldOf>>): void {
    if (task.stopping || this.context.store.transcriptFacts.transcriptFacts(task.id).pendingAsk || openQuestionCards(task).length ||
      this.host.active(task.id)?.boundary.pendingHumanAsk) return;
    const target = this.parkNoticeTarget(task, supervisorId, 'hold');
    if (!target) return;
    const { supervisor, wait, noticeId, projectionId } = target;
    if (this.recoverOrConflictNotice(task.id, supervisorId, supervisor, wait.id, 'hold', noticeId, projectionId)) return;
    if (this.parkNoticeAtCapacity(task.id, wait.id, supervisor)) return;
    const notice = holdNoticeInput({
      workerRunId: task.id, supervisorRunId: supervisorId, waitId: wait.id,
      reason: hold.reason, resumeAt: hold.resumeAt,
      ...(hold.error === undefined ? {} : { error: hold.error }),
      ...atContinue.workerHoldSettings(task),
      now: new Date().toISOString(), redact: text => this.context.store.redaction.redactText(text),
    });
    this.enqueueSupervisorNotice(task.id, supervisorId, supervisor, wait.id, 'hold', projectionId, notice);
  }

  /** Crash recovery and ID-collision check before enqueueing a park/hold notice. Returns true when
   *  `supervisor.agentInputs` already holds `noticeId` (either our own notice needing its lost
   *  projection repaired, or another task's colliding message). */
  private recoverOrConflictNotice(
    taskId: string,
    supervisorId: string,
    supervisor: RunRecord,
    waitId: string,
    kind: SupervisorNoticeKind,
    noticeId: string,
    projectionId: string,
  ): boolean {
    const existing = supervisor.agentInputs?.find(entry => entry.id === noticeId);
    if (!existing) return false;
    if (isOwnSupervisorNotice(existing, taskId, supervisorId)) {
      if (!this.context.store.eventLog.hasProjection(taskId, projectionId)) {
        this.context.store.eventLog.appendEvent(taskId, {
          type: 'supervisor-notice', kind, projectionId, waitId, supervisorRunId: supervisorId, noticeId,
        });
      }
      this.host.deliverConversationInput(supervisorId);
      return true;
    }
    parkNoticeIdInUse(this.context.store, taskId, waitId, kind);
    return true;
  }

  private enqueueSupervisorNotice(
    taskId: string,
    supervisorId: string,
    supervisor: RunRecord,
    waitId: string,
    kind: SupervisorNoticeKind,
    projectionId: string,
    notice: AgentInput,
  ): void {
    try {
      const nextInputs = enqueueAgentInput(supervisor, notice);
      this.context.store.commitAgentInputs(supervisorId, nextInputs);
    } catch (error) {
      if (error instanceof DelegationPolicyError && error.code === 'capacity_limit') {
        recordParkNoticeSkipped(this.context.store, taskId, waitId);
        return;
      }
      if (error instanceof DelegationPolicyError && error.code === 'invalid_input') {
        parkNoticeIdInUse(this.context.store, taskId, waitId, kind);
        return;
      }
      console.warn(`[hsq] supervisor ${kind} notice not queued: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!this.context.store.eventLog.hasProjection(taskId, projectionId)) {
      this.context.store.eventLog.appendEvent(taskId, {
        type: 'supervisor-notice', kind, projectionId, waitId, supervisorRunId: supervisorId, noticeId: notice.id,
      });
    }
    this.host.deliverConversationInput(supervisorId);
  }

  /** Where a parked or held task's notice goes: its direct supervisor (`supervisorIdOf`), when that
   *  supervisor waits on it and can read inbox notices, and neither row is owned by another process. */
  private parkNoticeTarget(task: RunRecord, supervisorId: string, kind: SupervisorNoticeKind) {
    if (historyDeletionPending(this.context.store, task.id) || rootFinishRequested(this.context.store, task.id)) return undefined;
    if (this.context.store.claims.writeRefusal(task.id) || this.context.store.claims.writeRefusal(supervisorId)) return undefined;
    const supervisor = this.context.store.getRun(supervisorId);
    if (!supervisor || !this.supervisorTakesMessages(supervisor)) return undefined;
    if (task.delegation?.role === 'worker') {
      const root = familyRecordOf(task, id => this.context.store.getRun(id));
      if (!root || !supervisedReceipts(root, supervisorId).some(receipt => receipt.workerId === task.id && !receipt.deletion)) return undefined;
    }
    const wait = parkNoticeWait(task.id, supervisor.waits ?? [], this.context.store, candidate =>
      this.context.store.eventLog.hasProjection(task.id, noticeProjectionId(kind, candidate.id)) ||
      this.context.store.eventLog.hasProjection(task.id, noticeIdInUseProjectionId(kind, candidate.id)));
    if (!wait) return undefined;
    const noticeId = kind === 'hold' ? holdNoticeId(task.id, wait.id) : parkNoticeId(task.id, wait.id);
    const projectionId = noticeProjectionId(kind, wait.id);
    return { supervisor, wait, noticeId, projectionId };
  }

  /** The supervisor can still read inbox notices from a task it supervises. */
  private supervisorTakesMessages(supervisor: RunRecord): boolean {
    return supervisor.delegation?.role !== 'invalid' &&
      ['queued', 'running', 'waiting'].includes(supervisor.status) &&
      !supervisor.stopping &&
      !(supervisor.delegation?.role === 'worker' && supervisor.delegation.destroy) &&
      !rootFinishRequested(this.context.store, supervisor.id) &&
      !historyDeletionPending(this.context.store, supervisor.id);
  }

  /** A worker parked before finishing: waiting because its own turn parked it, not stopping, with no
   *  pending question and no queued input. */
  parkedBeforeFinishing(worker: RunRecord): boolean {
    return worker.status === 'waiting' && parkedByTurn(worker) && !worker.stopping &&
      !this.context.store.transcriptFacts.transcriptFacts(worker.id).pendingAsk && !this.host.active(worker.id)?.boundary.pendingHumanAsk &&
      !openQuestionCards(worker).length && !this.host.hasQueuedAgentInputs(worker.id);
  }

  /** Whether the supervisor's inbox has reached `INBOX_LIMIT` undelivered entries. Core checks
   *  unread inbox count directly without reading the conversation ledger (spec Decisions §5.2);
   *  guaranteed peer replies still bypass `inboxFull` in `assertConversationCapacity`. */
  parkNoticeAtCapacity(workerId: string, waitId: string, supervisor: RunRecord): boolean {
    const undelivered = (supervisor.agentInputs ?? []).filter(entry => !entry.deliveredAt).length;
    if (undelivered < INBOX_LIMIT) return false;
    recordParkNoticeSkipped(this.context.store, workerId, waitId);
    return true;
  }

  /** Recovery's pass over family members: a question or park notice that a crash caught before or
   *  after its commit still reaches the supervisor. */
  recoverWorkerMessages(families: readonly RunRecord[], familyRootId: string | undefined): void {
    for (const run of families) {
      if (supervisorIdOf(run) === undefined) continue;
      this.retireClosedAskNotices(run.id);
      this.host.routeWorkerQuestion(run.id);
    }
    this.host.reconcileWorkerWaits(familyRootId);
    for (const run of families) this.host.noticeParkedWorker(run.id);
  }

  /** `noticeParkedWorker` for every worker of the family `runId` belongs to. */
  noticeParkedWorkers(runId: string): void {
    for (const child of familyWorkers(this.context.store.queries, this.context.store.getRun(runId))) this.host.noticeParkedWorker(child.id);
  }

  /** The one reader of what answers a supervised task's pending question: direct supervisor
   *  answers (`questionAnswerInputId`), pre-E5 queued `message reply` entries matched on contract
   *  fields only, and Squawk's undelivered-question answers. */
  pendingAnswer(runId: string): QuestionAnswer | undefined {
    const run = this.context.store.getRun(runId);
    if (supervisorIdOf(run) === undefined) return undefined;
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    if (!ask || ask.fallback) return undefined;
    const directId = questionAnswerInputId(runId, ask.seq);
    const direct = run?.agentInputs?.find(entry => !entry.deliveredAt && entry.id === directId && entry.source === 'agent' && !entry.conversation);
    if (direct) return { askSeq: ask.seq, input: direct, source: 'parent' };
    if (ask.routedMessageId !== undefined) {
      const legacy = run?.agentInputs?.find(entry => !entry.deliveredAt && entry.conversation?.kind === 'reply' && entry.conversation.requestId === ask.routedMessageId);
      if (legacy) return { askSeq: ask.seq, input: legacy, source: 'parent' };
    }
    const input = this.undeliveredAnswer(runId, ask.seq);
    return input && !input.deliveredAt ? { askSeq: ask.seq, input, source: 'cezar' } : undefined;
  }

  /** Who sent `input` as the answer to the supervised task's pending question; undefined otherwise. */
  answerSource(runId: string, input: AgentInput): QuestionAnswerSource | undefined {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    if (!ask || ask.fallback) return undefined;
    if (input.id === questionAnswerInputId(runId, ask.seq) && input.source === 'agent' && !input.conversation) return 'parent';
    if (ask.routedMessageId !== undefined && input.conversation?.kind === 'reply' && input.conversation.requestId === ask.routedMessageId) return 'parent';
    return input.purpose === 'undelivered-question' && input.id === this.undeliveredAnswerId(runId, ask.seq) ? 'cezar' : undefined;
  }

  /** Close unanswered questions whose asking task stopped/was destroyed or whose pre-E5 routed
   *  conversation request settled without a reply (hearsay-tools/cezarion#2410, hearsay-tools/squawk#4779). */
  retireSettledQuestions(supervisorId: string): void {
    const supervisor = this.context.store.getRun(supervisorId);
    for (const child of supervisedRunsOf(this.context.store, supervisorId)) {
      const ended = !['queued', 'running', 'waiting'].includes(child.status) || !!child.stopping ||
        (child.delegation?.role === 'worker' && !!child.delegation.destroy);
      if (ended) this.closeOpenQuestions(child, 'worker-stopped');
    }
    const conversation = supervisor?.delegation?.role === 'root' ? supervisor.delegation.conversation : undefined;
    if (!conversation) return;
    const parentSettled = !['queued', 'running', 'waiting'].includes(supervisor!.status) || !!supervisor!.stopping;
    for (const message of conversation.messages) {
      const outcome = message.question && conversation.outcomes.find(entry => entry.requestId === message.id);
      const reason = outcome ? this.settledQuestionClose(message.senderRunId, outcome.status, parentSettled) : undefined;
      if (!reason) continue;
      const ask = this.context.store.transcriptFacts.transcriptFacts(message.senderRunId).pendingAsk;
      if (ask && !ask.fallback && ask.routedMessageId === message.id) this.closeQuestion(message.senderRunId, ask.seq, reason);
    }
  }

  /** Every open question of `run` closes unanswered: its question cards and a native or saved ask. */
  private closeOpenQuestions(run: RunRecord, reason: QuestionCloseReason): void {
    const ask = this.context.store.transcriptFacts.transcriptFacts(run.id).pendingAsk;
    if (ask) this.closeQuestion(run.id, ask.seq, reason);
    for (const card of openQuestionCards(run).filter(isAgentQuestionCard)) this.closeQuestion(run.id, questionCardAskSeq(card)!, reason);
  }

  /** Why a pre-E5 routed question with this outcome closes, or undefined while it still stands. */
  private settledQuestionClose(workerId: string, status: RequestOutcome['status'], parentSettled: boolean): QuestionCloseReason | undefined {
    const worker = this.context.store.getRun(workerId);
    const live = !!worker && ['queued', 'running', 'waiting'].includes(worker.status) && !worker.stopping;
    if (live && !parentSettled && (status === 'replied' || status === 'completed-without-reply')) return undefined;
    const workerEnded = !live || status === 'sender-closed' || status === 'destroyed';
    return workerEnded && !parentSettled ? 'worker-stopped' : 'parent-stopped';
  }

  /** Unanswered questions on every live task `supervisorId` supervises. */
  unansweredQuestions(supervisorId: string): UnansweredSupervisedQuestion[] {
    const root = this.context.store.getRun(supervisorId);
    return supervisedRunsOf(this.context.store, supervisorId).flatMap(run => {
      if (!isLiveWorker(run)) return [];
      const cards = openQuestionCards(run).filter(isAgentQuestionCard).map(card => ({ workerId: run.id, askSeq: questionCardAskSeq(card)! }));
      const ask = this.context.store.transcriptFacts.transcriptFacts(run.id).pendingAsk;
      if (!ask || ask.fallback) return cards;
      if (ask.routedMessageId !== undefined) {
        const answered = root?.delegation?.role === 'root' && !!this.context.store.conversations.findOutcome(root.id, ask.routedMessageId);
        return answered ? cards : [...cards, { workerId: run.id, askSeq: ask.seq, messageId: ask.routedMessageId }];
      }
      return [...cards, { workerId: run.id, askSeq: ask.seq }];
    });
  }

  /** The supervisor settled or is stopping: every open question of its supervised tasks closes
   *  as `parent-stopped` and any unread notices/answers are retired. Pre-E5 conversation outcomes
   *  are closed by the delegation lifecycle listener on `human-ask-closed`. */
  closeRoutedQuestions(supervisorId: string): void {
    for (const run of supervisedRunsOf(this.context.store, supervisorId)) {
      this.closeOpenQuestions(run, 'parent-stopped');
    }
  }

  /** A worker that ended a second turn with no wait or done after its no-wait nudge asks its
   *  supervisor through `ask.requested` + `routeWorkerQuestion` (hearsay-tools/cezarion#1301). */
  askParentForWorker(runId: string, state: ActiveRun, stepId: string | undefined): void {
    const questions = [{ header: WORKER_FALLBACK_HEADER, question: WORKER_FALLBACK_QUESTION(runId) }];
    this.context.store.eventLog.appendEvent(runId, { type: 'note', ...(stepId ? { stepId } : {}), message: WORKER_FALLBACK_NOTE });
    const wait = this.host.openHumanAlias(runId, state, 'no-wait', { questions });
    if (wait && wait.askSeq === undefined && pendingHumanAskSeq(this.context.store.transcriptFacts, runId) === undefined) {
      this.context.store.eventLog.appendEvent(runId, { type: 'ask.requested', requestId: randomUUID(), questions, ...(stepId ? { stepId } : {}) });
      this.host.prepareHumanAsk(state);
      this.host.markHumanWaitSurfaced(runId, wait, { questions });
      this.host.routeWorkerQuestion(runId);
    }
  }

  /** The task's pending question is the one `askParentForWorker` raised. */
  isWorkerFallbackAsk(runId: string, askSeq: number): boolean {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    const questions = ask?.seq === askSeq ? askRequestOf({ questions: ask.questions })?.questions : undefined;
    return questions?.length === 1 && questions[0]!.header === WORKER_FALLBACK_HEADER && questions[0]!.question === WORKER_FALLBACK_QUESTION(runId);
  }

  /** The supervised task's pending question is Squawk's fallback question. */
  pendingWorkerFallback(runId: string): boolean {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    return supervisorIdOf(this.context.store.getRun(runId)) !== undefined && !!ask && this.isWorkerFallbackAsk(runId, ask.seq);
  }

  /** The supervisor's reply to a worker's fallback question resumed it: one automatic wake. */
  chargeWorkerFallbackReply(runId: string, beforeHumanReset?: HumanAnswerBudget): void {
    const spent = beforeHumanReset === undefined ? this.host.chargeAutomaticWake(runId) : beforeHumanReset.spent + 1;
    if (beforeHumanReset) beforeHumanReset.spent = spent;
    this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `${WORKER_FALLBACK_REPLY_NOTE} (${spent}/${this.maxAutoContinues})` });
  }

  /**
   * Supersede Squawk's idle fallback question when supervisor steering, human Continue, or a clean
   * close arrives (hearsay-tools/cezarion#1301): retire the unread supervisor notice first, then
   * close the ask as `superseded` and withdraw Squawk's human waits. Pre-E5 conversation outcomes
   * close via the delegation lifecycle listener on `human-ask-closed`.
   */
  supersedeWorkerFallback(runId: string): boolean {
    const run = this.context.store.getRun(runId);
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    const supervisorId = supervisorIdOf(run);
    if (supervisorId === undefined || !ask || !this.isWorkerFallbackAsk(runId, ask.seq)) return false;
    try {
      this.host.retireUnreadParentQuestion(supervisorId, questionNoticeId(runId, ask.seq));
      if (ask.routedMessageId !== undefined) {
        this.host.retireUnreadParentQuestion(supervisorId, ask.routedMessageId);
      }
      this.memory?.write(runId, 'questionNotice', undefined);
    } catch (error) {
      console.warn(`[hsq] fallback question not superseded: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    this.closeAsk(runId, { type: 'human-ask-closed', askSeq: ask.seq, reason: 'superseded' });
    this.host.withdrawSquawkHumanWaits(runId);
    this.host.updatePendingHumanAsk(runId, hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)));
    return true;
  }

  /** Close the task's ask, record which input closed it, and retire every other queued answer
   *  to it (`closeAsk`, hearsay-tools/squawk#4779). Also settles any linked `question` card. */
  closeAsk(taskId: string, close: AskCloseEvent): void {
    const answerText = this.resolveClosedAskAnswerText(taskId, close);
    closeAsk(this.context.store, (id, input) => this.retireUnreadParentQuestion(id, input), taskId, close);
    settleQuestionCardOnAskClose(this.context.store, this.host.waitEngine, taskId, close, answerText);
    this.retireClosedAskNotices(taskId, close.askSeq);
  }

  /** Settle the `question` card of the ask an accepted Continue answers. The ask itself closes
   *  at the end of the opening turn (`closeAsk`). */
  settleAnsweredQuestionCard(taskId: string, close: Extract<AskCloseEvent, { type: 'human-input-delivered' }>): void {
    settleQuestionCardOnAcceptedAnswer(this.context.store, this.host.waitEngine, taskId, close, this.resolveClosedAskAnswerText(taskId, close));
  }

  private resolveClosedAskAnswerText(taskId: string, close: AskCloseEvent): string | undefined {
    if (close.type !== 'human-input-delivered') return undefined;
    if (close.answer?.trim()) return close.answer;
    if (close.source === 'parent' && close.closingInputId !== undefined) {
      return this.context.store.getRun(taskId)?.agentInputs?.find((input) => input.id === close.closingInputId)?.text;
    }
    return undefined;
  }

  /** Retire the supervisor's unread notice of each ask the transcript records as closed, or of
   *  `askSeq` only. Keyed on the durable close record, so recovery retires a notice that a crash
   *  left after the close (hearsay-tools/squawk#4779). */
  retireClosedAskNotices(taskId: string, askSeq?: number): void {
    const supervisorId = supervisorIdOf(this.context.store.getRun(taskId));
    if (supervisorId === undefined) return;
    const { projectionIds } = this.context.store.transcriptFacts.transcriptFacts(taskId);
    for (const id of projectionIds) {
      if (!id.startsWith(QUESTION_NOTICE_PROJECTION_PREFIX)) continue;
      const seq = Number(id.slice(QUESTION_NOTICE_PROJECTION_PREFIX.length));
      const card = questionCardOfAsk(this.context.store.getRun(taskId), seq);
      const closed = card ? card.phase !== 'open' && card.phase !== 'submitting' : isAskClosed(projectionIds, seq);
      if ((askSeq !== undefined && seq !== askSeq) || !closed) continue;
      try { this.retireUnreadParentQuestion(supervisorId, questionNoticeId(taskId, seq)); }
      catch (error) { console.warn(`[hsq] closed question notice not retired: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /** An input its run no longer owes: the supervisor's unread copy of a question notice, or a
   *  task's queued answer to a question that closed. */
  retireUnreadParentQuestion(parentId: string, requestId: string): void {
    const input = this.context.store.getRun(parentId)?.agentInputs?.find(entry => entry.id === requestId);
    if (!input || input.consumedAt || hasLiveInboxClaim(input) || this.host.providerOwnsInboxInput(parentId, requestId)) return;
    this.host.deleteUnreadInput(parentId, requestId);
    if (input.deliveredAt) this.context.store.commitAgentInputsUnconfirmed(parentId, [requestId]);
    else this.context.store.commitAgentInputs(parentId, (this.context.store.getRun(parentId)?.agentInputs ?? []).filter(entry => entry.id !== requestId));
  }
}

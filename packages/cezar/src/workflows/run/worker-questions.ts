import { commandText } from '../../home/command.ts';
import { randomUUID } from 'node:crypto';
import type { RunModuleContext } from './types.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunRecord } from '../../runs/store.ts';
import { familyWorkers } from '../../runs/supervised.ts';
import { familyRecordIdOf, supervisedReceipts, supervisorIdOf } from '../../runs/task-rights.ts';
import type { ConversationState, RequestOutcome } from '@open-mercato/cezar-contract';
import type { ConversationMessage } from '@open-mercato/cezar-contract/conversations';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { HumanWaitEntry, WaitVia } from '@open-mercato/cezar-contract/waits';
import type { AskRequest } from '../../core/ask.ts';
import { askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import { enqueueAgentInput, hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import { commitNewMessage, inboxSlotsUsed, projectConversationEvents } from '../../delegation/conversations.ts';
import { INBOX_LIMIT, uuidFrom } from '../../core/uuid-from.ts';
import { activeLedgerHasRoom, answersQuestion, questionMessage } from '../../delegation/questions.ts';
import { usageLimitHoldOf } from '@open-mercato/cezar-contract/usage-limit-hold';
import { holdNoticeId, holdNoticeMessage, messagedParentSince, parkedByTurn, parkNoticeId, parkNoticeIdInUse, parkNoticeMessage, parkNoticeWait, parkingTurn } from '../../delegation/park-notice.ts';
import { workerQuestionRouting } from '../question-routing.ts';
import { WORKER_FALLBACK_NOTE, WORKER_FALLBACK_REPLY_NOTE } from '../turn-end.ts';
import { historyDeletionPending, rootFinishRequested } from './run-guards.ts';
import { atContinue } from './launch-read-resolver.ts';
import { pendingHumanAskSeq, hasPendingHumanAsk } from './pending-ask-facts.ts';
import type { RunMemory } from './run-memory.ts';

interface WorkerQuestionsHost {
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
}
type HumanAnswerBudget = { spent: number };
/** Who answers a worker's pending question: its parent, or Squawk when a live parent cannot take it
 *  (hearsay-tools/cezarion#2410). Never a human. */
export type QuestionAnswerSource = 'parent' | 'cezar';
/** Why a worker's question closed unanswered (hearsay-tools/cezarion#2410). */
export type QuestionCloseReason = 'parent-stopped' | 'worker-stopped' | 'undeliverable';
/** The undelivered input that answers a worker's pending question, and who sent it. */
export interface QuestionAnswer { askSeq: number; input: AgentInput; source: QuestionAnswerSource }

/** A worker's second turn end with no wait or done asks its parent, as a routed open question
 *  (hearsay-tools/cezarion#1301). */
export const WORKER_FALLBACK_QUESTION = (workerId: string) => `Worker ${workerId} ended its turn without waiting on anything or finishing. Reply with what it should do next.`;
export const WORKER_FALLBACK_HEADER = 'Worker idle';

/** Prefix of a schema-16 `source: 'lifecycle'` supervisor question notice (hearsay-tools/squawk#4779). */
export const SUPERVISOR_QUESTION_NOTICE_PREFIX = 'Your supervised task ';

/** Deterministic ID of the supervisor's `source: 'lifecycle'` inbox notice for an ask. */
export function questionNoticeId(taskId: string, askSeq: number): string {
  return uuidFrom(`supervisor-question:${taskId}:${askSeq}`);
}

/** Indexed projection ID on the asking task once its supervisor notice is recorded. */
export function questionNoticeProjectionId(askSeq: number): string {
  return `supervisor-question-notified:${askSeq}`;
}

/** Deterministic ID of the supervisor's answer input queued on the asking task. */
export function questionAnswerInputId(taskId: string, askSeq: number): string {
  return uuidFrom(`supervisor-answer:${taskId}:${askSeq}`);
}

/** Format the supervisor notice carried in an existing schema-16 `source: 'lifecycle'` AgentInput. */
export function formatSupervisorQuestionNotice(taskId: string, askSeq: number, request: AskRequest): string {
  const lines = [`${SUPERVISOR_QUESTION_NOTICE_PREFIX}${taskId} is waiting for your answer (ask ${askSeq}):`];
  if (request.context !== undefined) lines.push('Context:', request.context, '');
  request.questions.forEach((question, index) => {
    const hint = !question.options ? ' (open question: answer in your own words)' : question.multiSelect ? ' (choose one or more)' : '';
    lines.push(`${index + 1}. [${question.header}] ${question.question}${hint}`);
    for (const option of question.options ?? []) lines.push(`   - ${option.label}${option.description ? `: ${option.description}` : ''}`);
  });
  const format = request.questions.map(question => `${question.header}: ${question.options ? '<option>' : '<your answer>'}`).join('\n');
  lines.push(`Answer with one line per question, exactly as the task reads a human answer:\n${format}`);
  lines.push(commandText(`Answer it with: cez worker answer ${taskId} --ask ${askSeq} '<answer>'`));
  lines.push('If you cannot decide, ask the human with your own question, then answer with their decision.');
  return lines.join('\n');
}

/** True when `input` is a schema-16 lifecycle notice for a supervised task's pending ask. */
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

  protected recordActiveNotice(taskId: string, supervisorId: string, noticeId: string): void {
    this.memory?.write(taskId, 'questionNotice', { supervisorId, noticeId });
  }

  /** Retire an unread supervisor question notice for `taskId` (and optionally a specific `askSeq`). */
  retireQuestionNotice(taskId: string, askSeq?: number, supervisorId?: string): void {
    const tracked = this.memory?.read(taskId, 'questionNotice');
    const run = this.context.store.getRun(taskId);
    const targetSupervisorId = supervisorId ?? supervisorIdOf(run) ?? tracked?.supervisorId;
    const seq = askSeq ?? this.context.store.transcriptFacts.transcriptFacts(taskId).pendingAsk?.seq;
    const noticeIds = new Set<string>();
    if (tracked && (!targetSupervisorId || tracked.supervisorId === targetSupervisorId)) noticeIds.add(tracked.noticeId);
    if (seq !== undefined) noticeIds.add(questionNoticeId(taskId, seq));
    if (targetSupervisorId) {
      for (const noticeId of noticeIds) {
        try { this.host.retireUnreadParentQuestion(targetSupervisorId, noticeId); }
        catch (error) { console.warn(`[hsq] supervisor question notice not retired: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    this.memory?.write(taskId, 'questionNotice', undefined);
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

  /** A worker's pending question goes to its owning parent as a conversation request (#505). The
   * worker still parks on its ask; only the parent's reply answers it. A question with no live
   * parent, or a worker that stopped, closes; one a live parent cannot take gets Squawk's answer
   * with the reason (hearsay-tools/cezarion#2410). Routing is idempotent: the message ID derives
   * from the ask seq. */
  routeWorkerQuestion(workerId: string): void {
    const worker = this.context.store.getRun(workerId);
    if (worker?.delegation?.role !== 'worker') return;
    const ask = this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk;
    if (!ask || ask.fallback) return;
    // A stopped worker's question closes first, whatever answer is queued for it: no conversation
    // outcome closes a question that never reached the parent, and the close retires that answer.
    if (!['queued', 'running', 'waiting'].includes(worker.status) || worker.stopping) { this.closeQuestion(workerId, ask.seq, 'worker-stopped'); return; }
    if (this.undeliveredAnswer(workerId, ask.seq)) { this.recordUndelivered(workerId, ask.seq, undefined); return; }
    // A routed question whose parent can no longer be read cannot be answered there: Squawk answers it.
    if (ask.routedMessageId !== undefined) { this.answerForUnreadableParent(workerId, worker.delegation.parentRunId, ask.seq); return; }
    const request = askRequestOf(ask);
    if (!request) { this.answerUndelivered(workerId, ask.seq, 'the question is not a valid request'); return; }
    const parentId = worker.delegation.parentRunId;
    // Settled history leaves the row first: only active load refuses the question (hearsay-tools/squawk#4192).
    this.context.store.compactConversation(parentId);
    const root = this.context.store.getRun(parentId);
    const now = new Date().toISOString();
    const message = questionMessage({ workerRunId: workerId, parentRunId: parentId, askSeq: ask.seq, request, now });
    // Already committed (a crash before the routing event): the question did reach the parent,
    // whatever its capacity or state is now. Record the routing; the close sweeps follow.
    const committed = root?.delegation?.role === 'root' && !!this.context.store.conversations.findMessage(parentId, message.id);
    if (committed) {
      this.context.store.eventLog.appendEvent(workerId, { type: 'worker-question-routed', askSeq: ask.seq, messageId: message.id, parentRunId: parentId });
      return;
    }
    const routing = workerQuestionRouting(worker, root, { unreadable: id => this.context.store.isUnreadable(id),
      parentEnding: parent => rootFinishRequested(this.context.store, parent.id) || historyDeletionPending(this.context.store, parent.id) });
    if ('close' in routing) { this.closeQuestion(workerId, ask.seq, routing.close); return; }
    if ('undeliverable' in routing) { this.answerUndelivered(workerId, ask.seq, routing.undeliverable); return; }
    const { state } = routing;
    const input = { id: message.id, source: 'agent' as const, parentRunId: parentId, text: message.text, createdAt: now,
      // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
      conversation: { senderRunId: workerId, recipientRunId: parentId, kind: 'request' as const } };
    if (!commitNewMessage(this.context.store, parentId, { ...state, messages: [...state.messages, message] }, { recipientRunId: parentId, input },
      () => this.answerUndelivered(workerId, ask.seq, 'its message ID is already in use in the parent conversation'))) return;
    projectConversationEvents(this.context.store, this.context.store.getRun(parentId)!);
    this.context.store.eventLog.appendEvent(workerId, { type: 'worker-question-routed', askSeq: ask.seq, messageId: message.id, parentRunId: parentId });
    this.host.deliverConversationInput(parentId);
  }

  /** A routed question whose parent record can no longer be read gets Squawk's answer. A reply the
   *  parent sent before goes first, so the worker takes one answer. A reply a live inbox claim still
   *  holds stays, and Squawk does not answer beside it: the next pass after it is taken does. A failed
   *  write leaves this for the next pass too. */
  private answerForUnreadableParent(workerId: string, parentId: string, askSeq: number): void {
    if (!this.context.store.isUnreadable(parentId)) return;
    try { for (const id of this.queuedAnswerIds(workerId)) this.host.retireUnreadParentQuestion(workerId, id); }
    catch (error) { console.warn(`[hsq] parent reply not retired: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (this.queuedAnswerIds(workerId).length) return;
    this.answerUndelivered(workerId, askSeq, 'the parent record cannot be read');
  }

  /** The ID of Squawk's answer to a worker question that could not reach its parent: one per ask, so
   *  a restart that routes again finds it instead of answering twice. */
  undeliveredAnswerId(workerId: string, askSeq: number): string {
    return uuidFrom(`undelivered-question:${workerId}:${askSeq}`);
  }

  /** Squawk's answer to this ask, when one was queued (hearsay-tools/cezarion#2410). */
  private undeliveredAnswer(workerId: string, askSeq: number): AgentInput | undefined {
    const id = this.undeliveredAnswerId(workerId, askSeq);
    return this.context.store.getRun(workerId)?.agentInputs?.find(input => input.id === id && input.purpose === 'undelivered-question');
  }

  /**
   * A live parent cannot take the worker's question (hearsay-tools/cezarion#2410): Squawk answers it
   * with the reason through the answer seam a parent's reply uses, so the worker decides what to do
   * next and no human card holds it. The answer is queued with its automatic-wake charge, so a
   * worker that asks again cannot loop past the budget. Squawk's own "Worker idle" question, a spent
   * budget or a queue that refuses the answer closes the question instead, and the worker parks.
   */
  answerUndelivered(workerId: string, askSeq: number, reason: string): void {
    const run = this.context.store.getRun(workerId);
    if (!run || this.undeliveredAnswer(workerId, askSeq)) return;
    const ask = this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk;
    if (ask?.seq !== askSeq) return;
    const spent = this.host.countAutomaticWakes(workerId) + 1;
    if (this.isWorkerFallbackAsk(workerId, askSeq) || spent > this.maxAutoContinues) { this.closeQuestion(workerId, askSeq, 'undeliverable', reason); return; }
    const parentId = supervisorIdOf(run) ?? workerId;
    const notice = `Not delivered to your parent task ${parentId}: ${reason}. Decide without its answer, ${commandText('or message your parent later with cez message request.')}`;
    const questions = askRequestOf(ask)?.questions;
    // One `Header: answer` line per question, as a native answer seam parses a parent's reply.
    const text = questions?.length ? questions.map(question => `${question.header}: ${notice}`).join('\n') : notice;
    const input: AgentInput = { id: this.undeliveredAnswerId(workerId, askSeq), parentRunId: workerId, source: 'lifecycle', purpose: 'undelivered-question', text, createdAt: new Date().toISOString() };
    try {
      enqueueAgentInput(run, input);
      this.context.store.commitOutcome(workerId, { kind: 'charged', automaticWakes: spent }, { enqueue: [input] });
    } catch (error) {
      console.warn(`[hsq] undelivered question answer not queued: ${error instanceof Error ? error.message : String(error)}`);
      this.closeQuestion(workerId, askSeq, 'undeliverable', reason);
      return;
    }
    this.recordUndelivered(workerId, askSeq, reason);
    this.host.deliverConversationInput(workerId);
  }

  /** The answers queued for the worker's pending question that it has not taken: the parent's
   *  replies to the routed question, a supervisor `worker answer` input, and Squawk's answer when it was not delivered. */
  private queuedAnswerIds(workerId: string): string[] {
    const ask = this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk;
    const routedId = ask?.routedMessageId;
    const directAnswerId = ask ? questionAnswerInputId(workerId, ask.seq) : undefined;
    const cezar = ask ? this.undeliveredAnswerId(workerId, ask.seq) : undefined;
    // The worker's own routing marker names the request, so a parent ledger that cannot be read
    // hides no reply to it.
    return (this.context.store.getRun(workerId)?.agentInputs ?? []).filter(input => !input.consumedAt &&
      ((directAnswerId !== undefined && input.id === directAnswerId && input.source === 'agent' && !input.conversation) ||
        (routedId !== undefined && input.conversation?.kind === 'reply' && input.conversation.requestId === routedId) ||
        (input.id === cezar && input.purpose === 'undelivered-question'))).map(input => input.id);
  }

  /** The transcript shows the question as not delivered once, after the answer that settles it is queued. */
  private recordUndelivered(workerId: string, askSeq: number, reason: string | undefined): void {
    if (this.context.store.eventLog.readEvents(workerId).some(event => event.type === 'worker-question-undelivered' && event.askSeq === askSeq)) return;
    this.context.store.eventLog.appendEvent(workerId, { type: 'worker-question-undelivered', askSeq, reason: reason ?? 'the parent could not take it' });
  }

  /** The worker's pending question closes unanswered (hearsay-tools/cezarion#2410): the agent's wait
   *  shown for it and Squawk's own human wait go. Idempotent: a question that already closed is left
   *  alone. */
  closeQuestion(workerId: string, askSeq: number, reason: QuestionCloseReason, detail?: string): void {
    if (this.context.store.transcriptFacts.transcriptFacts(workerId).pendingAsk?.seq !== askSeq) return;
    // An answer accepted for it and not yet taken goes first, so no later turn reads it as an
    // unrelated message, and the wait shown for it goes before the close (hearsay-tools/squawk#4797).
    // A failed write leaves the question pending for the next sweep.
    try {
      for (const id of this.queuedAnswerIds(workerId)) this.host.retireUnreadParentQuestion(workerId, id);
      this.host.withdrawQuestionWaits(workerId, askSeq);
    } catch (error) { console.warn(`[hsq] worker question not closed: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (detail) this.context.store.eventLog.appendEvent(workerId, { type: 'note', tone: 'warning', message: `Question not delivered to the parent: ${detail}.` });
    this.context.store.eventLog.appendEvent(workerId, { type: 'human-ask-closed', askSeq, reason });
    this.host.withdrawSquawkHumanWaits(workerId);
    this.host.updatePendingHumanAsk(workerId, hasPendingHumanAsk(workerId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)));
  }

  /**
   * A worker parked before finishing while its parent waits on it tells the parent why
   * (hearsay-tools/cezarion#1327): Squawk posts a progress message from the worker, which wakes the
   * parent and closes no wait. A parked question needs none, since the question itself goes to the
   * parent. At most one notice per parent wait (`parkNoticeId`), and none when the turn that
   * parked already messaged the parent, Squawk's own notice included. The message and the parent's
   * input commit together; a crash before that commit leaves the recovery sweep to post it.
   */
  noticeParkedWorker(workerId: string): void {
    const worker = this.context.store.getRun(workerId);
    if (worker?.delegation?.role !== 'worker' || worker.delegation.destroy) return;
    const hold = usageLimitHoldOf(worker);
    if (hold) { this.noticeHeldWorker(worker, hold); return; }
    if (!this.parkedBeforeFinishing(worker)) return;
    const target = this.parkNoticeTarget(worker, parkNoticeId);
    if (!target) return;
    const { root, parent, parentId, state, wait } = target;
    const turn = parkingTurn(this.context.store.eventLog.readEvents(workerId));
    if (messagedParentSince(this.context.store.conversations, root.id, workerId, parentId, turn.startedAt) || this.parkNoticeAtCapacity(workerId, wait.id, parent, state)) return;
    const now = new Date().toISOString();
    const message = parkNoticeMessage({ workerRunId: workerId, parentRunId: parentId, waitId: wait.id, waits: worker.waits ?? [],
      ...(turn.text === undefined ? {} : { lastText: turn.text }), now, redact: text => this.context.store.redaction.redactText(text) });
    this.commitNoticeMessage(root.id, workerId, parentId, wait.id, state, message, now);
  }

  /** A worker that entered a usage-limit or provider-error hold tells its waiting supervisor so
   *  the supervisor can wait for auto-resume or resume it immediately with another model/effort. */
  private noticeHeldWorker(worker: RunRecord, hold: NonNullable<ReturnType<typeof usageLimitHoldOf>>): void {
    if (worker.stopping || this.context.store.transcriptFacts.transcriptFacts(worker.id).pendingAsk ||
      this.host.active(worker.id)?.boundary.pendingHumanAsk) return;
    const target = this.parkNoticeTarget(worker, holdNoticeId);
    if (!target) return;
    const { root, parent, parentId, state, wait } = target;
    if (this.parkNoticeAtCapacity(worker.id, wait.id, parent, state)) return;
    const now = new Date().toISOString();
    const message = holdNoticeMessage({
      workerRunId: worker.id, parentRunId: parentId, waitId: wait.id,
      reason: hold.reason, resumeAt: hold.resumeAt,
      ...(hold.error === undefined ? {} : { error: hold.error }),
      ...atContinue.workerHoldSettings(worker),
      now, redact: text => this.context.store.redaction.redactText(text),
    });
    this.commitNoticeMessage(root.id, worker.id, parentId, wait.id, state, message, now);
  }

  private commitNoticeMessage(rootId: string, workerId: string, parentId: string, waitId: string, state: ConversationState, message: ConversationMessage, now: string): void {
    const input = { id: message.id, source: 'agent' as const, parentRunId: rootId, text: message.text, createdAt: now,
      conversation: { senderRunId: workerId, recipientRunId: parentId, kind: 'progress' as const } };
    if (!commitNewMessage(this.context.store, rootId, { ...state, messages: [...state.messages, message] }, { recipientRunId: parentId, input }, () => parkNoticeIdInUse(this.context.store, workerId, waitId))) return;
    projectConversationEvents(this.context.store, this.context.store.getRun(rootId)!);
    this.host.deliverConversationInput(parentId);
  }

  /** Where a parked worker's notice goes: the task that started it, when that task waits on it and
   *  can read it. The family record holds the ledger. */
  private parkNoticeTarget(worker: RunRecord, noticeIdFor: (workerId: string, waitId: string) => string) {
    this.context.store.compactConversation(familyRecordIdOf(worker)!);
    const root = this.context.store.getRun(familyRecordIdOf(worker)!);
    const parentId = supervisorIdOf(worker)!;
    const parent = this.context.store.getRun(parentId);
    if (root?.delegation?.role !== 'root' || !parent || !this.supervisorTakesMessages(parent) ||
      !supervisedReceipts(root, parentId).some(receipt => receipt.workerId === worker.id && !receipt.deletion)) return undefined;
    const state = root.delegation.conversation ?? { messages: [], outcomes: [] };
    const wait = parkNoticeWait(worker.id, parent.waits ?? [], id => this.context.store.conversations.findMessage(root.id, id), noticeIdFor);
    return wait ? { root, parent, parentId, state, wait } : undefined;
  }

  /** The task that started a worker can still read a message from it: the root as
   *  `parentTakesMessages` says; a worker while it runs, is not being stopped or destroyed, and its
   *  family's history is not being deleted. A root that has ended does not stop a live worker's notice. */
  private supervisorTakesMessages(supervisor: RunRecord): boolean {
    if (supervisor.delegation?.role !== 'worker') return this.parentTakesMessages(supervisor);
    return ['queued', 'running', 'waiting'].includes(supervisor.status) && !supervisor.stopping && !supervisor.delegation.destroy &&
      !historyDeletionPending(this.context.store, supervisor.id);
  }

  /** A worker parked before finishing: waiting because its own turn parked it, not stopping, with no
   *  pending question and no queued input. A turn's park holds after a crash or an idle close ends
   *  its execution; a hold or a closing session's park gets no notice (hearsay-tools/squawk#3502). */
  parkedBeforeFinishing(worker: RunRecord): boolean {
    // A question goes to the parent through `routeWorkerQuestion`; a prose gate does not, so it gets a notice.
    // Queued input wakes the worker, so the turn that takes it decides at its own park.
    return worker.status === 'waiting' && parkedByTurn(worker) && !worker.stopping &&
      !this.context.store.transcriptFacts.transcriptFacts(worker.id).pendingAsk && !this.host.active(worker.id)?.boundary.pendingHumanAsk &&
      !this.host.hasQueuedAgentInputs(worker.id);
  }

  /** The ledger and the parent's inbox keep room as `service.send` counts it, beside open
   *  questions' replies. When either is full, the worker's log says so once per wait. */
  parkNoticeAtCapacity(workerId: string, waitId: string, parent: RunRecord, state: ConversationState): boolean {
    if (activeLedgerHasRoom(state, 1) && inboxSlotsUsed(parent) < INBOX_LIMIT) return false;
    const projectionId = `park-notice-skipped:${waitId}`;
    if (!this.context.store.eventLog.hasProjection(workerId, projectionId)) {
      this.context.store.eventLog.appendEvent(workerId, { type: 'note', tone: 'warning', projectionId, message: 'Parked, but the parent conversation is at capacity: no park notice was sent.' });
    }
    return true;
  }

  /** Recovery's pass over family members: a question (#505) or a park notice
   *  (hearsay-tools/cezarion#1327) that a crash caught before or after its commit to the parent
   *  still reaches it. The worker waits settle between the two, so a notice selects only a wait
   *  that is still open. */
  recoverWorkerMessages(families: readonly RunRecord[], familyRootId: string | undefined): void {
    for (const run of families) if (run.delegation?.role === 'worker') this.host.routeWorkerQuestion(run.id);
    this.host.reconcileWorkerWaits(familyRootId);
    for (const run of families) this.host.noticeParkedWorker(run.id);
  }

  /** `noticeParkedWorker` for every worker of the family `runId` belongs to: each notice goes to
   *  the task that started its worker. */
  noticeParkedWorkers(runId: string): void {
    for (const child of familyWorkers(this.context.store.queries, this.context.store.getRun(runId))) this.host.noticeParkedWorker(child.id);
  }

  /** The worker's pending ask when it went to the parent (a legacy human fallback excluded). */
  routedAsk(runId: string): { askSeq: number; message: ConversationMessage } | undefined {
    const run = this.context.store.getRun(runId);
    if (run?.delegation?.role !== 'worker') return undefined;
    // Indexed at append time (#880): the reconcile and every message to a worker ask this.
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    if (!ask || ask.fallback || ask.routedMessageId === undefined) return undefined;
    const root = this.context.store.getRun(run.delegation.parentRunId);
    const message = root?.delegation?.role === 'root' ? this.context.store.conversations.findMessage(root.id, ask.routedMessageId) : undefined;
    return message ? { askSeq: ask.seq, message } : undefined;
  }

  /** The one reader of what answers a worker's pending question (hearsay-tools/cezarion#2410):
   *  waking, delivering, reopening and recording an answer all read it here. */
  pendingAnswer(runId: string): QuestionAnswer | undefined {
    const run = this.context.store.getRun(runId);
    const ask = supervisorIdOf(run) !== undefined ? this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk : undefined;
    if (ask) {
      const directId = questionAnswerInputId(runId, ask.seq);
      const direct = run?.agentInputs?.find(entry => !entry.deliveredAt && entry.id === directId && entry.source === 'agent' && !entry.conversation);
      if (direct) return { askSeq: ask.seq, input: direct, source: 'parent' };
    }
    const routed = this.routedAsk(runId);
    if (routed) {
      const input = run?.agentInputs?.find(entry => !entry.deliveredAt && answersQuestion(routed.message, entry));
      if (input) return { askSeq: routed.askSeq, input, source: 'parent' };
    }
    // Squawk's answer stands whether or not the parent's ledger can be read again.
    const input = ask && !ask.fallback ? this.undeliveredAnswer(runId, ask.seq) : undefined;
    return ask && input && !input.deliveredAt ? { askSeq: ask.seq, input, source: 'cezar' } : undefined;
  }

  /** Who sent `input` as the answer to the worker's pending question; undefined when it is no answer. */
  answerSource(runId: string, input: AgentInput): QuestionAnswerSource | undefined {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    if (ask && input.id === questionAnswerInputId(runId, ask.seq) && input.source === 'agent' && !input.conversation) return 'parent';
    const routed = this.routedAsk(runId);
    if (routed && answersQuestion(routed.message, input)) return 'parent';
    return ask && input.purpose === 'undelivered-question' && input.id === this.undeliveredAnswerId(runId, ask.seq) ? 'cezar' : undefined;
  }

  /** The worker's pending question belongs to its parent or to Squawk: no human answers it. The
   *  worker's own routing marker decides, so a parent ledger that cannot be read hides nothing. */
  answeredElsewhere(runId: string): boolean {
    const ask = this.context.store.getRun(runId)?.delegation?.role === 'worker' ? this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk : undefined;
    return !!ask && !ask.fallback && ask.routedMessageId !== undefined || !!this.pendingAnswer(runId);
  }

  /** A routed question settled without a reply can never be answered by the parent any more: it
   * closes (hearsay-tools/cezarion#2410). A question its worker stopped on, or a reply a stopped
   * worker never took, closes as `worker-stopped`; one the parent's end settled closes as
   * `parent-stopped`. A superseded fallback question closes through `supersedeWorkerFallback`. */
  retireSettledQuestions(parentId: string): void {
    const root = this.context.store.getRun(parentId);
    const conversation = root?.delegation?.role === 'root' ? root.delegation.conversation : undefined;
    if (!conversation) return;
    // A settled parent ends the question first, an accepted reply still waiting included: it
    // cancels its workers in the same pass.
    const parentSettled = !['queued', 'running', 'waiting'].includes(root!.status) || !!root!.stopping;
    for (const message of conversation.messages) {
      const outcome = message.question && conversation.outcomes.find(entry => entry.requestId === message.id);
      const reason = outcome ? this.settledQuestionClose(message.senderRunId, outcome.status, parentSettled) : undefined;
      const routed = reason && this.routedAsk(message.senderRunId);
      if (reason && routed && routed.message.id === message.id) this.closeQuestion(message.senderRunId, routed.askSeq, reason);
    }
  }

  /** Why a routed question with this outcome closes, or undefined while it still stands: a reply
   *  waiting for a live worker answers it, one a stopped worker never took does not. */
  private settledQuestionClose(workerId: string, status: RequestOutcome['status'], parentSettled: boolean): QuestionCloseReason | undefined {
    const worker = this.context.store.getRun(workerId);
    const live = !!worker && ['queued', 'running', 'waiting'].includes(worker.status) && !worker.stopping;
    if (live && !parentSettled && (status === 'replied' || status === 'completed-without-reply')) return undefined;
    const workerEnded = !live || status === 'sender-closed' || status === 'destroyed';
    return workerEnded && !parentSettled ? 'worker-stopped' : 'parent-stopped';
  }

  /** Routed questions this parent has not answered yet, by asking worker. */
  unansweredQuestions(parentId: string): { workerId: string; messageId: string }[] {
    return this.context.store.queries.listWorkersOf(parentId).flatMap(run => {
      const routed = this.routedAsk(run.id);
      const root = this.context.store.getRun(parentId);
      const answered = root?.delegation?.role === 'root' && !!routed && !!this.context.store.conversations.findOutcome(root.id, routed.message.id);
      return routed && !answered ? [{ workerId: run.id, messageId: routed.message.id }] : [];
    });
  }

  /** The parent settled (hearsay-tools/cezarion#2410): every open question of its workers closes
   * with it, never moving to a human. The request outcome lands first, so a crash before the
   * worker's close repeats this, and the close finds nothing left to do. */
  closeRoutedQuestions(parentId: string): void {
    const parent = this.context.store.getRun(parentId);
    if (parent?.delegation?.role !== 'root') return;
    const state = parent.delegation.conversation ?? { messages: [], outcomes: [] };
    const workers = this.context.store.queries.listWorkersOf(parentId);
    const routed = workers.flatMap(run => { const ask = this.routedAsk(run.id); return ask ? [{ workerId: run.id, ...ask }] : []; });
    const missing = routed.filter(entry => !state.outcomes.some(outcome => outcome.requestId === entry.message.id));
    if (missing.length) {
      const status = parent.status === 'failed' ? 'failed' as const : parent.status === 'cancelled' || parent.stopping ? 'cancelled' as const : 'completed-without-reply' as const;
      const observedAt = new Date().toISOString();
      this.context.store.commitConversation(parentId, { ...state, outcomes: [...state.outcomes,
        ...missing.map(entry => ({ requestId: entry.message.id, status, observedAt }))] });
      projectConversationEvents(this.context.store, this.context.store.getRun(parentId)!);
    }
    for (const run of workers) {
      const ask = this.context.store.transcriptFacts.transcriptFacts(run.id).pendingAsk;
      if (ask) this.closeQuestion(run.id, ask.seq, 'parent-stopped');
    }
  }

  /** The parent can still read a message from its worker. */
  parentTakesMessages(parent: RunRecord): boolean {
    return parent.delegation?.role === 'root' && ['queued', 'running', 'waiting'].includes(parent.status) && !parent.stopping &&
      !rootFinishRequested(this.context.store, parent.id) && !historyDeletionPending(this.context.store, parent.id);
  }

  /**
   * A worker that ended a second turn with no wait or done after its no-wait nudge
   * (hearsay-tools/cezarion#1301): Squawk's `no-wait` human wait carries one open question, raised
   * as `ask.requested` so `routeWorkerQuestion` takes it to the parent as a request. The parent's
   * reply resumes the worker through the answer seam, charged to the worker's budget; a parent that
   * cannot take it closes it (hearsay-tools/cezarion#2410), and the worker parks. A full wait list
   * opens none and the worker parks as before.
   */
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

  /** The worker's pending question is the one `askParentForWorker` raised. */
  isWorkerFallbackAsk(runId: string, askSeq: number): boolean {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    const questions = ask?.seq === askSeq ? askRequestOf({ questions: ask.questions })?.questions : undefined;
    return questions?.length === 1 && questions[0]!.header === WORKER_FALLBACK_HEADER && questions[0]!.question === WORKER_FALLBACK_QUESTION(runId);
  }

  /** The worker's pending question is Squawk's fallback question. */
  pendingWorkerFallback(runId: string): boolean {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    return this.context.store.getRun(runId)?.delegation?.role === 'worker' && !!ask && this.isWorkerFallbackAsk(runId, ask.seq);
  }

  /** The parent's reply to a worker's fallback question resumed it: one automatic wake, so a
   *  parent and worker cannot go back and forth past the budget (hearsay-tools/cezarion#1301). */
  chargeWorkerFallbackReply(runId: string, beforeHumanReset?: HumanAnswerBudget): void {
    const spent = beforeHumanReset === undefined ? this.host.chargeAutomaticWake(runId) : beforeHumanReset.spent + 1;
    if (beforeHumanReset) beforeHumanReset.spent = spent;
    this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `${WORKER_FALLBACK_REPLY_NOTE} (${spent}/${this.maxAutoContinues})` });
  }

  /**
   * Squawk's fallback question is Squawk's, not the worker's (hearsay-tools/cezarion#1301): what the
   * plain park it replaced let through still goes through. A parent's input, a Continue or a closed
   * session supersedes it: its routed request gets an outcome, so it no longer holds the parent's
   * done, the parent's unread copy is retired, and only then does the question close unanswered
   * (`human-ask-closed`, `superseded`) and Squawk's wait go. Each step is idempotent and the close
   * comes last, so a failed write leaves the question pending and the next supersession, or
   * recovery, finishes it. A question the worker asked itself is never superseded. True when it
   * closed.
   */
  supersedeWorkerFallback(runId: string): boolean {
    const run = this.context.store.getRun(runId);
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    if (run?.delegation?.role !== 'worker' || !ask || !this.isWorkerFallbackAsk(runId, ask.seq)) return false;
    const root = this.context.store.getRun(run.delegation.parentRunId);
    const requestId = ask.routedMessageId;
    if (root?.delegation?.role === 'root' && requestId !== undefined) {
      try {
        const conversation = root.delegation.conversation;
        if (conversation?.messages.some(message => message.id === requestId) && !conversation.outcomes.some(outcome => outcome.requestId === requestId)) {
          this.context.store.commitConversation(root.id, { ...conversation, outcomes: [...conversation.outcomes,
            { requestId, status: 'completed-without-reply', observedAt: new Date().toISOString() }] });
          projectConversationEvents(this.context.store, this.context.store.getRun(root.id)!);
        }
        this.host.retireUnreadParentQuestion(root.id, requestId);
      } catch (error) {
        console.warn(`[hsq] fallback question not superseded: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    this.context.store.eventLog.appendEvent(runId, { type: 'human-ask-closed', askSeq: ask.seq, reason: 'superseded' });
    this.host.withdrawSquawkHumanWaits(runId);
    this.host.updatePendingHumanAsk(runId, hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)));
    return true;
  }

  /** An input its run no longer owes: the parent's copy of a superseded fallback question, or a
   *  worker's queued answer to a question that closed. One it has not read is retired, so neither a
   *  wake nor a restart's replay of unread input delivers it. One a provider or an inbox read
   *  already holds is left to them. */
  retireUnreadParentQuestion(parentId: string, requestId: string): void {
    const input = this.context.store.getRun(parentId)?.agentInputs?.find(entry => entry.id === requestId);
    if (!input || input.consumedAt || hasLiveInboxClaim(input) || this.host.providerOwnsInboxInput(parentId, requestId)) return;
    this.host.deleteUnreadInput(parentId, requestId);
    if (input.deliveredAt) this.context.store.commitAgentInputsUnconfirmed(parentId, [requestId]);
    else this.context.store.commitAgentInputs(parentId, (this.context.store.getRun(parentId)?.agentInputs ?? []).filter(entry => entry.id !== requestId));
  }
}

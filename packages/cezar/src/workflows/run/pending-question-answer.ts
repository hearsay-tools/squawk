import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { askOf } from '@open-mercato/cezar-contract/pending-ask';
import { uuidFrom } from '../../core/uuid-from.ts';
import { isNativeQuestionCard, questionCardAskSeq } from '../../core/question-card.ts';
import type { ActiveRun } from '../active-run.ts';
import { pastedAttachmentsText, type PastedContent, type PersistedAttachment } from '../pasted-content.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import { atContinue } from './launch-read-resolver.ts';
import { pendingHumanAskSeq } from './pending-ask-facts.ts';
import { historyDeletionPending } from './run-guards.ts';
import type { RunModuleContext } from './types.ts';
import type { QuestionAnswerSource, WorkerQuestions } from './worker-questions.ts';
import type { QuestionCardTarget } from './question-cards.ts';
import type { QuestionAnswerActor, QuestionCardAnswer, QuestionCardMessageDelivery } from './question-card-actions.ts';

/** Deterministic ID of the supervisor's answer input queued on the asking task. */
export function questionAnswerInputId(taskId: string, askSeq: number): string {
  return uuidFrom(`supervisor-answer:${taskId}:${askSeq}`);
}

function answerInputBindingPrefix(answerInputId: string): string {
  return `supervisor-answer-id:${answerInputId}:ask:`;
}

function questionAnswerBindingPrefix(inputId: string): string {
  return `question-answer-bound:${inputId}:ask:`;
}

export function questionAnswerRetiredProjectionId(inputId: string): string {
  return `question-answer-retired:${inputId}`;
}

export function undeliveredQuestionAnswerId(taskId: string, askSeq: number): string {
  return uuidFrom(`undelivered-question:${taskId}:${askSeq}`);
}

function parseBoundAskSeq(projectionIds: readonly string[], prefix: string): number | undefined {
  const match = projectionIds.find(id => id.startsWith(prefix));
  if (match === undefined) return undefined;
  const parsed = Number(match.slice(prefix.length));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function boundAskSeqForAnswerInput(projectionIds: readonly string[], answerInputId: string): number | undefined {
  return parseBoundAskSeq(projectionIds, answerInputBindingPrefix(answerInputId));
}

export function boundAskSeqOfId(projectionIds: readonly string[], inputId: string): number | undefined {
  return parseBoundAskSeq(projectionIds, questionAnswerBindingPrefix(inputId));
}

export function recordQuestionAnswerBinding(store: RunStore, taskId: string, inputId: string, askSeq: number): void {
  const projectionId = `${questionAnswerBindingPrefix(inputId)}${askSeq}`;
  if (!store.eventLog.hasProjection(taskId, projectionId)) {
    store.eventLog.appendEvent(taskId, { type: 'question-answer-bound', projectionId, inputId, askSeq });
  }
}

export function recordQuestionAnswerRetired(store: RunStore, taskId: string, inputId: string, askSeq: number): void {
  const projectionId = questionAnswerRetiredProjectionId(inputId);
  if (!store.eventLog.hasProjection(taskId, projectionId)) {
    store.eventLog.appendEvent(taskId, { type: 'question-answer-retired', projectionId, inputId, askSeq, reason: 'stale_question' });
  }
}

/** The ask sequence a queued `AgentInput` answers, or `undefined` for ordinary messages/steering.
 *  Recognizes projected bindings, direct `hsq worker answer` inputs, Squawk `undelivered-question`
 *  answers, and pre-E5 legacy `message reply` inputs (including `via: 'native-ask'`), even after
 *  `pendingAsk` has closed (hearsay-tools/squawk#4779). */
export function boundAskSeqOfInput(store: RunStore, taskId: string, input: AgentInput): number | undefined {
  const facts = store.transcriptFacts.transcriptFacts(taskId);
  const projected = boundAskSeqOfId(facts.projectionIds, input.id);
  if (projected !== undefined) return projected;
  // A direct `hsq worker answer` input always has its binding: it is recorded before the input.
  const isLegacyReply = input.conversation?.kind === 'reply' && typeof input.conversation.requestId === 'string';
  const isUndelivered = input.purpose === 'undelivered-question';
  if (!isLegacyReply && !isUndelivered) return undefined;
  const events = store.eventLog.readEvents(taskId);
  if (isLegacyReply) {
    const requestId = input.conversation!.requestId!;
    const routed = events.find(event => event.type === 'worker-question-routed' && event.messageId === requestId && typeof event.askSeq === 'number');
    if (routed) return routed.askSeq as number;
    for (const event of events) {
      const ask = askOf(event);
      if (ask && requestId === uuidFrom(`worker-question:${taskId}:${ask.seq}`)) return ask.seq;
    }
    return undefined;
  }
  for (const event of events) {
    const ask = askOf(event);
    if (ask && input.id === undeliveredQuestionAnswerId(taskId, ask.seq)) return ask.seq;
  }
  return undefined;
}

/** Which ask `input` answers: `open` goes through the answer seam only, never as an ordinary
 *  message, wake or inbox claim. `closed` is the input that closed it, or one saved before closes
 *  recorded their input, replayed as an ordinary message; a stale one the guard retires first. */
export function questionAnswerState(store: RunStore, taskId: string, input: AgentInput): 'open' | 'closed' | undefined {
  const boundAskSeq = boundAskSeqOfInput(store, taskId, input);
  if (boundAskSeq === undefined) return undefined;
  return boundAskSeq === pendingHumanAskSeq(store.transcriptFacts, taskId) ? 'open' : 'closed';
}

export function isOpenQuestionAnswer(store: RunStore, taskId: string, input: AgentInput): boolean {
  const openAskSeq = pendingHumanAskSeq(store.transcriptFacts, taskId);
  return openAskSeq !== undefined && boundAskSeqOfInput(store, taskId, input) === openAskSeq;
}

function askClosedPrefix(askSeq: number): string {
  return `ask-closed:${askSeq}:`;
}

/** The input that closed `askSeq`, read from the close event's projection: an input ID, `null`
 *  when the ask closed unanswered or by an input with no ID, or `undefined` when no close was
 *  recorded (the ask is open, or it closed before closes recorded their input). */
function closingInputOf(projectionIds: readonly string[], askSeq: number): string | null | undefined {
  const prefix = askClosedPrefix(askSeq);
  const match = projectionIds.find(id => id.startsWith(prefix));
  return match === undefined ? undefined : match.slice(prefix.length) || null;
}

/** A queued answer to `askSeq` is stale when the ask closed and another input closed it
 *  (hearsay-tools/squawk#4779). An open ask is never stale, nor is the input that closed it,
 *  delivered, unread or replayed after a restart. An ask closed with no recorded closing input
 *  (saved before the record existed) keeps its answer, which is delivered once as before. */
function isStaleAnswer(projectionIds: readonly string[], openAskSeq: number | undefined, inputId: string, askSeq: number): boolean {
  if (askSeq === openAskSeq) return false;
  const closer = closingInputOf(projectionIds, askSeq);
  return closer !== undefined && closer !== inputId;
}

export type AskCloseEvent =
  | { type: 'human-input-delivered'; askSeq: number; source?: 'human' | 'parent' | 'cezar' | undefined; closingInputId?: string | undefined; answer?: string | undefined }
  | { type: 'human-ask-closed'; askSeq: number; reason: 'finish' | 'superseded' | 'parent-stopped' | 'worker-stopped' | 'undeliverable' };

/** The one on-close cleanup (hearsay-tools/squawk#4779): close the ask and record which input
 *  closed it in the same transcript event, then retire every other queued answer to it. A crash
 *  between the two leaves the record, so the guard on recovery or the next delivery retires them.
 *  A supervisor's answer has no `user-message`: the close event carries its text for the transcript. */
export function closeAsk(
  store: RunStore,
  retireInput: (taskId: string, inputId: string) => void,
  taskId: string,
  close: AskCloseEvent,
): void {
  const { answer: _passedAnswer, ...closeWithoutAnswer } = close.type === 'human-input-delivered' ? close : { ...close, answer: undefined };
  const answer = close.type === 'human-input-delivered' && close.source === 'parent' && close.closingInputId !== undefined
    ? store.getRun(taskId)?.agentInputs?.find(input => input.id === close.closingInputId)?.text
    : undefined;
  store.eventLog.appendEvent(taskId, { ...askClosedEvent(closeWithoutAnswer), ...(answer ? { answer } : {}) });
  retireStaleQueuedAnswers(store, retireInput, taskId);
}

/** True when the transcript records that `askSeq` closed (`ask-closed:<askSeq>:<inputId>`). */
export function isAskClosed(projectionIds: readonly string[], askSeq: number): boolean {
  return closingInputOf(projectionIds, askSeq) !== undefined;
}

/** The transcript event that closes the ask and carries its closing-input record. */
export function askClosedEvent(close: AskCloseEvent): { type: string; askSeq: number; projectionId: string; [key: string]: unknown } {
  const { closingInputId, ...event } = close.type === 'human-input-delivered' ? close : { ...close, closingInputId: undefined };
  return { ...event, projectionId: `${askClosedPrefix(close.askSeq)}${closingInputId ?? ''}` };
}

/** The one stale-answer guard (hearsay-tools/squawk#4779): retire every unconsumed queued answer
 *  that `isStaleAnswer` names, with one `question-answer-retired` outcome each, instead of
 *  delivering or folding it. */
export function retireStaleQueuedAnswers(
  store: RunStore,
  retireInput: (taskId: string, inputId: string) => void,
  taskId: string,
): { retiredIds: string[]; run: RunRecord | undefined } {
  const run = store.getRun(taskId);
  if (!run?.agentInputs?.length) return { retiredIds: [], run };
  const { projectionIds } = store.transcriptFacts.transcriptFacts(taskId);
  const openAskSeq = pendingHumanAskSeq(store.transcriptFacts, taskId);
  const retiredIds: string[] = [];
  for (const input of run.agentInputs) {
    // Delivered and not awaiting its read: the task holds it, and no replay follows.
    if (input.consumedAt || (input.deliveredAt && !input.awaitingRead)) continue;
    const boundAskSeq = boundAskSeqOfInput(store, taskId, input);
    if (boundAskSeq === undefined || !isStaleAnswer(projectionIds, openAskSeq, input.id, boundAskSeq)) continue;
    retireInput(taskId, input.id);
    const after = store.getRun(taskId)?.agentInputs?.find(entry => entry.id === input.id);
    if (!after || (input.awaitingRead && !after.awaitingRead)) {
      recordQuestionAnswerRetired(store, taskId, input.id, boundAskSeq);
      retiredIds.push(input.id);
    }
  }
  return { retiredIds, run: store.getRun(taskId) };
}

/** The same guard for a queued continuation: true when `checkpoint` opens with a stale answer
 *  (or one already retired); it clears the checkpoint and records the outcome before any session
 *  starts. Always runs the queued-input guard. */
export function retireStaleAnswerContinuation(
  store: RunStore,
  retireInput: (taskId: string, inputId: string) => void,
  taskId: string,
  checkpoint: RunRecord['continuationMessage'],
): boolean {
  const stale = checkpoint !== undefined && staleContinuationAnswer(store, taskId, checkpoint);
  if (stale) {
    // Clear continuationMessage before retiring so providerOwnsInboxInput releases checkpoint.agentInputId.
    store.updateRun(taskId, { continuationMessage: undefined });
    if (stale.askSeq !== undefined) recordQuestionAnswerRetired(store, taskId, stale.answerId, stale.askSeq);
  }
  retireStaleQueuedAnswers(store, retireInput, taskId);
  return Boolean(stale);
}

function staleContinuationAnswer(
  store: RunStore,
  taskId: string,
  checkpoint: NonNullable<RunRecord['continuationMessage']>,
): { answerId: string; askSeq: number | undefined } | false {
  const answerId = checkpoint.agentInputId ?? checkpoint.id;
  const { projectionIds } = store.transcriptFacts.transcriptFacts(taskId);
  if (checkpoint.agentInputId !== undefined && store.eventLog.hasProjection(taskId, questionAnswerRetiredProjectionId(answerId))) {
    return { answerId, askSeq: undefined };
  }
  const input = checkpoint.agentInputId ? store.getRun(taskId)?.agentInputs?.find(entry => entry.id === answerId) : undefined;
  const askSeq = input ? boundAskSeqOfInput(store, taskId, input) : boundAskSeqOfId(projectionIds, answerId);
  if (askSeq === undefined) return false;
  return isStaleAnswer(projectionIds, pendingHumanAskSeq(store.transcriptFacts, taskId), answerId, askSeq) ? { answerId, askSeq } : false;
}

export type RoutedAnswer = { askSeq: number; source: QuestionAnswerSource; reply: AgentInput; text: string; state: ActiveRun | undefined; fallback: boolean };

export type AnswerPendingQuestionSource = 'parent' | 'user' | 'cezar';
export interface AnswerPendingQuestionOptions {
  text: string;
  source: AnswerPendingQuestionSource;
  askSeq?: number | undefined;
  answerInputId?: string | undefined;
  images?: PastedContent[] | undefined;
  /** An operator Continue's runner, model or effort pick: the answer is delivered by that Continue. */
  continueWith?: Pick<ContinueRunOptions, 'runner' | 'originalRunner' | 'model' | 'effort'> | undefined;
}
export type AnswerPendingQuestionResult =
  | { ok: true; askSeq: number; state: 'delivered' | 'queued' }
  | { ok: false; code: 'not_found' | 'stale_question' | 'incompatible_state'; error: string };

export interface PendingQuestionAnswerHost {
  workerQuestions: WorkerQuestions;
  workerExecutionStopped(id: string): boolean;
  sendMessage(id: string, content: PastedContent[]): boolean;
  continueRun(id: string, opts: ContinueRunOptions, defer: boolean): { ok: boolean; error?: string };
  answerRoutedQuestion(id: string): void;
}

/** Shared core answer operation (hearsay-tools/squawk#4779): binds to one open ask (`askSeq`
 *  checked when given), delivers via live wire or scheduler continuation, records
 *  `human-input-delivered`, resolves `HumanWaitEntry`, and retires any unread supervisor notice. */
export function executeAnswerPendingQuestion(
  context: RunModuleContext,
  host: PendingQuestionAnswerHost,
  taskId: string,
  opts: AnswerPendingQuestionOptions,
): AnswerPendingQuestionResult {
  const validated = validatePendingAnswerTarget(context, host, taskId, opts.askSeq, opts.answerInputId);
  if (!validated.ok) return validated;
  const { run, pendingSeq } = validated;
  if (opts.source === 'user') return deliverOperatorAnswer(context.store, host, taskId, pendingSeq, opts);
  return deliverSupervisorAnswer(context, host, taskId, run, pendingSeq, opts);
}

function validatePendingAnswerTarget(
  context: RunModuleContext,
  host: PendingQuestionAnswerHost,
  taskId: string,
  askSeq: number | undefined,
  answerInputId: string | undefined,
): { ok: true; run: RunRecord; pendingSeq: number } | Extract<AnswerPendingQuestionResult, { ok: false }> {
  const run = context.store.getRun(taskId);
  if (!run) return { ok: false, code: 'not_found', error: 'Task not found' };
  if (!acceptsPendingAnswer(context, host, taskId, run)) {
    return { ok: false, code: 'incompatible_state', error: 'Task is no longer accepting answers' };
  }
  const facts = context.store.transcriptFacts.transcriptFacts(taskId);
  const pendingSeq = pendingHumanAskSeq(context.store.transcriptFacts, taskId);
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

function acceptsPendingAnswer(context: RunModuleContext, host: Pick<PendingQuestionAnswerHost, 'workerExecutionStopped'>, taskId: string, run: RunRecord): boolean {
  const destroyed = run.delegation?.role === 'worker' && Boolean(run.delegation.destroy);
  return !context.disposed() &&
    !historyDeletionPending(context.store, taskId) &&
    ['queued', 'running', 'waiting'].includes(run.status) &&
    !run.stopping &&
    !destroyed &&
    !host.workerExecutionStopped(taskId);
}

/** Why a runner, model or effort pick cannot go with an answer while the session is live: only a
 *  Continue carries a pick, and a Continue needs the session closed. Stop is no way there: it
 *  cancels the task and clears its question cards. The idle close ends the session and keeps them. */
export const LIVE_SESSION_PICK_REFUSAL = 'The session is live: answer without a runner, model or effort pick. Change them with Continue after the session idle-closes.';

/** An answer to a question card (spec R3): it closes that card and joins the barrier's bundled
 *  wake. An answer with images, or one a Continue carries with a runner, model or effort pick, is
 *  the person's message: it reaches the agent as itself, then its card closes and leaves the
 *  barrier. A pick on a live session is refused, and the card stays as it is. A native ask's
 *  answer keeps the answer seam (`executeAnswerPendingQuestion`). */
export function answerQuestionCardTarget(
  context: RunModuleContext,
  host: Pick<PendingQuestionAnswerHost, 'workerExecutionStopped' | 'sendMessage' | 'continueRun'> & {
    answerQuestionCard(id: string, cardId: string, text: string, actor: QuestionAnswerActor, message?: QuestionCardMessageDelivery, images?: readonly string[]): QuestionCardAnswer;
    isActive(id: string): boolean;
    persistAttachments?(id: string, content: PastedContent[]): PersistedAttachment[];
  },
  taskId: string,
  target: QuestionCardTarget,
  opts: AnswerPendingQuestionOptions,
): AnswerPendingQuestionResult {
  const run = context.store.getRun(taskId);
  if (!run) return { ok: false, code: 'not_found', error: 'Task not found' };
  if (!acceptsPendingAnswer(context, host, taskId, run)) return { ok: false, code: 'incompatible_state', error: 'Task is no longer accepting answers' };
  const replay = answerIdReplay(context, taskId, target, opts);
  if (replay) return replay;
  if ('stale' in target) return { ok: false, code: 'stale_question', error: `Question ${opts.askSeq} is no longer open` };
  if ('several' in target) return { ok: false, code: 'incompatible_state', error: 'Several questions are open: answer each by its askSeq' };
  if (opts.continueWith !== undefined && host.isActive(taskId)) return { ok: false, code: 'incompatible_state', error: LIVE_SESSION_PICK_REFUSAL };
  const nativeAttachments = prepareNativeAnswerAttachments(host, taskId, target.card, opts);
  const asMessage = Boolean(opts.images?.length) || opts.continueWith !== undefined;
  const answered = host.answerQuestionCard(
    taskId,
    target.card.id,
    nativeAttachments?.text ?? opts.text,
    opts.source,
    asMessage ? () => deliverCardAnswerMessage(host, taskId, opts) : undefined,
    nativeAttachments?.images,
  );
  if (!answered.ok) return answered;
  if (opts.answerInputId !== undefined && answered.askSeq !== undefined) bindAnswerInputId(context.store, taskId, opts.answerInputId, answered.askSeq);
  return { ok: true, askSeq: answered.askSeq ?? 0, state: answered.state };
}

function prepareNativeAnswerAttachments(
  host: { isActive(id: string): boolean; persistAttachments?(id: string, content: PastedContent[]): PersistedAttachment[] },
  taskId: string,
  card: Pick<import('@open-mercato/cezar-contract/cards').SupervisorCard, 'kind' | 'payload'>,
  opts: AnswerPendingQuestionOptions,
): { text: string; images: string[] } | undefined {
  if (!opts.images?.length || !isNativeQuestionCard(card) || !host.isActive(taskId)) return undefined;
  const saved = host.persistAttachments?.(taskId, opts.images) ?? [];
  const note = saved.length
    ? pastedAttachmentsText(saved)
    : 'The user attached a document, but it could not be saved. Ask them to attach it again before discussing its contents.';
  const trimmed = opts.text.trim();
  return { text: trimmed ? `${trimmed}\n\n${note}` : note, images: saved.map((entry) => entry.url) };
}

/** A supervisor answer id names one question for good: a retry of the answer that closed its card
 *  succeeds again, and the same id on any other question is `stale_question`. */
function answerIdReplay(context: RunModuleContext, taskId: string, target: QuestionCardTarget, opts: AnswerPendingQuestionOptions): AnswerPendingQuestionResult | undefined {
  if (opts.answerInputId === undefined) return undefined;
  const boundSeq = boundAskSeqForAnswerInput(context.store.transcriptFacts.transcriptFacts(taskId).projectionIds, opts.answerInputId);
  if (boundSeq === undefined) return undefined;
  const askSeq = 'card' in target ? questionCardAskSeq(target.card) : opts.askSeq;
  if (askSeq !== boundSeq) return { ok: false, code: 'stale_question', error: `Answer ID ${opts.answerInputId} is bound to question ${boundSeq}, not ${askSeq}` };
  return 'stale' in target ? { ok: true, askSeq: boundSeq, state: 'delivered' } : undefined;
}

function bindAnswerInputId(store: RunStore, taskId: string, answerInputId: string, askSeq: number): void {
  const projectionId = `${answerInputBindingPrefix(answerInputId)}${askSeq}`;
  if (!store.eventLog.hasProjection(taskId, projectionId)) {
    store.eventLog.appendEvent(taskId, { type: 'supervisor-question-answer-bound', projectionId, askSeq, answerInputId });
  }
}

/** The message that answers a question card, delivered as itself: live, or by a Continue. A
 *  Continue's pick goes only by that Continue, so the pick is never dropped. */
function deliverCardAnswerMessage(host: Pick<PendingQuestionAnswerHost, 'sendMessage' | 'continueRun'>, taskId: string, opts: AnswerPendingQuestionOptions): ReturnType<QuestionCardMessageDelivery> {
  const content: PastedContent[] = [...(opts.images ?? []), ...(opts.text.trim() ? [{ type: 'text' as const, text: opts.text }] : [])];
  if (!opts.continueWith && host.sendMessage(taskId, content)) return { ok: true, state: 'delivered' };
  const resumed = host.continueRun(taskId, { text: opts.text, ...(opts.images?.length ? { images: opts.images } : {}), ...opts.continueWith }, false);
  if (!resumed.ok) return { ok: false, error: resumed.error ?? 'Answer could not be delivered' };
  return { ok: true, state: 'queued' };
}

function deliverOperatorAnswer(
  store: RunStore,
  host: PendingQuestionAnswerHost,
  taskId: string,
  pendingSeq: number,
  opts: AnswerPendingQuestionOptions,
): AnswerPendingQuestionResult {
  const content: PastedContent[] = [
    ...(opts.images ?? []),
    ...(opts.text.trim() ? [{ type: 'text' as const, text: opts.text }] : []),
  ];
  if (host.sendMessage(taskId, content)) return { ok: true, askSeq: pendingSeq, state: 'delivered' };
  const resumed = host.continueRun(taskId, {
    text: opts.text,
    ...(opts.images?.length ? { images: opts.images } : {}),
  }, false);
  if (!resumed.ok) return { ok: false, code: 'incompatible_state', error: resumed.error ?? 'Answer could not be delivered' };
  const continuationId = atContinue.checkpoint(store.getRun(taskId))?.id;
  if (continuationId) recordQuestionAnswerBinding(store, taskId, continuationId, pendingSeq);
  host.workerQuestions.retireQuestionNotice(taskId, pendingSeq);
  return { ok: true, askSeq: pendingSeq, state: 'queued' };
}

function deliverSupervisorAnswer(
  context: RunModuleContext,
  host: PendingQuestionAnswerHost,
  taskId: string,
  run: RunRecord,
  pendingSeq: number,
  opts: AnswerPendingQuestionOptions,
): AnswerPendingQuestionResult {
  const supervisorId = supervisorIdOf(run) ?? taskId;
  const isCezar = opts.source === 'cezar';
  const storedId = isCezar ? host.workerQuestions.undeliveredAnswerId(taskId, pendingSeq) : questionAnswerInputId(taskId, pendingSeq);
  // The binding goes first: an answer input is never on the queue without the ask it answers.
  recordQuestionAnswerBinding(context.store, taskId, storedId, pendingSeq);
  if (!run.agentInputs?.some(entry => entry.id === storedId)) {
    const input: AgentInput = isCezar
      ? { id: storedId, parentRunId: taskId, source: 'lifecycle', purpose: 'undelivered-question', text: opts.text, createdAt: new Date().toISOString() }
      : { id: storedId, source: 'agent', parentRunId: supervisorId, text: opts.text, createdAt: new Date().toISOString() };
    context.store.commitAgentInputs(taskId, [...(run.agentInputs ?? []), input]);
  }
  if (opts.answerInputId !== undefined) {
    const projectionId = `${answerInputBindingPrefix(opts.answerInputId)}${pendingSeq}`;
    if (!context.store.eventLog.hasProjection(taskId, projectionId)) {
      context.store.eventLog.appendEvent(taskId, {
        type: 'supervisor-question-answer-bound',
        projectionId,
        askSeq: pendingSeq,
        answerInputId: opts.answerInputId,
      });
    }
  }
  host.workerQuestions.retireQuestionNotice(taskId, pendingSeq, supervisorId);
  host.answerRoutedQuestion(taskId);
  const delivered = !!context.store.getRun(taskId)?.agentInputs?.find(entry => entry.id === storedId)?.deliveredAt;
  return { ok: true, askSeq: pendingSeq, state: delivered ? 'delivered' : 'queued' };
}

export function resolvePendingRoutedAnswer(
  context: RunModuleContext,
  workerQuestions: WorkerQuestions,
  active: ReadonlyMap<string, ActiveRun>,
  runId: string,
): RoutedAnswer | undefined {
  const answer = workerQuestions.pendingAnswer(runId);
  const run = context.store.getRun(runId);
  // A stopped task is the human's to continue; a supervisor answer never revives it.
  if (!answer || !run || supervisorIdOf(run) === undefined || !['queued', 'running', 'waiting'].includes(run.status)) return undefined;
  // Verbatim: a native answer seam parses `Header: label` lines, exactly as a human's.
  const reply = answer.input;
  const text = reply.text;
  const state = active.get(runId);
  const fallback = workerQuestions.isWorkerFallbackAsk(runId, answer.askSeq);
  return { askSeq: answer.askSeq, source: answer.source, reply, text, state, fallback };
}

export function reopenRoutedAnswerSession(
  context: RunModuleContext,
  host: Pick<PendingQuestionAnswerHost, 'workerQuestions' | 'continueRun'> & { isActive(id: string): boolean },
  runId: string,
  answer: RoutedAnswer,
): void {
  const { text, reply, fallback } = answer;
  // An automated answer is not a human override: the reopened session waits for capacity.
  // It withdraws no wait (hearsay-tools/cezarion#1235).
  if (host.isActive(runId)) return;
  const result = host.continueRun(runId, { text, answerInputId: reply.id }, true);
  if (!result.ok) context.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: `parent answer not delivered: ${result.error}` });
  else if (fallback) host.workerQuestions.chargeWorkerFallbackReply(runId);
}

import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { askOf } from '@open-mercato/cezar-contract/pending-ask';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { ActiveRun } from '../active-run.ts';
import type { PastedContent } from '../pasted-content.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import { pendingHumanAskSeq } from './pending-ask-facts.ts';
import type { QuestionAnswerSource } from './worker-questions.ts';

/** Deterministic ID of the supervisor's answer input queued on the asking task. */
export function questionAnswerInputId(taskId: string, askSeq: number): string {
  return uuidFrom(`supervisor-answer:${taskId}:${askSeq}`);
}

export function answerInputBindingPrefix(answerInputId: string): string {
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

export function boundAskSeqForAnswerInput(projectionIds: readonly string[], answerInputId: string): number | undefined {
  return parseBoundAskSeq(projectionIds, answerInputBindingPrefix(answerInputId));
}

export function bindAnswerInputId(store: RunStore, taskId: string, answerInputId: string, askSeq: number): void {
  const projectionId = `${answerInputBindingPrefix(answerInputId)}${askSeq}`;
  if (!store.eventLog.hasProjection(taskId, projectionId)) {
    store.eventLog.appendEvent(taskId, { type: 'supervisor-question-answer-bound', projectionId, askSeq, answerInputId });
  }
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
  | { type: 'human-ask-closed'; askSeq: number; reason: 'finish' | 'superseded' | 'parent-stopped' | 'worker-stopped' | 'undeliverable' | 'step-timeout' };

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

/** Why a runner, model or effort pick cannot go with an answer while the session is live: only a
 *  Continue carries a pick, and a Continue needs the session closed. Stop is no way there: it
 *  cancels the task and clears its question cards. The idle close ends the session and keeps them. */
export const LIVE_SESSION_PICK_REFUSAL = 'The session is live: answer without a runner, model or effort pick. Change them with Continue after the session idle-closes.';

/** A message answer uses a fresh submit token, never the caller's retry ID. The binding lives
 * on the card, so reopening strips it and replacing a checkpoint cannot erase its receipt. */
export interface CardMessageAttempt {
  readonly text: string;
  readonly token: string;
  readonly cardId: string;
  readonly askSeq: number;
  readonly runId: string;
}

export function messageBinding(attempt: Omit<CardMessageAttempt, 'text'>): string {
  return uuidFrom(`card-message:${attempt.runId}:${attempt.cardId}:${attempt.askSeq}:${attempt.token}`);
}

function currentMessageCard(run: RunRecord | undefined, attempt: CardMessageAttempt) {
  const card = run?.cards?.find(entry => entry.id === attempt.cardId);
  return run?.id === attempt.runId && card?.kind === 'question' && card.phase === 'submitting'
    && card.submitToken === attempt.token && card.payload.askSeq === attempt.askSeq
    && card.submittedValues?.messageBinding === messageBinding(attempt) && card.submittedValues.acceptedMessage === undefined
    ? card : undefined;
}

/** A binding or preparation write may synchronously trigger Stop. Recheck at each handoff. */
export function canHandOffMessage(store: RunStore, attempt: CardMessageAttempt): boolean {
  if (store.unavailable || store.claims.writeRefusal(attempt.runId)) return false;
  const run = store.getRun(attempt.runId);
  return !!run && !run.stopping && !run.archived && ['queued', 'running', 'waiting'].includes(run.status)
    && !!currentMessageCard(run, attempt);
}

export function messageReceiptPatch(run: RunRecord | undefined, attempt: CardMessageAttempt, via: 'live' | 'continue') {
  const card = currentMessageCard(run, attempt);
  if (!run?.cards || !card) {
    throw new Error('Question message attempt is no longer current');
  }
  return { cards: run.cards.map(entry => entry === card ? {
    ...card, submittedValues: { ...card.submittedValues, acceptedMessage: via, messageAnswer: attempt.text },
  } : entry) };
}

/** Only the synchronous send stack owns these tokens. A store notification can re-enter
 * card reconciliation before the wire returns or before its receipt has committed. */
const sendingMessages = new Set<string>();

export function whileSendingMessage<T>(token: string, send: () => T): T {
  sendingMessages.add(token);
  try { return send(); } finally { sendingMessages.delete(token); }
}

export function sendingMessage(token: string | undefined): boolean {
  return token !== undefined && sendingMessages.has(token);
}

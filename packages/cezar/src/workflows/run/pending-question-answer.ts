import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { askOf } from '@open-mercato/cezar-contract/pending-ask';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { ActiveRun } from '../active-run.ts';
import type { PastedContent } from '../pasted-content.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import { pendingHumanAskSeq } from './pending-ask-facts.ts';
import { historyDeletionPending } from './run-guards.ts';
import type { RunModuleContext } from './types.ts';
import type { QuestionAnswerSource, WorkerQuestions } from './worker-questions.ts';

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
  const isLegacyReply = input.conversation?.kind === 'reply' && typeof input.conversation.requestId === 'string';
  const isUndelivered = input.purpose === 'undelivered-question';
  const isDirectCandidate = input.source === 'agent' && !input.conversation;
  if (!isLegacyReply && !isUndelivered && !isDirectCandidate) return undefined;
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
  if (isUndelivered) {
    for (const event of events) {
      const ask = askOf(event);
      if (ask && input.id === undeliveredQuestionAnswerId(taskId, ask.seq)) return ask.seq;
    }
    return -1;
  }
  for (const event of events) {
    const ask = askOf(event);
    if (ask && input.id === questionAnswerInputId(taskId, ask.seq)) return ask.seq;
  }
  return undefined;
}

export function isBoundQuestionAnswer(store: RunStore, taskId: string, input: AgentInput): boolean {
  return boundAskSeqOfInput(store, taskId, input) !== undefined;
}

/** Delivery-time guard (hearsay-tools/squawk#4779): retire any undelivered queued question answer
 *  whose bound ask is no longer the task's open `pendingAsk`, recording one `question-answer-retired`
 *  outcome per retired input instead of delivering or folding it. */
export function retireStaleQueuedAnswers(
  store: RunStore,
  retireInput: (taskId: string, inputId: string) => void,
  taskId: string,
): { retiredIds: string[]; run: RunRecord | undefined } {
  const run = store.getRun(taskId);
  if (!run?.agentInputs?.length) return { retiredIds: [], run };
  const openAskSeq = pendingHumanAskSeq(store.transcriptFacts, taskId);
  const retiredIds: string[] = [];
  for (const input of run.agentInputs) {
    if (input.deliveredAt || input.consumedAt) continue;
    const boundAskSeq = boundAskSeqOfInput(store, taskId, input);
    if (boundAskSeq === undefined || boundAskSeq === openAskSeq) continue;
    retireInput(taskId, input.id);
    if (!store.getRun(taskId)?.agentInputs?.some(entry => entry.id === input.id)) {
      recordQuestionAnswerRetired(store, taskId, input.id, boundAskSeq);
      retiredIds.push(input.id);
    }
  }
  return { retiredIds, run: store.getRun(taskId) };
}

/** Eager cleanup used when `closeQuestion` closes an ask unanswered (hearsay-tools/cezarion#2410,
 *  hearsay-tools/squawk#4779): retires every unconsumed queued answer for `askSeq` and records one
 *  `question-answer-retired` outcome per retired input. */
export function retireQueuedAnswersForAsk(
  store: RunStore,
  retireInput: (taskId: string, inputId: string) => void,
  taskId: string,
  askSeq: number,
): void {
  const run = store.getRun(taskId);
  if (!run?.agentInputs?.length) return;
  for (const input of run.agentInputs) {
    if (input.consumedAt) continue;
    if (boundAskSeqOfInput(store, taskId, input) !== askSeq) continue;
    retireInput(taskId, input.id);
    const after = store.getRun(taskId)?.agentInputs?.find(entry => entry.id === input.id);
    if (!after || (Boolean(input.awaitingRead) && !after.awaitingRead)) {
      recordQuestionAnswerRetired(store, taskId, input.id, askSeq);
    }
  }
}

/** Delivery-time guard for queued continuations (hearsay-tools/squawk#4779): returns true when
 *  `checkpoint` carries a queued answer (worker answer, legacy reply, or queued operator Continue)
 *  for an ask that is no longer open, retiring it with one recorded outcome before any session starts. */
export function retireStaleAnswerContinuation(
  store: RunStore,
  retireInput: (taskId: string, inputId: string) => void,
  taskId: string,
  checkpoint: RunRecord['continuationMessage'],
): boolean {
  const openAskSeq = pendingHumanAskSeq(store.transcriptFacts, taskId);
  if (checkpoint) {
    const answerId = checkpoint.agentInputId ?? checkpoint.id;
    const input = checkpoint.agentInputId ? store.getRun(taskId)?.agentInputs?.find(entry => entry.id === checkpoint.agentInputId) : undefined;
    const boundAskSeq = input
      ? boundAskSeqOfInput(store, taskId, input)
      : boundAskSeqOfId(store.transcriptFacts.transcriptFacts(taskId).projectionIds, answerId);
    const alreadyRetired = checkpoint.agentInputId !== undefined && store.eventLog.hasProjection(taskId, questionAnswerRetiredProjectionId(checkpoint.agentInputId));
    if (alreadyRetired || (boundAskSeq !== undefined && boundAskSeq !== openAskSeq)) {
      // Clear continuationMessage before retiring so providerOwnsInboxInput releases checkpoint.agentInputId.
      store.updateRun(taskId, { continuationMessage: undefined });
      retireStaleQueuedAnswers(store, retireInput, taskId);
      if (boundAskSeq !== undefined) recordQuestionAnswerRetired(store, taskId, answerId, boundAskSeq);
      return true;
    }
  }
  retireStaleQueuedAnswers(store, retireInput, taskId);
  return false;
}

export type RoutedAnswer = { askSeq: number; source: QuestionAnswerSource; reply: AgentInput; text: string; state: ActiveRun | undefined; fallback: boolean };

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
  if (opts.source === 'user') return deliverOperatorAnswer(host, taskId, pendingSeq, opts);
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

function acceptsPendingAnswer(context: RunModuleContext, host: PendingQuestionAnswerHost, taskId: string, run: RunRecord): boolean {
  const destroyed = run.delegation?.role === 'worker' && Boolean(run.delegation.destroy);
  return !context.disposed() &&
    !historyDeletionPending(context.store, taskId) &&
    ['queued', 'running', 'waiting'].includes(run.status) &&
    !run.stopping &&
    !destroyed &&
    !host.workerExecutionStopped(taskId);
}

function deliverOperatorAnswer(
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
  if (!run.agentInputs?.some(entry => entry.id === storedId)) {
    const input: AgentInput = isCezar
      ? { id: storedId, parentRunId: taskId, source: 'lifecycle', purpose: 'undelivered-question', text: opts.text, createdAt: new Date().toISOString() }
      : { id: storedId, source: 'agent', parentRunId: supervisorId, text: opts.text, createdAt: new Date().toISOString() };
    context.store.commitAgentInputs(taskId, [...(run.agentInputs ?? []), input]);
  }
  recordQuestionAnswerBinding(context.store, taskId, storedId, pendingSeq);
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

import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { ActiveRun } from '../active-run.ts';
import type { PastedContent } from '../pasted-content.ts';
import type { RunRecord } from '../../runs/store.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import { pendingHumanAskSeq } from './pending-ask-facts.ts';
import { historyDeletionPending } from './run-guards.ts';
import type { RunModuleContext } from './types.ts';
import { questionAnswerInputId, type QuestionAnswerSource, type WorkerQuestions } from './worker-questions.ts';

function answerInputBindingPrefix(answerInputId: string): string {
  return `supervisor-answer-id:${answerInputId}:ask:`;
}

function boundAskSeqForAnswerInput(projectionIds: readonly string[], answerInputId: string): number | undefined {
  const prefix = answerInputBindingPrefix(answerInputId);
  const match = projectionIds.find(id => id.startsWith(prefix));
  if (match === undefined) return undefined;
  const parsed = Number(match.slice(prefix.length));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentInputSchema, type AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { uuidFrom } from '../../core/uuid-from.ts';
import { openTestRunStore } from '../../runs/run-store-open.testkit.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import type { RunStore } from '../../runs/store.ts';
import {
  askClosedEvent,
  closeAsk,
  questionAnswerInputId,
  recordQuestionAnswerBinding,
  retireStaleAnswerContinuation,
  retireStaleQueuedAnswers,
  undeliveredQuestionAnswerId,
  type AskCloseEvent,
} from './pending-question-answer.ts';

/** The stale-answer rule (hearsay-tools/squawk#4779): an answer to a closed ask is stale only when
 *  another input closed it. Every cell runs one answer kind against one way the ask ends, live
 *  (the close's own cleanup) and after a restart before the read (the close was written, the
 *  process died, recovery requeued unread input and ran the guard). */
const closePaths = ['answer-closes', 'other-answer', 'operator-answer', 'finish', 'superseded', 'worker-stopped', 'parent-stopped', 'undeliverable', 'pre-e5-close', 'still-open'] as const;
const answerKinds = ['worker-answer', 'legacy-reply', 'squawk-undelivered', 'operator-continue'] as const;
const modes = ['live', 'restart-before-read'] as const;
type ClosePath = (typeof closePaths)[number];
type AnswerKind = (typeof answerKinds)[number];
type Mode = (typeof modes)[number];

/** Paths whose subject survives: it closed the ask, the ask is open, or the close predates the record. */
const KEPT: ReadonlySet<ClosePath> = new Set(['answer-closes', 'pre-e5-close', 'still-open']);
const SUPERVISOR = '00000000-0000-4000-8000-000000000001';
const OPERATOR_STEP = 'continue-1';
const { agent: AGENT, lifecycle: LIFECYCLE } = agentInputSchema.shape.source.enum;

let dir: string;
let store: RunStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cez-stale-answer-'));
  store = openTestRunStore(join(dir, '.ai/squawk'));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** The production retirement: drop an unread input, or stop awaiting the read of a delivered one. */
function retire(taskId: string, inputId: string): void {
  const input = store.getRun(taskId)?.agentInputs?.find(entry => entry.id === inputId);
  if (!input || input.consumedAt) return;
  if (input.deliveredAt) store.commitAgentInputsUnconfirmed(taskId, [inputId]);
  else store.commitAgentInputs(taskId, (store.getRun(taskId)?.agentInputs ?? []).filter(entry => entry.id !== inputId));
}

function askedTask(): { taskId: string; askSeq: number } {
  const run = store.createRun({ title: 'Asker', workflow: 'quick-task', task: 'ask', runner: 'claude', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
  setRunStatus(store, run.id, RUN_STATUS.waiting);
  store.updateRun(run.id, { supervisorRunId: SUPERVISOR });
  const ask = store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: 'req-1', questions: [{ header: 'Pick', question: 'Which?' }] });
  return { taskId: run.id, askSeq: ask.seq };
}

function legacyReply(taskId: string, askSeq: number, id: string): AgentInput {
  const requestId = uuidFrom(`worker-question:${taskId}:${askSeq}`);
  if (!store.eventLog.hasProjection(taskId, `routed:${askSeq}`)) {
    store.eventLog.appendEvent(taskId, { type: 'worker-question-routed', projectionId: `routed:${askSeq}`, askSeq, messageId: requestId, parentRunId: SUPERVISOR });
  }
  return {
    id, source: AGENT, parentRunId: SUPERVISOR, text: 'legacy reply', createdAt: new Date().toISOString(),
    conversation: { senderRunId: SUPERVISOR, recipientRunId: taskId, kind: 'reply', requestId },
  };
}

/** Queue the subject answer; return its ID. */
function queueSubject(taskId: string, askSeq: number, kind: AnswerKind): string {
  const now = new Date().toISOString();
  if (kind === 'operator-continue') {
    store.updateRun(taskId, { continuationMessage: { id: OPERATOR_STEP, text: 'operator continue', origin: 'human', createdAt: now } });
    recordQuestionAnswerBinding(store, taskId, OPERATOR_STEP, askSeq);
    return OPERATOR_STEP;
  }
  // A worker answer is queued after its binding, as `answerPendingQuestion` queues it.
  if (kind === 'worker-answer') recordQuestionAnswerBinding(store, taskId, questionAnswerInputId(taskId, askSeq), askSeq);
  const input: AgentInput = kind === 'worker-answer'
    ? { id: questionAnswerInputId(taskId, askSeq), source: AGENT, parentRunId: SUPERVISOR, text: 'worker answer', createdAt: now }
    : kind === 'squawk-undelivered'
      ? { id: undeliveredQuestionAnswerId(taskId, askSeq), source: LIFECYCLE, purpose: 'undelivered-question', parentRunId: taskId, text: 'not delivered', createdAt: now }
      : legacyReply(taskId, askSeq, '00000000-0000-4000-8000-00000000000a');
  store.commitAgentInputs(taskId, [...(store.getRun(taskId)?.agentInputs ?? []), input]);
  return input.id;
}

/** What the close's site writes; `undefined` for a pre-E5 close, which carries no record. */
function closeFor(path: ClosePath, askSeq: number, subjectId: string, otherId: string): AskCloseEvent | undefined {
  switch (path) {
    case 'answer-closes': return { type: 'human-input-delivered', askSeq, source: 'parent', closingInputId: subjectId };
    case 'other-answer': return { type: 'human-input-delivered', askSeq, source: 'parent', closingInputId: otherId };
    // A live operator message is not a queued input: it closes with no input ID.
    case 'operator-answer': return { type: 'human-input-delivered', askSeq };
    case 'pre-e5-close': case 'still-open': return undefined;
    default: return { type: 'human-ask-closed', askSeq, reason: path };
  }
}

/** Mark delivered and awaiting the read, as a live delivery leaves an answer before the agent reads it. */
function deliverUnread(taskId: string, inputId: string): void {
  store.commitOutcome(taskId, { kind: 'delivered', inputIds: [inputId], at: new Date().toISOString(), awaitingRead: true });
}

function end(taskId: string, path: ClosePath, mode: Mode, close: AskCloseEvent | undefined, askSeq: number): void {
  if (path === 'still-open') return;
  if (path === 'pre-e5-close') { store.eventLog.appendEvent(taskId, { type: 'human-input-delivered', askSeq, source: 'parent' }); return; }
  if (mode === 'live') { closeAsk(store, retire, taskId, close!); return; }
  // The close was written and the process died before its cleanup: recovery replays unread input.
  store.eventLog.appendEvent(taskId, askClosedEvent(close!));
  store.requeueAwaitingReadInputs(taskId);
}

/** The delivery-time guard each answer kind meets next: the queue, or the continuation launch. */
function guard(taskId: string, kind: AnswerKind): boolean {
  if (kind === 'operator-continue') return retireStaleAnswerContinuation(store, retire, taskId, store.getRun(taskId)?.continuationMessage);
  return retireStaleQueuedAnswers(store, retire, taskId).retiredIds.length > 0;
}

const retiredOutcomes = (taskId: string, inputId: string) =>
  store.eventLog.readEvents(taskId).filter(event => event.type === 'question-answer-retired' && event.inputId === inputId);
const queued = (taskId: string, inputId: string) => store.getRun(taskId)?.agentInputs?.find(input => input.id === inputId);

const matrix = closePaths.flatMap(closePath => answerKinds.flatMap(answerKind => modes.map(mode => ({ closePath, answerKind, mode }))));

describe('stale question-answer rule on the closing input (hearsay-tools/squawk#4779)', () => {
  it.each(matrix)('$answerKind on $closePath ($mode)', ({ closePath, answerKind, mode }) => {
    const { taskId, askSeq } = askedTask();
    const subjectId = queueSubject(taskId, askSeq, answerKind);
    // The winner of `other-answer` is a real second answer, delivered and not yet read.
    const otherId = '00000000-0000-4000-8000-00000000000b';
    if (closePath === 'other-answer') {
      store.commitAgentInputs(taskId, [...(store.getRun(taskId)?.agentInputs ?? []), legacyReply(taskId, askSeq, otherId)]);
      deliverUnread(taskId, otherId);
    }
    if (closePath === 'answer-closes' && answerKind !== 'operator-continue') deliverUnread(taskId, subjectId);

    end(taskId, closePath, mode, closeFor(closePath, askSeq, subjectId, otherId), askSeq);
    guard(taskId, answerKind);
    guard(taskId, answerKind);

    if (KEPT.has(closePath)) {
      expect(retiredOutcomes(taskId, subjectId)).toEqual([]);
      if (answerKind === 'operator-continue') expect(store.getRun(taskId)?.continuationMessage?.id).toBe(OPERATOR_STEP);
      else expect(queued(taskId, subjectId)).toBeDefined();
      // The winner replays after a restart before its read: queued again, to be delivered once.
      if (closePath === 'answer-closes' && answerKind !== 'operator-continue') {
        expect(queued(taskId, subjectId)).toMatchObject(mode === 'live' ? { awaitingRead: true } : {});
        if (mode === 'restart-before-read') expect(queued(taskId, subjectId)?.deliveredAt).toBeUndefined();
      }
      return;
    }
    expect(retiredOutcomes(taskId, subjectId)).toEqual([expect.objectContaining({ inputId: subjectId, askSeq, reason: 'stale_question' })]);
    if (answerKind === 'operator-continue') expect(store.getRun(taskId)?.continuationMessage).toBeUndefined();
    else expect(queued(taskId, subjectId)).toBeUndefined();
    if (closePath === 'other-answer') {
      expect(retiredOutcomes(taskId, otherId)).toEqual([]);
      expect(queued(taskId, otherId)).toBeDefined();
    }
  });
});

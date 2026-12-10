import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { manager, store, until, waitOf, worker } from './worker-wait-claude.testkit.ts';
import { eventsOf, steeringParent, askedPair, answered, questionCardOf, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe("worker questions route to the parent (hearsay-tools/cezarion#505)", { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

it('a supervisor answer unblocks the worker without human input', async () => {
    const f = await askedPair();
    try {
      await f.reply('mock:agent-echo Use the parser');
      await until(() => answered(f.w.id).length === 1);
      expect(answered(f.w.id)[0]).toMatchObject({ askSeq: eventsOf(f.w.id, 'ask.requested')[0]!.seq });
      await until(() => said(f.w.id, 'Use the parser'));
      // hearsay-tools/squawk#5226: the answer submits the worker's question card; it is no agent input.
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOf(f.w.id, f.askSeq)).toMatchObject({ phase: 'submitted', resolvedBy: 'parent', outcomeSummary: 'mock:agent-echo Use the parser' });
      expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.id === f.answerInputId) ?? false).toBe(false);
      expect(eventsOf(f.w.id, 'user-message').some(event => String(event.text).includes('Use the parser'))).toBe(false);
    } finally { f.close(); }
  });

it("retires the answer's wake so later messages still reach the worker", async () => {
    const f = await askedPair();
    try {
      // The answer's turn runs ~25 s, so anything sent now must steer it, not wait it out.
      await f.reply('mock:slow Use the parser');
      await until(() => answered(f.w.id).length === 1);
      expect(waitOf(store.getRun(f.w.id))).toBeUndefined();
      const later = randomUUID();
      await f.service.send(f.parentCaller, { id: later, recipientRunId: f.w.id, kind: 'progress', text: 'mock:agent-echo Also lint', timeoutSeconds: 600 });
      await until(() => !!store.getRun(f.w.id)?.agentInputs?.find(input => input.id === later)?.deliveredAt);
    } finally { f.close(); }
  });

it('progress and follow-ups never answer a pending worker question', async () => {
    const f = await askedPair();
    try {
      const request = randomUUID(); const progress = randomUUID(); const followUp = randomUUID();
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      await f.service.send(f.parentCaller, { id: request, recipientRunId: f.w.id, kind: 'request', text: 'mock:agent-echo Also check lint', timeoutSeconds: 600 });
      await f.service.send(f.parentCaller, { id: progress, recipientRunId: f.w.id, kind: 'progress', text: 'mock:agent-echo Still thinking', timeoutSeconds: 600 });
      await f.service.send(f.parentCaller, { id: followUp, recipientRunId: f.w.id, kind: 'follow-up', requestId: request, text: 'mock:agent-echo Only src', timeoutSeconds: 600 });
      manager.deliverConversationInput(f.w.id);
      // hearsay-tools/squawk#5226: the question is a blocking card, and the card barrier holds the
      // parent's messages until it closes. None of them answers it: the card stays open.
      const beside = () => store.getRun(f.w.id)?.agentInputs?.filter(input => [request, progress, followUp].some(id => id === input.id)) ?? [];
      expect(beside()).toHaveLength(3);
      expect(beside().some(input => !!input.deliveredAt)).toBe(false);
      expect(answered(f.w.id)).toEqual([]);
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOf(f.w.id, f.askSeq)?.phase).toBe('open');
      expect(store.getRun(f.w.id)?.status).toBe('waiting');
      // The answer closes the card, and the held messages follow it.
      await f.reply('mock:agent-echo Use the parser');
      await until(() => answered(f.w.id).length === 1);
      await until(() => beside().length === 3 && beside().every(input => !!input.deliveredAt));
      await until(() => said(f.w.id, 'Only src'));
      expect(answered(f.w.id)).toHaveLength(1);
    } finally { f.close(); }
  });

// hearsay-tools/cezarion#1235: the worker's question reaches the parent's inbox while the parent's
  // own question is pending, and that question stays the human's to answer. hearsay-tools/squawk#5226:
  // the parent's question is a blocking card, so the notice waits behind it and follows its answer.
  it("holds a worker question behind the parent's own question card, which stays answerable", async () => {
    const p = await steeringParent('mock:cezar-ask'); await until(() => eventsOf(p.id, 'ask.requested').length === 1 && store.getRun(p.id)?.status === 'waiting');
    const parentAskSeq = eventsOf(p.id, 'ask.requested')[0]!.seq;
    const w = await worker(p.id, 'mock:cezar-ask'); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1);
    const questionId = String(eventsOf(w.id, 'supervisor-question-notified')[0]!.noticeId);
    const question = () => store.getRun(p.id)?.agentInputs?.find(input => input.id === questionId);
    expect(question()).toBeDefined();
    expect(question()?.deliveredAt).toBeUndefined();
    expect(eventsOf(p.id, 'human-input-delivered')).toEqual([]);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(questionCardOf(p.id, parentAskSeq)?.phase).toBe('open');
    expect(manager.answerPendingQuestion(p.id, { askSeq: parentAskSeq, text: 'Vitest', source: 'user' })).toMatchObject({ ok: true, askSeq: parentAskSeq });
    await until(() => eventsOf(p.id, 'human-input-delivered').length === 1);
    const human = eventsOf(p.id, 'human-input-delivered');
    expect(human).toEqual([expect.objectContaining({ askSeq: parentAskSeq, source: 'human', answer: 'Vitest' })]);
    await until(() => !!question()?.deliveredAt);
  });

it('refuses a second answer to an answered question with stale_question', async () => {
    const f = await askedPair();
    try {
      await f.reply('mock:agent-echo Use the parser');
      await until(() => answered(f.w.id).length === 1);
      await expect(f.reply('mock:agent-echo Use the lexer')).rejects.toSatisfy(error =>
        error instanceof DelegationPolicyError && error.code === 'stale_question');
      expect(answered(f.w.id)).toHaveLength(1);
    } finally { f.close(); }
  });
});

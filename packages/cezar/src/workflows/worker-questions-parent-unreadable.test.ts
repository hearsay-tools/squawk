import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { uuidFrom } from '../core/uuid-from.ts';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { eventCheckpoint, manager, restart, root, store, until } from './worker-wait-claude.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { eventsOf, squawkAnswered, noHumanCard, askedPair, routedAskPair, said, queueAcceptedAnswer, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe("worker questions route to the parent (hearsay-tools/cezarion#505)", { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

// The worker's own routing marker keeps the question the parent's when the parent's ledger cannot
  // be read; recovery cannot route it there again, so Squawk answers it and no human does.
  it('answers a routed question for the parent when the parent record cannot be read after a restart', async () => {
    const f = await askedPair();
    f.close();
    const askSeq = eventsOf(f.w.id, 'ask.requested')[0]!.seq;
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = 'unknown-status';
    await restart(false, disk, events);
    expect(store.isUnreadable(f.p.id)).toBe(true);
    // The mock asks again after the answer; each question it raises gets Squawk's answer.
    await until(() => squawkAnswered(f.w.id).length >= 1);
    expect(eventsOf(f.w.id, 'worker-question-undelivered')[0]).toMatchObject({ askSeq, reason: 'the parent record cannot be read' });
    expect(squawkAnswered(f.w.id)[0]).toMatchObject({ askSeq });
    expect(eventsOf(f.w.id, 'human-input-delivered').filter(event => event.source !== 'cezar')).toEqual([]);
    noHumanCard(f.w.id);
  });

// A reply the parent sent before its record became unreadable is retired before Squawk answers, so
  // the worker takes one answer: neither bundled with Squawk's nor replayed after it. An answer to a
  // question card never queues (hearsay-tools/squawk#5226); a pre-E5 routed fold ask still takes one.
  it('retires an accepted supervisor answer to a routed fold ask before answering for a parent whose record cannot be read', async () => {
    const f = await routedAskPair();
    f.close();
    const id = f.answerInputId;
    queueAcceptedAnswer(f, 'mock:agent-echo Use the parser');
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = 'unknown-status';
    await restart(false, disk, events);
    await until(() => squawkAnswered(f.w.id).length >= 1);
    expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.id === id) ?? false).toBe(false);
    expect(said(f.w.id, 'Use the parser')).toBe(false);
    expect(eventsOf(f.w.id, 'human-input-delivered').filter(event => event.source === 'parent')).toEqual([]);
    noHumanCard(f.w.id);
  });

// A legacy reply a live inbox claim holds cannot be retired; Squawk does not answer beside it. A
  // legacy reply answers a pre-E5 routed fold ask (hearsay-tools/squawk#5226).
  it('does not answer for an unreadable parent while a claimed legacy reply stays queued', async () => {
    const f = await routedAskPair();
    try {
      const legacyQuestionId = f.questionId;
      const replyId = randomUUID();
      const now = new Date().toISOString();
      store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), {
        id: replyId, source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id, text: 'mock:hold', createdAt: now,
        conversation: { senderRunId: f.p.id, recipientRunId: f.w.id, kind: 'reply', requestId: legacyQuestionId },
      }]);
      store.claimInboxInputs(f.w.id, [replyId], { receiptId: randomUUID(), generation: randomUUID(), expiresAt: new Date(Date.now() + 120_000).toISOString() });
      vi.spyOn(store, 'isUnreadable').mockImplementation(id => id === f.p.id);
      await manager.recover(f.p.id);
      expect(store.getRun(f.w.id)?.agentInputs?.find(input => input.id === replyId)?.inboxClaim).toBeDefined();
      expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.purpose === 'undelivered-question') ?? false).toBe(false);
      expect(eventsOf(f.w.id, 'worker-question-undelivered')).toEqual([]);
    } finally { vi.restoreAllMocks(); f.close(); }
  });

it('allows a direct operator answer to a supervised question card even when the parent record cannot be read (P2 Option 1)', async () => {
    const f = await askedPair();
    try {
      const getRun = store.getRun.bind(store);
      vi.spyOn(store, 'getRun').mockImplementation(id => id === f.p.id ? undefined : getRun(id));
      vi.spyOn(store, 'isUnreadable').mockImplementation(id => id === f.p.id);
      // hearsay-tools/squawk#5226: the operator answers the question card by its askSeq.
      expect(manager.answerPendingQuestion(f.w.id, { askSeq: f.askSeq, text: 'mock:agent-echo human answer', source: 'user' })).toMatchObject({ ok: true, askSeq: f.askSeq });
      await until(() => eventsOf(f.w.id, 'human-input-delivered').length === 1);
      expect(eventsOf(f.w.id, 'human-input-delivered')[0]).toMatchObject({ askSeq: f.askSeq, source: 'human' });
    } finally { vi.restoreAllMocks(); f.close(); }
  });

// Squawk's answer queued for a routed question still answers it once the parent's ledger reads
  // again (here it always reads): the parent-reply lookup must not hide it. Squawk's answer to a
  // question card submits it (hearsay-tools/squawk#5226); a pre-E5 routed fold ask still queues one.
  it("delivers Squawk's queued answer to a routed question whose parent reads", async () => {
    const f = await routedAskPair();
    try {
      const askSeq = f.askSeq;
      // The lifecycle answer was committed before the parent became readable again.
      store.commitOutcome(f.w.id, { kind: 'charged', automaticWakes: 1 }, { enqueue: [{
        id: uuidFrom(`undelivered-question:${f.w.id}:${askSeq}`), source: 'lifecycle', purpose: 'undelivered-question',
        parentRunId: f.w.id, text: 'Choice: mock:hold', createdAt: new Date().toISOString(),
      }] });
      expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.purpose === 'undelivered-question' && !input.deliveredAt)).toBe(true);
      manager.deliverConversationInput(f.w.id);
      await until(() => squawkAnswered(f.w.id).length === 1);
      expect(squawkAnswered(f.w.id)[0]).toMatchObject({ askSeq });
      noHumanCard(f.w.id);
    } finally { f.close(); }
  });
});

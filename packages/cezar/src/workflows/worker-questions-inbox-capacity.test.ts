import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { fixtureUpdateRun, manager, root, store, until, worker } from './worker-wait-claude.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { eventsOf, steeringParent, askedPair, answered, said, fillConversation, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('supervised task question inbox capacity (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('notifies the supervisor even when the family conversation ledger is full because questions no longer write to the ledger', async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-ask');
    fillConversation(p.id, w.id, 1024);
    manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1);
    expect(eventsOf(w.id, 'worker-question-undelivered')).toEqual([]);
  });

  it("admits a supervisor answer even when the worker's inbox is full with 32 held inputs", async () => {
    const f = await askedPair();
    try {
      const progress = () => f.service.send(f.parentCaller, { id: randomUUID(), recipientRunId: f.w.id, kind: 'progress', text: 'mock:agent-echo more', timeoutSeconds: 600 });
      const capacity = (error: unknown) => error instanceof DelegationPolicyError && error.code === 'capacity_limit';
      const now = new Date().toISOString();
      const held = Array.from({ length: 32 }, () => ({ id: randomUUID(), source: 'lifecycle' as const, parentRunId: f.p.id, text: 'mock:ack-only held', createdAt: now }));
      fixtureUpdateRun(f.w.id, { agentInputs: [...(store.getRun(f.w.id)?.agentInputs ?? []), ...held] });
      expect(store.getRun(f.w.id)?.agentInputs?.filter(input => !input.deliveredAt)).toHaveLength(32);
      await expect(progress()).rejects.toSatisfy(capacity);
      await f.reply('mock:agent-echo Use the parser');
      await until(() => answered(f.w.id).length === 1);
      await until(() => said(f.w.id, 'Use the parser'));
      await until(() => held.every(entry => !!store.getRun(f.w.id)?.agentInputs?.find(input => input.id === entry.id)?.consumedAt));
      // hearsay-tools/squawk#5226: the answer submits the question card, so no inbox slot admits it.
      const disk = (readPersistedRuns(join(root, '.ai/squawk')) as Array<typeof f.p>).find(run => run.id === f.w.id);
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(disk?.cards?.find(card => card.payload.askSeq === f.askSeq)).toMatchObject({ kind: 'question', phase: 'submitted', resolvedBy: 'parent' });
      expect(disk?.agentInputs?.some(input => input.id === f.answerInputId) ?? false).toBe(false);
      expect(answered(f.w.id)).toHaveLength(1);
    } finally { f.close(); }
  });

  it('admits the supervisor answer even when steering filled the worker inbox', async () => {
    const f = await askedPair();
    try {
      const steer = () => manager.steerWorker(f.w.id, { id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id, text: 'mock:agent-echo steer', createdAt: new Date().toISOString() });
      for (let i = 0; i < 32; i++) steer();
      expect(() => steer()).toThrow(expect.objectContaining({ code: 'capacity_limit' }));
      await f.reply('mock:agent-echo Use the parser');
      await until(() => answered(f.w.id).length === 1);
    } finally { f.close(); }
  });
});

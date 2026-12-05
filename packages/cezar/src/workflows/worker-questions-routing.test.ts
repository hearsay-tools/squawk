import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { describe, expect, it, vi } from 'vitest';
import { delegatingParent, manager, store, until, worker } from './worker-wait-claude.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { questionNoticeId } from './run/worker-questions.ts';
import { conversationOf, eventsOf, fillInbox, squawkAnswered, noHumanCard, steeringParent, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('supervised task questions notify the supervisor (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it("sends a worker's squawk_ask question to its active supervisor as a lifecycle inbox notice without writing to the conversation ledger", async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-ask'); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1);
    const ask = eventsOf(w.id, 'ask.requested')[0]!;
    const notified = eventsOf(w.id, 'supervisor-question-notified')[0]!;
    const expectedNoticeId = questionNoticeId(w.id, ask.seq);
    expect(notified).toMatchObject({ askSeq: ask.seq, supervisorRunId: p.id, noticeId: expectedNoticeId });
    // Zero conversation ledger writes for new supervised questions.
    expect(conversationOf(p.id)?.messages ?? []).toEqual([]);
    expect(eventsOf(w.id, 'worker-question-routed')).toEqual([]);
    const notice = store.getRun(p.id)?.agentInputs?.find(input => input.id === expectedNoticeId);
    expect(notice).toMatchObject({ id: expectedNoticeId, source: 'lifecycle', parentRunId: p.id });
    expect(notice?.conversation).toBeUndefined();
    expect(notice?.purpose).toBeUndefined();
    expect(notice?.text).toContain(`worker answer ${w.id} --ask ${ask.seq}`);
    await until(() => store.getRun(w.id)?.status === 'waiting');
  });

  it('answers the worker for the supervisor when the supervisor inbox is full (32 undelivered)', async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    fillInbox(p.id);
    const w = await worker(p.id, 'mock:cezar-ask'); manager.enqueueOwnedRun(w.id);
    await until(() => squawkAnswered(w.id).length === 1);
    const askSeq = eventsOf(w.id, 'ask.requested')[0]!.seq;
    expect(eventsOf(w.id, 'worker-question-undelivered')).toEqual([expect.objectContaining({ askSeq, reason: 'the supervisor inbox is full' })]);
    expect(squawkAnswered(w.id)[0]).toMatchObject({ askSeq });
    noHumanCard(w.id);
    expect(eventsOf(w.id, 'supervisor-question-notified')).toEqual([]);
  });

  it('keeps an existing supervisor notice ID without overwriting a peer message that already took that ID', async () => {
    const { p, service, callerFor } = await delegatingParent({ permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-ask');
    const facts = store.transcriptFacts.transcriptFacts.bind(store.transcriptFacts);
    const route = vi.spyOn(store.transcriptFacts, 'transcriptFacts').mockImplementation(id => {
      const value = facts(id);
      const { pendingAsk: _pendingAsk, ...withoutAsk } = value;
      return id === w.id ? withoutAsk : value;
    });
    manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'ask.requested').length === 1);
    const askSeq = eventsOf(w.id, 'ask.requested')[0]!.seq;
    const id = questionNoticeId(w.id, askSeq);
    const peer = store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(store, peer.id, RUN_STATUS.running, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    await service.send(callerFor(peer.id), { id, recipientRunId: p.id, kind: 'progress', text: 'Peer progress first', timeoutSeconds: 600 });
    expect(eventsOf(w.id, 'supervisor-question-notified')).toEqual([]);
    route.mockRestore();
    await manager.recover(p.id);
    // The peer's message stays untouched in the supervisor's inbox.
    expect(store.getRun(p.id)?.agentInputs?.filter(input => input.id === id)).toEqual([
      expect.objectContaining({ text: 'Peer progress first', conversation: expect.objectContaining({ senderRunId: peer.id, relationship: 'peer' }) })]);
  });
});

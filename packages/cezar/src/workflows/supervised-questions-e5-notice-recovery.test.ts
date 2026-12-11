import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { describe, expect, it, vi } from 'vitest';
import { questionNoticeId } from './run/worker-questions.ts';
import { closeQuestionCard } from './run/question-cards.ts';
import { delegatingParent, eventCheckpoint, manager, restart, store, until, work, worker } from './worker-wait-claude.testkit.ts';
import { eventsOf, questionCardOf, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('E5 S5 supervisor question notices after a crash (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('retires the unread notice of an ask that closed before a crash skipped its retirement, without waking the supervisor', async () => {
    const { p, close } = await delegatingParent({ task: 'mock:hold', permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    // The supervisor's session takes nothing, so its copy of the notice stays unread.
    vi.spyOn([...work.liveSessions][0]!, 'sendAgentMessage').mockReturnValue(false);
    const w = await worker(p.id, 'mock:cezar-ask');
    manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1 && store.getRun(w.id)?.status === 'waiting');
    const askSeq = Number(eventsOf(w.id, 'supervisor-question-notified')[0]!.askSeq);
    const noticeId = questionNoticeId(w.id, askSeq);
    expect(store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId && !input.deliveredAt)).toBe(true);
    // The state a crash leaves between the close and the notice retirement: the question card
    // answered (hearsay-tools/squawk#5226: the question is a card), and the notice still unread.
    const card = questionCardOf(w.id, askSeq)!;
    expect(closeQuestionCard(store, undefined, w.id, card.id, { phase: 'submitted', resolvedBy: 'operator', answer: 'Vitest', barrier: 'outcome' })).toBeDefined();
    expect(store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId && !input.deliveredAt)).toBe(true);
    close();
    await restart(false, undefined, eventCheckpoint());
    // Removed, not marked unconfirmed: only a notice never delivered is deleted, so it woke no one.
    await until(() => !store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId));
    await until(() => store.getRun(p.id)?.status === 'waiting');
    expect(store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId) ?? false).toBe(false);
  });
});

import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eventCheckpoint, manager, restart, root, store, until } from './worker-wait-claude.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { closedAs, noHumanCard, askedPair, answered, routedAskPair, said, expectSettledParentRefusal, queueAcceptedAnswer, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('supervised task question recovery (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('closes a supervised question on recovery when the supervisor was cancelled before the crash', async () => {
    const f = await askedPair();
    f.close();
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = 'cancelled';
    await restart(false, disk, events);
    await until(() => closedAs(f.w.id).length === 1 && store.getRun(f.w.id)?.status === 'cancelled' && !manager.isActive(f.w.id));
    expect(closedAs(f.w.id)).toEqual(['parent-stopped']);
    noHumanCard(f.w.id);
    expectSettledParentRefusal(f.w.id, f.p.id, 'cancelled');
  });

  it('closes a supervised question on recovery when the supervisor failed, and keeps the worker', async () => {
    const f = await askedPair();
    f.close();
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = 'failed';
    await restart(false, disk, events);
    await until(() => closedAs(f.w.id).length === 1);
    expect(closedAs(f.w.id)).toEqual(['parent-stopped']);
    noHumanCard(f.w.id);
    expect(store.getRun(f.w.id)?.status).not.toBe('cancelled');
  });

  // An answer to a question card submits it and never queues (hearsay-tools/squawk#5226); a
  // pre-E5 routed fold ask, which recovery keeps on its legacy path, still takes a queued answer.
  it('answers the worker after a crash between accepting the supervisor answer and delivering it', async () => {
    const f = await routedAskPair();
    f.close();
    queueAcceptedAnswer(f, 'mock:agent-echo Use the parser');
    await restart(false, undefined, eventCheckpoint());
    await until(() => answered(f.w.id).length === 1);
    await until(() => said(f.w.id, 'Use the parser'));
  });

  // The queued answer exists only for a fold ask (hearsay-tools/squawk#5226): a pre-E5 routed one.
  it('closes a supervised question on recovery when an accepted supervisor answer waited and the supervisor was cancelled', async () => {
    const f = await routedAskPair();
    f.close();
    queueAcceptedAnswer(f, 'mock:agent-echo Use the parser');
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = 'cancelled';
    await restart(false, disk, events);
    await until(() => closedAs(f.w.id).length === 1 && store.getRun(f.w.id)?.status === 'cancelled' && !manager.isActive(f.w.id));
    expect(closedAs(f.w.id)).toEqual(['parent-stopped']);
    expect(answered(f.w.id)).toEqual([]);
    expect(said(f.w.id, 'Use the parser')).toBe(false);
    expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.id === f.answerInputId) ?? false).toBe(false);
    noHumanCard(f.w.id);
  });
});

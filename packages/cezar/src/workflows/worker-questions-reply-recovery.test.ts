import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eventCheckpoint, manager, restart, root, store, until } from './worker-wait-claude.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { closedAs, noHumanCard, askedPair, answered, said, expectSettledParentRefusal, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('supervised task question recovery (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('closes a supervised question on recovery when the supervisor was cancelled before the crash', async () => {
    const f = await askedPair();
    f.close();
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/cezar')) as Array<{ id: string; status: string }>;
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
    const disk = readPersistedRuns(join(root, '.ai/cezar')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = 'failed';
    await restart(false, disk, events);
    await until(() => closedAs(f.w.id).length === 1);
    expect(closedAs(f.w.id)).toEqual(['parent-stopped']);
    noHumanCard(f.w.id);
    expect(store.getRun(f.w.id)?.status).not.toBe('cancelled');
  });

  it('answers the worker after a crash between accepting the supervisor answer and delivering it', async () => {
    const f = await askedPair();
    f.close();
    const now = new Date().toISOString();
    store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), {
      id: f.answerInputId, source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id,
      text: 'mock:agent-echo Use the parser', createdAt: now,
    }]);
    await restart(false, undefined, eventCheckpoint());
    await until(() => answered(f.w.id).length === 1);
    await until(() => said(f.w.id, 'Use the parser'));
  });

  it('closes a supervised question on recovery when an accepted supervisor answer waited and the supervisor was cancelled', async () => {
    const f = await askedPair();
    f.close();
    const now = new Date().toISOString();
    store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), {
      id: f.answerInputId, source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id,
      text: 'mock:agent-echo Use the parser', createdAt: now,
    }]);
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/cezar')) as Array<{ id: string; status: string }>;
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

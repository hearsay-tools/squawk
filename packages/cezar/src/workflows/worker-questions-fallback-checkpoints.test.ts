import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { eventCheckpoint, manager, restart, root, store, until, work, worker } from './worker-wait-claude.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { WAIT_KIND, WAIT_VIA, WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { eventsOf, idleWorker, steeringParent, steer, expectFallbackIntact, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('fallback question checkpoints (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('a refused Continue leaves the fallback question and its wait intact', async () => {
    const f = await idleWorker();
    const isActive = manager.isActive.bind(manager);
    const inactive = vi.spyOn(manager, 'isActive').mockImplementation(id => id !== f.w.id && isActive(id));
    expect(manager.continueRun(f.w.id, { text: 'mock:hold' })).toEqual({ ok: false, error: 'cannot continue a waiting run' });
    inactive.mockRestore();
    expectFallbackIntact(f, [expect.objectContaining({ kind: WAIT_KIND.human, source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'], askSeq: f.askSeq })]);
    manager.requestWorkerStop(f.w.id); expect(await manager.awaitRunTermination(f.w.id, 15_000)).toBe(true);
    await until(() => store.getRun(f.p.id)?.status === 'waiting' && eventsOf(f.w.id, 'human-ask-closed').length === 1);
    store.commitRootFinishIntent(f.p.id);
    const waits = structuredClone(store.getRun(f.w.id)?.waits);
    expect(manager.continueRun(f.w.id, { text: 'mock:hold' }, true)).toEqual({ ok: false, error: 'parent finish is pending' });
    expectFallbackIntact(f, waits, true);
  });

  it('a Continue refused at its checkpoint leaves the fallback question and its wait intact', async () => {
    const f = await idleWorker();
    manager.requestWorkerStop(f.w.id); expect(await manager.awaitRunTermination(f.w.id, 15_000)).toBe(true);
    await until(() => eventsOf(f.w.id, 'human-ask-closed').length === 1);
    const waits = structuredClone(store.getRun(f.w.id)?.waits);
    const fail = vi.spyOn(store, 'commitWorkerContinuation').mockImplementationOnce(() => { throw Error('disk full'); });
    expect(manager.continueRun(f.w.id, { text: 'mock:hold' }, true)).toEqual({ ok: false, error: 'the resume could not be saved (disk full)', next: 'retry the same command' });
    expect(fail).toHaveBeenCalledTimes(1);
    expectFallbackIntact(f, waits, true);
    await until(() => !manager.isActive(f.w.id));
  });

  it('a failed retire write leaves the fallback question pending, and recovery supersedes it', async () => {
    const p = await steeringParent();
    await until(() => store.getRun(p.id)?.status === 'waiting');
    expect(work.liveSessions.size).toBe(1);
    const [parentSession] = work.liveSessions;
    const refuseInput = vi.spyOn(parentSession!, 'sendAgentMessage').mockReturnValue(false);
    const w = await worker(p.id); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1 && store.getRun(w.id)?.status === 'waiting');
    const f = { p, w, askSeq: eventsOf(w.id, 'ask.requested')[0]!.seq, requestId: String(eventsOf(w.id, 'supervisor-question-notified')[0]!.noticeId) };
    const commitInputs = store.commitAgentInputs.bind(store);
    let retirementFailed = false;
    const fail = vi.spyOn(store, 'commitAgentInputs').mockImplementation((id, inputs) => {
      if (id === f.p.id && !retirementFailed) { retirementFailed = true; throw Error('disk full'); }
      return commitInputs(id, inputs);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const question = store.getRun(p.id)?.agentInputs?.find(input => input.id === f.requestId);
    expect(question).toBeDefined();
    expect(question?.consumedAt).toBeUndefined();
    expect(steer(f.w.id, f.p.id, 'mock:agent-echo Also lint').result).toBe('queued');
    await until(() => retirementFailed);
    fail.mockRestore();
    refuseInput.mockRestore();
    expect(eventsOf(f.w.id, 'human-ask-closed')).toEqual([]);
    expect(store.transcriptFacts.transcriptFacts(f.w.id).pendingAsk?.seq).toBe(f.askSeq);
    expect(store.getRun(f.w.id)?.waits).toEqual([expect.objectContaining({ via: WAIT_VIA['no-wait'], askSeq: f.askSeq })]);
    store.persistence.flush();
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    await restart(false, disk, eventCheckpoint());
    expect(eventsOf(f.w.id, 'human-ask-closed')).toEqual([expect.objectContaining({ askSeq: f.askSeq, reason: 'superseded' })]);
    const remaining = store.getRun(f.p.id)?.agentInputs?.find(input => input.id === f.requestId);
    expect(!remaining || !!remaining.consumedAt || (!!remaining.deliveredAt && !remaining.awaitingRead)).toBe(true);
  });
});

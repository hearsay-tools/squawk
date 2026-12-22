import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import * as gitWorktree from '../git-worktree.ts';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type RunRecord } from '../runs/store.ts';
import { manager, parent, restart, root, store, until, work } from './worker-wait-claude.testkit.ts';
import { setRunStatus, readPersistedRuns } from '../runs/run-store.testkit.ts';
import { openQuestionCards, questionCardAskSeq } from './run/question-cards.ts';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { useWorkerCapacityFixture } from './worker-wait-capacity.testkit.ts';
import { submitAsShown } from './run/submit-card.testkit.ts';

sealTestRunners();

describe("worker waits through RunManager", { timeout: 30_000 }, () => {
  useWorkerCapacityFixture();

it.each(['delayed diff', 'failed diff'])('cancellation retires pending Finish after %s and preserves human Continue across restart', async mode => {
    const p = await parent(); await until(() => store.getRun(p.id)?.status === 'waiting'); await restart();
    const diff = gitWorktree.worktreeDiff;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const delayedDiff = vi.spyOn(gitWorktree, 'worktreeDiff').mockImplementation(async (...args) => {
      if (mode === 'delayed diff') await gate;
      return diff(...args);
    });
    let completion: Promise<unknown> | undefined;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      if (mode === 'failed diff') store.updateRun(p.id, { baseBranch: 'nonexistent-ref' });
      expect(manager.finish(p.id)).toBe(true);
      expect(delayedDiff).toHaveBeenCalled();
      completion = Promise.allSettled([...work.pending.keys()]);
      if (mode === 'failed diff') await until(() => warn.mock.calls.length > 0);
      expect(manager.cancel(p.id)).toBe(true);
      // Read disk without flush: cancellation and retirement are one durable checkpoint.
      const disk = (readPersistedRuns(join(root, '.ai/squawk')) as RunRecord[]).find(run => run.id === p.id)!;
      expect(disk.status).toBe('cancelled');
      expect(disk.delegation).not.toHaveProperty('finishRequestedAt');
      release(); await completion?.catch(() => {});
      expect(store.getRun(p.id)?.status).toBe('cancelled');
      expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([]);
      store.updateRun(p.id, { baseBranch: 'main' });
      await restart();
      expect(manager.continueRun(p.id, { text: 'actual human answer mock:hold' }).ok).toBe(true);
      await until(() => store.getRun(p.id)?.status === 'waiting');
    } finally { release(); await completion?.catch(() => {}); warn.mockRestore(); delayedDiff.mockRestore(); }
  });

it('restart durably reconciles cancelled roots with superseded Finish intent', async () => {
    const p = await parent('mock:cezar-ask'); await until(() => store.getRun(p.id)?.status === 'waiting'); await restart();
    store.commitRootFinishIntent(p.id);
    setRunStatus(store, p.id, RUN_STATUS.cancelled, { finishedAt: new Date().toISOString() });
    store.persistence.flush(); const checkpoint = readPersistedRuns(join(root, '.ai/squawk'));
    await restart(false, checkpoint);
    expect(store.getRun(p.id)?.status).toBe('cancelled');
    const disk = (readPersistedRuns(join(root, '.ai/squawk')) as RunRecord[]).find(run => run.id === p.id)!;
    expect(disk.delegation).not.toHaveProperty('finishRequestedAt');
    expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([]);
    // hearsay-tools/squawk#5226: the question is a blocking card, which a bare Continue cannot pass.
    // The user's answer on the card submits it; a cancelled root is not woken by its barrier, so
    // the human's Continue reopens it, now that no question is open.
    expect(manager.continueRun(p.id)).toMatchObject({ ok: false, error: 'pending blocking card' });
    const [question, ...more] = openQuestionCards(store.getRun(p.id));
    expect(more).toEqual([]);
    const askSeq = questionCardAskSeq(question!);
    expect(await submitAsShown(manager, store, p.id, question!.id, { q_0: 'Vitest' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, card: { outcomeSummary: 'Library: Vitest' } });
    expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, source: 'human' })]);
    expect(manager.continueRun(p.id, { text: 'actual human follow-up mock:hold' }).ok).toBe(true);
    await until(() => manager.isActive(p.id) && store.getRun(p.id)?.status !== RUN_STATUS.cancelled);
  });
});

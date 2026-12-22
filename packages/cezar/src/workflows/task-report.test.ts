import '../server/start-task-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { claudeRunner } from '../runners/claude/definition.ts';
import { manager, store, toolGenerationOf, until, useWorkerWaitFixture, worker } from './worker-wait-claude.testkit.ts';
import { handlers, heldParent } from './worker-waits-shared.testkit.ts';

sealTestRunners(claudeRunner);

const signal = () => new AbortController().signal;
const report = (runId: string, headline: string) => handlers(runId).report!({ headline }, signal());

describe('squawk_report in a live session (hearsay-tools/squawk#5690)', () => {
  useWorkerWaitFixture({});
  afterEach(() => { vi.restoreAllMocks(); });

  it('stores the report and changes no wait, card or run state, and ends no turn', async () => {
    const { run, release } = await heldParent();
    const owned = await worker(run.id);
    await manager.registerWait(run.id, { kind: WAIT_KIND.timer, seconds: 600, note: 'later' }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id));
    await handlers(run.id).action!({ action: 'set', kind: 'manual', title: 'Restart the lab host' }, signal());
    const before = structuredClone(store.getRun(run.id)!);
    expect(before.cards).toHaveLength(1);

    expect(await report(run.id, 'The worker is running')).toMatchObject({ ok: true });

    const { report: stored, ...after } = store.getRun(run.id)!;
    expect(stored).toMatchObject({ headline: 'The worker is running', fingerprint: { workers: [{ id: owned.id, status: RUN_STATUS.queued }] } });
    expect(after).toEqual(before);
    expect(manager.isActive(run.id)).toBe(true);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
  });

  it('squawk_done without a report is accepted and names squawk_report; the report then keeps the done', async () => {
    const { run, release } = await heldParent();
    const accepted = await handlers(run.id).finishTurn({ summary: 'Shipped' }, signal());
    expect(accepted).toMatchObject({ ok: true, completes: 'task', reminder: expect.stringContaining('squawk_report') });
    const done = store.getRun(run.id)?.doneAccepted;

    expect(await report(run.id, 'Shipped and merged')).toMatchObject({ ok: true });
    expect(store.getRun(run.id)?.doneAccepted).toEqual(done);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.done);
    expect(store.getRun(run.id)?.report?.headline).toBe('Shipped and merged');
  });
});

// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-contract';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import { observedResult, RETENTION_RUN_RULE } from '@open-mercato/cezar-contract/run-predicates';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { buildActivityProject } from '../features/activity/read-model.ts';
import { projectListRow, projectStatus } from '../task-cli/projections.ts';
import { matchTaskWait } from '../workflows/run/task-wait-match.ts';
import { overwriteRunColumns, setRunStatus } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';
import { encodeRunRow } from './run-row.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const CARD_OPEN: SupervisorCard['phase'] = 'open';
const makeCard = (n: number, extra: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id: UUID(n),
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: `Action ${n}`,
  payload: {},
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T10:00:00.000Z',
  createdByRunId: UUID(1),
  ...extra,
});

describe('Supervisor Cards attention, projections, and 5 archive paths', () => {
  let dir: string;
  let store: RunStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-card-archive-'));
    store = RunStore.open(dir, { keepLive: true });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function attachWorker(root: RunRecord, extra: { cards?: SupervisorCard[] } = {}): RunRecord {
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, {
      supervisorRunId: root.id,
      delegation: {
        role: 'worker', parentRunId: root.id, permissions: [],
        workspace: { ownerRunId: worker.id, resourceId: UUID(90), kind: 'owned-isolated', path: dir, branch: 'b', baselineSha: 'a'.repeat(40) },
      },
      ...extra,
    });
    setRunStatus(store, worker.id, RUN_STATUS.done);
    return store.getRun(worker.id)!;
  }

  it('reports each change of the open cards once, moves the task state only with the run, updates Activity/CLI, and keeps task wait quiet for non-blocking cards', async () => {
    const changes: string[] = [];
    store.lifecycle.subscribe({
      'run.attention-changed': ({ run: { title }, previous, current }) => {
        changes.push(`${title}: ${previous.taskState}/${previous.openCardCount} -> ${current.taskState}/${current.openCardCount}`);
      },
    });

    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    const c1 = makeCard(1);
    store.updateRun(run.id, { cards: [c1] });
    store.updateRun(run.id, { cards: [c1, makeCard(2)] });
    // One write that moves the status and opens the first card is one change.
    const runBoth = store.createRun({ title: 'both', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, runBoth.id, RUN_STATUS.running);
    setRunStatus(store, runBoth.id, RUN_STATUS.done, { cards: [makeCard(4)] });
    expect(changes).toEqual([
      'root: undefined/0 -> running/0',
      'root: running/0 -> running/1',
      'root: running/1 -> running/2',
      'both: undefined/0 -> running/0',
      'both: running/0 -> done/1',
    ]);

    const current = store.getRun(run.id)!;
    expect(deriveAttention(current).rung).toBe('running');
    expect(matchTaskWait({ run: current, unreadable: false, executionEnded: false }, ['attention']).state).toBe('pending');
    expect(matchTaskWait({ run: { ...current, cards: [makeCard(3, { blocking: true })] }, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({ state: 'matched', reason: 'attention' });

    expect(projectStatus(current as unknown as ApiRun, 'http://x')).toMatchObject({ openCardCount: 2, openCards: [expect.objectContaining({ id: c1.id }), expect.any(Object)] });
    expect(projectListRow(current as unknown as ApiRun)).toMatchObject({ openCardCount: 2 });

    // Activity admits unarchived done roots with open cards
    setRunStatus(store, run.id, RUN_STATUS.done);
    const activity = buildActivityProject(
      { projectId: 'p1', name: 'P1', loaded: { store, isActive: () => false } },
      {},
      { now: Date.now() },
    );
    expect(activity.project.tasks.find((t) => t.runId === run.id)?.openCards).toHaveLength(2);
  });

  it('archives a listed read parent with its unread worker, never a worker alone or a family with a card blocker', () => {
    const parent = () => {
      const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
      setRunStatus(store, run.id, RUN_STATUS.done, { finishedAt: '2026-01-01T00:00:00.000Z' });
      store.readFlags.setRead(run.id);
      return run;
    };
    const listed = parent(), hidden = parent(), opened = parent(), pending = parent();
    const worker = attachWorker(listed), alone = attachWorker(hidden);
    store.updateRun(worker.id, { finishedAt: '2026-01-02T00:00:00.000Z' });
    store.readFlags.setRead(alone.id);
    const ids = [listed.id, alone.id, opened.id, pending.id];
    store.updateRun(opened.id, { cards: [makeCard(1)] });
    attachWorker(pending, { cards: [makeCard(2, { phase: 'submitted', deliveryPending: 'continue' })] });

    const answer = store.archive.archiveFinished(undefined, undefined, ids.map((id) => ({ id, expectedResult: observedResult(store.getRun(id)!) })));
    expect(answer).toMatchObject({ archived: 2, ids: [listed.id], pinnedIds: [] });
    expect(answer.skipped.slice(1)).toEqual([opened, pending].map(({ id }) => ({ id, reason: 'The task has an open decision.' })));
    expect(store.getRun(worker.id)?.archived).toBe(true);
    for (const run of [hidden, alone, opened, pending]) expect(store.getRun(run.id)?.archived).toBe(false);
    store.archive.setArchived(listed.id, false);
    expect(store.getRun(worker.id)?.archived).toBe(false);
  });

  it('guards archiveWhenDone, archiveFinished (family + NULL-safe pre-cards), archiveOnMerge, and retention while manual Archive clears cards silently', async () => {
    // 1. archiveWhenDone blocked by worker open card
    const rDone = store.createRun({ title: 'awd', workflow: 'quick-task', task: 't', steps: [], archiveWhenDone: true });
    attachWorker(rDone, { cards: [makeCard(10)] });
    setRunStatus(store, rDone.id, RUN_STATUS.done);
    expect(store.getRun(rDone.id)?.archived).toBe(false);

    // 2. archiveFinished blocked by root open card, root deliveryPending, and worker open card; pre-cards summary tolerated
    const rOpen = store.createRun({ title: 'open', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(rOpen.id, { cards: [makeCard(11)] });
    setRunStatus(store, rOpen.id, RUN_STATUS.done);

    const rPending = store.createRun({ title: 'pending', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(rPending.id, { cards: [makeCard(12, { phase: 'submitted', deliveryPending: 'continue' })] });
    setRunStatus(store, rPending.id, RUN_STATUS.done);

    const rPlain = store.createRun({ title: 'plain', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, rPlain.id, RUN_STATUS.done);
    store.persistence.flush();
    // Simulate a pre-cards summary row without openCards / hasPendingCardDelivery keys
    const rawSummary = JSON.parse(encodeRunRow(store.getRun(rPlain.id)!).summary);
    delete rawSummary.openCards;
    delete rawSummary.hasPendingCardDelivery;
    overwriteRunColumns(dir, rPlain.id, { summary: JSON.stringify(rawSummary) });

    const swept = store.archive.archiveFinished();
    expect(swept.ids).toContain(rPlain.id);
    expect(swept.ids).not.toContain(rOpen.id);
    expect(swept.ids).not.toContain(rPending.id);
    expect(swept.ids).not.toContain(rDone.id);

    // Damaged openCards value must not abort listCardReconcileIds(); redacted title clamps to schema max
    const rBad = store.createRun({ title: 'bad', workflow: 'quick-task', task: 't', steps: [] });
    store.persistence.flush();
    overwriteRunColumns(dir, rBad.id, { summary: JSON.stringify({ ...rawSummary, openCards: 'invalid' }) });
    expect(store.queries.listCardReconcileIds()).toContain(rOpen.id);
    store.redaction.registerSessionSecret('secret12');
    store.updateRun(rOpen.id, { cards: [makeCard(11, { title: `${'x'.repeat(152)}secret12` })] });
    expect(store.getRun(rOpen.id)?.cards?.[0]?.title.length).toBeLessThanOrEqual(160);

    // 3. archiveOnMerge blocked on unlinked card or mismatched PR, allowed when card PR is merged
    const rMerge = store.createRun({ title: 'merge', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(rMerge.id, {
      pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5037',
      cards: [makeCard(20, { payload: { url: 'https://github.com/hearsay-tools/squawk/pull/9999' } })],
    });
    setRunStatus(store, rMerge.id, RUN_STATUS.done);
    await store.archive.prepareArchiveOnMerge(rMerge.id);
    expect(store.archive.archiveOnMergeSnapshot(rMerge.id)).toBeUndefined();

    store.updateRun(rMerge.id, { cards: [makeCard(20, { payload: { url: 'https://github.com/hearsay-tools/squawk/pull/5037' } })] });
    const snap = store.archive.archiveOnMergeSnapshot(rMerge.id);
    expect(snap).toBeDefined();
    expect(store.archive.archiveAfterMerge(snap!, [{ owner: 'hearsay-tools', repo: 'squawk', number: 5037, mergedAt: '2026-12-06T12:00:00.000Z' }])).toBe(true);
    expect(store.getRun(rMerge.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'archive' });

    // 4. Manual Archive clears open non-blocking cards + deliveryPending across root & worker silently
    const rManual = store.createRun({ title: 'manual', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(rManual.id, { cards: [makeCard(30), makeCard(31, { phase: 'submitted', deliveryPending: 'notify' })] });
    const wManual = attachWorker(rManual, { cards: [makeCard(32)] });
    store.archive.setArchived(rManual.id, true);
    expect(store.getRun(rManual.id)?.archived).toBe(true);
    expect(store.getRun(rManual.id)?.cards?.find((c) => c.id === UUID(30))).toMatchObject({ phase: 'cleared', resolvedBy: 'archive' });
    expect(store.getRun(rManual.id)?.cards?.find((c) => c.id === UUID(31))?.deliveryPending).toBeUndefined();
    expect(store.getRun(wManual.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'archive' });

    // 5. Retention rule excludes roots with open cards or pending card delivery
    expect(RETENTION_RUN_RULE.matches(store.getRun(rOpen.id)!)).toBe(false);
    expect(RETENTION_RUN_RULE.matches(store.getRun(rPending.id)!)).toBe(false);
    const rRetainable = store.createRun({ title: 'retainable', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, rRetainable.id, RUN_STATUS.done);
    expect(RETENTION_RUN_RULE.matches(store.getRun(rRetainable.id)!)).toBe(true);
  });
});

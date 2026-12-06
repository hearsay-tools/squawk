// real-clock: exercises SQLite RunStore, TaskWebhook async queues, and retention pruning
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { buildActivitySnapshot } from '../activity/read-model.ts';
import { TaskWebhook } from '../features/webhooks/webhook.ts';
import { projectListRow, projectStatus } from '../task-cli/projections.ts';
import { matchTaskWait } from '../workflows/run/task-wait-match.ts';
import { RUN_DATABASE_SCHEMA_VERSION } from './run-database-version.ts';
import { RUNS_DB_FILE } from './run-database.ts';
import { parseRunRecords } from './run-decode.ts';
import { isLiveRecord } from './run-row.ts';
import { openTestRunStore } from './run-store-open.testkit.ts';
import { readPersistedRuns, seedRuns, setRunStatus } from './run-store.testkit.ts';
import { spawnCapacityRefusal } from './task-capacity.ts';
import type { RunRecord, RunStore } from './store.ts';

const NOW = '2026-12-06T12:00:00.000Z';
const OPEN_PHASE: SupervisorCard['phase'] = 'open';

function makeCard(runId: string, overrides: Partial<SupervisorCard> = {}): SupervisorCard {
  return {
    id: randomUUID(),
    kind: 'manual',
    authority: 'supervisor',
    blocking: false,
    notify: 'while-open',
    phase: OPEN_PHASE,
    title: 'Check rollout',
    payload: {},
    createdAt: NOW,
    updatedAt: NOW,
    createdByRunId: runId,
    ...overrides,
  };
}

describe('Supervisor Cards persistence, lifecycle, webhooks, Activity, CLI, task-wait, and 5 archive paths', () => {
  let dataDir: string;
  const stores: RunStore[] = [];

  const open = () => {
    const store = openTestRunStore(dataDir, { keepLive: true });
    stores.push(store);
    return store;
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-cards-lifecycle-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const store of stores.splice(0)) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps schema version 17, keeps isLiveRecord false for done non-blocking cards, salvages malformed cards, and tolerates pre-cards summaries', () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBe(17);

    const store = open();
    const run = store.createRun({ title: 'done card', workflow: 'quick-task', task: 'work', steps: [] });
    const goodCard = makeCard(run.id);
    setRunStatus(store, run.id, RUN_STATUS.done);
    store.updateRun(run.id, { cards: [goodCard] });
    store.persistence.flush();

    expect(isLiveRecord(store.getRun(run.id)!)).toBe(false);

    // Salvages valid cards beside a malformed card without quarantining the run.
    const parsed = parseRunRecords([{ ...store.getRun(run.id)!, cards: [goodCard, { broken: true }] }]);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.[0]?.cards).toEqual([goodCard]);

    store.close();
    stores.pop();

    // Simulate a pre-cards summary (missing openCards) in runs.db; reopen tolerates it and next write re-projects openCards.
    const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    const row = db.prepare('SELECT summary FROM runs WHERE id = ?').get(run.id) as { summary: string };
    const staleSummary = JSON.parse(row.summary) as Record<string, unknown>;
    delete staleSummary.openCards;
    db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(JSON.stringify(staleSummary), run.id);
    db.close();

    const reopened = open();
    expect(reopened.getRun(run.id)?.cards).toHaveLength(1);
    reopened.updateRun(run.id, { title: 'reprojected' });
    reopened.persistence.flush();

    const db2 = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    const updatedRow = db2.prepare('SELECT summary FROM runs WHERE id = ?').get(run.id) as { summary: string };
    db2.close();
    expect(JSON.parse(updatedRow.summary)).toMatchObject({
      openCards: [{ id: goodCard.id, title: goodCard.title }],
    });
  });

  it('emits run.attention-changed, fires needs-you webhook once on 0->1 without duplicates, surfaces in Activity/CLI, and does not wake task wait --for attention', async () => {
    const store = open();
    const attentionEvents: Array<{ previousOpen: number; currentOpen: number }> = [];
    store.lifecycle.subscribe({
      'run.attention-changed': ({ previous, current }) => {
        attentionEvents.push({ previousOpen: previous.openCardCount, currentOpen: current.openCardCount });
      },
    });

    const deliveries: Array<{ state: string | null; event: string }> = [];
    const webhook = new TaskWebhook(store.lifecycle, store, {
      dataDir,
      origin: () => 'http://127.0.0.1:4321',
      resolveProject: async () => ({
        id: 'proj',
        webhooks: [{ id: 'wh-1', name: 'Ops', url: 'https://hooks.example.test/task' }],
      }),
      fetch: (async (_url, init) => {
        const payload = JSON.parse(String(init?.body)) as { state: string | null; event: string };
        deliveries.push({ state: payload.state, event: payload.event });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    const run = store.createRun({ title: 'notify run', workflow: 'quick-task', task: 'work', notify: true, steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    await webhook.idle();
    deliveries.length = 0;

    // Opening 1st non-blocking card emits run.attention-changed and fires needs-you webhook once.
    const card1 = makeCard(run.id, { title: 'First card' });
    store.updateRun(run.id, { cards: [card1] });
    await webhook.idle();
    expect(attentionEvents.at(-1)).toEqual({ previousOpen: 0, currentOpen: 1 });
    expect(deliveries).toEqual([{ event: 'task.status', state: 'needs-you' }]);

    // Opening 2nd card emits run.attention-changed (1->2) but does NOT duplicate needs-you webhook.
    const card2 = makeCard(run.id, { title: 'Second card' });
    store.updateRun(run.id, { cards: [card1, card2] });
    await webhook.idle();
    expect(attentionEvents.at(-1)).toEqual({ previousOpen: 1, currentOpen: 2 });
    expect(deliveries).toHaveLength(1);

    // task wait --for attention ignores non-blocking cards while run is running.
    const match = matchTaskWait({ run: store.getRun(run.id), unreadable: false, executionEnded: false }, ['attention']);
    expect(match.state).toBe('pending');

    // CLI projections include openCardCount and openCards when open cards exist.
    const cliStatus = projectStatus(store.getRun(run.id)!, 'http://127.0.0.1:4321/run');
    expect(cliStatus).toMatchObject({ openCardCount: 2, openCards: expect.arrayContaining([expect.objectContaining({ id: card1.id })]) });
    const cliRow = projectListRow(store.getRun(run.id)!);
    expect(cliRow).toMatchObject({ openCardCount: 2 });

    // Activity read model admits unarchived done roots with open cards and projects openCards.
    setRunStatus(store, run.id, RUN_STATUS.done);
    const snapshot = buildActivitySnapshot([{
      projectId: 'proj',
      name: 'Project',
      loaded: { store, isActive: () => false },
    }]);
    expect(snapshot.projects[0]?.tasks).toHaveLength(1);
    expect(snapshot.projects[0]?.tasks[0]?.openCards).toHaveLength(2);

    webhook.dispose();
  });

  it('blocks all four automatic archive/retention paths across the family while manual Archive clears non-blocking cards and deliveryPending silently', async () => {
    const store = open();
    const root = store.createRun({
      title: 'family root',
      workflow: 'quick-task',
      task: 'work',
      archiveWhenDone: true,
      steps: [],
    });
    setRunStatus(store, root.id, RUN_STATUS.running, {
      pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5037',
      delegation: {
        role: 'root',
        permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
        receipts: [],
      },
    });
    const workerId = randomUUID();
    const worker = store.createOwnedRun(
      { title: 'family worker', workflow: 'quick-task', task: 'child', runner: 'claude', steps: [] },
      root.id,
      randomUUID(),
      {
        role: 'worker',
        parentRunId: root.id,
        workspace: {
          kind: 'shared',
          path: dataDir,
          ownerRunId: workerId,
          resourceId: randomUUID(),
          hostRunId: root.id,
          baselineSha: 'a'.repeat(40),
        },
        permissions: ['inspect'],
      },
      'a'.repeat(64),
      spawnCapacityRefusal,
    );
    const workerGen = store.workerExecutions.commitWorkerExecutionStart(worker.id);
    expect(store.workerExecutions.commitWorkerExecutionComplete(worker.id, workerGen)).toBe(true);
    setRunStatus(store, worker.id, RUN_STATUS.done);
    await store.transcriptFacts.prepareTranscriptFacts([root.id, worker.id]);

    const workerCard = makeCard(worker.id, { title: 'Worker follow-up' });
    const pendingRootCard = makeCard(root.id, {
      phase: 'submitted',
      resolvedAt: NOW,
      resolvedBy: 'operator',
      deliveryPending: 'continue',
    });
    store.updateRun(worker.id, { cards: [workerCard] });
    store.updateRun(root.id, { cards: [pendingRootCard] });
    // Now finish root: archiveWhenDone must block because of cards / deliveryPending.
    setRunStatus(store, root.id, RUN_STATUS.done);
    store.persistence.flush();

    // 1. archiveWhenDone (completionArchiveBlocker) blocks on worker open card or root deliveryPending.
    expect(store.getRun(root.id)?.archived).toBe(false);
    expect(store.getRun(root.id)?.completionAction?.phase).toBe('blocked');
    expect(store.archive.completionArchiveBlocker(store.getRun(root.id)!)).toBeDefined();

    // 2. archiveFinished sweep skips family with open worker card or root deliveryPending.
    expect(store.archive.archiveFinished().ids).not.toContain(root.id);

    // Also test archiveFinished with malformed summary JSON in DB (guardedJsonSql must not throw).
    const badSummaryRun = store.createRun({ title: 'bad json', workflow: 'quick-task', task: 'bad', steps: [] });
    setRunStatus(store, badSummaryRun.id, RUN_STATUS.done);
    store.persistence.flush();
    const rawDb = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    rawDb.prepare('UPDATE runs SET summary = ? WHERE id = ?').run('{not-valid-json', badSummaryRun.id);
    rawDb.close();
    expect(() => store.archive.archiveFinished()).not.toThrow();

    // 3. archiveOnMerge (archiveOnMergeSnapshot) blocks while any member has card archive blocker.
    expect(store.archive.archiveOnMergeSnapshot(root.id)).toBeUndefined();
    expect(store.getRun(root.id)).toMatchObject({
      archived: false,
      archiveBlocker: { message: expect.stringContaining('open action cards') },
    });

    // 4. History retention blocks family with worker open card or root deliveryPending.
    const filler: RunRecord[] = [];
    for (let i = 0; i < 305; i++) {
      const ts = new Date(Date.parse('2026-12-07T00:00:00.000Z') + i * 1000).toISOString();
      filler.push({
        id: `filler-${i}`,
        title: `filler ${i}`,
        workflow: 'quick-task',
        task: 'fill',
        status: RUN_STATUS.done,
        createdAt: ts,
        finishedAt: ts,
        tokensUsed: 0,
        archived: false,
        steps: [],
      });
    }
    store.close();
    stores.pop();
    seedRuns(dataDir, [...readPersistedRuns(dataDir), ...filler]);
    const retentionStore = open();
    retentionStore.persistence.flush();
    expect(retentionStore.getRun(root.id)?.archived).toBe(false);
    expect(retentionStore.getRun(worker.id)?.archived).toBe(false);

    // 5. Manual Archive clears open non-blocking cards across the family and strips deliveryPending silently.
    retentionStore.archive.setArchived(root.id, true);
    retentionStore.persistence.flush();
    expect(retentionStore.getRun(root.id)?.archived).toBe(true);
    expect(retentionStore.getRun(root.id)?.cards?.[0]?.deliveryPending).toBeUndefined();
    expect(retentionStore.getRun(worker.id)?.archived).toBe(true);
    expect(retentionStore.getRun(worker.id)?.cards?.[0]).toMatchObject({
      id: workerCard.id,
      phase: 'cleared',
      resolvedBy: 'archive',
    });
    expect(retentionStore.eventLog.readEvents(worker.id).some(
      (event) => event.type === 'card.cleared' && event.cardId === workerCard.id && event.resolvedBy === 'archive',
    )).toBe(true);

    // Also verify manual Archive on an in-memory held run snapshots prior open cards before commitIndex mutates it.
    const heldRun = retentionStore.createRun({ title: 'held manual archive', workflow: 'quick-task', task: 'held', steps: [] });
    const heldCard = makeCard(heldRun.id, { title: 'Held open card' });
    retentionStore.updateRun(heldRun.id, { cards: [heldCard] });
    setRunStatus(retentionStore, heldRun.id, RUN_STATUS.done);
    retentionStore.archive.setArchived(heldRun.id, true);
    expect(retentionStore.eventLog.readEvents(heldRun.id).some(
      (event) => event.type === 'card.cleared' && event.cardId === heldCard.id && event.resolvedBy === 'archive',
    )).toBe(true);
  });
});

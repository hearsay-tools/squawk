// real-clock: exercises real SQLite RunStore, Hono routes, and TaskWebhook delivery
import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_OPEN_LIMIT, CARD_PHASE, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { buildActivitySnapshot } from '../../activity/read-model.ts';
import { cardKindDefinition, manualCardKind } from '../../core/card-kind-registry.ts';
import { CredentialRegistry } from '../../core/session-credentials.ts';
import { authorizeTaskCardAction, isTaskActorRouteAllowed, OPERATOR_ACTOR } from '../../core/task-actor-policy.ts';
import { TaskWebhook } from '../../features/webhooks/webhook.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { RUNS_DB_FILE } from '../../runs/run-database.ts';
import { RUN_DATABASE_SCHEMA_VERSION } from '../../runs/run-database-version.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RunStore } from '../../runs/store.ts';
import { FakeRunManager } from '../../server/fake-run-manager.testkit.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { createApp } from '../../server/server.ts';
import { projectListRow, projectStatus } from '../../task-cli/projections.ts';
import { createActiveRun } from '../active-run.ts';
import { RunMemory } from './run-memory.ts';
import { SupervisorCardsController, workerCardNoticeId } from './supervisor-cards.ts';
import { matchTaskWait } from './task-wait-match.ts';

sealTestRunners(claudeRunner);

const GEN = 'gen-cards-1';
const PROJECT_ID = 'proj-cards';

function makeActive(runId: string, cwd: string) {
  const active = createActiveRun({ cwd, pendingHumanAsk: false, autonomous: false });
  active.liveSession.beginCiGeneration(GEN);
  active.liveSession.attachSession({ open: true } as never);
  return new Map([[runId, active]]);
}

function makeCard(runId: string, overrides: Partial<SupervisorCard> = {}): SupervisorCard {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    kind: 'manual',
    authority: 'supervisor',
    blocking: false,
    notify: 'while-open',
    phase: CARD_PHASE.open,
    title: 'Manual check',
    payload: {},
    createdAt: now,
    updatedAt: now,
    createdByRunId: runId,
    ...overrides,
  };
}

describe('Supervisor Cards Slice 1a', () => {
  let dir: string;
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-cards-'));
    dataDir = join(dir, '.ai/squawk');
    store = RunStore.open(dataDir);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function createTask(title: string, status: typeof RUN_STATUS[keyof typeof RUN_STATUS], extras: Partial<Parameters<RunStore['createRun']>[0]> = {}) {
    const run = store.createRun({ title, workflow: 'quick-task', task: title, steps: [{ id: 's1', name: 'Run', kind: STEP_KIND.agent }], ...extras });
    if (status !== RUN_STATUS.queued) setRunStatus(store, run.id, status);
    return store.getRun(run.id)!;
  }

  function createFamily(parentStatus: typeof RUN_STATUS[keyof typeof RUN_STATUS], workerStatus: typeof RUN_STATUS[keyof typeof RUN_STATUS], rootExtras: Partial<Parameters<RunStore['createRun']>[0]> = {}) {
    const parent = createTask('Parent', parentStatus, rootExtras);
    const worker = createTask('Worker', workerStatus);
    store.commitDelegation([
      { id: parent.id, delegation: { role: 'root', permissions: [], receipts: [] } },
      { id: worker.id, delegation: { role: 'worker', parentRunId: parent.id, permissions: [], workspace: { ownerRunId: worker.id, resourceId: randomUUID(), kind: 'shared', path: dir, hostRunId: parent.id, baselineSha: '0'.repeat(40) } } },
    ]);
    return { parent: store.getRun(parent.id)!, worker: store.getRun(worker.id)! };
  }

  it('keeps RUN_DATABASE_SCHEMA_VERSION at 17 and exposes built-in manual kind', () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBe(17);
    expect(cardKindDefinition('manual')).toBe(manualCardKind);
    expect(manualCardKind.describeUi({ url: 'https://example.com/pr/1' }, {} as never).fields).toHaveLength(1);
    expect(isTaskActorRouteAllowed('POST', '/api/v1/p/p1/runs/r1/cards/c1/submit')).toBe(true);
    expect(isTaskActorRouteAllowed('POST', '/api/v1/p/p1/runs/r1/cards/c1/dismiss')).toBe(true);
  });

  it('enforces 5-open cap, key dedup, policy validation, clear, and worker-to-parent notice', () => {
    const { parent, worker } = createFamily(RUN_STATUS.running, RUN_STATUS.running);
    const delivered: string[] = [];
    const controller = new SupervisorCardsController({
      store,
      active: makeActive(worker.id, dir),
      memory: new RunMemory(),
      disposed: () => false,
      deliverConversationInput: id => delivered.push(id),
      continueRun: () => ({ ok: true }),
    });

    expect(controller.handleAction(worker.id, GEN, { action: 'set', kind: 'manual', title: 'Bad', blocking: true, notify: 'never' })).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(controller.handleAction(worker.id, GEN, { action: 'set', kind: 'manual', title: 'Bad2', blocking: true, notify: 'always' })).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(store.getRun(worker.id)?.cards).toBeUndefined();

    const first = controller.handleAction(worker.id, GEN, { action: 'set', kind: 'manual', key: 'k1', title: 'Check 1' });
    expect(first).toMatchObject({ ok: true, action: 'set', open_cards: 1 });
    const firstId = first.ok ? first.card.id : '';
    expect(delivered).toEqual([parent.id]);
    expect(store.getRun(parent.id)?.agentInputs?.map(i => i.id)).toContain(workerCardNoticeId(worker.id, firstId));

    for (let i = 2; i <= CARD_OPEN_LIMIT; i++) {
      expect(controller.handleAction(worker.id, GEN, { action: 'set', kind: 'manual', key: `k${i}`, title: `Check ${i}` })).toMatchObject({ ok: true, open_cards: i });
    }
    expect(controller.handleAction(worker.id, GEN, { action: 'set', kind: 'manual', title: 'Sixth' })).toMatchObject({ ok: false, code: 'cards_full' });
    expect(controller.handleAction(worker.id, GEN, { action: 'set', kind: 'manual', key: 'k1', title: 'Updated 1' })).toMatchObject({ ok: true, open_cards: 5 });
    expect(store.getRun(worker.id)?.cards?.find(c => c.id === firstId)?.title).toBe('Updated 1');

    expect(controller.handleAction(worker.id, GEN, { action: 'clear', key: 'k1' })).toMatchObject({ ok: true, action: 'clear', open_cards: 4 });
  });

  it('enforces authorizeTaskCardAction across operator cards, direct parents, and settled worker states', () => {
    const { parent, worker } = createFamily(RUN_STATUS.running, RUN_STATUS.done);
    const other = createTask('Other', RUN_STATUS.running);
    const creds = new CredentialRegistry();
    const caller = creds.authenticate(creds.issue(PROJECT_ID, parent.id, GEN))!;

    expect(() => authorizeTaskCardAction(caller, parent, worker, PROJECT_ID, { authority: 'operator' }, 'submit')).toThrow(/Worker scope denied/);
    expect(() => authorizeTaskCardAction(caller, parent, other, PROJECT_ID, { authority: 'supervisor' }, 'submit')).toThrow(/Worker scope denied/);
    expect(() => authorizeTaskCardAction(caller, parent, worker, PROJECT_ID, { authority: 'supervisor' }, 'submit')).not.toThrow();

    const cancelled = { ...worker, status: RUN_STATUS.cancelled };
    expect(() => authorizeTaskCardAction(caller, parent, cancelled, PROJECT_ID, { authority: 'supervisor' }, 'submit')).toThrow(/Cancelled/);
    expect(() => authorizeTaskCardAction(caller, parent, cancelled, PROJECT_ID, { authority: 'supervisor' }, 'dismiss')).not.toThrow();
  });

  it('handles submit/dismiss routes, notify: always Continue/no_session/409-race/cancelled, and blocking dismiss refusal', async () => {
    const continueMock = vi.fn<(_id: string, _opts?: { text?: string | undefined }) => { ok: boolean; error?: string }>(() => ({ ok: true }));
    const delivered: string[] = [];
    const run = createTask('Settled', RUN_STATUS.done);
    const cardAlways = makeCard(run.id, { notify: 'always', title: 'Approve' });
    const cardBlocking = makeCard(run.id, { blocking: true, title: 'Required' });
    const cardNoSession = makeCard(run.id, { notify: 'always', title: 'No sess' });
    const cardRace = makeCard(run.id, { notify: 'always', title: 'Race' });
    store.cards.commit(run.id, [cardAlways, cardBlocking, cardNoSession, cardRace]);

    const controller = new SupervisorCardsController({
      store,
      active: new Map(),
      memory: new RunMemory(),
      disposed: () => false,
      deliverConversationInput: id => delivered.push(id),
      continueRun: (id, opts) => continueMock(id, opts),
    });

    expect(controller.dismissCard(run.id, cardBlocking.id, OPERATOR_ACTOR)).toMatchObject({ ok: false, status: 409, code: 'blocking_card_not_dismissible' });
    expect(await controller.submitCard(run.id, cardAlways.id, { note: 'Ship it' }, OPERATOR_ACTOR)).toMatchObject({ ok: true, submitted: true, resumed: true });
    expect(continueMock).toHaveBeenCalledWith(run.id, expect.objectContaining({ text: expect.stringContaining('Ship it') }));

    continueMock.mockReturnValueOnce({ ok: false, error: 'no agent session to resume' });
    expect(await controller.submitCard(run.id, cardNoSession.id, {}, OPERATOR_ACTOR)).toMatchObject({ ok: true, submitted: true, resumed: false, resumeRefusal: 'no_session' });

    continueMock.mockImplementationOnce(() => {
      setRunStatus(store, run.id, RUN_STATUS.running);
      return { ok: false, error: 'run is still active' };
    });
    expect(await controller.submitCard(run.id, cardRace.id, {}, OPERATOR_ACTOR)).toMatchObject({ ok: true, submitted: true, resumed: false, resumeRefusal: 'already_active' });
    expect(delivered).toEqual([run.id]);

    const cancelledRun = createTask('Cancelled', RUN_STATUS.cancelled);
    const cardCancel = makeCard(cancelledRun.id, { notify: 'always' });
    store.cards.commit(cancelledRun.id, [cardCancel]);
    continueMock.mockClear();
    expect(await controller.submitCard(cancelledRun.id, cardCancel.id, {}, OPERATOR_ACTOR)).toMatchObject({ ok: true, submitted: true, resumed: false, resumeRefusal: 'cancelled' });
    expect(continueMock).not.toHaveBeenCalled();

    const manager = new FakeRunManager(store, dir, { home: testHome(), createRunner: () => { throw new Error('unused'); } });
    const app = createApp({ home: testHome(), repoRoot: dir, store, manager, version: 'test', bootProjectId: PROJECT_ID });
    const dismissTarget = makeCard(cancelledRun.id, { notify: 'never' });
    store.cards.commit(cancelledRun.id, [dismissTarget]);
    const res = await apiRequest(app, `/api/v1/p/${PROJECT_ID}/runs/${cancelledRun.id}/cards/${dismissTarget.id}/dismiss`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ dismissed: true, card: { id: dismissTarget.id, phase: CARD_PHASE.dismissed } });
  });

  it('fires attention-changed, one needs-you webhook, CLI/Activity projections, and ignores non-blocking cards in task wait', async () => {
    const run = createTask('Work', RUN_STATUS.running, { notify: true });
    const attentionEvents: Array<{ openCardCount: number; hasBlockingCard: boolean }> = [];
    store.lifecycle.subscribe({ 'run.attention-changed': ({ current }) => { attentionEvents.push({ openCardCount: current.openCardCount, hasBlockingCard: current.hasBlockingCard }); } });

    const fetched: Array<{ state?: string }> = [];
    const webhook = new TaskWebhook(store.lifecycle, store, {
      resolveProject: async () => ({ id: PROJECT_ID, webhooks: [{ id: 't1', name: 'hook', url: 'https://example.test/hook', triggers: ['needs-you'] }] }),
      origin: () => 'http://127.0.0.1:3000',
      dataDir,
      dryRun: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        fetched.push(JSON.parse(String(init?.body)));
        return new Response('ok', { status: 200 });
      },
    });
    const c1 = makeCard(run.id, { title: 'Item 1' });
    const c2 = makeCard(run.id, { title: 'Item 2' });
    store.cards.commit(run.id, [c1]);
    store.cards.commit(run.id, [c1, c2]);
    await webhook.idle();
    webhook.dispose();

    expect(attentionEvents).toEqual([{ openCardCount: 1, hasBlockingCard: false }, { openCardCount: 2, hasBlockingCard: false }]);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]?.state).toBe('needs-you');

    const latest = store.getRun(run.id)!;
    expect(matchTaskWait({ run: latest, unreadable: false, executionEnded: false }, ['attention']).state).toBe('pending');
    expect(matchTaskWait({ run: { ...latest, cards: [{ ...c1, blocking: true }] }, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({ state: 'matched', reason: 'attention' });
    expect(projectStatus(latest, 'http://x')).toMatchObject({ openCardCount: 2 });
    expect(projectListRow(latest)).toMatchObject({ openCardCount: 2 });

    setRunStatus(store, run.id, RUN_STATUS.done);
    const snapshot = buildActivitySnapshot([{ projectId: PROJECT_ID, name: 'Test', loaded: { store, isActive: () => false } }]);
    expect(snapshot.projects[0]?.tasks.map(t => t.runId)).toContain(run.id);
    expect(snapshot.projects[0]?.tasks[0]?.openCards).toHaveLength(2);
  });

  it('guards automatic archive/retention across families, tolerates pre-cards summaries, and clears on manual Archive', () => {
    const { parent: root, worker } = createFamily(RUN_STATUS.done, RUN_STATUS.done, { archiveWhenDone: true });
    const card = makeCard(worker.id, { title: 'Follow up' });
    const pendingCard = makeCard(worker.id, { phase: CARD_PHASE.submitted, deliveryPending: 'continue' });
    store.cards.commit(worker.id, [card, pendingCard]);

    expect(store.archive.completionArchiveBlocker(store.getRun(root.id)!)).toBeDefined();
    expect(store.archive.archiveFinished().ids).not.toContain(root.id);

    // Pre-cards summary row: strip openCards from stored summary JSON, reopen, and verify tolerance + re-projection.
    store.close();
    const rawDb = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    const row = rawDb.prepare('SELECT summary FROM runs WHERE id = ?').get(worker.id) as { summary: string };
    const staleSummary = JSON.parse(row.summary) as Record<string, unknown>;
    delete staleSummary.openCards;
    delete staleSummary.hasPendingCardDelivery;
    rawDb.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(JSON.stringify(staleSummary), worker.id);
    rawDb.close();

    store = RunStore.open(dataDir);
    const reloadedWorker = store.getRun(worker.id)!;
    expect(reloadedWorker.cards).toHaveLength(2);
    store.cards.commit(worker.id, reloadedWorker.cards!);
    expect(store.queries.listRunSummaries().runs.find(r => r.id === worker.id)?.openCards).toHaveLength(1);

    store.archive.setArchived(root.id, true);
    const archivedWorker = store.getRun(worker.id)!;
    expect(archivedWorker.archived).toBe(true);
    expect(archivedWorker.cards?.find(c => c.id === card.id)).toMatchObject({ phase: CARD_PHASE.cleared, resolvedBy: 'archive' });
    expect(archivedWorker.cards?.find(c => c.id === pendingCard.id)?.deliveryPending).toBeUndefined();
  });
});

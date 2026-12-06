// real-clock: exercises real loopback HTTP fetch and SQLite RunStore
import '../features/workers/boot.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { CoreSessionController } from '../core/session-controller.ts';
import { isTaskActorRouteAllowed } from '../core/task-actor-policy.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { openTestRunStore } from '../runs/run-store-open.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { taskCleanups } from '../workspaces/task-cleanup.ts';
import { fakeRunManager, type FakeRunManager } from './fake-run-manager.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import { createApp } from './server.ts';
import { createSessionRunsRouter } from './session-runs-mount.ts';

sealTestRunners(claudeRunner);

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
    title: 'Manual follow-up',
    payload: {},
    createdAt: NOW,
    updatedAt: NOW,
    createdByRunId: runId,
    ...overrides,
  };
}

describe('HTTP card routes & authorizeTaskCardAction', () => {
  let root: string;
  let dataDir: string;
  let store: RunStore;
  let manager: FakeRunManager;
  let controller: CoreSessionController;
  let parent: RunRecord;
  let worker: RunRecord;
  let parentToken: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cez-card-routes-'));
    dataDir = projectPaths(root).write;
    mkdirSync(dataDir, { recursive: true });
    store = openTestRunStore(dataDir, { keepLive: true });
    manager = fakeRunManager(store, root, testHome());

    parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.running, {
      delegation: {
        role: 'root',
        permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
        receipts: [],
      },
    });
    worker = store.createRun({ title: 'worker', task: 'worker', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(store, worker.id, RUN_STATUS.running, {
      supervisorRunId: parent.id,
      delegation: {
        role: 'worker',
        parentRunId: parent.id,
        supervisorRunId: parent.id,
        workspace: {
          kind: 'shared',
          path: root,
          ownerRunId: worker.id,
          resourceId: 'res-1',
          hostRunId: parent.id,
          baselineSha: 'a'.repeat(40),
        },
        permissions: ['inspect'],
      },
    });

    controller = await CoreSessionController.start({
      cleanup: taskCleanups(),
      buildTaskRoutes: createSessionRunsRouter({
        home: testHome(),
        modelCatalog: { get: async () => ({ runner: 'claude', models: [], source: 'unavailable', stale: true }) },
        providerStatus: async () => ({ providers: [] }),
        workerCleanup: taskCleanups(),
        conversationsAvailable: true,
      }),
    });
    controller.attachProject({ home: testHome(), id: 'proj', root, dataDir, store, manager });
    parentToken = controller.credentials.issue('proj', parent.id, randomUUID());
  });

  afterEach(async () => {
    await controller.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const taskFetch = (path: string, body: unknown = {}, token = parentToken) =>
    fetch(`${controller.origin}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  it('allowlists POST /runs/:id/cards/:cardId/submit and /dismiss for task actors', () => {
    expect(isTaskActorRouteAllowed('POST', `/api/v1/runs/${worker.id}/cards/${randomUUID()}/submit`)).toBe(true);
    expect(isTaskActorRouteAllowed('POST', `/api/v1/runs/${worker.id}/cards/${randomUUID()}/dismiss`)).toBe(true);
    expect(isTaskActorRouteAllowed('POST', `/api/v1/p/proj/runs/${worker.id}/cards/${randomUUID()}/submit`)).toBe(true);
    expect(isTaskActorRouteAllowed('GET', `/api/v1/runs/${worker.id}/cards/${randomUUID()}/submit`)).toBe(false);
  });

  it('denies task actors acting on operator-authority cards with 403 denied_scope', async () => {
    const operatorCard = makeCard(worker.id, { authority: 'operator', title: 'Operator-only action' });
    store.updateRun(worker.id, { cards: [operatorCard] });

    const submitRes = await taskFetch(`/api/v1/runs/${worker.id}/cards/${operatorCard.id}/submit`, {});
    expect(submitRes.status).toBe(403);
    expect(await submitRes.json()).toMatchObject({ code: 'denied_scope' });

    const dismissRes = await taskFetch(`/api/v1/runs/${worker.id}/cards/${operatorCard.id}/dismiss`, {});
    expect(dismissRes.status).toBe(403);
    expect(await dismissRes.json()).toMatchObject({ code: 'denied_scope' });
    expect(store.getRun(worker.id)?.cards?.[0]?.phase).toBe('open');
  });

  it('denies task actors acting on unrelated or missing targets with 403 denied_scope', async () => {
    const unrelated = store.createRun({ title: 'other', task: 'other', workflow: 'quick-task', steps: [] });
    const card = makeCard(unrelated.id);
    store.updateRun(unrelated.id, { cards: [card] });

    const unrelatedRes = await taskFetch(`/api/v1/runs/${unrelated.id}/cards/${card.id}/submit`, {});
    expect(unrelatedRes.status).toBe(403);
    expect(await unrelatedRes.json()).toMatchObject({ code: 'denied_scope' });

    const missingRes = await taskFetch(`/api/v1/runs/${randomUUID()}/cards/${card.id}/submit`, {});
    expect(missingRes.status).toBe(403);
    expect(await missingRes.json()).toMatchObject({ code: 'denied_scope' });
  });

  it('allows direct parent to submit and dismiss supervisor cards across valid worker statuses and restricts cancelled to dismiss only', async () => {
    for (const status of [RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.waiting, RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed]) {
      setRunStatus(store, worker.id, status);
      const submitCard = makeCard(worker.id, { notify: 'never', title: `Submit ${status}` });
      const dismissCard = makeCard(worker.id, { notify: 'never', title: `Dismiss ${status}` });
      store.updateRun(worker.id, { cards: [submitCard, dismissCard] });

      const subRes = await taskFetch(`/api/v1/runs/${worker.id}/cards/${submitCard.id}/submit`, { values: { note: 'ok' } });
      expect(subRes.status, `submit on ${status}`).toBe(200);
      expect(await subRes.json()).toMatchObject({ submitted: true, card: { id: submitCard.id, phase: 'submitted', resolvedBy: 'parent' } });

      const disRes = await taskFetch(`/api/v1/runs/${worker.id}/cards/${dismissCard.id}/dismiss`, {});
      expect(disRes.status, `dismiss on ${status}`).toBe(200);
      expect(await disRes.json()).toMatchObject({ dismissed: true, card: { id: dismissCard.id, phase: 'dismissed', resolvedBy: 'parent' } });
    }

    // Cancelled worker: submit refused (409 incompatible_state), dismiss allowed (200).
    setRunStatus(store, worker.id, RUN_STATUS.cancelled);
    const card = makeCard(worker.id, { notify: 'never', title: 'Cancelled worker card' });
    store.updateRun(worker.id, { cards: [card] });
    const submitCancelled = await taskFetch(`/api/v1/runs/${worker.id}/cards/${card.id}/submit`, {});
    expect(submitCancelled.status).toBe(409);
    expect(await submitCancelled.json()).toMatchObject({ code: 'incompatible_state' });

    const dismissCancelled = await taskFetch(`/api/v1/runs/${worker.id}/cards/${card.id}/dismiss`, {});
    expect(dismissCancelled.status).toBe(200);
    expect(await dismissCancelled.json()).toMatchObject({ dismissed: true, card: { id: card.id, phase: 'dismissed' } });
  });

  it('refuses task actor when parent is finishing, stopping, or parked', async () => {
    const card = makeCard(worker.id, { notify: 'never' });
    store.updateRun(worker.id, { cards: [card] });

    // Parent waiting (parked).
    setRunStatus(store, parent.id, RUN_STATUS.waiting);
    expect((await taskFetch(`/api/v1/runs/${worker.id}/cards/${card.id}/submit`, {})).status).toBe(409);

    // Parent finishing.
    setRunStatus(store, parent.id, RUN_STATUS.running, {
      delegation: {
        role: 'root',
        permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
        receipts: [],
        finishRequestedAt: NOW,
      },
    });
    expect((await taskFetch(`/api/v1/runs/${worker.id}/cards/${card.id}/submit`, {})).status).toBe(409);
  });

  it('handles operator submit/dismiss over cockpit API, foreign claim 409, and notify: always Continue on done/review/failed/cancelled', async () => {
    const app = createApp({
      home: testHome(),
      repoRoot: root,
      store,
      manager: manager as never,
      version: '0.0.0-test',
      providerAuth: connectedProviderAuth(),
    });

    const continueSpy = vi.spyOn(manager, 'continueRun').mockReturnValue({ ok: true });

    // Settled root (done, review, failed) triggers operator Continue.
    for (const status of [RUN_STATUS.done, RUN_STATUS.review, RUN_STATUS.failed]) {
      setRunStatus(store, parent.id, status);
      const card = makeCard(parent.id, { notify: 'always', title: `Resume ${status}` });
      store.updateRun(parent.id, { cards: [card] });

      const res = await apiRequest(app, `/api/v1/runs/${parent.id}/cards/${card.id}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status, `operator submit on ${status}`).toBe(200);
      expect(await res.json()).toMatchObject({ submitted: true, resumed: true, card: { id: card.id, phase: 'submitted', resolvedBy: 'operator' } });
    }
    expect(continueSpy).toHaveBeenCalledTimes(3);

    // Cancelled root never auto-resumes.
    continueSpy.mockClear();
    setRunStatus(store, parent.id, RUN_STATUS.cancelled);
    const cancelledCard = makeCard(parent.id, { notify: 'always', title: 'Cancelled card' });
    store.updateRun(parent.id, { cards: [cancelledCard] });
    const cancelledRes = await apiRequest(app, `/api/v1/runs/${parent.id}/cards/${cancelledCard.id}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(cancelledRes.status).toBe(200);
    expect(await cancelledRes.json()).toMatchObject({ submitted: true, resumed: false, resumeRefusal: 'cancelled' });
    expect(continueSpy).not.toHaveBeenCalled();

    // Foreign-claimed family returns 409 without executing handler.
    const foreignCard = makeCard(parent.id, { notify: 'never', title: 'Foreign owned' });
    store.updateRun(parent.id, { cards: [foreignCard] });
    vi.spyOn(store.claims, 'writeRefusal').mockReturnValue('Run is owned by another process');
    const foreignRes = await apiRequest(app, `/api/v1/runs/${parent.id}/cards/${foreignCard.id}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(foreignRes.status).toBe(409);
    expect(store.getRun(parent.id)?.cards?.find(c => c.id === foreignCard.id)?.phase).toBe('open');
  });
});

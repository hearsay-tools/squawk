// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { isTaskActorRouteAllowed } from '../core/task-actor-policy.ts';
import { type CoreSessionController } from '../core/session-controller.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { RunManager } from '../workflows/run.ts';
import { acquireInertCiResources } from '../ci-wait/inert-ci-resources.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { startTaskSessionController } from './task-session-client.testkit.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CARD_OPEN: SupervisorCard['phase'] = 'open';

const makeCard = (id: string, extra: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id,
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: 'Check deployment',
  payload: {},
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T10:00:00.000Z',
  createdByRunId: UUID(1),
  ...extra,
});

describe('Card HTTP routes and authorizeTaskCardAction', () => {
  let homeDir: string;
  let repoDir: string;
  let store: RunStore;
  let manager: RunManager;
  let controller: CoreSessionController;

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'hsq-card-routes-home-'));
    repoDir = mkdtempSync(join(tmpdir(), 'hsq-card-routes-repo-'));
    useTestHome(Home.sandbox(homeDir));
    store = RunStore.open(join(repoDir, '.ai/squawk'), { keepLive: true });
    manager = new RunManager(store, repoDir, {
      home: testHome(),
      createRunner: () => { throw new Error('unused'); },
      acquireCiResources: acquireInertCiResources,
    });
    controller = await startTaskSessionController({ home: testHome() });
  });

  afterEach(async () => {
    await controller.close();
    manager.dispose();
    store.close();
    useTestHome(undefined);
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('allowlists POST submit/dismiss routes for task actors and rejects other methods', () => {
    expect(isTaskActorRouteAllowed('POST', `/api/v1/p/p1/runs/${UUID(1)}/cards/${UUID(2)}/submit`)).toBe(true);
    expect(isTaskActorRouteAllowed('POST', `/api/v1/runs/${UUID(1)}/cards/${UUID(2)}/dismiss`)).toBe(true);
    expect(isTaskActorRouteAllowed('GET', `/api/v1/runs/${UUID(1)}/cards/${UUID(2)}/submit`)).toBe(false);
    expect(isTaskActorRouteAllowed('DELETE', `/api/v1/runs/${UUID(1)}/cards/${UUID(2)}/dismiss`)).toBe(false);
  });

  it('handles operator submit/dismiss on both spellings and refuses blocking dismiss with 409', async () => {
    const app = createApp({ home: testHome(), repoRoot: repoDir, store, manager, version: 'test', bootProjectId: 'p1' });
    const run = store.createRun({ title: 'op', workflow: 'quick-task', task: 't', steps: [] });
    const c1 = makeCard(UUID(10), { notify: 'never' });
    const c2 = makeCard(UUID(11), { notify: 'never' });
    const cBlock = makeCard(UUID(12), { blocking: true });
    store.updateRun(run.id, { cards: [c1, c2, cBlock] });

    const sub = await apiRequest(app, `/api/v1/p/p1/runs/${run.id}/cards/${c1.id}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updatedAt: c1.updatedAt, values: { note: 'ok' } }),
    });
    expect(sub.status).toBe(200);
    expect(await sub.json()).toMatchObject({ submitted: true, resumed: false, card: { id: c1.id, phase: 'submitted', resolvedBy: 'operator' } });

    const dis = await apiRequest(app, `/api/v1/runs/${run.id}/cards/${c2.id}/dismiss`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(dis.status).toBe(200);
    expect(await dis.json()).toMatchObject({ dismissed: true, card: { id: c2.id, phase: 'dismissed', resolvedBy: 'operator' } });

    const blockDis = await apiRequest(app, `/api/v1/runs/${run.id}/cards/${cBlock.id}/dismiss`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(blockDis.status).toBe(409);
  });

  it('refuses a submit that names no version of the card, also with an empty body', async () => {
    const app = createApp({ home: testHome(), repoRoot: repoDir, store, manager, version: 'test', bootProjectId: 'p1' });
    const run = store.createRun({ title: 'op', workflow: 'quick-task', task: 't', steps: [] });
    const card = makeCard(UUID(10), { notify: 'never' });
    store.updateRun(run.id, { cards: [card] });
    const submit = (body?: string) => apiRequest(app, `/api/v1/p/p1/runs/${run.id}/cards/${card.id}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body } : {}),
    });
    for (const body of [undefined, '{}', '{"values":{"note":"ok"}}', '{"updatedAt":""}']) {
      const res = await submit(body);
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/names the updatedAt of the card that was read\. In the cockpit, reload the page\. From a task, read the card/);
    }
    const stale = await submit('{"updatedAt":"2026-12-06T09:00:00.000Z"}');
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'card_changed' });
    expect(store.getRun(run.id)?.cards).toEqual([card]);
  });

  it('enforces authorizeTaskCardAction: 403 on operator cards/unrelated targets, direct-parent submit/dismiss, cancelled dismiss-only', async () => {
    const parent = store.createRun({ title: 'parent', workflow: 'quick-task', task: 'p', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.running);
    store.updateRun(parent.id, { delegation: { role: 'root', permissions: [], receipts: [] } });

    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'w', steps: [] });
    const supCard = makeCard(UUID(21), { notify: 'never' });
    const opCard = makeCard(UUID(22), { authority: 'operator', notify: 'never' });
    const disCard = makeCard(UUID(23), { notify: 'never' });
    store.updateRun(worker.id, {
      supervisorRunId: parent.id,
      delegation: { role: 'worker', parentRunId: parent.id, permissions: [], workspace: { ownerRunId: worker.id, resourceId: UUID(9), kind: 'owned-isolated', path: repoDir, branch: 'b', baselineSha: 'a'.repeat(40) } },
      cards: [supCard, opCard, disCard],
    });
    setRunStatus(store, worker.id, RUN_STATUS.done);

    const other = store.createRun({ title: 'other', workflow: 'quick-task', task: 'o', steps: [] });
    store.updateRun(other.id, { cards: [makeCard(UUID(24))] });

    controller.attachProject({ home: testHome(), id: 'p1', root: repoDir, dataDir: join(repoDir, '.ai/squawk'), store, manager });
    const token = controller.credentials.issue('p1', parent.id, UUID(99));
    const post = (path: string, body = '{}') =>
      fetch(`${controller.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body });

    const asRead = JSON.stringify({ updatedAt: supCard.updatedAt });
    const opRes = await post(`/runs/${worker.id}/cards/${opCard.id}/submit`, asRead);
    expect(opRes.status).toBe(403);
    expect(await opRes.json()).toMatchObject({ code: 'denied_scope' });

    expect((await post(`/runs/${other.id}/cards/${UUID(24)}/submit`, asRead)).status).toBe(403);

    // The card changed after the parent read it: the parent must read it again, so the answer does not name the version.
    const staleRes = await post(`/runs/${worker.id}/cards/${supCard.id}/submit`, JSON.stringify({ updatedAt: '2026-12-06T09:00:00.000Z' }));
    expect(staleRes.status).toBe(409);
    const refusal = await staleRes.json() as { code: string; error: string };
    expect(refusal.code).toBe('card_changed');
    expect(refusal.error).toContain(`GET /runs/${worker.id}`);
    expect(JSON.stringify(refusal)).not.toContain(supCard.updatedAt);
    expect(store.getRun(worker.id)?.cards?.[0]).toEqual(supCard);

    const supRes = await post(`/runs/${worker.id}/cards/${supCard.id}/submit`, asRead);
    expect(supRes.status).toBe(200);
    expect(await supRes.json()).toMatchObject({ submitted: true, card: { id: supCard.id, phase: 'submitted', resolvedBy: 'parent' } });

    expect((await post(`/runs/${worker.id}/cards/${disCard.id}/submit`, '{"values":')).status).toBe(400);
    expect((await post(`/runs/${worker.id}/cards/${disCard.id}/dismiss`, '{"broken')).status).toBe(400);

    setRunStatus(store, worker.id, RUN_STATUS.cancelled);
    expect((await post(`/runs/${worker.id}/cards/${disCard.id}/submit`, asRead)).status).toBe(409);
    const disRes = await post(`/runs/${worker.id}/cards/${disCard.id}/dismiss`);
    expect(disRes.status).toBe(200);
    expect(await disRes.json()).toMatchObject({ dismissed: true, card: { id: disCard.id, phase: 'dismissed', resolvedBy: 'parent' } });
  });
});

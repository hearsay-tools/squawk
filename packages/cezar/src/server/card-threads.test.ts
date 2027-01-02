// real-clock: fixed ISO fixture timestamps only.
import '../features/pull-requests/review-threads-card.testkit.ts';
import '../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { cardThreadsResponseSchema, reviewThreadFieldId, reviewThreadSeen, type PullRequestReviewThreads, type ReviewThreadRead } from '@open-mercato/cezar-contract/review-threads';
import { acquireInertCiResources } from '../ci-wait/inert-ci-resources.testkit.ts';
import { ForgeRateLimitedError, type ForgeProjectClient } from '../core/forge-registry.ts';
import { isTaskActorRouteAllowed } from '../core/task-actor-policy.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { RunManager } from '../workflows/run.ts';
import { readCardThreads } from './card-threads.ts';
import { wrapCachedProjectForge, wrapWriteThroughLiveProjectForge, type CachedForgeClient } from './forge-cache-client.ts';
import { ForgeCacheCoordinator, invalidateForgeCacheForMutation } from './forge-cache-coordinator.ts';
import { ForgeCacheStore } from './forge-cache-store.ts';
import { fakeForge, FAKE_FORGE_REMOTE, openedForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

type ReadThreads = NonNullable<ForgeProjectClient['prReviewThreads']>;
const URL_7 = 'https://git.example.com/o/r/pulls/7';
const thread = (threadId: string): ReviewThreadRead => ({
  state: 'read', threadId, isResolved: false, isOutdated: false, path: 'src/a.ts', line: 3, commentCount: 1,
  comments: [{ id: `${threadId}-c`, url: `${URL_7}#${threadId}`, author: 'ada', createdAt: '2026-12-22T10:00:00.000Z', text: 'x', cut: false }],
});
const answer = (threads: ReviewThreadRead[]): PullRequestReviewThreads => ({ url: URL_7, state: 'open', headSha: 'a'.repeat(40), threads });
const reads = () => vi.fn<ReadThreads>(async (_number, ids) => answer(ids.map(thread)));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hsq-card-threads-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the cached threads of a card', () => {
  let store: ForgeCacheStore;
  let coordinator: ForgeCacheCoordinator;
  beforeEach(() => {
    store = new ForgeCacheStore({ home: Home.sandbox(join(dir, 'home')) });
    coordinator = new ForgeCacheCoordinator(store);
  });
  afterEach(() => { coordinator.close(); store.close(); });

  function setup(prReviewThreads: ReadThreads) {
    const projectForge = openedForge(fakeForge({ client: { prReviewThreads } }), dir, FAKE_FORGE_REMOTE);
    return { projectForge, client: wrapCachedProjectForge(projectForge, dir, coordinator).client as CachedForgeClient };
  }

  it('serves a fresh answer once, reads again on refresh, for other threads and after a mutation', async () => {
    const read = reads();
    const { projectForge, client } = setup(read);
    expect(await client.cardThreads(7, ['A', 'B'])).toEqual({ available: true, ...answer([thread('A'), thread('B')]) });
    await client.cardThreads(7, ['A', 'B']);
    expect(read).toHaveBeenCalledTimes(1);
    await client.cardThreads(7, ['A', 'B'], { refresh: true });
    await client.cardThreads(7, ['A']);
    expect(read).toHaveBeenCalledTimes(3);
    invalidateForgeCacheForMutation(coordinator, projectForge, dir, { kind: 'mergePR', prNumber: 7 });
    await client.cardThreads(7, ['A']);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('forwards review writes through both wrappers and invalidates stale threads even on a lost response', async () => {
    const read = reads();
    const mutateReviewThread = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('timeout'));
    const project = openedForge(fakeForge({ client: { prReviewThreads: read, mutateReviewThread } }), dir, FAKE_FORGE_REMOTE);
    const client = wrapCachedProjectForge(project, dir, coordinator).client as CachedForgeClient;
    const live = wrapWriteThroughLiveProjectForge(project, dir, coordinator).client;
    const action = { action: 'resolve', threadId: 'A', canProceed: () => true } as const;
    await client.cardThreads(7, ['A']);
    await live.mutateReviewThread!(7, action);
    await client.cardThreads(7, ['A']);
    await expect(client.mutateReviewThread!(7, action)).rejects.toThrow('timeout');
    await client.cardThreads(7, ['A']);
    expect(read).toHaveBeenCalledTimes(3);
    expect(mutateReviewThread.mock.calls).toEqual([[7, action], [7, action]]);
  });

  it('does not keep an answer with a thread that it could not read', async () => {
    const read = vi.fn<ReadThreads>(async () => answer([thread('A'), { state: 'unread', threadId: 'B', reason: 'HTTP 502' }]));
    const { client } = setup(read);
    expect(await client.cardThreads(7, ['A', 'B'])).toMatchObject({ available: true, threads: [{ state: 'read' }, { state: 'unread', reason: 'HTTP 502' }] });
    await client.cardThreads(7, ['A', 'B']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('the member itself always reads live, also for a decision', async () => {
    const read = reads();
    const { projectForge, client } = setup(read);
    await client.cardThreads(7, ['A']);
    await client.prReviewThreads!(7, ['A'], 'after-reply');
    await wrapWriteThroughLiveProjectForge(projectForge, dir, coordinator).client.prReviewThreads!(7, ['A'], 'after-reply');
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls.slice(1)).toEqual([[7, ['A'], 'after-reply'], [7, ['A'], 'after-reply']]);
  });

  it('turns a failed read into a reason, and a rate limit stays a rate limit', async () => {
    const failing = (error: Error) => setup(async () => { throw error; }).projectForge;
    expect(await readCardThreads(failing(new Error('HTTP 502')), 7, ['A'])).toEqual({ available: false, reason: 'HTTP 502' });
    await expect(readCardThreads(failing(new ForgeRateLimitedError('slow down')), 7, ['A'])).rejects.toThrow(ForgeRateLimitedError);
    expect(await readCardThreads(openedForge(fakeForge(), dir, FAKE_FORGE_REMOTE), 7, ['A'])).toEqual({ available: false, reason: 'Forge `fake` cannot read review threads.' });
  });
});

describe('GET /runs/:id/cards/:cardId/threads', () => {
  const CARD_OPEN: SupervisorCard['phase'] = 'open';
  const CARD = '00000000-0000-4000-8000-000000000010';
  let store: RunStore;
  let manager: RunManager;
  beforeEach(() => {
    useTestHome(Home.sandbox(join(dir, 'home')));
    store = RunStore.open(join(dir, '.ai/squawk'), { keepLive: true });
    manager = new RunManager(store, dir, { home: testHome(), createRunner: () => { throw new Error('unused'); }, acquireCiResources: acquireInertCiResources });
  });
  afterEach(() => { manager.dispose(); store.close(); useTestHome(undefined); });

  function open(prReviewThreads: ReadThreads, card: Partial<SupervisorCard> = {}) {
    const app = createApp({
      home: testHome(), repoRoot: dir, store, manager, version: 'test', bootProjectId: 'p1',
      projectForge: projectForgeOf(fakeForge({ client: { prReviewThreads } }), FAKE_FORGE_REMOTE),
    });
    const run = store.createRun({ title: 'op', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { cards: [{
      id: CARD, kind: 'review_threads', authority: 'operator', blocking: false, notify: 'always', phase: CARD_OPEN, title: 'Review threads',
      payload: { pr: { ...FAKE_FORGE_REMOTE, number: 7 }, expectedHeadSha: 'a'.repeat(40), threads: [{ threadId: 'A', recommendation: 'resolve' }, { threadId: 'B', recommendation: 'return' }] },
      createdAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z', createdByRunId: run.id, ...card,
    }] });
    return { app, runId: run.id };
  }

  async function get(prReviewThreads: ReadThreads, card?: Partial<SupervisorCard>, cardId = CARD) {
    const { app, runId } = open(prReviewThreads, card);
    const response = await apiRequest(app, `/api/v1/p/p1/runs/${runId}/cards/${cardId}/threads`);
    return { status: response.status, body: await response.json() as unknown };
  }

  it('answers the threads that the card names', async () => {
    const read = reads();
    const { status, body } = await get(read);
    expect(status).toBe(200);
    expect(cardThreadsResponseSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ available: true, url: URL_7, threads: [{ threadId: 'A' }, { threadId: 'B' }], sync: { status: 'fresh' } });
    expect(read).toHaveBeenCalledWith(7, ['A', 'B']);
  });

  it('answers 404 for another card, another kind and a payload that it cannot read', async () => {
    const read = reads();
    expect((await get(read, {}, '00000000-0000-4000-8000-000000000011')).status).toBe(404);
    expect((await get(read, { kind: 'manual' })).status).toBe(404);
    expect((await get(read, { payload: {} })).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });

  it('does not read a pull request of another repository', async () => {
    const read = reads();
    const { body } = await get(read, { payload: { pr: { owner: 'x', repo: 'y', number: 7 }, expectedHeadSha: 'a'.repeat(40), threads: [{ threadId: 'A', recommendation: 'resolve' }] } });
    expect(body).toMatchObject({ available: false, reason: expect.stringContaining('This project is not x/y') });
    expect(read).not.toHaveBeenCalled();
  });

  it('answers a reason when the rate limit stops the read', async () => {
    const { status, body } = await get(async () => { throw new ForgeRateLimitedError('GitHub rate limit'); });
    expect(status).toBe(200);
    expect(body).toMatchObject({ available: false, reason: 'GitHub rate limit' });
  });

  it('a submit reads the forge again: a warm cache decides nothing', async () => {
    let reply = false;
    const read = vi.fn<ReadThreads>(async (_number, ids) => answer(ids.map((id) => {
      const now = thread(id);
      return reply && now.state === 'read' ? { ...now, comments: [...now.comments, { ...now.comments[0]!, id: `${id}-reply` }] } : now;
    })));
    const { app, runId } = open(read);
    const path = `/api/v1/p/p1/runs/${runId}/cards/${CARD}`;
    await apiRequest(app, `${path}/threads`);
    reply = true;
    // The cache still answers with the threads before the reply.
    const shown = cardThreadsResponseSchema.parse(await (await apiRequest(app, `${path}/threads`)).json());
    if (!shown.available) throw new Error(shown.reason);
    expect(read).toHaveBeenCalledTimes(1);
    const values = Object.fromEntries(shown.threads.flatMap((entry) => [
      [reviewThreadFieldId('seen', entry.threadId), reviewThreadSeen(entry)], [reviewThreadFieldId('choice', entry.threadId), 'resolve'],
    ]));
    const response = await apiRequest(app, `${path}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updatedAt: '2026-12-22T10:00:00.000Z', values }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ card: { outcomeData: { threads: [{ outcome: 'changed', reason: 'new_comment' }, { outcome: 'changed' }] } } });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is not open to a task', () => {
    expect(isTaskActorRouteAllowed('GET', `/api/v1/p/p1/runs/${CARD}/cards/${CARD}/threads`)).toBe(false);
  });
});

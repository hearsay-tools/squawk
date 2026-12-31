// real-clock: fixed ISO timestamps of answers only; no assertion reads the date.
import '../built-in-wait-kinds.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubData } from '@open-mercato/cezar-contract/github';
import type { ForgeProjectLogin } from '../core/forge-registry.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { notifyActiveForgeSyncObserver, type ForgeSyncState } from './forge-cache-coordinator.ts';
import { fakeForge, openedForge } from './forge-fixture.testkit.ts';
import { createForgeRoutes } from './forge-routes.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import type { ProjectForgeResolver } from './project-forge.ts';
import type { ProjectContext } from './project-context.ts';
import { createApp } from './server.ts';
import { createWorkspaceRunFeed } from './workspace-run-feed.ts';
import { withCardUis } from './task-projections.ts';

const manager = { isActive: () => false, claimForPublish: () => () => {}, finishBlockedReason: () => undefined, editTask: () => true } as unknown as RunManager;
const found = 'https://git.example.com/acme/new/pull/9';
const foundIssue = 'https://github.com/acme/new/issues/7';

/** `acme/old`, the checkout's origin, was renamed to `acme/new`. */
describe('a renamed repository behind the cockpit API (hearsay-tools/squawk#6283)', () => {
  let dir: string;
  let store: RunStore;
  let app: Hono;
  let id: string;
  let remote: { host: string; owner: string; repo: string };
  let login: ForgeProjectLogin | undefined;
  let projectForge: ProjectForgeResolver;
  let supported: boolean;
  let list: () => Promise<GithubData>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-rename-api-'));
    mkdirSync(join(dir, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(dir, '.ai/squawk'));
    remote = { host: 'git.example.com', owner: 'acme', repo: 'old' };
    login = undefined;
    list = async () => ({ available: true, repo: 'acme/new', issues: [], prs: [] });
    supported = true;
    const forge = () => fakeForge({ client: { list: () => list(), ...(supported ? { discoverRepository: async () => ({ status: 'unknown' as const }) } : {}) } });
    projectForge = async (root) => openedForge(forge(), root, remote, login);
    app = createApp({ home: testHome(), repoRoot: dir, store, manager, version: '0.0.0-test', projectForge });
    store.repoScope.setRepoHandle({ ...remote, name: 'old', unconfirmed: true }, 1);
    ({ id } = store.createRun({ title: 't', workflow: 'w', task: 'research', steps: [] }));
    store.eventLog.appendEvent(id, { type: 'result', result: found });
  });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const listed = async () => (await apiRequest(app, '/api/v1/github')).status;
  const shown = () => store.getRun(id)?.referencedPullRequestUrl;

  it('shows the link once a fresh project list names the repository', async () => {
    expect(shown()).toBeUndefined();
    expect(await listed()).toBe(200);
    expect(shown()).toBe(found);
  });

  it.each<[string, Partial<GithubData>]>([
    ['is unavailable', { available: false }],
    ['names no repository', { repo: undefined }],
    ['names something else', { repo: 'https://git.example.com/acme/new' }],
  ])('keeps the link private when the list %s', async (_name, answer) => {
    list = async () => ({ available: true, repo: 'acme/new', issues: [], prs: [], ...answer }) as GithubData;
    expect(await listed()).toBe(200);
    expect(shown()).toBeUndefined();
  });

  // The store learned the remote's name from a read that began at 1. Every list here ended long after.
  const ended = '2026-12-01T00:00:00.000Z';
  it.each<[string, ForgeSyncState, number | undefined, boolean]>([
    ['stale', { status: 'stale', syncedAt: ended }, 5, false],
    ['still refreshing', { status: 'refreshing', syncedAt: ended }, 5, false],
    ['older than what the store knows', { status: 'fresh', syncedAt: ended }, 0, false],
    ['without a known start', { status: 'fresh', syncedAt: ended }, undefined, false],
    ['fresh', { status: 'fresh', syncedAt: ended }, 5, true],
  ])('reads a cached list that is %s by the start of its read', async (_name, sync, startedAt, proves) => {
    list = async () => { notifyActiveForgeSyncObserver(sync, startedAt); return { available: true, repo: 'acme/new', issues: [], prs: [] }; };
    const routes = new Hono<{ Variables: { project: ProjectContext } }>()
      .use(async (c, next) => { c.set('project', { root: dir, store } as ProjectContext); await next(); })
      .route('/', createForgeRoutes({ projectForge }));
    expect((await routes.request('/github')).status).toBe(200);
    expect(shown()).toBe(proves ? found : undefined);
  });

  it.each([
    ['remote', () => { remote = { ...remote, repo: 'elsewhere' }; }],
    ['login', () => { login = { key: () => 'other', environment: async () => undefined }; }],
    ['readable login', () => { login = { key: () => { throw new Error('locked'); }, environment: async () => undefined }; }],
  ])('ignores the answer when the %s changed during the read', async (_name, change) => {
    list = async () => { change(); return { available: true, repo: 'acme/new', issues: [], prs: [] }; };
    expect(await listed()).toBe(200);
    expect(shown()).toBeUndefined();
  });

  it('dates a stored list that a page polls by the start of its read', async () => {
    expect(await listed()).toBe(200);
    const learned = vi.spyOn(store.repoScope, 'confirmRepoHandle');
    const before = Date.now();
    list = async () => { throw new Error('a poll reads the stored list'); };
    expect(await listed()).toBe(200);
    expect(learned).toHaveBeenCalledOnce();
    expect(learned.mock.calls[0]![1]).toBeLessThanOrEqual(before);
  });

  it('keeps a newer answer over an overlapping list that began before it and ended after it', async () => {
    list = async () => {
      store.repoScope.setRepoHandle({ ...remote, name: 'old' }, Date.now() + 1);
      return { available: true, repo: 'acme/new', issues: [], prs: [] };
    };
    expect(await listed()).toBe(200);
    expect(store.repoScope.repoHandle).toEqual({ ...remote, name: 'old' });
    expect(shown()).toBeUndefined();
  });

  it('leaves a project unscoped when its forge cannot confirm a repository', async () => {
    supported = false;
    store.repoScope.setRepoHandle(null);
    expect(await listed()).toBe(200);
    expect(store.repoScope.repoHandle).toBeNull();
    expect(shown()).toBeUndefined();
  });

  it.each(['closed', 'aborted'])('changes nothing when the read ends after the request or store is %s', async (end) => {
    const controller = new AbortController();
    const scope = store.repoScope.referenceScope;
    list = async () => {
      if (end === 'closed') store.close(); else controller.abort();
      return { available: true, repo: 'acme/new', issues: [], prs: [] };
    };
    const learned = vi.spyOn(store.persistence, 'touch');
    await Promise.resolve(apiRequest(app, '/api/v1/github', { signal: controller.signal })).catch(() => undefined);
    expect(store.repoScope.referenceScope).toBe(scope);
    expect(learned).not.toHaveBeenCalled();
  });

  it.each([['pull request', undefined, found], ['issue', 'github.com', foundIssue]])('sends no private %s link on any route or event', async (_name, host, link) => {
    if (host) {
      store.repoScope.setRepoHandle({ owner: 'acme', name: 'old', unconfirmed: true }, 2);
      ({ id } = store.createRun({ title: 'i', workflow: 'w', task: 'research', steps: [] }));
      store.eventLog.appendEvent(id, { type: 'result', result: link });
    }
    expect(store.getRun(id)?.pendingReferences).toBeDefined();
    const request = (method: string, path: string, body?: unknown) => apiRequest(app, `/api/v1/${path}`, {
      method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const answers = [
      ['GET', 'runs'], ['GET', 'run-summaries'], ['GET', `runs/${id}`], ['PATCH', `runs/${id}`, { title: 'renamed' }],
      ['POST', `runs/${id}/read`], ['POST', `runs/${id}/unread`], ['POST', `runs/${id}/archive`, { archived: false }], ['POST', `runs/${id}/pin`, { pinned: true }],
    ] as const;
    for (const [method, path, body] of answers) {
      const response = await request(method, path, body);
      const text = await response.text();
      expect({ path, status: response.status, names: text.includes(id) }).toEqual({ path, status: 200, names: true });
      expect({ path, leaks: text.includes('pendingReferences') || text.includes(link) }).toEqual({ path, leaks: false });
    }
    expect(JSON.stringify(withCardUis(store.getRun(id)!, store))).not.toMatch(/pendingReferences|acme\/new/);
    // What the agent wrote stays in its transcript.
    expect(JSON.stringify(store.eventLog.readEvents(id))).toContain(link);
    const frames: string[] = [];
    const feed = createWorkspaceRunFeed({
      bootStore: store, contexts: { ids: () => [], peek: () => undefined, onContextBuilt: () => () => {} },
      onWorkspaceEvent: () => () => {}, onUsage: () => () => {}, allUsage: () => ({}), withLiveUsage: (summary) => summary,
    });
    const stops = (['full', 'summary'] as const).map((mode) => feed.connect('p', mode, (_event, data) => { frames.push(data); }));
    store.updateRun(id, { title: 'again' });
    for (const stop of stops) stop();
    expect(frames).toHaveLength(2);
    expect(frames.join()).not.toMatch(/pendingReferences|acme\/new/);
  });
});

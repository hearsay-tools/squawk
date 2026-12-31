// real-clock: fixed ISO timestamps of answers only; no assertion reads the date.
import '../built-in-wait-kinds.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

/** `acme/old`, the checkout's origin, was renamed to `acme/new`. */
describe('a renamed repository behind the cockpit API (hearsay-tools/squawk#6283)', () => {
  let dir: string;
  let store: RunStore;
  let app: Hono;
  let id: string;
  let remote: { host: string; owner: string; repo: string };
  let login: ForgeProjectLogin | undefined;
  let projectForge: ProjectForgeResolver;
  let list: () => Promise<GithubData>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-rename-api-'));
    mkdirSync(join(dir, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(dir, '.ai/squawk'));
    remote = { host: 'git.example.com', owner: 'acme', repo: 'old' };
    login = undefined;
    list = async () => ({ available: true, repo: 'acme/new', issues: [], prs: [] });
    const forge = fakeForge({ client: { list: () => list() } });
    projectForge = async (root) => openedForge(forge, root, remote, login);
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

  it.each<[string, ForgeSyncState, boolean]>([
    ['stale', { status: 'stale' }, false],
    ['still refreshing', { status: 'refreshing' }, false],
    ['older than what the store knows', { status: 'fresh', syncedAt: '1970-01-01T00:00:00.000Z' }, false],
    ['fresh', { status: 'fresh', syncedAt: '2026-12-01T00:00:00.000Z' }, true],
  ])('reads a cached list that is %s by its age', async (_name, sync, proves) => {
    list = async () => { notifyActiveForgeSyncObserver(sync); return { available: true, repo: 'acme/new', issues: [], prs: [] }; };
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

  it('answers a list that ends after the store closed', async () => {
    list = async () => { store.close(); return { available: true, repo: 'acme/new', issues: [], prs: [] }; };
    expect(await listed()).toBe(200);
  });

  it('sends no private field on any route or event', async () => {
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
      expect({ path, leaks: text.includes('pendingReferences') }).toEqual({ path, leaks: false });
    }
    expect(withCardUis(store.getRun(id)!, store)).not.toHaveProperty('pendingReferences');
    const frames: string[] = [];
    const feed = createWorkspaceRunFeed({
      bootStore: store, contexts: { ids: () => [], peek: () => undefined, onContextBuilt: () => () => {} },
      onWorkspaceEvent: () => () => {}, onUsage: () => () => {}, allUsage: () => ({}), withLiveUsage: (summary) => summary,
    });
    const stops = (['full', 'summary'] as const).map((mode) => feed.connect('p', mode, (_event, data) => { frames.push(data); }));
    store.updateRun(id, { title: 'again' });
    for (const stop of stops) stop();
    expect(frames).toHaveLength(2);
    expect(frames.join()).not.toContain('pendingReferences');
  });
});

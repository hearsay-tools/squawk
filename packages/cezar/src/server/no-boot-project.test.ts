import '../features/activity/http-routes.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
sealTestRunners(claudeRunner);
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_BOOT_PROJECT_ERROR_CODE, projectsResponseSchema } from '@open-mercato/cezar-contract/projects';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { testHome } from '../home/test-home.testkit.ts';
import { registerProject } from '../workspace/projects.ts';
import { projectPaths } from '../project-paths.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { RunStore } from '../runs/store.ts';
import { RunManager } from '../workflows/run.ts';
import { createRunner } from '../core/runner-registry.ts';
import { acquireCiResources } from '../ci-wait/resources.ts';
import { createApp } from './server.ts';
import { startServer } from './start-server.ts';

const LOOPBACK = { host: '127.0.0.1:4321' };
const MUTATING_LOOPBACK = { host: '127.0.0.1:4321', 'content-type': 'application/json' };

describe('server with no boot project (hearsay-tools/squawk#4538)', () => {
  const dirs: string[] = [];
  const servers: Array<ReturnType<typeof startServer>> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  const makeGitRepo = (name: string): string => {
    const parent = makeTempDir('hsq-no-boot-repo-');
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    execFileSync('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    return dir;
  };

  const stubDeps = () => {
    const home = testHome({ HSQ_HOME: makeTempDir('hsq-no-boot-home-') });
    return {
      home,
      version: '0.0.0-test',
      createRunner,
      createManager: (store: ConstructorParameters<typeof RunManager>[0], root: string, options: Omit<ConstructorParameters<typeof RunManager>[2], 'acquireCiResources'>) =>
        new RunManager(store, root, { ...options, acquireCiResources }),
      detectEnvironment: async () => [],
    };
  };

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await server.shutdownForRestart();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('starts with zero projects, registers no folder, and answers named 409 on unscoped project routes', async () => {
    const deps = stubDeps();
    const app = createApp(deps);

    const projectsRes = await app.request('/api/v1/projects', { headers: LOOPBACK });
    expect(projectsRes.status).toBe(200);
    const projectsBody = projectsResponseSchema.parse(await projectsRes.json());
    expect(projectsBody.projects).toEqual([]);
    expect(projectsBody.bootProject).toBeNull();

    const healthRes = await app.request('/api/v1/health', { headers: LOOPBACK });
    expect(healthRes.status).toBe(200);
    const healthBody = healthResponseSchema.parse(await healthRes.json());
    expect(healthBody.bootProject).toBeNull();
    expect(healthBody.repoRoot).toBeNull();
    expect(healthBody.repo).toBeNull();
    expect(healthBody.forge).toBeNull();
    expect(healthBody.projects).toEqual([]);

    for (const req of [
      { path: '/api/v1/runs', method: 'GET' },
      { path: '/api/v1/runs', method: 'POST', body: JSON.stringify({ prompt: 'hi' }) },
      { path: '/api/v1/config', method: 'GET' },
      { path: '/api/v1/p/default/runs', method: 'GET' },
      { path: '/api/v1/projects/default', method: 'DELETE' },
      { path: '/api/v1/projects/default', method: 'PATCH', body: JSON.stringify({ tags: ['a'] }) },
      { path: '/api/v1/workspace/activity?project=default', method: 'GET' },
      { path: '/api/v1/workspace/agent-profiles/selection', method: 'PUT', body: JSON.stringify({ projectId: 'default', provider: 'claude', profileId: null }) },
    ]) {
      const res = await app.request(req.path, {
        method: req.method,
        headers: req.body ? MUTATING_LOOPBACK : LOOPBACK,
        ...(req.body ? { body: req.body } : {}),
      });
      expect(res.status, `${req.method} ${req.path}`).toBe(409);
      const json = (await res.json()) as { code?: string; error?: string };
      expect(json.code, `${req.method} ${req.path}`).toBe(NO_BOOT_PROJECT_ERROR_CODE);
      expect(json.error, `${req.method} ${req.path}`).toBeTruthy();
    }

    // Workspace routes keep answering with zero projects.
    expect((await app.request('/api/v1/workspace/runs-index', { headers: LOOPBACK })).status).toBe(200);
    const activityRes = await app.request('/api/v1/workspace/activity', { headers: LOOPBACK });
    expect(activityRes.status).toBe(200);
    expect(((await activityRes.json()) as { projects: unknown[] }).projects).toEqual([]);
    expect((await app.request('/api/v1/not-a-route', { headers: LOOPBACK })).status).toBe(404);
  });

  it('removes an idle startup project, retires every boot alias and reopens its history only by explicit id', async () => {
    const deps = stubDeps();
    const repoRoot = makeGitRepo('demo');
    const boot = await registerProject(repoRoot, 'local', deps.home);
    const store = RunStore.open(projectPaths(repoRoot).write);
    const run = store.createRun({ title: 'saved', workflow: 'quick-task', task: 'keep', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.done);
    const manager = new RunManager(store, repoRoot, { home: deps.home, createRunner, acquireCiResources });
    const server = startServer({ ...deps, repoRoot, bootProjectId: boot.id, store, manager }, 0);
    servers.push(server);
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    const get = async (path: string) => (await fetch(origin + path)).json();
    const add = (root: string) => fetch(`${origin}/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root }),
    });
    expect(await get('/health')).toMatchObject({ bootProject: boot.id, repoRoot });
    expect((await fetch(`${origin}/projects/default`, { method: 'DELETE' })).status).toBe(200);
    expect(await get('/projects')).toMatchObject({ projects: [], bootProject: null });
    expect(await get('/health')).toMatchObject({ projects: [], bootProject: null, repoRoot: null, repo: null, forge: null });
    expect(await get('/workspace/activity')).toMatchObject({ projects: [] });
    expect(await get('/workspace/runs-index')).toMatchObject({ runs: [] });
    expect((await add(makeGitRepo('demo'))).status).toBe(200);
    expect((await fetch(`${origin}/p/${boot.id}/runs`)).status).toBe(404);
    for (const path of ['/p/default/runs', '/workspace/activity?project=default', '/runs']) {
      const response = await fetch(origin + path, path === '/runs' ? { method: 'POST' } : {});
      expect(response.status, path).toBe(409);
      expect(await response.json()).toMatchObject({ code: NO_BOOT_PROJECT_ERROR_CODE });
    }
    expect((await add(repoRoot)).status).toBe(200);
    expect(await get(`/p/${boot.id}/runs`)).toMatchObject([{ id: run.id, title: 'saved' }]);
    expect(await get('/projects')).toMatchObject({ bootProject: null });
    expect((await fetch(`${origin}/runs`)).status).toBe(409);
    expect((await fetch(`${origin}/projects/${boot.id}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('registers and serves added projects via /api/v1/p/:id while keeping unscoped routes 409, and removes the last project cleanly', async () => {
    const deps = stubDeps();
    const repo = makeGitRepo('alpha');
    const server = startServer(deps, 0);
    servers.push(server);
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    const initial = projectsResponseSchema.parse(await (await fetch(`${origin}/api/v1/projects`)).json());
    expect(initial.projects).toEqual([]);
    expect(initial.bootProject).toBeNull();

    const addRes = await fetch(`${origin}/api/v1/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: repo }),
    });
    expect(addRes.status).toBe(200);
    const added = (await addRes.json()) as { project: { id: string; root: string } };
    expect(added.project.id).toBe('alpha');

    const scopedRuns = await fetch(`${origin}/api/v1/p/${added.project.id}/runs`);
    expect(scopedRuns.status).toBe(200);
    expect(await scopedRuns.json()).toEqual([]);

    // Unscoped project routes still return the named 409 because there is still no boot project.
    const unscopedRuns = await fetch(`${origin}/api/v1/runs`);
    expect(unscopedRuns.status).toBe(409);
    expect(await unscopedRuns.json()).toMatchObject({ code: NO_BOOT_PROJECT_ERROR_CODE });

    // Removing the only project succeeds because no project is pinned as boot.
    const removeRes = await fetch(`${origin}/api/v1/projects/${added.project.id}`, { method: 'DELETE' });
    expect(removeRes.status).toBe(200);
    const afterRemove = projectsResponseSchema.parse(await (await fetch(`${origin}/api/v1/projects`)).json());
    expect(afterRemove.projects).toEqual([]);
    expect(afterRemove.bootProject).toBeNull();
  });

  it('opens an existing home with saved projects unchanged on a no-boot-project server', async () => {
    const deps = stubDeps();
    const repo = makeGitRepo('saved-repo');
    const existing = await registerProject(repo, 'local', deps.home);

    const app = createApp(deps);
    const projectsRes = await app.request('/api/v1/projects', { headers: LOOPBACK });
    expect(projectsRes.status).toBe(200);
    const body = projectsResponseSchema.parse(await projectsRes.json());
    expect(body.bootProject).toBeNull();
    expect(body.projects.map((p) => p.id)).toEqual([existing.id]);

    const runsRes = await app.request(`/api/v1/p/${existing.id}/runs`, { headers: LOOPBACK });
    expect(runsRes.status).toBe(200);
    expect(await runsRes.json()).toEqual([]);
  });

  it('preserves plain boot-project behavior for both a git repository and a non-repository folder', async () => {
    for (const kind of ['git-repo', 'non-repo'] as const) {
      const deps = stubDeps();
      const root = kind === 'git-repo' ? makeGitRepo('plain-repo') : makeTempDir('hsq-plain-folder-');
      const registered = await registerProject(root, 'local', deps.home);
      const store = RunStore.open(projectPaths(root).write);
      try {
        const manager = new RunManager(store, root, { createRunner, home: deps.home, acquireCiResources });
        const app = createApp({ ...deps, repoRoot: root, bootProjectId: registered.id, store, manager });

        const projectsRes = await app.request('/api/v1/projects', { headers: LOOPBACK });
        expect(projectsRes.status, kind).toBe(200);
        const projectsBody = projectsResponseSchema.parse(await projectsRes.json());
        expect(projectsBody.bootProject, kind).toBe(registered.id);
        expect(projectsBody.projects.map((p) => p.id), kind).toContain(registered.id);

        const healthRes = await app.request('/api/v1/health', { headers: LOOPBACK });
        expect(healthRes.status, kind).toBe(200);
        const healthBody = healthResponseSchema.parse(await healthRes.json());
        expect(healthBody.bootProject, kind).toBe(registered.id);
        expect(healthBody.repoRoot, kind).toBe(root);

        const unscopedRuns = await app.request('/api/v1/runs', { headers: LOOPBACK });
        expect(unscopedRuns.status, kind).toBe(200);
        expect(await unscopedRuns.json(), kind).toEqual([]);
      } finally {
        store.close();
      }
    }
  });
});

import '../../built-in-run-slots.testkit.ts';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { Home } from '../../home/home.ts';
import { testHome, useTestHome } from '../../home/test-home.testkit.ts';
import { projectPaths } from '../../project-paths.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { RunStore } from '../../runs/store.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { notifyProjectStoreOpened } from '../../server/plugin-server-hooks.ts';
import type { RunManager, StartRunInput } from '../../workflows/run.ts';
import { mergeWriteWorkspaceConfig } from '../../workspace/config.ts';
import { clearProjectProbeCache, registerProject } from '../../workspace/projects.ts';
import { useWebhookFetch, waitForWebhookIdle } from './fetch.testkit.ts';
import { webhooksServerHook } from './server-plugin.ts';

sealTestRunners(claudeRunner);

interface PostedDelivery {
  url: string;
  body: Record<string, unknown>;
}

describe('webhooks server hook lifecycle', () => {
  let root: string;
  let homeDir: string;
  let repoRoot: string;
  let store: RunStore;
  let projectId: string;
  let posted: PostedDelivery[];
  let restoreFetch: (() => void) | undefined;

  const fakeFetch = (async (url: string, init: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  beforeEach(async () => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'hsq-webhooks-hook-'));
    homeDir = join(root, 'home');
    repoRoot = join(root, 'repo');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    useTestHome(Home.sandbox(homeDir));
    clearProjectProbeCache();
    vi.stubEnv('HSQ_DRY_RUN', '0');
    store = RunStore.open(projectPaths(repoRoot).write);
    projectId = (await registerProject(repoRoot, undefined, testHome())).id;
    await mergeWriteWorkspaceConfig((config) => {
      config.projects.find((p) => p.id === projectId)!.webhook = { url: 'https://bot.example/hook', token: 'secret' };
    }, testHome());
    posted = [];
    restoreFetch = useWebhookFetch(fakeFetch);
  });

  afterEach(() => {
    restoreFetch?.();
    store.close();
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('attaches in onProjectStoreOpened before recovery and sends with the bound origin once startServer listens', async () => {
    const run = store.createRun({ title: 'recover', task: 'recover', workflow: 'quick-task', steps: [] });
    store.updateRun(run.id, { pluginOptions: { webhooks: true } });
    // Simulate boot: onProjectStoreOpened runs before recovery and before startServer exists.
    notifyProjectStoreOpened({
      home: testHome(),
      id: projectId,
      root: repoRoot,
      dataDir: projectPaths(repoRoot).write,
      store,
    }, { serverHooks: [webhooksServerHook] });

    // Recovery transitions the opted-in run while the server has not bound yet.
    setRunStatus(store, run.id, RUN_STATUS.failed);
    await Promise.resolve();
    expect(posted).toEqual([]);

    const { startServer } = await import('../../server/start-server.ts');
    const srv = startServer({
      home: testHome(),
      repoRoot,
      bootProjectId: projectId,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      serverHooks: [webhooksServerHook],
    }, 0);
    try {
      if (!srv.listening) await once(srv, 'listening');
      const port = (srv.address() as AddressInfo).port;
      await waitForWebhookIdle(store);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.body).toMatchObject({
        event: 'task.status',
        runId: run.id,
        status: RUN_STATUS.failed,
        url: `http://127.0.0.1:${port}/p/${projectId}/tasks/${run.id}`,
      });
    } finally {
      await srv.shutdownForRestart();
    }
  });

  it('sends no webhook for a headless store when onProjectStoreOpened was never called', async () => {
    const run = store.createRun({ title: 'headless', task: 'headless', workflow: 'quick-task', steps: [] });
    store.updateRun(run.id, { pluginOptions: { webhooks: true } });
    setRunStatus(store, run.id, RUN_STATUS.done);
    await waitForWebhookIdle(store);
    expect(posted).toEqual([]);
  });
});

describe('bundled webhooks feature present vs absent', () => {
  let root: string;
  let emptyFeatures: string;
  let homeDir: string;
  let repoRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'hsq-webhooks-boot-'));
    emptyFeatures = mkdtempSync(join(root, 'empty-features-'));
    homeDir = join(root, 'home');
    repoRoot = join(root, 'repo');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    vi.stubEnv('HSQ_DRY_RUN', '1');
    vi.stubEnv('HSQ_REMOTE', '');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('exposes capabilities.webhooks: true and routes on default boot, and refuses notify:true with 400 when absent', async () => {
    // 1. Default install: bundled webhooks feature loaded.
    vi.resetModules();
    {
      const { bootRuntime } = await import('../../boot.ts');
      await bootRuntime();
      const { Home: HomeCtor } = await import('../../home/home.ts');
      const { registerProject: register } = await import('../../workspace/projects.ts');
      const { RunStore: Store } = await import('../../runs/store.ts');
      const { createApp: makeApp } = await import('../../server/server.ts');
      const home = HomeCtor.sandbox(homeDir);
      const projectId = (await register(repoRoot, undefined, home)).id;
      const s = Store.open(projectPaths(repoRoot).write);
      try {
        const app = makeApp({ home, repoRoot, bootProjectId: projectId, store: s, manager: {} as RunManager, version: '0.0.0-test' });
        const health = (await (await apiRequest(app, '/api/v1/health')).json()) as { capabilities: Record<string, boolean | undefined> };
        expect(health.capabilities.webhooks).toBe(true);
        expect((await apiRequest(app, '/api/v1/agent-webhooks')).status).toBe(200);
        const created = await apiRequest(app, `/api/v1/projects/${projectId}/webhooks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Bot', url: 'https://bot.example/hook', tasks: true }),
        });
        expect(created.status).toBe(201);
        const run = s.createRun({ title: 'handoff', task: 'handoff', workflow: 'quick-task', steps: [] });
        const notifyRes = await apiRequest(app, `/api/v1/runs/${run.id}/notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ notify: true, message: 'ping me' }),
        });
        expect(notifyRes.status).toBe(200);
        const { waitForWebhookIdle: waitIdle } = await import('./fetch.testkit.ts');
        await waitIdle(s);
        expect(s.eventLog.readEvents(run.id).flatMap(localEvidence).filter((event) => event.type === 'webhook.dry-run')).toEqual([
          expect.objectContaining({ event: 'task.subscribed', payload: expect.objectContaining({ message: 'ping me' }) }),
        ]);
      } finally {
        s.close();
      }
    }

    // 2. Absent features folder: capabilities.webhooks omitted, 7 routes 404, notify:true 400 before no-webhook check, existing subscriptions are untouched.
    vi.resetModules();
    {
      const { bootRuntime } = await import('../../boot.ts');
      await bootRuntime({ bundledFeaturesDir: emptyFeatures });
      const { hasCliCommand } = await import('../../core/cli-registry.ts');
      expect(hasCliCommand('webhook')).toBe(false);
      const { Home: HomeCtor } = await import('../../home/home.ts');
      const { registerProject: register } = await import('../../workspace/projects.ts');
      const { RunStore: Store } = await import('../../runs/store.ts');
      const { createApp: makeApp } = await import('../../server/server.ts');
      const home = HomeCtor.sandbox(homeDir);
      const projectId = (await register(repoRoot, undefined, home)).id;
      const s = Store.open(projectPaths(repoRoot).write);
      const manager = {
        startRun: (_wf: unknown, input: StartRunInput) => s.createRun({ title: input.task, task: input.task, workflow: 'quick-task', pluginOptions: input.pluginOptions, steps: [] }),
      } as unknown as RunManager;
      try {
        const app = makeApp({ home, repoRoot, bootProjectId: projectId, store: s, manager, version: '0.0.0-test' });
        const health = (await (await apiRequest(app, '/api/v1/health')).json()) as { capabilities: Record<string, boolean | undefined> };
        expect(Object.hasOwn(health.capabilities, 'webhooks')).toBe(false);

        for (const [method, path] of [
          ['GET', '/api/v1/agent-webhooks'],
          ['POST', '/api/v1/agent-webhooks/bot'],
          ['POST', `/api/v1/projects/${projectId}/webhook/test`],
          ['POST', `/api/v1/projects/${projectId}/webhooks`],
          ['PATCH', `/api/v1/projects/${projectId}/webhooks/w1`],
          ['DELETE', `/api/v1/projects/${projectId}/webhooks/w1`],
          ['POST', `/api/v1/projects/${projectId}/webhooks/w1/test`],
        ] as const) {
          expect((await apiRequest(app, path, { method })).status, `${method} ${path}`).toBe(404);
        }

        const startRes = await apiRequest(app, '/api/v1/runs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ task: 'work', workflow: 'quick-task', pluginOptions: { webhooks: true } }),
        });
        expect(startRes.status).toBe(400);
        expect(await startRes.json()).toEqual({ error: 'Unknown task option: webhooks' });

        const run = s.createRun({ title: 'existing', task: 'existing', workflow: 'quick-task', steps: [] });
        s.updateRun(run.id, { pluginOptions: { webhooks: true } });
        const notifyOn = await apiRequest(app, `/api/v1/runs/${run.id}/notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ notify: true }),
        });
        expect(notifyOn.status).toBe(404);
        expect(s.getRun(run.id)?.pluginOptions?.webhooks).toBe(true);

        const notifyOff = await apiRequest(app, `/api/v1/runs/${run.id}/notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ notify: false }),
        });
        expect(notifyOff.status).toBe(404);
        expect(s.getRun(run.id)?.pluginOptions?.webhooks).toBe(true);
      } finally {
        s.close();
      }
    }
  });
});

function localEvidence(event: { type: string; evidence?: unknown }) {
  return event.type === 'cockpit.note' && event.evidence ? [event.evidence as Record<string, unknown>] : [];
}

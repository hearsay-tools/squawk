import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import type { WorkflowDef } from './types.ts';

const git = promisify(execFile);
const WORKFLOW: WorkflowDef = { name: 'absent-reports-webhooks', source: 'built-in', steps: [{ id: 's1', prompt: '{{task}}' }] };

describe('boot, HTTP, WebSocket, CLI and task execution with bundled reports and webhooks absent (hearsay-tools/squawk#4571)', () => {
  let root: string;
  let emptyFeatures: string;
  let emptyHost: string;
  let homeDir: string;
  let repoRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('CEZ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
    vi.stubEnv('CEZ_AUTONAME', '0');
    vi.stubEnv('HSQ_DRY_RUN', '1');
    vi.stubEnv('CEZ_DRY_RUN', '1');
    root = mkdtempSync(join(realpathSync(tmpdir()), 'hsq-absent-rw-'));
    emptyFeatures = mkdtempSync(join(root, 'features-'));
    emptyHost = mkdtempSync(join(root, 'host-'));
    homeDir = mkdtempSync(join(root, 'home-'));
    repoRoot = join(root, 'repo');
    await git('git', ['init', '-q', '-b', 'main', repoRoot]);
    await git('git', ['config', 'gc.auto', '0'], { cwd: repoRoot });
    await git('git', ['config', 'maintenance.auto', 'false'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'ok\n');
    await git('git', ['add', '-A'], { cwd: repoRoot });
    await git('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'init'], { cwd: repoRoot });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('omits reports and webhooks from plugins/health/topics/CLI/prompts, returns 404 on their routes, refuses notify:true, and still publishes artifacts', async () => {
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ bundledFeaturesDir: emptyFeatures, pluginsDir: emptyHost });

    const { Home } = await import('../home/home.ts');
    const home = Home.sandbox(homeDir);

    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { formatPluginReport } = await import('../plugin/cli.ts');
    const { registeredLiveTopics } = await import('../core/live-topic-registry.ts');

    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    const loadedNames = report.loaded.map((plugin) => plugin.name);
    expect(loadedNames).not.toContain('reports');
    expect(loadedNames).not.toContain('webhooks');
    const formatted = formatPluginReport(report);
    expect(formatted).not.toMatch(/^\s+reports\s+/m);
    expect(formatted).not.toMatch(/^\s+webhooks\s+/m);
    expect(formatted).not.toContain('live topics: reports');
    expect(formatted).not.toContain('commands: webhook');
    expect(formatted).not.toContain('launch parts: webhooks');
    expect(registeredLiveTopics()).toEqual([]);

    // `hsq webhook` fails with `unknown command: webhook` and help omits it.
    const { defaultCliDeps, main } = await import('../cli-dispatch.ts');
    const log = vi.fn();
    const error = vi.fn();
    const processStub = {
      argv: ['/bin/node', '/bin/hsq', 'webhook', 'list'],
      env: {},
      cwd: () => repoRoot,
      exitCode: undefined as number | undefined,
    };
    await main({
      ...defaultCliDeps,
      process: processStub as unknown as NodeJS.Process,
      console: { log, error, warn: vi.fn() } as unknown as Console,
      resolveCliHome: () => home,
      prepareOperatorHome: () => home,
      getRepoInfo: vi.fn().mockResolvedValue(null),
      readOwnVersion: () => '0.0.0-test',
      serveCommand: vi.fn(),
      serverCommand: vi.fn(),
      runCommand: vi.fn(),
      initCommand: vi.fn(),
    });
    expect(processStub.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('unknown command: webhook'));
    expect(log).toHaveBeenCalledWith(expect.not.stringContaining('hsq webhook'));

    // Register the project with a saved webhook (task + agent) to prove saved settings stay intact,
    // no webhook launch prompt is injected, and notify:true fails before the no-webhook check.
    const { clearProjectProbeCache, registerProject } = await import('../workspace/projects.ts');
    const { loadWorkspaceConfig, mergeWriteWorkspaceConfig } = await import('../workspace/config.ts');
    clearProjectProbeCache();
    const projectId = (await registerProject(repoRoot, undefined, home)).id;
    await mergeWriteWorkspaceConfig((config) => {
      const entry = config.projects.find((p) => p.id === projectId);
      if (!entry) return;
      entry.webhooks = [{
        id: 'wh-saved',
        name: 'ops',
        url: 'http://127.0.0.1:9/hook',
        tasks: true,
        agent: true,
        description: 'Send ops updates',
      }];
    }, home);

    const { RunStore } = await import('../runs/store.ts');
    const { RunManager } = await import('./run.ts');
    const { fakeRunnerFactory } = await import('../core/fake-runner-factory.testkit.ts');
    const { acquireCiResources } = await import('../ci-wait/resources.ts');
    const { createApp } = await import('../server/server.ts');
    const { createSocketHub, WS_PATH } = await import('../server/ws.ts');
    const { apiRequest } = await import('../server/loopback-request.testkit.ts');
    const { WEBHOOKS_UNAVAILABLE_ERROR } = await import('../server/start-run-options.ts');
    const { runArtifactCommand } = await import('../task-files/artifact-cli.ts');

    const store = RunStore.open(join(repoRoot, '.ai/squawk'));
    const specs: AgentRunSpec[] = [];
    const artifactHtml = '<!doctype html><html><head><title>Absent Test Report</title></head><body><p>ok</p></body></html>';
    const reportSource = join(root, 'report.html');
    writeFileSync(reportSource, artifactHtml);

    const manager = new RunManager(store, repoRoot, {
      home,
      acquireCiResources,
      cockpit: { origin: 'http://127.0.0.1:4321', projectId },
      createRunner: fakeRunnerFactory((backend: string) => ({
        backend,
        systemPromptOnResume: 'resent' as const,
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
        startSession: (spec: AgentRunSpec) => {
          specs.push(spec);
          const result = runArtifactCommand(['publish', reportSource], { ...process.env, ...spec.env })
            .then((code) => {
              if (code !== 0) throw new Error(`artifact publish exited with ${code}`);
              return { text: 'ok', toolCalls: [], tokensUsed: 0 };
            });
          return {
            result,
            sendMessage: () => false,
            discardQueuedMessages: () => {},
            holdsHumanInput: () => false,
            end: () => {},
            interrupt: () => {},
            open: false,
          };
        },
        interrupt: async () => {},
      })),
    });

    const socketHub = createSocketHub({ heartbeatMs: 60_000 });
    let wsServer: Server | undefined;
    try {
      const app = createApp({
        home,
        repoRoot,
        store,
        manager,
        version: '0.0.0-test',
        bootProjectId: projectId,
        socketHub,
      });

      // Health omits both capabilities and both plugins.
      const healthRes = await apiRequest(app, '/api/v1/health');
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        capabilities: Record<string, boolean | undefined>;
        plugins: { loaded: Array<{ name: string }> };
      };
      expect(Object.hasOwn(health.capabilities, 'reports')).toBe(false);
      expect(Object.hasOwn(health.capabilities, 'webhooks')).toBe(false);
      expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('reports');
      expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('webhooks');

      // Reports routes (2) and webhooks routes (7) all answer 404.
      const absentRoutes: Array<[string, string, unknown?]> = [
        ['GET', '/api/v1/reports'],
        ['GET', '/api/v1/reports/state'],
        ['GET', '/api/v1/agent-webhooks'],
        ['POST', '/api/v1/agent-webhooks/ops', { message: 'hi' }],
        ['POST', `/api/v1/projects/${projectId}/webhook/test`],
        ['POST', `/api/v1/projects/${projectId}/webhooks`, { name: 'new', url: 'http://127.0.0.1:9/h' }],
        ['PATCH', `/api/v1/projects/${projectId}/webhooks/wh-saved`, { name: 'renamed' }],
        ['DELETE', `/api/v1/projects/${projectId}/webhooks/wh-saved`],
        ['POST', `/api/v1/projects/${projectId}/webhooks/wh-saved/test`],
      ];
      for (const [method, path, body] of absentRoutes) {
        const res = await apiRequest(app, path, {
          method,
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        });
        expect(res.status, `${method} ${path}`).toBe(404);
      }

      // Subscribing to `reports:project:<id>` gets the hub's unknown-topic answer.
      wsServer = createServer();
      wsServer.on('upgrade', (req, socket, head) => {
        socketHub.handleUpgrade(req, socket, head, { trusted: true });
      });
      await new Promise<void>((resolve) => wsServer!.listen(0, '127.0.0.1', resolve));
      const address = wsServer.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`);
      const nextFrame = new Promise<unknown>((resolve) => {
        ws.once('message', (raw) => resolve(JSON.parse(String(raw))));
      });
      await once(ws, 'open');
      const topic = `reports:project:${projectId}`;
      ws.send(JSON.stringify({ type: 'subscribe', topic }));
      expect(await nextFrame).toEqual({ type: 'error', topic, error: 'unknown topic' });
      ws.close();
      await once(ws, 'close');

      // `notify: true` is refused with 400 on POST /runs and POST /runs/:id/notify; `notify: false` still clears.
      const createNotifyRes = await apiRequest(app, '/api/v1/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflow: 'quick-task', task: 'notify refused', runner: 'claude', notify: true }),
      });
      expect(createNotifyRes.status).toBe(400);
      expect(await createNotifyRes.json()).toEqual({ error: WEBHOOKS_UNAVAILABLE_ERROR });

      const existing = store.createRun({
        title: 'already subscribed',
        workflow: 'quick-task',
        task: 'already subscribed',
        notify: true,
        steps: [],
      });
      const enableNotifyRes = await apiRequest(app, `/api/v1/runs/${existing.id}/notify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notify: true }),
      });
      expect(enableNotifyRes.status).toBe(400);
      expect(await enableNotifyRes.json()).toEqual({ error: WEBHOOKS_UNAVAILABLE_ERROR });
      expect(store.getRun(existing.id)?.notify).toBe(true);

      const clearNotifyRes = await apiRequest(app, `/api/v1/runs/${existing.id}/notify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notify: false }),
      });
      expect(clearNotifyRes.status).toBe(200);
      expect(store.getRun(existing.id)?.notify).toBeUndefined();

      // Saved webhooks stay intact in the registry.
      const persisted = (await loadWorkspaceConfig(home.workspaceConfig)).projects.find((p) => p.id === projectId);
      expect(persisted?.webhooks?.map((w) => w.id)).toEqual(['wh-saved']);

      // A task runs with no webhook launch prompt, publishes an artifact, and completes; the artifact lists and opens.
      const record = manager.startRun(WORKFLOW, { task: 'publish artifact without reports or webhooks', runner: 'claude', worktree: false });
      // bound: fake runner resolves after publishing the artifact; wait for run settlement.
      await vi.waitFor(() => {
        const current = store.getRun(record.id);
        expect(specs.length, `run=${JSON.stringify({ status: current?.status, error: current?.error })}`).toBe(1);
        expect(manager.isActive(record.id)).toBe(false);
        expect(current?.status).toBe('done');
      }, { timeout: 15_000 });

      const prompt = specs[0]?.systemPrompt ?? '';
      expect(prompt).toContain('## Task artifacts');
      expect(prompt).not.toContain('## Project webhooks');
      expect(prompt).not.toContain('webhook send');

      const listRes = await apiRequest(app, `/api/v1/runs/${record.id}/artifacts`);
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { artifacts: Array<{ id: string; name: string; title?: string }> };
      expect(listed.artifacts).toHaveLength(1);
      const published = listed.artifacts[0]!;
      expect(published.name).toBe('report.html');
      expect(published.title).toBe('Absent Test Report');

      const previewRes = await apiRequest(app, `/api/v1/runs/${record.id}/artifacts/${published.id}`);
      expect(previewRes.status).toBe(200);
      expect(await previewRes.json()).toMatchObject({
        type: 'file',
        content: artifactHtml,
        artifact: { id: published.id, name: 'report.html' },
      });

      const downloadRes = await apiRequest(app, `/api/v1/runs/${record.id}/artifacts/${published.id}/download`);
      expect(downloadRes.status).toBe(200);
      expect(await downloadRes.text()).toBe(artifactHtml);
    } finally {
      socketHub.close();
      if (wsServer?.listening) {
        await new Promise<void>((resolve) => wsServer!.close(() => resolve()));
      }
      manager.dispose();
      store.persistence.flush();
    }
  });
});

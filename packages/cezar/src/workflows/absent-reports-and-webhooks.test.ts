import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import type { RunManager } from './run.ts';
import type { WorkflowDef } from './types.ts';

const git = promisify(execFile);
const WORKFLOW: WorkflowDef = { name: 'absent-reports', source: 'built-in', steps: [{ id: 's1', prompt: '{{task}}' }] };

describe('boot, HTTP, WebSocket, CLI and task execution without the Reports feature (hearsay-tools/squawk#4571) or a Webhooks plugin', () => {
  let root: string;
  let emptyFeatures: string;
  let emptyHost: string;
  let homeDir: string;
  let repoRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
    vi.stubEnv('HSQ_DRY_RUN', '1');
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

  it('omits Reports from plugins, health and topics, returns 404 on its routes, and still publishes artifacts', async () => {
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
    const formatted = formatPluginReport(report);
    expect(formatted).not.toMatch(/^\s+reports\s+/m);
    expect(formatted).not.toContain('live topics: reports');
    expect(registeredLiveTopics()).toEqual([]);

    const { clearProjectProbeCache, registerProject } = await import('../workspace/projects.ts');
    clearProjectProbeCache();
    const projectId = (await registerProject(repoRoot, undefined, home)).id;

    const { RunStore } = await import('../runs/store.ts');
    const { RunManager } = await import('./run.ts');
    const { fakeRunnerFactory } = await import('../core/fake-runner-factory.testkit.ts');
    const { acquireCiResources } = await import('../ci-wait/resources.ts');
    const { createApp } = await import('../server/server.ts');
    const { createSocketHub, WS_PATH } = await import('../server/ws.ts');
    const { apiRequest } = await import('../server/loopback-request.testkit.ts');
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

      const healthRes = await apiRequest(app, '/api/v1/health');
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        capabilities: Record<string, boolean | undefined>;
        plugins: { loaded: Array<{ name: string }> };
      };
      expect(Object.hasOwn(health.capabilities, 'reports')).toBe(false);
      expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('reports');

      for (const path of ['/api/v1/reports', '/api/v1/reports/state']) {
        expect((await apiRequest(app, path)).status, path).toBe(404);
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

      // A task publishes an artifact and completes; the artifact lists and opens.
      const record = manager.startRun(WORKFLOW, { task: 'publish artifact without reports', runner: 'claude', worktree: false });
      // bound: fake runner resolves after publishing the artifact; wait for run settlement.
      await vi.waitFor(() => {
        const current = store.getRun(record.id);
        expect(specs.length, `run=${JSON.stringify({ status: current?.status, error: current?.error })}`).toBe(1);
        expect(manager.isActive(record.id)).toBe(false);
        expect(current?.status).toBe('done');
      }, { timeout: 15_000 });

      const prompt = specs[0]?.systemPrompt ?? '';
      expect(prompt).toContain('## Task artifacts');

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

  it('knows no Webhooks in a fresh install, and only keeps the webhooks that a user saved', async () => {
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ pluginsDir: emptyHost });
    const { Home } = await import('../home/home.ts');
    const home = Home.sandbox(homeDir);

    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { formatPluginReport } = await import('../plugin/cli.ts');
    const { registeredLiveTopics } = await import('../core/live-topic-registry.ts');
    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    expect(report.loaded.map((plugin) => plugin.name)).toContain('reports');
    expect(formatPluginReport(report)).not.toContain('webhook');
    expect(registeredLiveTopics().map((topic) => topic.id)).not.toContain('webhooks');

    const { defaultCliDeps, main } = await import('../cli-dispatch.ts');
    const log = vi.fn();
    const error = vi.fn();
    const processStub = { argv: ['/bin/node', '/bin/hsq', 'webhook', 'list'], env: {}, cwd: () => repoRoot, exitCode: undefined as number | undefined };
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
    const help = log.mock.calls.flat().join('\n');
    expect(help).toContain('hsq run');
    expect(help).not.toContain('hsq webhook');

    const { clearProjectProbeCache, registerProject } = await import('../workspace/projects.ts');
    const { mergeWriteWorkspaceConfig } = await import('../workspace/config.ts');
    const { resolveLaunchParts } = await import('../core/launch-registry.ts');
    const { RunStore } = await import('../runs/store.ts');
    const { createApp } = await import('../server/server.ts');
    const { apiRequest } = await import('../server/loopback-request.testkit.ts');
    clearProjectProbeCache();
    const projectId = (await registerProject(repoRoot, undefined, home)).id;
    const store = RunStore.open(join(repoRoot, '.ai/squawk'));
    try {
      const app = createApp({ home, repoRoot, store, manager: {} as RunManager, version: '0.0.0-test', bootProjectId: projectId });
      const send = async (method: string, path: string, body?: unknown) => {
        const res = await apiRequest(app, `/api/v1${path}`, body === undefined ? { method }
          : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, text: await res.text() };
      };
      const health = await send('GET', '/health');
      expect(health.status).toBe(200);
      expect(health.text).not.toMatch(/webhook/i);

      // As an older Squawk saved them: the list, and the single key before it.
      const webhooks = [{ id: 'ops', name: 'Private name', url: 'http://127.0.0.1:9/hook', token: 'saved-token', tasks: true, agent: true, description: 'Send ops updates' }];
      const webhook = { url: 'http://127.0.0.1:9/single', token: 'saved-token' };
      await mergeWriteWorkspaceConfig((config) => {
        Object.assign(config.projects.find((project) => project.id === projectId)!, { webhooks, webhook });
      }, home);
      const file = () => readFileSync(home.workspaceConfig, 'utf8');
      const saved = file();

      const { prompts } = await resolveLaunchParts({ runId: 'fresh', dataDir: join(repoRoot, '.ai/squawk'), repoRoot, home, cockpit: { origin: 'http://127.0.0.1:4321', projectId }, env: {} });
      expect(prompts.join('\n')).toContain('## Task artifacts');
      expect(prompts.join('\n')).not.toMatch(/webhook|Private name/i);

      const run = store.createRun({ title: 'subscribed', workflow: 'quick-task', task: 'subscribed', steps: [] });
      store.updateRun(run.id, { pluginOptions: { webhooks: true } });
      for (const [method, path, body] of [
        ['GET', '/agent-webhooks'],
        ['POST', '/agent-webhooks/ops', { message: 'hi' }],
        ['POST', `/projects/${projectId}/webhook/test`],
        ['POST', `/projects/${projectId}/webhooks`, { name: 'new', url: 'http://127.0.0.1:9/h' }],
        ['PATCH', `/projects/${projectId}/webhooks/ops`, { name: 'renamed' }],
        ['DELETE', `/projects/${projectId}/webhooks/ops`],
        ['POST', `/projects/${projectId}/webhooks/ops/test`],
        ['POST', `/runs/${run.id}/notify`, { notify: true }],
        ['POST', `/runs/${run.id}/notify`, { notify: false }],
      ] as const) {
        expect((await send(method, path, body)).status, `${method} ${path}`).toBe(404);
      }
      expect(await send('POST', '/runs', { workflow: 'quick-task', task: 'notify refused', runner: 'claude', pluginOptions: { webhooks: true } }))
        .toEqual({ status: 400, text: JSON.stringify({ error: 'Unknown task option: webhooks' }) });
      expect(store.getRun(run.id)?.pluginOptions).toEqual({ webhooks: true });
      for (const path of ['/projects', '/health', '/workspace/config', '/workspace/runs-index', '/workspace/activity']) {
        const answer = await send('GET', path);
        expect(answer.status, path).toBe(200);
        expect(answer.text, path).not.toMatch(/Private name|saved-token|127\.0\.0\.1:9/);
      }
      expect(file()).toBe(saved);

      // An edit of the project writes the file and keeps both keys as they were.
      expect((await send('PATCH', `/projects/${projectId}`, { tags: ['ops'] })).status).toBe(200);
      expect(file()).not.toBe(saved);
      const entry = (JSON.parse(file()) as { projects: Array<Record<string, unknown>> }).projects.find((project) => project.id === projectId);
      expect(JSON.stringify([entry?.webhooks, entry?.webhook])).toBe(JSON.stringify([webhooks, webhook]));
    } finally {
      store.close();
    }
  });
});

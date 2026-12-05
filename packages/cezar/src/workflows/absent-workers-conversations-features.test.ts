import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import type { WorkflowDef } from './types.ts';

const git = promisify(execFile);
const WORKFLOW: WorkflowDef = { name: 'absent-workers-conversations', source: 'built-in', steps: [{ id: 's1', prompt: '{{task}}' }] };
const REAL_FEATURES_DIR = join(import.meta.dirname, '..', 'features');

function makeFeatureSubsetDir(parent: string, names: readonly ('workers' | 'conversations')[]): string {
  const dir = mkdtempSync(join(parent, `features-${names.join('-') || 'none'}-`));
  for (const name of names) {
    const folder = join(dir, name);
    mkdirSync(folder, { recursive: true });
    const entryUrl = pathToFileURL(join(REAL_FEATURES_DIR, name, 'index.ts')).href;
    writeFileSync(join(folder, 'index.mjs'), `export { default } from ${JSON.stringify(entryUrl)};\n`);
  }
  return dir;
}

describe('boot, HTTP, session routes, CLI and task execution with workers/conversations features absent (hearsay-tools/squawk#4809)', { timeout: 60_000 }, () => {
  let root: string;
  let emptyHost: string;
  let repoRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('CEZ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
    vi.stubEnv('CEZ_AUTONAME', '0');
    root = mkdtempSync(join(tmpdir(), 'hsq-absent-wc-'));
    emptyHost = mkdtempSync(join(root, 'host-'));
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

  async function runCli(argv: string[]) {
    const { defaultCliDeps, main } = await import('../cli-dispatch.ts');
    const { testHome } = await import('../home/test-home.testkit.ts');
    const log = vi.fn();
    const error = vi.fn();
    const processStub = { argv: ['/bin/node', '/bin/hsq', ...argv], env: {}, cwd: () => repoRoot, exitCode: undefined as number | undefined };
    await main({
      ...defaultCliDeps,
      process: processStub as unknown as NodeJS.Process,
      console: { log, error, warn: vi.fn() } as unknown as Console,
      resolveCliHome: () => testHome(),
      prepareOperatorHome: () => testHome(),
      getRepoInfo: vi.fn().mockResolvedValue(null),
      readOwnVersion: () => '0.0.0-test',
      serveCommand: vi.fn(),
      serverCommand: vi.fn(),
      runCommand: vi.fn(),
      initCommand: vi.fn(),
    });
    return { exitCode: processStub.exitCode, log, error };
  }

  async function openControllerAndApp() {
    const { testHome } = await import('../home/test-home.testkit.ts');
    const { fakeRunnerFactory } = await import('../core/fake-runner-factory.testkit.ts');
    const { RunStore } = await import('../runs/store.ts');
    const { RunManager } = await import('./run.ts');
    const { acquireCiResources } = await import('../ci-wait/resources.ts');
    const { createApp } = await import('../server/server.ts');
    const { CoreSessionController } = await import('../core/session-controller.ts');
    const { createSessionRunsRouter } = await import('../server/session-runs-mount.ts');
    const { projectPaths } = await import('../project-paths.ts');
    const { setRunStatus } = await import('../runs/run-store.testkit.ts');

    const home = testHome();
    const specs: AgentRunSpec[] = [];
    const store = RunStore.open(projectPaths(repoRoot).write);
    const manager = new RunManager(store, repoRoot, {
      home,
      acquireCiResources,
      cockpit: { origin: 'http://127.0.0.1:4321', projectId: 'absent-wc' },
      createRunner: fakeRunnerFactory((backend: string) => ({
        backend,
        systemPromptOnResume: 'resent' as const,
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
        startSession: (spec: AgentRunSpec) => {
          specs.push(spec);
          return {
            result: Promise.resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 }),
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
    const controller = await CoreSessionController.start({
      buildTaskRoutes: createSessionRunsRouter({
        home,
        modelCatalog: { get: () => ({ models: [], source: 'empty' }) as never },
        providerStatus: async () => ({ providers: [] } as never),
      }),
    });
    const detach = controller.attachProject({
      home,
      id: 'absent-wc',
      root: repoRoot,
      dataDir: projectPaths(repoRoot).write,
      store,
      manager,
    });
    const app = createApp({ home, repoRoot, store, manager, version: '0.0.0-test' });
    const parent = store.createRun({ title: 'root', task: 'root task', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(store, parent.id, 'running', {
      worktreePath: repoRoot,
      delegation: { role: 'root', permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'], receipts: [] },
    });
    const token = controller.credentials.issue('absent-wc', parent.id, randomUUID());
    const sessionFetch = (method: string, path: string, body?: unknown) => controller.fetch(new Request(`${controller.origin}${path}`, {
      method,
      headers: { host: new URL(controller.origin!).host, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const close = async () => {
      detach();
      await controller.close();
      manager.dispose();
      store.persistence.flush();
    };
    return { home, store, manager, app, controller, parent, specs, sessionFetch, close };
  }

  it('boots cleanly with both features absent, rejects hsq worker/message and task POST /runs, omits task_start and request wait, returns empty Activity requests, and completes a task', async () => {
    const emptyFeatures = makeFeatureSubsetDir(root, []);
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ bundledFeaturesDir: emptyFeatures, pluginsDir: emptyHost });

    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { formatPluginReport } = await import('../plugin/cli.ts');
    const { registeredAgentTools } = await import('../ci-wait/tool-registry.ts');
    const { flatWaitInputSchema } = await import('../ci-wait/tool-catalog.ts');
    const { readActivityRequests } = await import('../activity/requests.ts');

    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('workers');
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('conversations');
    const formatted = formatPluginReport(report);
    expect(formatted).not.toMatch(/^\s+workers\s+/m);
    expect(formatted).not.toMatch(/^\s+conversations\s+/m);

    expect(registeredAgentTools().map(tool => tool.name)).not.toContain('task_start');
    const waitKindEnum = (flatWaitInputSchema().properties as { kind?: { enum?: string[] } }).kind?.enum ?? [];
    expect(waitKindEnum).not.toContain('request');
    expect(waitKindEnum).toEqual(expect.arrayContaining(['pr', 'timer', 'process']));

    const workerCli = await runCli(['worker', 'list']);
    expect(workerCli.exitCode).toBe(1);
    expect(workerCli.error).toHaveBeenCalledWith(expect.stringContaining('unknown command: worker'));

    const messageCli = await runCli(['message', 'inbox']);
    expect(messageCli.exitCode).toBe(1);
    expect(messageCli.error).toHaveBeenCalledWith(expect.stringContaining('unknown command: message'));

    const env = await openControllerAndApp();
    try {
      const healthRes = await env.app.request('http://127.0.0.1/api/v1/health', { headers: { host: '127.0.0.1' } });
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        capabilities: Record<string, boolean | undefined>;
        plugins: { loaded: Array<{ name: string }> };
      };
      expect(Object.hasOwn(health.capabilities, 'workers')).toBe(false);
      expect(Object.hasOwn(health.capabilities, 'conversations')).toBe(false);
      expect(health.plugins.loaded.map(plugin => plugin.name)).not.toContain('workers');
      expect(health.plugins.loaded.map(plugin => plugin.name)).not.toContain('conversations');

      // Task credential calling POST /runs fails 403 denied_scope without features/workers/.
      const spawnRes = await env.sessionFetch('POST', '/api/v1/runs', {
        task: 'child task',
        workflow: 'quick-task',
        baseline: 'HEAD',
        clientRequestId: randomUUID(),
      });
      expect(spawnRes.status).toBe(403);
      expect(await spawnRes.json()).toMatchObject({ code: 'denied_scope' });

      // Retired /api/v1/delegation/* and absent /api/v1/conversations/* are denied/not mounted.
      expect((await env.sessionFetch('POST', '/api/v1/delegation/list', {})).status).toBe(403);
      expect((await env.sessionFetch('POST', '/api/v1/conversations/inbox', {})).status).toBe(403);

      // Activity request reader degrades to empty requests when features/conversations/ is absent.
      expect(readActivityRequests(env.store, { now: Date.now(), isActive: () => false })).toMatchObject({ requests: [], closed: [] });

      // Ordinary task still completes cleanly with no worker/conversation prompt sections.
      const record = env.manager.startRun(WORKFLOW, { task: 'run without workers or conversations', runner: 'claude', worktree: false });
      // bound: fake runner resolves immediately; wait for run settlement.
      await vi.waitFor(() => {
        const current = env.store.getRun(record.id);
        expect(env.specs.length, `run=${JSON.stringify({ status: current?.status, error: current?.error })}`).toBe(1);
        expect(env.manager.isActive(record.id)).toBe(false);
        expect(current?.status).toBe('done');
      }, { timeout: 15_000 });
      const prompt = env.specs[0]?.systemPrompt ?? '';
      expect(prompt).toContain('## Handoff (Squawk)');
      expect(prompt).toContain('## Task artifacts');
      expect(prompt).not.toContain('task_start');
      expect(prompt).not.toContain('Use Squawk workers for work');
      expect(prompt).not.toContain('For task conversations, use');
    } finally {
      await env.close();
    }
  });

  it('with workers absent alone, refuses hsq worker and task POST /runs while conversations still loads and serves', async () => {
    const onlyConversations = makeFeatureSubsetDir(root, ['conversations']);
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ bundledFeaturesDir: onlyConversations, pluginsDir: emptyHost });

    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { registeredAgentTools } = await import('../ci-wait/tool-registry.ts');
    const { flatWaitInputSchema } = await import('../ci-wait/tool-catalog.ts');

    const loaded = pluginLoadReport().loaded.map(plugin => plugin.name);
    expect(loaded).not.toContain('workers');
    expect(loaded).toContain('conversations');
    expect(registeredAgentTools().map(tool => tool.name)).not.toContain('task_start');
    expect((flatWaitInputSchema().properties as { kind?: { enum?: string[] } }).kind?.enum).toContain('request');

    const workerCli = await runCli(['worker', 'list']);
    expect(workerCli.exitCode).toBe(1);
    expect(workerCli.error).toHaveBeenCalledWith(expect.stringContaining('unknown command: worker'));

    const messageSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const messageHelp = await runCli(['message', '--help']);
    expect(messageHelp.exitCode ?? 0).toBe(0);
    expect(messageSpy).toHaveBeenCalledWith(expect.stringContaining('message'));
    messageSpy.mockRestore();

    const env = await openControllerAndApp();
    try {
      const health = (await (await env.app.request('http://127.0.0.1/api/v1/health', { headers: { host: '127.0.0.1' } })).json()) as {
        capabilities: Record<string, boolean | undefined>;
      };
      expect(Object.hasOwn(health.capabilities, 'workers')).toBe(false);
      expect(health.capabilities.conversations).toBe(true);

      const spawnRes = await env.sessionFetch('POST', '/api/v1/runs', {
        task: 'child task',
        workflow: 'quick-task',
        baseline: 'HEAD',
        clientRequestId: randomUUID(),
      });
      expect(spawnRes.status).toBe(403);
      expect(await spawnRes.json()).toMatchObject({ code: 'denied_scope' });

      const inboxRes = await env.sessionFetch('POST', '/api/v1/conversations/inbox', {});
      expect(inboxRes.status).toBe(200);
      expect(await inboxRes.json()).toEqual({ messages: [], outcomes: [] });
    } finally {
      await env.close();
    }
  });

  it('with conversations absent alone, refuses hsq message, omits request wait and Activity requests, while workers still loads', async () => {
    const onlyWorkers = makeFeatureSubsetDir(root, ['workers']);
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ bundledFeaturesDir: onlyWorkers, pluginsDir: emptyHost });

    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { registeredAgentTools } = await import('../ci-wait/tool-registry.ts');
    const { flatWaitInputSchema } = await import('../ci-wait/tool-catalog.ts');
    const { readActivityRequests } = await import('../activity/requests.ts');

    const loaded = pluginLoadReport().loaded.map(plugin => plugin.name);
    expect(loaded).toContain('workers');
    expect(loaded).not.toContain('conversations');
    expect(registeredAgentTools().map(tool => tool.name)).toContain('task_start');
    expect((flatWaitInputSchema().properties as { kind?: { enum?: string[] } }).kind?.enum).not.toContain('request');

    const messageCli = await runCli(['message', 'inbox']);
    expect(messageCli.exitCode).toBe(1);
    expect(messageCli.error).toHaveBeenCalledWith(expect.stringContaining('unknown command: message'));

    const workerSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const workerHelp = await runCli(['worker', '--help']);
    expect(workerHelp.exitCode ?? 0).toBe(0);
    expect(workerSpy).toHaveBeenCalledWith(expect.stringContaining('worker'));
    workerSpy.mockRestore();

    const env = await openControllerAndApp();
    try {
      const health = (await (await env.app.request('http://127.0.0.1/api/v1/health', { headers: { host: '127.0.0.1' } })).json()) as {
        capabilities: Record<string, boolean | undefined>;
      };
      expect(health.capabilities.workers).toBe(true);
      expect(Object.hasOwn(health.capabilities, 'conversations')).toBe(false);

      expect(readActivityRequests(env.store, { now: Date.now(), isActive: () => false })).toMatchObject({ requests: [], closed: [] });
      expect((await env.sessionFetch('POST', '/api/v1/conversations/inbox', {})).status).toBe(403);

      // Peer wait fails closed when conversations feature is absent.
      const peer = env.store.createRun({ title: 'peer', task: 'peer task', workflow: 'quick-task', runner: 'claude', steps: [] });
      const peerWait = await env.sessionFetch('POST', '/api/v1/runs/wait', {
        ids: [peer.id],
        mode: 'one',
        for: ['settled'],
        holdSeconds: 1,
        timeoutSeconds: 60,
      });
      expect(peerWait.status).toBe(403);
      expect(await peerWait.json()).toMatchObject({ code: 'denied_scope' });
    } finally {
      await env.close();
    }
  });
});

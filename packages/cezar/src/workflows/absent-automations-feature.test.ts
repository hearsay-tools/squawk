import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import type { WorkflowDef } from './types.ts';

const git = promisify(execFile);
const WORKFLOW: WorkflowDef = { name: 'absent-automations', source: 'built-in', steps: [{ id: 's1', prompt: '{{task}}' }] };

describe('boot, HTTP, CLI and task execution with bundled automations feature absent (hearsay-tools/squawk#4445)', () => {
  let root: string;
  let emptyFeatures: string;
  let emptyHost: string;
  let repoRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('CEZ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
    vi.stubEnv('CEZ_AUTONAME', '0');
    root = mkdtempSync(join(tmpdir(), 'hsq-absent-automations-'));
    emptyFeatures = mkdtempSync(join(root, 'features-'));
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

  it('omits automations from plugins/health/tools, returns 404 on routes, rejects hsq automation, and completes a task', async () => {
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ bundledFeaturesDir: emptyFeatures, pluginsDir: emptyHost });

    const { testHome } = await import('../home/test-home.testkit.ts');
    const { fakeRunnerFactory } = await import('../core/fake-runner-factory.testkit.ts');
    const { RunStore } = await import('../runs/store.ts');
    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { formatPluginReport } = await import('../plugin/cli.ts');
    const { registeredAgentTools } = await import('../ci-wait/tool-registry.ts');

    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    expect(report.loaded.map((plugin) => plugin.name)).not.toContain('automations');
    const formatted = formatPluginReport(report);
    expect(formatted).not.toMatch(/^\s+automations\s+/m);
    expect(formatted).not.toContain('HTTP routes: automations');

    const toolNames = registeredAgentTools().map((tool) => tool.name);
    expect(toolNames).not.toContain('squawk_automation');
    expect(toolNames).not.toContain('squawk_schedule_task');
    expect(toolNames).not.toContain('squawk_scheduled_tasks');

    const { defaultCliDeps, main } = await import('../cli-dispatch.ts');
    const log = vi.fn();
    const error = vi.fn();
    const processStub = { argv: ['/bin/node', '/bin/hsq', 'automation', 'list'], env: {}, cwd: () => repoRoot, exitCode: undefined as number | undefined };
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
    expect(processStub.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('unknown command: automation'));
    expect(log).toHaveBeenCalledWith(expect.not.stringContaining('hsq automation'));

    const specs: AgentRunSpec[] = [];
    const { RunManager } = await import('./run.ts');
    const { acquireCiResources } = await import('../ci-wait/resources.ts');
    const { createApp } = await import('../server/server.ts');
    const home = testHome();
    const store = RunStore.open(join(repoRoot, '.ai/squawk'));
    const manager = new RunManager(store, repoRoot, {
      home,
      acquireCiResources,
      cockpit: { origin: 'http://127.0.0.1:4321', projectId: 'absent-test' },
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
    try {
      const app = createApp({ home, repoRoot, store, manager, version: '0.0.0-test' });
      const reqHeaders = { host: '127.0.0.1' };
      const healthRes = await app.request('http://127.0.0.1/api/v1/health', { headers: reqHeaders });
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        capabilities: Record<string, boolean | undefined>;
        plugins: { loaded: Array<{ name: string }> };
      };
      expect(Object.hasOwn(health.capabilities, 'automations')).toBe(false);
      expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('automations');

      expect((await app.request('http://127.0.0.1/api/v1/automations', { headers: reqHeaders })).status).toBe(404);
      expect((await app.request('http://127.0.0.1/api/v1/automation-checks/c1', { headers: reqHeaders })).status).toBe(404);

      const record = manager.startRun(WORKFLOW, { task: 'run without automations', runner: 'claude', worktree: false });
      // bound: fake runner resolves immediately; wait for run settlement.
      await vi.waitFor(() => {
        const current = store.getRun(record.id);
        expect(specs.length, `run=${JSON.stringify({ status: current?.status, error: current?.error })}`).toBe(1);
        expect(manager.isActive(record.id)).toBe(false);
        expect(current?.status).toBe('done');
      }, { timeout: 15_000 });
      const prompt = specs[0]?.systemPrompt ?? '';
      expect(prompt).toContain('## Handoff (Squawk)');
      expect(prompt).toContain('## Task artifacts');
      expect(prompt).not.toContain('## Automations');
      expect(prompt).not.toContain('squawk_automation');
    } finally {
      manager.dispose();
      store.persistence.flush();
    }
  });
});

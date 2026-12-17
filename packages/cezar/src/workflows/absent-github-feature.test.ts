import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import type { WorkflowDef } from './types.ts';

const git = promisify(execFile);
const WORKFLOW: WorkflowDef = { name: 'absent-github', source: 'built-in', steps: [{ id: 's1', prompt: '{{task}}' }] };

describe('boot and task execution with the bundled GitHub feature absent (hearsay-tools/squawk#4475)', () => {
  let root: string;
  let emptyFeatures: string;
  let emptyHost: string;
  let repoRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
    // Keeps the health route's runner checks off the network.
    vi.stubEnv('HSQ_DRY_RUN', '1');
    vi.stubEnv('HSQ_DRY_RUN', '1');
    root = mkdtempSync(join(tmpdir(), 'hsq-absent-github-'));
    emptyFeatures = mkdtempSync(join(root, 'features-'));
    emptyHost = mkdtempSync(join(root, 'host-'));
    repoRoot = join(root, 'repo');
    await git('git', ['init', '-q', '-b', 'main', repoRoot]);
    await git('git', ['config', 'gc.auto', '0'], { cwd: repoRoot });
    await git('git', ['config', 'maintenance.auto', 'false'], { cwd: repoRoot });
    await git('git', ['remote', 'add', 'origin', 'git@github.com:acme/demo.git'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'ok\n');
    await git('git', ['add', '-A'], { cwd: repoRoot });
    await git('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'init'], { cwd: repoRoot });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('boots without the GitHub forge, gives a github.com project no forge, and completes a task', async () => {
    const { bootRuntime } = await import('../boot.ts');
    await bootRuntime({ bundledFeaturesDir: emptyFeatures, pluginsDir: emptyHost });

    const { pluginLoadReport } = await import('../plugin/loader.ts');
    const { formatPluginReport } = await import('../plugin/cli.ts');
    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    expect(report.loaded.map(p => p.name)).not.toContain('github');
    expect(formatPluginReport(report)).not.toContain('forges: github');

    const { forgeKindOfRemote, registeredForges } = await import('../core/forge-registry.ts');
    expect(registeredForges()).toEqual([]);
    expect(forgeKindOfRemote('git@github.com:acme/demo.git')).toBeNull();
    const { resolveProjectForge } = await import('../server/project-forge.ts');
    expect(await resolveProjectForge(repoRoot)).toBeNull();

    const { testHome } = await import('../home/test-home.testkit.ts');
    const { RunStore } = await import('../runs/store.ts');
    const store = RunStore.open(join(repoRoot, '.ai/squawk'));

    // The cockpit hides the PR features: health names no forge, and the GitHub routes answer
    // unavailable in their own shape.
    const { createApp } = await import('../server/server.ts');
    const { apiRequest } = await import('../server/loopback-request.testkit.ts');
    const { NO_FORGE_REASON } = await import('../server/project-forge.ts');
    const app = createApp({ home: testHome(), repoRoot, store, manager: {} as never, version: '0.0.0-test' });
    const health = await apiRequest(app, '/api/v1/health');
    expect(health.status).toBe(200);
    expect(((await health.json()) as { forge: unknown }).forge).toBeNull();
    const checks = await apiRequest(app, '/api/v1/github/checks?prs=1');
    expect(await checks.json()).toEqual({ available: false, reason: NO_FORGE_REASON });

    const specs: AgentRunSpec[] = [];
    const { fakeRunnerFactory } = await import('../core/fake-runner-factory.testkit.ts');
    const { RunManager } = await import('./run.ts');
    const { acquireCiResources } = await import('../ci-wait/resources.ts');
    const manager = new RunManager(store, repoRoot, {
      home: testHome(),
      acquireCiResources,
      createRunner: fakeRunnerFactory((backend: string) => ({
        backend,
        systemPromptOnResume: 'resent' as const,
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
        startSession: (spec: AgentRunSpec) => {
          specs.push(spec);
          return {
            result: Promise.resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 }),
            sendMessage: () => false, discardQueuedMessages: () => {}, holdsHumanInput: () => false,
            end: () => {}, interrupt: () => {}, open: false,
          };
        },
        interrupt: async () => {},
      })),
    });
    try {
      const record = manager.startRun(WORKFLOW, { task: 'run without the GitHub forge', runner: 'claude', worktree: false });
      // bound: fake runner resolves immediately; wait for run settlement.
      await vi.waitFor(() => {
        const current = store.getRun(record.id);
        expect(specs.length, `run=${JSON.stringify({ status: current?.status, error: current?.error })}`).toBe(1);
        expect(manager.isActive(record.id)).toBe(false);
        expect(current?.status).toBe('done');
      }, { timeout: 15_000 });
    } finally {
      manager.dispose();
      store.persistence.flush();
    }
  });
});

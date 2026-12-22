import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderAuthService } from '../core/provider-auth.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager, StartRunInput } from '../workflows/run.ts';
import type { WorkflowDef } from '../workflows/types.ts';
import { mergeWriteAgentAccounts } from '../workspace/agent-accounts.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { memoryWorkspaceConfig } from './provider-action-gating.testkit.ts';
import { createApp } from './server.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner);

/**
 * hearsay-tools/squawk#4116: the provider-status row speaks for the DEFAULT account only. A start
 * on another, connected account must pass the gate while the default account is signed out, and a
 * start on a signed-out account must be refused with a reason that names it.
 */
describe('the start gate checks the account the task runs on', () => {
  let repoRoot: string;
  let workDir: string;
  let store: RunStore;
  let startRun: ReturnType<typeof vi.fn>;
  let plannedRunners: string[];
  const savedDryRun = process.env.HSQ_DRY_RUN;

  beforeEach(async () => {
    // The real probe path: dry-run reports every account connected.
    delete process.env.HSQ_DRY_RUN;
    repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cez-gate-accounts-')));
    workDir = join(repoRoot, 'claude-work');
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    plannedRunners = [];
    startRun = vi.fn((_workflow: WorkflowDef, input: StartRunInput) => store.createRun({
      title: 'Task',
      workflow: 'quick-task',
      task: input.task,
      runner: input.runner,
      steps: [],
    }));
    await mergeWriteAgentAccounts((accounts) => {
      accounts.accounts = [{ id: 'work', provider: 'claude', configDir: workDir, label: 'Work', addedAt: '' }];
      accounts.selections = {};
    }, testHome());
  });

  afterEach(async () => {
    await mergeWriteAgentAccounts((accounts) => {
      accounts.accounts = [];
      accounts.selections = {};
    }, testHome());
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
  });

  /** Claude's default account is signed out; the `work` account's state is the test's to set. */
  const state = { workSignedIn: false };
  let providerAuth: ProviderAuthService;
  const setup = (workSignedIn: boolean, defaultSignedIn = false) => {
    state.workSignedIn = workSignedIn;
    providerAuth = new ProviderAuthService({
      platform: 'linux',
      runCommand: async (executable, _args, _timeout, env) => {
        if (executable === 'claude') {
          const loggedIn = env?.CLAUDE_CONFIG_DIR === workDir ? state.workSignedIn : defaultSignedIn;
          return loggedIn
            ? { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 }
            : { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 };
        }
        if (executable === 'codex') return { stdout: 'Logged in using ChatGPT', stderr: '', exitCode: 0 };
        return { stdout: '└  1 credential', stderr: '', exitCode: 0 };
      },
    });
    const app = createApp({ home: testHome(),
      repoRoot,
      store,
      manager: {
        startRun,
        sendMessage: vi.fn(() => true),
        continueRun: vi.fn(() => ({ ok: true })),
        // The planner's runner fails, so a plan that passes the gate answers its one-step fallback.
        createRunner: vi.fn(async (runner: string) => {
          plannedRunners.push(runner);
          return { run: async () => { throw new Error('no model in tests'); } };
        }),
      } as unknown as RunManager,
      version: 'test',
      providerAuth,
      workspaceConfig: memoryWorkspaceConfig([]),
    });
    return app;
  };

  const start = (app: Hono, agentProfile?: string) => apiRequest(app, '/api/v1/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      task: 'Task',
      runner: 'claude',
      ...(agentProfile === undefined ? {} : { agentProfile }),
      steps: [{ id: 'task', prompt: '{{task}}' }],
    }),
  });

  it('accepts a start on a connected named account while the default account is signed out', async () => {
    const response = await start(setup(true), 'work');
    expect(response.status).toBe(201);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(startRun.mock.calls[0]![1]).toMatchObject({ agentProfile: 'work' });
  });

  it('accepts a start that follows a project selection naming the connected account', async () => {
    await mergeWriteAgentAccounts((accounts) => {
      accounts.selections = { [repoRoot]: { claude: 'work' } };
    }, testHome());
    const response = await start(setup(true));
    expect(response.status).toBe(201);
  });

  it('still refuses a start on the signed-out default account', async () => {
    const response = await start(setup(true));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Claude Code credentials are unavailable. Authorize it in Settings → Agent defaults → Providers.',
    });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('refuses a start on a signed-out named account and names it', async () => {
    const response = await start(setup(false), 'work');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Claude Code account "Work" is not signed in. Sign in in Settings → Agent defaults → Providers.',
    });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('isolates default and named rejections, even when both logins still probe connected', async () => {
    const app = setup(true, true);
    providerAuth.reportRuntimeAuthFailure('claude', 'work');
    expect((await start(app)).status).toBe(201);
    const denied = await start(app, 'work');
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ error: expect.stringContaining('"Work"') });

    providerAuth.reportRuntimeAuthFailure('claude');
    const check = (id: string) => apiRequest(app, `/api/v1/workspace/agent-profiles/${id}/status?refresh=1`);
    expect(await (await check('work')).json()).toMatchObject({ status: { status: 'connected', profileId: 'work' } });
    expect((await start(app, 'work')).status).toBe(201);
    const blocked = await start(app);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: expect.stringContaining('default') });
    expect(await (await check('default:claude')).json()).toMatchObject({ status: { status: 'connected' } });
    expect((await start(app)).status).toBe(201);
  });

  it('preserves a named incident on failed recheck and clears it only after recovery', async () => {
    const app = setup(false, true);
    const incident = providerAuth.reportRuntimeAuthFailure('claude', 'work')!.status.authFailureId;
    const check = async () => (await apiRequest(app, '/api/v1/workspace/agent-profiles/work/status?refresh=1')).json();
    expect(await check()).toMatchObject({ status: { status: 'disconnected', authFailureId: incident } });
    state.workSignedIn = true;
    expect((await start(app, 'work')).status).toBe(409);
    expect(await check()).toMatchObject({ status: { status: 'connected' } });
    expect((await start(app, 'work')).status).toBe(201);
  });

  const plan = (app: Hono, agentProfile?: string) => apiRequest(app, '/api/v1/plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'Task', ...(agentProfile === undefined ? {} : { agentProfile }) }),
  });

  it('plans on a connected named account while the default account is signed out', async () => {
    const response = await plan(setup(true), 'work');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fallback: true });
  });

  it('refuses a plan on the signed-out default account, and on a signed-out named account', async () => {
    expect((await plan(setup(true))).status).toBe(409);
    const response = await plan(setup(false), 'work');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Claude Code account "Work" is not signed in. Sign in in Settings → Agent defaults → Providers.',
    });
  });

  it('plans through the registered default when the stored default runner is not registered', async () => {
    // Dry-run reports every registered account connected, so the gate tests the resolved id, not sign-in.
    process.env.HSQ_DRY_RUN = '1';
    const app = setup(true);
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ defaultRunner: 'ghost' }));
    const response = await plan(app);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fallback: true });
    // The planner reached the resolved runner. A thrown profile lookup never calls createRunner.
    expect(plannedRunners).toEqual(['claude']);
  });

  it('refuses a runnerless start when the resolved default is disabled', async () => {
    process.env.HSQ_DRY_RUN = '1';
    const app = createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: { startRun, createRunner: vi.fn() } as unknown as RunManager,
      version: 'test',
      providerAuth: new ProviderAuthService({ platform: 'linux', runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }),
      workspaceConfig: memoryWorkspaceConfig(['claude']),
    });
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ defaultRunner: 'ghost' }));
    const response = await apiRequest(app, '/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Task', steps: [{ id: 'task', prompt: '{{task}}' }] }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Claude Code is disabled. Enable it in Settings → Agent defaults → Providers.',
    });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('checks a named account on the resolved runner when the stored default is not registered', async () => {
    const app = setup(false);
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ defaultRunner: 'ghost' }));
    const response = await apiRequest(app, '/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Task', agentProfile: 'work', steps: [{ id: 'task', prompt: '{{task}}' }] }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Claude Code account "Work" is not signed in. Sign in in Settings → Agent defaults → Providers.',
    });
    expect(startRun).not.toHaveBeenCalled();
  });
});

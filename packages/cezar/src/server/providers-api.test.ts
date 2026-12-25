import '../core/register-all-runners.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { defined } from '../core/defined.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderAuthService,
  type ProviderConnectionState,
  type ProviderId,
  type RunProviderCommand,
} from '../core/provider-auth.ts';
import { registeredRunners, runnerDefinition } from '../core/runner-registry.ts';
import { runnerGolden } from '../core/runner-golden.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { defaultWorkspaceConfig, type WorkspaceConfig } from '../workspace/config.ts';
import type { RunManager } from '../workflows/run.ts';
import { ProjectContexts } from './project-context.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { WorkspaceEventBus, createApp } from './server.ts';
import { createRunner } from '../core/runner-registry.ts';
import { createFakeRunManager } from './fake-run-manager.testkit.ts';


/** Hang guard for the waits below: each ends the moment its condition holds, so the bound only ends a hang. */
const HANG_GUARD_MS = 15_000;

const PROVIDER_IDS = registeredRunners().map(({ id }) => id);

/** Each runner's status command, and what it prints connected and not, are in its own folder (`runner-golden.testkit.ts`). */
const GOLDENS = Object.fromEntries(PROVIDER_IDS.map(id => [id, runnerGolden(id, 'providerAuth')]));

const providerForExecutable = (executable: string): ProviderId => {
  const provider = PROVIDER_IDS.find(id => GOLDENS[id]!.command.executable === executable);
  if (provider === undefined) throw new Error(`unexpected executable: ${executable}`);
  return provider;
};

/** The row of a connected runner: the hint and the account rule come from the runner's own login part. */
const connectedRow = async (provider: ProviderId) => {
  const login = await runnerDefinition(provider).loadLogin();
  const hint = login.hint?.(process.env, 'connected');
  const requiresAccountHome = login.requiresAccountHome?.(process.env);
  return { provider, status: 'connected', enabled: true, ...(hint ? { hint } : {}), ...(requiresAccountHome === undefined ? {} : { requiresAccountHome }) };
};

const memoryWorkspaceConfig = (disabledProviders: ProviderId[] = []) => {
  let config: WorkspaceConfig = {
    ...defaultWorkspaceConfig(),
    disabledProviders,
  };
  return {
    load: async () => config,
    mergeWrite: async (mutator: (current: WorkspaceConfig) => WorkspaceConfig | void) => {
      config = mutator(config) ?? config;
      return config;
    },
  };
};

describe('workspace provider API', () => {
  let root: string;
  let store: RunStore;
  const savedModelsLocked = process.env.HSQ_AGENT_MODELS_LOCKED;
  const savedDryRun = process.env.HSQ_DRY_RUN;
  const savedRemote = process.env.HSQ_REMOTE;

  beforeEach(() => {
    for (const golden of Object.values(GOLDENS)) {
      for (const [name, value] of Object.entries(golden.connectedEnv ?? {})) vi.stubEnv(name, value);
    }
    root = mkdtempSync(join(tmpdir(), 'cez-providers-api-'));
    store = RunStore.open(join(root, '.ai/squawk'));
    delete process.env.HSQ_AGENT_MODELS_LOCKED;
    delete process.env.HSQ_DRY_RUN;
    delete process.env.HSQ_REMOTE;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    store.persistence.flush();
    rmSync(root, { recursive: true, force: true });
    if (savedModelsLocked === undefined) delete process.env.HSQ_AGENT_MODELS_LOCKED;
    else process.env.HSQ_AGENT_MODELS_LOCKED = savedModelsLocked;
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
    if (savedRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = savedRemote;
  });

  const service = (
    states: Partial<Record<ProviderId, ProviderConnectionState>> = {},
    onRun?: RunProviderCommand,
    createAuthFailureId?: () => string,
  ) => new ProviderAuthService({
    platform: 'linux',
    createAuthFailureId,
    runCommand: onRun ?? (async (executable) => {
      const provider = providerForExecutable(executable);
      const state = states[provider] ?? 'connected';
      if (state === 'not-installed') {
        return { stdout: 'secret output', stderr: 'secret error', exitCode: null, errorCode: 'ENOENT' };
      }
      if (state === 'unknown') {
        return { stdout: 'secret output', stderr: 'secret error', exitCode: 17 };
      }
      return GOLDENS[provider]![state === 'connected' ? 'connected' : 'disconnected'];
    }),
  });

  const app = (options: {
    providerAuth?: ProviderAuthService;
    openTerminal?: (cwd: string, command: string) => Promise<boolean>;
    bindHost?: string;
    workspaceEvents?: WorkspaceEventBus;
    workspaceConfig?: ReturnType<typeof memoryWorkspaceConfig>;
    contexts?: ProjectContexts;
  } = {}) => createApp({ home: testHome(),
    repoRoot: root,
    store,
    manager: {} as RunManager,
    version: 'test',
    providerAuth: options.providerAuth ?? service(),
    openTerminal: options.openTerminal,
    bindHost: options.bindHost,
    workspaceEvents: options.workspaceEvents,
    workspaceConfig: options.workspaceConfig,
    contexts: options.contexts,
  });

  const connect = (server: ReturnType<typeof app>, provider: unknown) => apiRequest(
    server,
    '/api/v1/providers/connect',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider }),
    },
  );

  const retry = (server: ReturnType<typeof app>, provider: string, body: unknown) => apiRequest(
    server,
    `/api/v1/providers/${provider}/retry`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );

  it('GET /api/v1/providers/status returns all provider rows with global enablement', async () => {
    const workspaceConfig = memoryWorkspaceConfig(['codex']);
    const response = await apiRequest(app({
      providerAuth: service({ claude: 'connected', codex: 'disconnected', opencode: 'not-installed' }),
      workspaceConfig,
    }), '/api/v1/providers/status');

    expect(response.status).toBe(200);
    const rows: Record<string, unknown> = {
      codex: { provider: 'codex', status: 'disconnected', enabled: false },
      opencode: {
        provider: 'opencode',
        status: 'not-installed',
        hint: 'Install OpenCode, then run `opencode auth login`.',
        enabled: true,
      },
    };
    const expected = await Promise.all(PROVIDER_IDS.map(async provider => rows[provider] ?? await connectedRow(provider)));
    // At least one connected runner sends both optional fields, so the route is shown to pass them on.
    expect(expected).toContainEqual(expect.objectContaining({ status: 'connected', hint: expect.any(String), requiresAccountHome: expect.any(Boolean) }));
    expect(await response.json()).toEqual({ providers: expected });
  });

  it('GET /api/v1/providers/status skips probes and provider preferences under the explicit model lock', async () => {
    process.env.HSQ_AGENT_MODELS_LOCKED = '1';
    const runCommand = vi.fn<RunProviderCommand>();
    const workspaceConfig = memoryWorkspaceConfig(PROVIDER_IDS.slice(0, -1));
    const response = await apiRequest(app({
      providerAuth: service({}, runCommand),
      workspaceConfig,
    }), '/api/v1/providers/status?refresh=1');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      providers: PROVIDER_IDS.map(provider => ({ provider, status: 'connected', enabled: true })),
    });
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('PUT /api/v1/providers/:provider/enabled updates the global preference and emits one enriched row', async () => {
    const workspaceConfig = memoryWorkspaceConfig(['codex']);
    const workspaceEvents = new WorkspaceEventBus();
    const seen: unknown[] = [];
    workspaceEvents.on((event, data) => {
      if (event === 'provider-status') seen.push(data);
    });
    const server = app({ workspaceConfig, workspaceEvents });

    const disabled = await apiRequest(server, '/api/v1/providers/claude/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(disabled.status).toBe(200);
    const body = await disabled.json() as { providers: unknown[] };
    expect(body.providers).toContainEqual({
      provider: 'claude',
      status: 'connected',
      enabled: false,
    });
    expect((await workspaceConfig.load()).disabledProviders).toEqual(['claude', 'codex']);
    expect(seen).toEqual([{
      provider: 'claude',
      status: 'connected',
      enabled: false,
    }]);

    const enabled = await apiRequest(server, '/api/v1/providers/claude/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });

    expect(enabled.status).toBe(200);
    const enabledBody = await enabled.json() as { providers: unknown[] };
    expect(enabledBody.providers).toContainEqual({
      provider: 'claude',
      status: 'connected',
      enabled: true,
    });
    expect((await workspaceConfig.load()).disabledProviders).toEqual(['codex']);
    expect(seen).toEqual([
      { provider: 'claude', status: 'connected', enabled: false },
      { provider: 'claude', status: 'connected', enabled: true },
    ]);
  });

  it('PUT /api/v1/providers/:provider/enabled keeps a disabled id no runner registered', async () => {
    const workspaceConfig = memoryWorkspaceConfig(['codex', 'ghost' as ProviderId]);
    const server = app({ workspaceConfig });
    const put = (enabled: boolean) => apiRequest(server, '/api/v1/providers/claude/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });

    expect((await put(false)).status).toBe(200);
    expect((await workspaceConfig.load()).disabledProviders).toEqual(['claude', 'codex', 'ghost']);
    expect((await put(true)).status).toBe(200);
    expect((await workspaceConfig.load()).disabledProviders).toEqual(['codex', 'ghost']);
  });

  it.each([
    ['/api/v1/providers/future/enabled', { enabled: false }],
    ['/api/v1/providers/claude/enabled', { enabled: 'no' }],
    ['/api/v1/providers/claude/enabled', undefined],
    ['/api/v1/providers/claude/enabled', { enabled: false, extra: true }],
  ])('PUT /api/v1/providers/:provider/enabled rejects invalid input %#', async (path, body) => {
    const response = await apiRequest(app(), path, defined({
      method: 'PUT',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'provider and enabled boolean are required' });
  });

  it('PUT /api/v1/providers/:provider/enabled returns a fixed error and emits nothing when preference saving fails', async () => {
    const workspaceConfig = memoryWorkspaceConfig();
    const mergeWrite = vi.spyOn(workspaceConfig, 'mergeWrite').mockRejectedValue(new Error('read-only home'));
    const workspaceEvents = new WorkspaceEventBus();
    const seen: unknown[] = [];
    workspaceEvents.on((event, data) => {
      if (event === 'provider-status') seen.push(data);
    });

    const response = await apiRequest(app({ workspaceConfig, workspaceEvents }), '/api/v1/providers/claude/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Provider preference could not be saved.' });
    expect(mergeWrite).toHaveBeenCalledOnce();
    expect(seen).toEqual([]);
  });

  it('GET ?refresh=1 bypasses the completed provider cache', async () => {
    const runCommand = vi.fn<RunProviderCommand>(async (executable) => ({
      stdout: GOLDENS[providerForExecutable(executable)]!.connected.stdout,
      stderr: '',
      exitCode: 0,
    }));
    const server = app({ providerAuth: service({}, runCommand) });

    await apiRequest(server, '/api/v1/providers/status');
    await apiRequest(server, '/api/v1/providers/status?refresh=1');

    expect(runCommand).toHaveBeenCalledTimes(2 * PROVIDER_IDS.length);
  });

  it('GET without refresh reuses the completed provider cache', async () => {
    const runCommand = vi.fn<RunProviderCommand>(async (executable) => ({
      stdout: GOLDENS[providerForExecutable(executable)]!.connected.stdout,
      stderr: '',
      exitCode: 0,
    }));
    const server = app({ providerAuth: service({}, runCommand) });

    await apiRequest(server, '/api/v1/providers/status');
    await apiRequest(server, '/api/v1/providers/status');

    expect(runCommand).toHaveBeenCalledTimes(PROVIDER_IDS.length);
  });

  it('POST /api/v1/providers/:provider/retry clears only the current incident without enabling a disabled provider', async () => {
    const providerAuth = service({}, undefined, () => 'auth-incident-1');
    const incident = providerAuth.reportRuntimeAuthFailure('claude')?.status.authFailureId;
    const workspaceConfig = memoryWorkspaceConfig(['claude']);
    const workspaceEvents = new WorkspaceEventBus();
    const seen: unknown[] = [];
    workspaceEvents.on((event, data) => {
      if (event === 'provider-status') seen.push(data);
    });

    const response = await retry(app({ providerAuth, workspaceConfig, workspaceEvents }), 'claude', {
      authFailureId: incident,
    });
    const raw = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(raw)).toMatchObject({
      providers: expect.arrayContaining([{
        provider: 'claude',
        status: 'connected',
        enabled: false,
      }]),
    });
    expect((await workspaceConfig.load()).disabledProviders).toEqual(['claude']);
    expect(seen).toEqual([{
      provider: 'claude',
      status: 'connected',
      enabled: false,
    }]);
    expect(raw).not.toContain('secret output');
    expect(raw).not.toContain('secret error');
  });

  it('does not clear a rejected login when retry cannot confirm recovery', async () => {
    const providerAuth = service({ claude: 'disconnected' });
    const authFailureId = providerAuth.reportRuntimeAuthFailure('claude')!.status.authFailureId;
    const response = await retry(app({ providerAuth }), 'claude', { authFailureId });
    expect(response.status).toBe(409);
    expect((await providerAuth.status()).providers).toContainEqual(expect.objectContaining({ provider: 'claude', authFailureId }));
  });

  it('POST /api/v1/providers/:provider/retry rejects a stale incident and retains the latch', async () => {
    const providerAuth = service({}, undefined, () => 'auth-incident-1');
    providerAuth.reportRuntimeAuthFailure('claude');
    const server = app({ providerAuth });

    const response = await retry(server, 'claude', { authFailureId: 'stale-incident' });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Authentication incident changed. Refresh and try again.',
    });
    await expect((await apiRequest(server, '/api/v1/providers/status')).json()).resolves.toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({ provider: 'claude', authFailureId: 'auth-incident-1' }),
      ]),
    });
  });

  it.each([
    ['/api/v1/providers/future/retry', { authFailureId: 'auth-incident-1' }],
    ['/api/v1/providers/claude/retry', {}],
    ['/api/v1/providers/claude/retry', { authFailureId: '' }],
    ['/api/v1/providers/claude/retry', { authFailureId: 'auth-incident-1', extra: true }],
  ])('POST /api/v1/providers/:provider/retry rejects malformed input %#', async (path, body) => {
    const response = await apiRequest(app(), path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'provider and current authFailureId are required',
    });
  });

  it('changes API truth immediately after a runtime auth rejection', async () => {
    // A CLI that agrees the credentials are gone, so the latch's self-check confirms the rejection
    // and this case stays about its own subject: the API tells the truth the moment one is raised.
    const providerAuth = service({ claude: 'disconnected' }, undefined, () => 'auth-incident-1');
    const bus = new WorkspaceEventBus();
    const seen: unknown[] = [];
    bus.on((event, data) => {
      if (event === 'provider-status') seen.push(data);
    });
    const server = app({ providerAuth, workspaceEvents: bus });
    const run = store.createRun({
      title: 'auth',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'work', { backend: 'claude' });

    store.eventLog.appendEvent(run.id, {
      type: 'error',
      stepId: 'work',
      message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
    });

    expect(seen).toEqual([{
      provider: 'claude',
      status: 'disconnected',
      hint: 'Authentication failed during a task. Recheck this account.',
      authFailureId: 'auth-incident-1',
    }]);
    await expect((await apiRequest(server, '/api/v1/providers/status')).json()).resolves
      .toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({
            provider: 'claude',
            status: 'disconnected',
            authFailureId: 'auth-incident-1',
          }),
        ]),
      });
  });

  it('observes a lazy-project auth failure emitted during recovery', async () => {
    const lazyRoot = mkdtempSync(join(tmpdir(), 'cez-providers-lazy-'));
    const lazyStore = RunStore.open(join(lazyRoot, '.ai/squawk'), { keepLive: true });
    const run = lazyStore.createRun({
      title: 'lazy recovery',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });
    // The lazily built context is the next process on this project: this store goes first.
    lazyStore.close();

    const contexts = new ProjectContexts({ createRunner, createManager: createFakeRunManager, home: testHome(),
      listProjects: async () => [{ id: 'lazy', root: lazyRoot, status: 'not-git' }],
      prepareManager: ({ store: recoveringStore, manager }) => {
        const recover = vi.spyOn(manager, 'recover').mockImplementationOnce(async () => {
          recoveringStore.eventLog.appendEvent(run.id, {
            type: 'error',
            message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
          });
        });
        return () => recover.mockRestore();
      },
    });
    // The rejection arrives inside recovery, after lazy-store observers attach.
    const providerAuth = service({ claude: 'disconnected' });
    const runtimeFailure = vi.spyOn(providerAuth, 'reportRuntimeAuthFailure');

    try {
      const server = app({ providerAuth, contexts });
      expect((await apiRequest(server, '/api/v1/p/lazy/runs')).status).toBe(200);
      expect(runtimeFailure).toHaveBeenCalledWith('claude');
      await expect((await apiRequest(server, '/api/v1/providers/status')).json()).resolves
        .toMatchObject({
          providers: expect.arrayContaining([
            expect.objectContaining({ provider: 'claude', status: 'disconnected' }),
          ]),
        });
    } finally {
      runtimeFailure.mockRestore();
      contexts.disposeAll();
      rmSync(lazyRoot, { recursive: true, force: true });
    }
  });

  it('POST verifies a recovered Claude account without launching login', async () => {
    const providerAuth = service();
    providerAuth.reportRuntimeAuthFailure('claude');
    const openTerminal = vi.fn(async () => true);

    const response = await connect(app({ providerAuth, openTerminal }), 'claude');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ opened: false, connected: true, command: "'claude' auth login" });
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('POST refuses stale login when a runtime rejection arrives during its status probe', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const runCommand = vi.fn<RunProviderCommand>(async (executable) => {
      await waiting;
      return {
        stdout: GOLDENS[providerForExecutable(executable)]!.connected.stdout,
        stderr: '',
        exitCode: 0,
      };
    });
    const providerAuth = service({}, runCommand);
    const openTerminal = vi.fn(async () => true);
    const pending = connect(app({ providerAuth, openTerminal }), 'claude');

    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1), { timeout: HANG_GUARD_MS });
    providerAuth.reportRuntimeAuthFailure('claude');
    release();

    const response = await pending;
    expect(response.status).toBe(409);
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('GET ?refresh=1 retains a runtime latch after a fresh connected probe', async () => {
    const providerAuth = service();
    const failure = providerAuth.reportRuntimeAuthFailure('claude');
    const server = app({ providerAuth });

    const response = await apiRequest(server, '/api/v1/providers/status?refresh=1');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      providers: expect.arrayContaining([
        {
          provider: 'claude',
          status: 'disconnected',
          enabled: true,
          hint: 'Authentication failed during a task. Recheck this account.',
          authFailureId: failure?.status.authFailureId,
        },
      ]),
    });
  });

  it('is workspace-level rather than project-scoped', async () => {
    const server = app();
    const status = await apiRequest(server, '/api/v1/p/default/providers/status');
    const connectResponse = await apiRequest(server, '/api/v1/p/default/providers/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude' }),
    });
    const enabledResponse = await apiRequest(server, '/api/v1/p/default/providers/claude/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const retryResponse = await apiRequest(server, '/api/v1/p/default/providers/claude/retry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ authFailureId: 'auth-incident-1' }),
    });

    expect(status.status).toBe(404);
    expect(connectResponse.status).toBe(404);
    expect(enabledResponse.status).toBe(404);
    expect(retryResponse.status).toBe(404);
  });

  it('does not add provider fields or calls to /api/v1/health', async () => {
    const runCommand = vi.fn<RunProviderCommand>();
    const response = await apiRequest(app({ providerAuth: service({}, runCommand) }), '/api/v1/health');
    const body = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(runCommand).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('providers');
    expect(body).not.toHaveProperty('providerAuth');
  });

  it('POST opens the fixed login command for a disconnected provider', async () => {
    const openTerminal = vi.fn(async () => true);
    const response = await connect(app({
      providerAuth: service({ codex: 'disconnected' }),
      openTerminal,
    }), 'codex');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ opened: true, command: "'codex' login" });
    expect(openTerminal).toHaveBeenCalledOnce();
    expect(openTerminal).toHaveBeenCalledWith(root, "'codex' login");
  });

  it('POST returns opened false and does not open a terminal when already connected', async () => {
    const openTerminal = vi.fn(async () => true);
    const response = await connect(app({ providerAuth: service(), openTerminal }), 'claude');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      opened: false,
      connected: true,
      command: "'claude' auth login",
    });
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('POST returns 409 plus install guidance when not installed', async () => {
    const openTerminal = vi.fn(async () => true);
    const response = await connect(app({
      providerAuth: service({ opencode: 'not-installed' }),
      openTerminal,
    }), 'opencode');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Install OpenCode, then run `opencode auth login`.',
      command: "'opencode' auth login",
    });
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('POST returns 409 plus retry guidance when status is unknown', async () => {
    const openTerminal = vi.fn(async () => true);
    const response = await connect(app({
      providerAuth: service({ claude: 'unknown' }),
      openTerminal,
    }), 'claude');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Authentication could not be verified. Try again.',
      command: "'claude' auth login",
    });
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('POST returns a sanitized JSON error when provider status omits the requested row', async () => {
    const providerAuth = service();
    vi.spyOn(providerAuth, 'recheckAccount').mockResolvedValue({
      provider: 'claude', status: 'unknown', hint: 'private provider probe output',
    });
    const openTerminal = vi.fn(async () => true);

    const response = await connect(app({ providerAuth, openTerminal }), 'codex');
    const raw = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(raw)).toEqual({ error: 'Authentication could not be verified. Try again.' });
    expect(raw).not.toContain('private provider probe output');
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('POST returns 409 plus command when localHandoff is false', async () => {
    const openTerminal = vi.fn(async () => true);
    const response = await connect(app({
      providerAuth: service({ codex: 'disconnected' }),
      openTerminal,
      bindHost: '0.0.0.0',
    }), 'codex');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: `Run this command on the machine hosting Squawk.`,
      command: "'codex' login",
    });
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it('POST returns 409 plus command when the terminal launcher returns false', async () => {
    const openTerminal = vi.fn(async () => false);
    const response = await connect(app({
      providerAuth: service({ codex: 'disconnected' }),
      openTerminal,
    }), 'codex');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'No terminal emulator could be opened. Run this command manually.',
      command: "'codex' login",
    });
    expect(openTerminal).toHaveBeenCalledOnce();
  });

  it('POST returns the manual command when the terminal launcher rejects', async () => {
    const openTerminal = vi.fn(async () => {
      throw new Error('private launcher failure');
    });
    const response = await connect(app({
      providerAuth: service({ codex: 'disconnected' }),
      openTerminal,
    }), 'codex');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'No terminal emulator could be opened. Run this command manually.',
      command: "'codex' login",
    });
    expect(openTerminal).toHaveBeenCalledOnce();
  });

  it.each([{}, { provider: 'other' }, { provider: 1 }])('rejects invalid body %# with 400', async (body) => {
    const response = await apiRequest(app(), '/api/v1/providers/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: `provider must be ${PROVIDER_IDS.slice(0, -1).join(', ')}, or ${PROVIDER_IDS.at(-1)}` });
  });

  it('never places request-controlled text in the opened command', async () => {
    const openTerminal = vi.fn(async () => true);
    const injected = 'codex; touch /tmp/request-controlled';
    const response = await connect(app({ openTerminal }), injected);

    expect(response.status).toBe(400);
    expect(openTerminal).not.toHaveBeenCalled();
  });
});

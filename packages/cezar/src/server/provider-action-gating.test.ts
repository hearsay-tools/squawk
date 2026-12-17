import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderAuthService, type ProviderId } from '../core/provider-auth.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import type { RunManager, StartRunInput } from '../workflows/run.ts';
import type { WorkflowDef } from '../workflows/types.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { removedRunnerMessage } from '@open-mercato/cezar-contract/runner';
import { createApp } from './server.ts';
import { DISABLED_MESSAGE, memoryWorkspaceConfig, providerAuth } from './provider-action-gating.testkit.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner);

describe('provider action gating', () => {
  let repoRoot: string;
  let dataDir: string;
  let store: RunStore;
  let app: Hono;
  let startRun: ReturnType<typeof vi.fn>;
  let sendMessage: ReturnType<typeof vi.fn>;
  let continueRun: ReturnType<typeof vi.fn>;
  const savedModelsLocked = process.env.HSQ_AGENT_MODELS_LOCKED;
  const savedDryRun = process.env.HSQ_DRY_RUN;

  const makeRun = (input: StartRunInput): RunRecord => store.createRun({
    title: 'Task',
    workflow: 'quick-task',
    task: input.task,
    runner: input.runner,
    steps: [],
  });

  const createExistingRun = (backend?: ProviderId): RunRecord => {
    const run = store.createRun({
      title: 'Existing',
      workflow: 'quick-task',
      task: 'Existing task',
      runner: 'claude',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    if (backend) {
      // A persisted active backend belongs to a live run. Keeping the record queued would
      // model the prompt-authoring window, where provider availability deliberately does not
      // gate mutations of the existing task.
      setRunStatus(store, run.id, RUN_STATUS.running, { currentStepId: 'task' });
      store.updateStep(run.id, 'task', { backend, status: STEP_STATUS.running });
    }
    return run;
  };

  beforeEach(() => {
    delete process.env.HSQ_AGENT_MODELS_LOCKED;
    process.env.HSQ_DRY_RUN = '1';
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-provider-action-gating-'));
    dataDir = join(repoRoot, '.ai/squawk');
    store = RunStore.open(dataDir);
    startRun = vi.fn((_workflow: WorkflowDef, input: StartRunInput) => makeRun(input));
    sendMessage = vi.fn(() => true);
    continueRun = vi.fn(() => ({ ok: true }));
    const manager = { startRun, sendMessage, continueRun } as unknown as RunManager;
    app = createApp({ home: testHome(),
      repoRoot,
      store,
      manager,
      version: 'test',
      providerAuth: providerAuth(),
      workspaceConfig: memoryWorkspaceConfig(),
    });
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    if (savedModelsLocked === undefined) delete process.env.HSQ_AGENT_MODELS_LOCKED;
    else process.env.HSQ_AGENT_MODELS_LOCKED = savedModelsLocked;
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
  });

  const expectDisabled = async (response: Response) => {
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: DISABLED_MESSAGE });
  };

  it('blocks a new run selected with a disabled provider before starting it', async () => {
    const response = await apiRequest(app, '/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        task: 'Task',
        runner: 'codex',
        steps: [{ id: 'task', prompt: '{{task}}' }],
      }),
    });

    await expectDisabled(response);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('keeps every runner selectable under the explicit model lock despite provider preferences', async () => {
    process.env.HSQ_AGENT_MODELS_LOCKED = '1';
    const response = await apiRequest(app, '/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        task: 'Task',
        runner: 'codex',
        steps: [{ id: 'task', prompt: '{{task}}' }],
      }),
    });

    expect(response.status).toBe(201);
    expect(startRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runner: 'codex', model: undefined }),
    );
  });

  it('blocks a mixed inline workflow when one agent step uses a disabled provider', async () => {
    const response = await apiRequest(app, '/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        task: 'Task',
        runner: 'claude',
        steps: [
          { id: 'first', prompt: '{{task}}' },
          { id: 'check', command: 'npm test' },
          { id: 'second', prompt: '{{task}}', runner: 'codex' },
        ],
      }),
    });

    await expectDisabled(response);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('blocks planning when the configured default runner is disabled', async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ defaultRunner: 'codex' }), 'utf8');

    const response = await apiRequest(app, '/api/v1/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Plan it' }),
    });

    await expectDisabled(response);
  });

  it('blocks a message using the persisted current backend before delivery', async () => {
    const run = createExistingRun('codex');
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Continue' }),
    });

    await expectDisabled(response);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('blocks a continue override before resuming the run', async () => {
    const run = createExistingRun('claude');
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'codex' }),
    });

    await expectDisabled(response);
    expect(continueRun).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'step-level Codex', steps: [{ id: 'task', prompt: '{{task}}', runner: 'codex' as const }], fallback: 'claude' },
    { name: 'configured Codex fallback', steps: [{ id: 'task', prompt: '{{task}}' }], fallback: 'codex' },
  ])('blocks untouched replay using $name when Codex is disabled', async ({ steps, fallback }) => {
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ defaultRunner: fallback }));
    const run = store.createRun({ title: 'Untouched', task: 'Task', workflow: 'original',
      workflowDef: { name: 'original', source: 'built-in', steps },
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, run.id, RUN_STATUS.cancelled);
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/continue`, { method: 'POST' });
    await expectDisabled(response);
    expect(continueRun).not.toHaveBeenCalled();
  });

  it.each(['step', 'config'] as const)('allows a Codex-only untouched replay via %s when Claude is disabled', async (source) => {
    app = createApp({ home: testHome(), repoRoot, store, manager: { continueRun } as unknown as RunManager,
      version: 'test', providerAuth: providerAuth(), workspaceConfig: memoryWorkspaceConfig(['claude']),
    });
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ defaultRunner: source === 'config' ? 'codex' : 'claude' }));
    const run = store.createRun({ title: 'Untouched', task: 'Task', workflow: 'original',
      workflowDef: { name: 'original', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}', ...(source === 'step' ? { runner: 'codex' as const } : {}) }] },
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, run.id, RUN_STATUS.cancelled);
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/continue`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(continueRun).toHaveBeenCalledOnce();
    expect(continueRun).toHaveBeenCalledWith(run.id, expect.objectContaining({ runner: source === 'config' ? 'codex' : 'claude' }));
  });

  it('uses the run runner, not a historical step backend, for a no-override continue', async () => {
    const run = createExistingRun('codex');
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(200);
    expect(continueRun).toHaveBeenCalledOnce();
  });

  it('refuses a no-override continue of a run saved on a removed runner before any provider check', async () => {
    const run = createExistingRun('codex');
    store.updateRun(run.id, { runner: undefined, removedRunner: 'cursor' });
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: removedRunnerMessage('cursor') });
    expect(continueRun).not.toHaveBeenCalled();
  });

  it('uses the active step backend, not a later historical step, for a live message', async () => {
    const run = store.createRun({
      title: 'Retrying',
      workflow: 'mixed',
      task: 'Retrying task',
      runner: 'claude',
      steps: [
        { id: 'retry', name: 'Retry', kind: STEP_KIND.agent },
        { id: 'later', name: 'Later', kind: STEP_KIND.agent },
      ],
    });
    store.updateRun(run.id, { currentStepId: 'retry' });
    store.updateStep(run.id, 'retry', { backend: 'claude', status: STEP_STATUS.running });
    store.updateStep(run.id, 'later', { backend: 'codex', status: STEP_STATUS.done });

    const response = await apiRequest(app, `/api/v1/runs/${run.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Continue retrying' }),
    });

    expect(response.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
  });

});

/**
 * The gate re-probes before it refuses (`providerActionError` in `server.ts`).
 *
 * Auth state is served stale-while-revalidate, so a cached "disconnected" can predate a login Squawk
 * never saw — someone typing `claude auth login` in a terminal. Refusing on that would lock a user
 * out of their own cockpit with no way back but waiting, which is exactly what a short cache window
 * used to paper over, at the cost of making every reader of `GET /api/v1/providers/status`
 * periodically pay for a CLI spawn.
 */
describe('the gate verifies before it refuses', () => {
  let repoRoot: string;
  let store: RunStore;
  let startRun: ReturnType<typeof vi.fn>;
  const savedDryRun = process.env.HSQ_DRY_RUN;

  beforeEach(() => {
    // The whole point is the real probe path, so dry-run (which reports everything connected) must
    // be off or these would pass without exercising anything.
    delete process.env.HSQ_DRY_RUN;
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-gate-verify-'));
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    startRun = vi.fn((_workflow: WorkflowDef, input: StartRunInput) => store.createRun({
      title: 'Task',
      workflow: 'quick-task',
      task: input.task,
      runner: input.runner,
      steps: [],
    }));
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
  });

  /** A claude whose login state the test controls, with a clock it can advance. */
  const setup = (options: { disabled?: ProviderId[] } = {}) => {
    let now = 1_000;
    const state = { claudeLoggedIn: false, probes: 0 };
    const providerAuth = new ProviderAuthService({
      platform: 'linux',
      now: () => now,
      runCommand: async (executable) => {
        state.probes += 1;
        if (executable === 'claude') {
          return state.claudeLoggedIn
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
      manager: { startRun, sendMessage: vi.fn(() => true), continueRun: vi.fn(() => ({ ok: true })) } as unknown as RunManager,
      version: 'test',
      providerAuth,
      workspaceConfig: memoryWorkspaceConfig(options.disabled ?? []),
    });
    return { app, providerAuth, state, advance: (ms: number) => { now += ms; } };
  };

  const start = (app: Hono, runner: ProviderId) => apiRequest(app, '/api/v1/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'Task', runner, steps: [{ id: 'task', prompt: '{{task}}' }] }),
  });

  it('starts the run when the cached refusal is out of date — a terminal login is honoured', async () => {
    const { app, providerAuth, state, advance } = setup();
    await providerAuth.status(); // learns: claude disconnected
    advance(61_000); // …and that answer goes stale
    state.claudeLoggedIn = true; // meanwhile, the user logs in from a terminal

    const response = await start(app, 'claude');
    expect(response.status).toBe(201);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('still refuses when the fresh answer agrees — verifying is not a way in', async () => {
    const { app, providerAuth, advance } = setup();
    await providerAuth.status();
    advance(61_000);

    const response = await start(app, 'claude');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Claude Code credentials are unavailable. Authorize it in Settings → Agent defaults → Providers.',
    });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('cannot be talked out of a rejection it actually observed during a run', async () => {
    const { app, providerAuth, state } = setup();
    state.claudeLoggedIn = true; // credentials look fine to a probe…
    await providerAuth.status();
    providerAuth.reportRuntimeAuthFailure('claude'); // …but a run was rejected

    expect((await start(app, 'claude')).status).toBe(409);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('spawns nothing to re-read a DISABLED provider — that is settings, not credentials', async () => {
    const { app, providerAuth, state } = setup({ disabled: ['codex'] });
    await providerAuth.status();
    const warmed = state.probes;

    const response = await start(app, 'codex');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: DISABLED_MESSAGE });
    expect(state.probes).toBe(warmed);
  });

  it('costs nothing on the happy path — a warm connected answer is not re-probed', async () => {
    const { app, providerAuth, state } = setup();
    state.claudeLoggedIn = true;
    await providerAuth.status();
    const warmed = state.probes;

    expect((await start(app, 'claude')).status).toBe(201);
    expect(state.probes).toBe(warmed);
  });

  it('revalidates askSeq after provider awaits in /messages and /continue so a supervisor answer during the await refuses with stale_question (hearsay-tools/squawk#4779)', async () => {
    let releaseProbe!: () => void;
    const gate1 = new Promise<void>(resolve => { releaseProbe = resolve; });
    let probeEntered: (() => void) | undefined;
    const heldProviderAuth = new ProviderAuthService({
      platform: 'linux',
      runCommand: async (executable) => {
        probeEntered?.();
        await gate1;
        if (executable === 'claude') return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
        if (executable === 'codex') return { stdout: 'Logged in using ChatGPT', stderr: '', exitCode: 0 };
        return { stdout: '└  1 credential', stderr: '', exitCode: 0 };
      },
    });
    const sendMessageSpy = vi.fn(() => true);
    const continueRunSpy = vi.fn(() => ({ ok: true }));
    const gatedApp = createApp({
      home: testHome(), repoRoot, store, version: 'test',
      manager: { startRun, sendMessage: sendMessageSpy, continueRun: continueRunSpy } as unknown as RunManager,
      providerAuth: heldProviderAuth,
      workspaceConfig: memoryWorkspaceConfig([]),
    });

    // Live waiting run with open ask N: during /messages provider await, ask N closes and ask N+1 opens.
    const liveRun = store.createRun({
      title: 'Live', workflow: 'quick-task', task: 'Live', runner: 'claude',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, liveRun.id, RUN_STATUS.waiting, { currentStepId: 'task' });
    const ask1 = store.eventLog.appendEvent(liveRun.id, {
      type: 'ask.requested', requestId: 'req-1', questions: [{ header: 'Pick', question: 'Q1?' }],
    });
    const entered1 = new Promise<void>(resolve => { probeEntered = resolve; });
    const msgPromise = apiRequest(gatedApp, `/api/v1/runs/${liveRun.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Operator answer for Q1', askSeq: ask1.seq }),
    });
    await entered1;
    // Supervisor answers Q1 and worker opens Q2 while providerActionError is still awaiting.
    store.eventLog.appendEvent(liveRun.id, { type: 'human-input-delivered', askSeq: ask1.seq, source: 'parent' });
    const ask2 = store.eventLog.appendEvent(liveRun.id, {
      type: 'ask.requested', requestId: 'req-2', questions: [{ header: 'Pick', question: 'Q2?' }],
    });
    expect(ask2.seq).toBeGreaterThan(ask1.seq);
    releaseProbe!();
    const msgRes = await msgPromise;
    expect(msgRes.status).toBe(409);
    expect(await msgRes.json()).toMatchObject({ code: 'stale_question' });
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Closed run with open ask N: during /continue provider await, ask N closes and ask N+1 opens.
    const closedRun = store.createRun({
      title: 'Closed', workflow: 'quick-task', task: 'Closed', runner: 'claude',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, closedRun.id, RUN_STATUS.done, { currentStepId: 'task' });
    store.updateStep(closedRun.id, 'task', { status: STEP_STATUS.done, sessionId: 'sess-1' });
    const ask3 = store.eventLog.appendEvent(closedRun.id, {
      type: 'ask.requested', requestId: 'req-3', questions: [{ header: 'Pick', question: 'Q3?' }],
    });
    // Use a fresh held providerAuth so the probe awaits again for /continue.
    let releaseContinueProbe!: () => void;
    const gate2 = new Promise<void>(resolve => { releaseContinueProbe = resolve; });
    let continueProbeEntered: (() => void) | undefined;
    const heldContinueAuth = new ProviderAuthService({
      platform: 'linux',
      runCommand: async (executable) => {
        continueProbeEntered?.();
        await gate2;
        if (executable === 'claude') return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
        if (executable === 'codex') return { stdout: 'Logged in using ChatGPT', stderr: '', exitCode: 0 };
        return { stdout: '└  1 credential', stderr: '', exitCode: 0 };
      },
    });
    const gatedContinueApp = createApp({
      home: testHome(), repoRoot, store, version: 'test',
      manager: { startRun, sendMessage: sendMessageSpy, continueRun: continueRunSpy } as unknown as RunManager,
      providerAuth: heldContinueAuth,
      workspaceConfig: memoryWorkspaceConfig([]),
    });
    const entered2 = new Promise<void>(resolve => { continueProbeEntered = resolve; });
    const contPromise = apiRequest(gatedContinueApp, `/api/v1/runs/${closedRun.id}/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Operator answer for Q3', askSeq: ask3.seq }),
    });
    await entered2;
    store.eventLog.appendEvent(closedRun.id, { type: 'human-input-delivered', askSeq: ask3.seq, source: 'parent' });
    store.eventLog.appendEvent(closedRun.id, {
      type: 'ask.requested', requestId: 'req-4', questions: [{ header: 'Pick', question: 'Q4?' }],
    });
    releaseContinueProbe!();
    const contRes = await contPromise;
    expect(contRes.status).toBe(409);
    expect(await contRes.json()).toMatchObject({ code: 'stale_question' });
    expect(continueRunSpy).not.toHaveBeenCalled();
  });

  it('never queues or defers an ask-bound message the session did not take; an unbound one still queues (hearsay-tools/squawk#4779)', async () => {
    const enqueueMessage = vi.fn(() => ({ id: 'queued-1', text: 'queued' }));
    const deferMessage = vi.fn(() => true);
    const app = createApp({
      home: testHome(), repoRoot, store, version: 'test',
      manager: { startRun, sendMessage: vi.fn(() => false), enqueueMessage, deferMessage } as unknown as RunManager,
      providerAuth: providerAuth(),
      workspaceConfig: memoryWorkspaceConfig([]),
    });
    const run = store.createRun({
      title: 'Queued', workflow: 'quick-task', task: 'Queued', runner: 'claude',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, run.id, RUN_STATUS.queued, { currentStepId: 'task' });
    const ask = store.eventLog.appendEvent(run.id, {
      type: 'ask.requested', requestId: 'req-q', questions: [{ header: 'Pick', question: 'Which?' }],
    });
    const post = (body: object) => apiRequest(app, `/api/v1/runs/${run.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    const bound = await post({ text: 'Operator answer', askSeq: ask.seq });
    expect(bound.status).toBe(409);
    expect(await bound.json()).toEqual({ error: 'session closed' });
    expect(enqueueMessage).not.toHaveBeenCalled();
    expect(deferMessage).not.toHaveBeenCalled();

    const unbound = await post({ text: 'Ordinary steering' });
    expect(unbound.status).toBe(200);
    expect(await unbound.json()).toMatchObject({ queued: true });
    expect(enqueueMessage).toHaveBeenCalledTimes(1);
  });
});

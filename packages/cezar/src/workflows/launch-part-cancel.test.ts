import { registerLaunchPart, sealLaunchParts } from '../core/launch-registry.ts';
import { coreSessionCredentialLaunchPart } from '../core/session-credential-launch-part.ts';
import { CoreSessionController, type SessionRunManager } from '../core/session-controller.ts';
import { conversationsLaunchPart } from '../features/conversations/launch-part.ts';
import { workersLaunchPart } from '../features/workers/launch-part.ts';
import { projectPaths } from '../project-paths.ts';
import { startTaskSessionController } from '../server/task-session-client.testkit.ts';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { fakeRunnerFactory } from '../core/fake-runner-factory.testkit.ts';
import { useRunners } from '../core/runners-under-test.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import { RunStore } from '../runs/store.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import type { WorkflowDef } from './types.ts';

const blocking = vi.hoisted(() => ({
  enabled: false,
  entered: () => {},
  gate: Promise.resolve(),
  lateRevoke: vi.fn(),
  afterRevoke: vi.fn(),
  afterRan: vi.fn(),
  observedRunners: [] as Array<string | undefined>,
}));

registerLaunchPart(coreSessionCredentialLaunchPart);
registerLaunchPart(workersLaunchPart);
registerLaunchPart(conversationsLaunchPart);
registerLaunchPart({
  id: 'test:blocking-after-credential',
  order: 50,
  async contribute(context) {
    blocking.observedRunners.push(context.runner);
    if (!blocking.enabled) return undefined;
    blocking.entered();
    await blocking.gate;
    return { env: { IN_FLIGHT_PART: 'ok' }, prompt: 'In-flight launch part.', revoke: blocking.lateRevoke };
  },
});
registerLaunchPart({
  id: 'test:after-blocking',
  order: 60,
  contribute() {
    if (!blocking.enabled) return undefined;
    blocking.afterRan();
    return { env: { AFTER_DETACH_PART: 'ok' }, prompt: 'After-detach launch part.', revoke: blocking.afterRevoke };
  },
});
sealLaunchParts();

const { createFixtureManager, drainFixtureManagers } = await import('./fixture-manager.testkit.ts');

const noSubagentsRunner = {
  ...fixtureRunner,
  id: 'no-subagents-fixture',
  accounts: { ...fixtureRunner.accounts, homeSlot: 'noSubagentsFixture' },
  facts: { ...fixtureRunner.facts, nativeSubagents: 'none' as const, childWork: 'none' as const },
};

const launched: AgentRunSpec[] = [];
const pendingSessions: Array<{ resolve: () => void; onEvent?: ((event: { type: string }) => void) | undefined }> = [];
let holdSession = false;

useRunners(fakeRunnerFactory((backend: string) => ({
  backend,
  systemPromptOnResume: 'resent' as const,
  run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
  startSession: (spec: AgentRunSpec, onEvent?: (event: unknown) => void) => {
    launched.push(spec);
    let resolve!: () => void;
    const done = holdSession
      ? new Promise<void>(r => { resolve = r; pendingSessions.push({ resolve, onEvent: onEvent as ((event: { type: string }) => void) | undefined }); })
      : Promise.resolve();
    return {
      result: done.then(() => ({ text: 'ok', toolCalls: [], tokensUsed: 0 })),
      sendMessage: () => false,
      discardQueuedMessages: () => {},
      holdsHumanInput: () => false,
      end: () => {},
      interrupt: () => { resolve?.(); },
      open: holdSession,
    };
  },
  interrupt: async () => {},
})));
sealTestRunners(fixtureRunner, noSubagentsRunner);

const git = promisify(execFile);
const WORKFLOW: WorkflowDef = { name: 'single', source: 'built-in', steps: [{ id: 's1', prompt: '{{task}}' }] };

describe('core:session-credential launch part lifecycle', () => {
  let repoRoot: string;
  let store: RunStore;
  const credentialsList: CredentialRegistry[] = [];
  const controllers: CoreSessionController[] = [];

  beforeEach(async () => {
    launched.length = 0;
    pendingSessions.length = 0;
    holdSession = false;
    blocking.enabled = false;
    blocking.gate = Promise.resolve();
    blocking.entered = () => {};
    blocking.lateRevoke = vi.fn();
    blocking.afterRevoke = vi.fn();
    blocking.afterRan = vi.fn();
    blocking.observedRunners = [];
    vi.stubEnv('HSQ_AUTONAME', '0');
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-launch-part-cancel-'));
    await git('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'a\n');
    await git('git', ['add', '-A'], { cwd: repoRoot });
    await git('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'init'], { cwd: repoRoot });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
  });

  afterEach(async () => {
    for (const s of pendingSessions.splice(0)) s.resolve();
    await drainFixtureManagers(repoRoot);
    for (const c of controllers.splice(0)) await c.close();
    for (const reg of credentialsList.splice(0)) reg.close();
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it.each(['fresh', 'Continue'] as const)('%s: Stop while a later launch part is pending revokes every issued token and launches nothing', async mode => {
    const credentials = new CredentialRegistry();
    credentialsList.push(credentials);
    let issuedToken: string | undefined;
    let releaseBlocking!: () => void;
    let enterBlocking!: () => void;
    const blockingEntered = new Promise<void>(resolve => { enterBlocking = resolve; });
    blocking.enabled = true;
    blocking.entered = enterBlocking;
    blocking.gate = new Promise<void>(resolve => { releaseBlocking = resolve; });

    const manager = createFixtureManager(store, repoRoot, {
      home: testHome(),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
    manager.setLaunchSession({
      projectId: 'project',
      session: {
        url: 'http://127.0.0.1:43211/api/v1/delegation',
        issueCredential: (projectId, runId, generation) => {
          issuedToken = credentials.issue(projectId, runId, generation);
          return issuedToken;
        },
        revokeCredential: (runId, generation) => credentials.revoke(runId, generation),
        registerSessionSecret: token => store.redaction.registerSessionSecret(token),
      },
    });

    try {
      let id: string;
      if (mode === 'fresh') {
        id = manager.startRun(WORKFLOW, { task: 'cancel mid-launch', runner: fixtureRunner.id, worktree: false }).id;
      } else {
        const prior = store.createRun({
          title: 'resume', task: 'resume', workflow: WORKFLOW.name, runner: fixtureRunner.id,
          steps: [{ id: 's1', name: 's1', kind: STEP_KIND.agent }],
        });
        store.updateStep(prior.id, 's1', { status: STEP_STATUS.done, sessionId: 'prior-sess', backend: fixtureRunner.id });
        setRunStatus(store, prior.id, RUN_STATUS.done, { workflowDef: WORKFLOW });
        expect(manager.continueRun(prior.id, { text: 'continue' })).toEqual({ ok: true });
        id = prior.id;
      }

      await blockingEntered;
      expect(issuedToken).toBeTypeOf('string');
      expect(credentials.authenticate(issuedToken!)).toMatchObject({ projectId: 'project', runId: id });
      expect(launched).toHaveLength(0);

      // Stop arrives while order-50 launch part is still awaiting its promise.
      expect(manager.cancel(id)).toBe(true);
      // Earlier credential from core:session-credential is revoked immediately, before the pending part resolves.
      expect(credentials.authenticate(issuedToken!)).toBeUndefined();

      releaseBlocking();
      // bound: wait for cancellation to settle once the pending launch part resolves.
      await vi.waitFor(() => {
        expect(manager.isActive(id)).toBe(false);
        expect(store.getRun(id)?.status).toBe(RUN_STATUS.cancelled);
      }, { timeout: 15_000 });

      // Every late revoker ran at once and launchStale prevented any session from starting.
      expect(blocking.lateRevoke).toHaveBeenCalledTimes(1);
      expect(blocking.afterRevoke).toHaveBeenCalledTimes(1);
      expect(launched).toHaveLength(0);
    } finally {
      releaseBlocking?.();
      manager.dispose();
    }
  });

  it('project detach during a pending later part revokes credentials immediately while keeping later parts env and prompt', async () => {
    const credentials = new CredentialRegistry();
    credentialsList.push(credentials);
    let issuedToken: string | undefined;
    let releaseBlocking!: () => void;
    let enterBlocking!: () => void;
    const blockingEntered = new Promise<void>(resolve => { enterBlocking = resolve; });
    blocking.enabled = true;
    blocking.entered = enterBlocking;
    blocking.gate = new Promise<void>(resolve => { releaseBlocking = resolve; });

    const manager = createFixtureManager(store, repoRoot, {
      home: testHome(),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
    const detach = manager.setLaunchSession({
      projectId: 'project',
      session: {
        url: 'http://127.0.0.1:43212/api/v1/delegation',
        issueCredential: (projectId, runId, generation) => {
          issuedToken = credentials.issue(projectId, runId, generation);
          return issuedToken;
        },
        revokeCredential: (runId, generation) => credentials.revoke(runId, generation),
        registerSessionSecret: token => store.redaction.registerSessionSecret(token),
      },
    });

    try {
      const run = manager.startRun(WORKFLOW, { task: 'detach mid-launch', runner: fixtureRunner.id, worktree: false });
      await blockingEntered;
      expect(issuedToken).toBeTypeOf('string');
      expect(credentials.authenticate(issuedToken!)).toMatchObject({ projectId: 'project', runId: run.id });

      // Project detach revokes active launch credentials without cancelling the run.
      detach();
      expect(credentials.authenticate(issuedToken!)).toBeUndefined();

      releaseBlocking();
      // bound: wait for the uncancelled run to launch and settle with later launch parts intact.
      await vi.waitFor(() => {
        expect(launched).toHaveLength(1);
        expect(manager.isActive(run.id)).toBe(false);
        expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.done);
      }, { timeout: 15_000 });

      // Later parts still contributed their env and prompt; their revokers ran immediately on registration.
      expect(launched[0]!.env?.IN_FLIGHT_PART).toBe('ok');
      expect(launched[0]!.env?.AFTER_DETACH_PART).toBe('ok');
      expect(launched[0]!.systemPrompt).toContain('In-flight launch part.');
      expect(launched[0]!.systemPrompt).toContain('After-detach launch part.');
      expect(blocking.lateRevoke).toHaveBeenCalledTimes(1);
      expect(blocking.afterRevoke).toHaveBeenCalledTimes(1);
      expect(blocking.afterRan).toHaveBeenCalledTimes(1);
    } finally {
      releaseBlocking?.();
      manager.dispose();
    }
  });

  it('serves a headless run through the core loopback listener without a cockpit and revokes the token on close', async () => {
    holdSession = true;
    const controller = await startTaskSessionController();
    controllers.push(controller);
    expect(controller.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/v1$/);

    const manager = createFixtureManager(store, repoRoot, {
      home: testHome(),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
    // No cockpit address set (headless `hsq run`).
    controller.attachProject({ home: testHome(), id: 'headless', root: repoRoot, dataDir: projectPaths(repoRoot).write, store, manager: manager as unknown as SessionRunManager });

    try {
      const run = manager.startRun(WORKFLOW, { task: 'headless task', runner: fixtureRunner.id, worktree: false });
      // bound: wait for the fake runner to receive the headless session launch.
      await vi.waitFor(() => expect(launched).toHaveLength(1), { timeout: 15_000 });
      const spec = launched[0]!;
      expect(spec.env?.HSQ_COCKPIT_URL).toBeUndefined();
      expect(spec.env?.HSQ_DELEGATION_URL).toBe(controller.url);
      const token = spec.env?.HSQ_DELEGATION_TOKEN;
      expect(token).toBeTypeOf('string');
      expect(spec.restrictCrossSessionMessaging).toBe(true);
      expect(spec.systemPrompt).toContain('Use Squawk workers for work that needs its own worktree');

      // Real HTTP request to the private loopback listener authenticates while the session is open.
      const live = await fetch(`${controller.url}/runs`, { headers: { Authorization: `Bearer ${token}` } });
      expect(live.status).toBe(200);

      pendingSessions.shift()!.resolve();
      // bound: wait for the headless run to close and revoke its session credential.
      await vi.waitFor(() => {
        expect(manager.isActive(run.id)).toBe(false);
        expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.done);
      }, { timeout: 15_000 });

      const afterClose = await fetch(`${controller.url}/runs`, { headers: { Authorization: `Bearer ${token}` } });
      expect(afterClose.status).toBe(401);
    } finally {
      manager.dispose();
    }
  });

  it('passes each step runner to launch parts across mixed-runner workflow steps and rotates credentials', async () => {
    holdSession = true;
    const controller = await CoreSessionController.start();
    controllers.push(controller);
    const manager = createFixtureManager(store, repoRoot, {
      home: testHome(),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
    const handlersByLaunch: Array<ReturnType<typeof manager.squawkToolHandlers>> = [];
    const origHandlers = manager.squawkToolHandlers.bind(manager);
    vi.spyOn(manager, 'squawkToolHandlers').mockImplementation((...args) => {
      const h = origHandlers(...args);
      handlersByLaunch.push(h);
      return h;
    });
    controller.attachProject({ home: testHome(), id: 'mixed', root: repoRoot, dataDir: projectPaths(repoRoot).write, store, manager: manager as unknown as SessionRunManager });
    const mixedWorkflow: WorkflowDef = {
      name: 'mixed-runners',
      source: 'built-in',
      steps: [
        { id: 'step-a', runner: fixtureRunner.id, prompt: '{{task}}' },
        { id: 'step-b', runner: noSubagentsRunner.id, prompt: 'step two' },
      ],
    };

    try {
      const run = manager.startRun(mixedWorkflow, { task: 'step one', runner: fixtureRunner.id, worktree: false });
      // bound: wait for step-a to open its session before marking it done.
      await vi.waitFor(() => expect(launched).toHaveLength(1), { timeout: 15_000 });
      const stepA = pendingSessions.shift()!;
      expect(await handlersByLaunch[0]!.finishTurn({}, new AbortController().signal)).toMatchObject({ ok: true });
      stepA.onEvent?.({ type: 'turn-end' });
      stepA.resolve();

      // bound: wait for step-b to launch with the second runner.
      await vi.waitFor(() => expect(launched).toHaveLength(2), { timeout: 15_000 });
      const stepB = pendingSessions.shift()!;
      stepB.resolve();

      // bound: wait for the mixed-runner workflow to finish and revoke both tokens.
      await vi.waitFor(() => {
        expect(manager.isActive(run.id)).toBe(false);
        expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.done);
      }, { timeout: 15_000 });

      expect(blocking.observedRunners).toEqual([fixtureRunner.id, noSubagentsRunner.id]);
      expect(launched[0]!.systemPrompt).toContain('Use native subagents for work that needs no separate worktree');
      expect(launched[1]!.systemPrompt).not.toContain('Use native subagents');
      const tokenA = launched[0]!.env?.HSQ_DELEGATION_TOKEN;
      const tokenB = launched[1]!.env?.HSQ_DELEGATION_TOKEN;
      expect(tokenA).toBeTypeOf('string');
      expect(tokenB).toBeTypeOf('string');
      expect(tokenB).not.toBe(tokenA);
      // Both tokens are revoked once the run finishes.
      expect(controller.credentials.authenticate(tokenA!)).toBeUndefined();
      expect(controller.credentials.authenticate(tokenB!)).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });

  it('issues a fresh credential when reviving a queued continuation across restart', async () => {
    const controller = await CoreSessionController.start();
    controllers.push(controller);
    const run = store.createRun({
      title: 'queued-cont', task: 'initial', workflow: WORKFLOW.name, runner: fixtureRunner.id,
      steps: [
        { id: 's1', name: 's1', kind: STEP_KIND.agent },
        { id: 'continue-1', name: 'Continue', kind: STEP_KIND.agent },
      ],
    });
    store.updateStep(run.id, 's1', { status: STEP_STATUS.done, sessionId: 'prior-session', backend: fixtureRunner.id });
    store.updateStep(run.id, 'continue-1', { status: STEP_STATUS.pending, backend: fixtureRunner.id });
    setRunStatus(store, run.id, RUN_STATUS.queued, {
      workflowDef: WORKFLOW,
      continuationMessage: { id: 'continue-1', text: 'revived continuation prompt', origin: 'human', createdAt: new Date().toISOString() },
    });

    const manager = createFixtureManager(store, repoRoot, {
      home: testHome(),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
    controller.attachProject({ home: testHome(), id: 'revive', root: repoRoot, dataDir: projectPaths(repoRoot).write, store, manager: manager as unknown as SessionRunManager });

    try {
      await manager.recover();
      // bound: wait for the revived continuation to launch and settle.
      await vi.waitFor(() => {
        expect(launched).toHaveLength(1);
        expect(manager.isActive(run.id)).toBe(false);
        expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.done);
      }, { timeout: 15_000 });

      expect(launched[0]!.env?.HSQ_DELEGATION_URL).toBe(controller.url);
      expect(launched[0]!.env?.HSQ_DELEGATION_TOKEN).toBeTypeOf('string');
      expect(launched[0]!.userPrompt).toContain('revived continuation prompt');
      expect(launched[0]!.restrictCrossSessionMessaging).toBe(true);
      expect(controller.credentials.authenticate(launched[0]!.env!.HSQ_DELEGATION_TOKEN!)).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });
});

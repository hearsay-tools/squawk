import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { piRunner } from '../runners/pi/definition.ts';
import { ompRunner } from '../runners/omp/definition.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ProviderAuthService,
  type ProviderId,
  type RunProviderCommand,
} from '../core/provider-auth.ts';
import { waitForRunActivity } from '../runs/lifecycle-listeners.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { mergeWriteAgentAccounts } from '../workspace/agent-accounts.ts';
import type { RuntimeAuthProfileResolver } from './provider-auth-runtime.ts';

// The self-check probes every registered provider's login, and the cases use all five.
import {
  ProviderRuntimeAuthObserver,
  recoverWithProviderRuntimeAuthObservation,
  watchProviderRuntimeAuthFailures,
} from './provider-auth-runtime.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner, piRunner, ompRunner);

/** Hang guard for the waits below: each ends the moment its condition holds, so the bound only ends a hang. */
const HANG_GUARD_MS = 15_000;

const CONNECTED_OUTPUT: Record<ProviderId, string> = {
  claude: '{"loggedIn":true}',
  codex: 'Logged in using ChatGPT',
  opencode: [
    '┌  Credentials ~/.local/share/opencode/auth.json',
    '●  Anthropic oauth',
    '└  1 credential',
  ].join('\n'),
  pi: 'provider  model  context  max-out  thinking  images\nanthropic  claude  200K  64K  yes  yes',
  omp: '{"models":[{"provider":"anthropic","id":"claude-sonnet-4-5"}]}',
};

const providerForExecutable = (executable: string): ProviderId => {
  if (executable === 'claude' || executable === 'codex' || executable === 'opencode' || executable === 'pi' || executable === 'omp') return executable;
  throw new Error(`unexpected executable: ${executable}`);
};

/** A service whose Claude CLI agrees the credentials are gone, so the latch's self-check confirms
 *  the rejection instead of clearing it. */
function loggedOutClaudeProviderAuth(): ProviderAuthService {
  return new ProviderAuthService({
    platform: 'linux',
    runCommand: vi.fn<RunProviderCommand>(async (executable) => (
      executable === 'claude'
        ? { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }
        : { stdout: CONNECTED_OUTPUT[providerForExecutable(executable)]!, stderr: '', exitCode: 0 }
    )),
    createAuthFailureId: () => 'auth-incident-1',
  });
}

describe('watchProviderRuntimeAuthFailures', () => {
  let root: string;
  let store: RunStore;
  let providerAuth: ProviderAuthService;
  const unwatchers: Array<() => void> = [];
  const savedDryRun = process.env.HSQ_DRY_RUN;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-provider-auth-runtime-'));
    store = RunStore.open(join(root, '.ai/squawk'));
    delete process.env.HSQ_DRY_RUN;
    const runCommand = vi.fn<RunProviderCommand>(async (executable) => ({
      stdout: CONNECTED_OUTPUT[providerForExecutable(executable)]!,
      stderr: '',
      exitCode: 0,
    }));
    providerAuth = new ProviderAuthService({
      platform: 'linux',
      runCommand,
      createAuthFailureId: () => 'auth-incident-1',
    });
  });

  afterEach(() => {
    for (const unwatch of unwatchers.splice(0)) unwatch();
    store.persistence.flush();
    rmSync(root, { recursive: true, force: true });
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
  });

  const watch = (resolveProfile?: RuntimeAuthProfileResolver, home = testHome()) => {
    const onInvalidated = vi.fn();
    unwatchers.push(resolveProfile
      ? watchProviderRuntimeAuthFailures(store, providerAuth, onInvalidated, resolveProfile, home)
      : watchProviderRuntimeAuthFailures(store, providerAuth, onInvalidated, undefined, home));
    return onInvalidated;
  };

  /** The self-check now runs behind the async account resolution, so it is posted, not synchronous
   *  with `appendEvent` — wait for the call, then for its answer. */
  const verified = async (verifying: ReturnType<typeof vi.spyOn>) => {
    await vi.waitFor(() => expect(verifying).toHaveBeenCalled(), { timeout: HANG_GUARD_MS });
    await verifying.mock.results[0]!.value;
  };

  it('invalidates the step backend for an auth error in a mixed-provider run', () => {
    const onInvalidated = watch();
    const run = store.createRun({
      title: 'mixed',
      workflow: 'mixed',
      task: 'work',
      runner: 'claude',
      steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'implement', { backend: 'codex' });

    store.eventLog.appendEvent(run.id, {
      type: 'error',
      stepId: 'implement',
      message: 'authentication failed with HTTP 401',
    });

    expect(onInvalidated).toHaveBeenCalledWith({
      provider: 'codex',
      status: 'disconnected',
      hint: expect.any(String),
      authFailureId: 'auth-incident-1',
    });
    expect(store.eventLog.readEvents(run.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'provider-auth-required',
        provider: 'codex',
        authFailureId: 'auth-incident-1',
        stepId: 'implement',
      }),
    ]));
  });

  it('keeps failures for an unknown step on the task', () => {
    const onInvalidated = watch();
    const run = store.createRun({
      title: 'fallback',
      workflow: 'quick-task',
      task: 'work',
      runner: 'opencode',
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });

    store.eventLog.appendEvent(run.id, {
      type: 'error',
      stepId: 'missing',
      message: 'unauthorized credential returned HTTP 401',
    });

    expect(onInvalidated).not.toHaveBeenCalled();
    const required = store.eventLog.readEvents(run.id).find(({ type }) => type === 'provider-auth-required');
    expect(required).toMatchObject({ provider: 'opencode', stepId: 'missing' });
    expect(required).not.toHaveProperty('profileId');
  });

  it('treats a legacy run with no backend as Claude', () => {
    const onInvalidated = watch();
    const run = store.createRun({
      title: 'legacy',
      workflow: 'quick-task',
      task: 'work',
      steps: [],
    });

    store.eventLog.appendEvent(run.id, {
      type: 'error',
      message: 'Failed to authenticate. API Error: 401 OAuth token has been revoked.',
    });

    expect(onInvalidated).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'claude',
      status: 'disconnected',
    }));
  });

  it.each(['error', 'session.error', 'note'])(
    'observes auth failures carried by %s events',
    (type) => {
      const onInvalidated = watch();
      const run = store.createRun({
        title: type,
        workflow: 'quick-task',
        task: 'work',
        runner: 'codex',
        steps: [],
      });

      store.eventLog.appendEvent(run.id, {
        type,
        message: 'OAuth access token is invalid',
      });

      expect(onInvalidated).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'codex',
        status: 'disconnected',
      }));
    },
  );

  it('ignores unrelated errors and non-message events', () => {
    const onInvalidated = watch();
    const run = store.createRun({
      title: 'ignore',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });

    store.eventLog.appendEvent(run.id, {
      type: 'error',
      message: 'the compiler rejected this TypeScript program',
    });
    store.eventLog.appendEvent(run.id, {
      type: 'error',
      text: 'Failed to authenticate. API Error: 401 OAuth token has been revoked.',
    });
    store.eventLog.appendEvent(run.id, {
      type: 'tool.result',
      message: 'Failed to authenticate. API Error: 401 OAuth token has been revoked.',
    });

    expect(onInvalidated).not.toHaveBeenCalled();
  });

  it('appends one safe task event when v1 and v2 report the same provider failure', () => {
    const onInvalidated = watch();
    const run = store.createRun({
      title: 'duplicate',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });

    store.eventLog.appendEvent(run.id, {
      type: 'error',
      message: 'Failed to authenticate. API Error: 401 OAuth token has been revoked.',
    });
    store.eventLog.appendEvent(run.id, {
      type: 'session.error',
      message: 'Failed to authenticate. API Error: 401 OAuth token has been revoked.',
    });

    expect(onInvalidated).toHaveBeenCalledTimes(1);
    const required = store.eventLog.readEvents(run.id).filter(({ type }) => type === 'provider-auth-required');
    expect(required).toHaveLength(1);
    const { seq: _seq, ts: _ts, ...safe } = required[0]!;
    expect(safe).toEqual({
      type: 'provider-auth-required',
      provider: 'claude',
      profileId: 'default',
      authFailureId: 'auth-incident-1',
    });
  });

  it('records the current incident on each affected task but invalidates the workspace once', () => {
    const onInvalidated = watch();
    const first = store.createRun({
      title: 'first',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });
    const second = store.createRun({
      title: 'second',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });

    for (const run of [first, second]) {
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
    }

    expect(onInvalidated).toHaveBeenCalledTimes(1);
    for (const run of [first, second]) {
      expect(store.eventLog.readEvents(run.id).filter(({ type }) => type === 'provider-auth-required'))
        .toEqual([expect.objectContaining({
          provider: 'claude',
          authFailureId: 'auth-incident-1',
        })]);
    }
  });

  describe('the latch checks itself against the CLI before it stands', () => {
    const failing = (store_: RunStore, runner: ProviderId = 'claude') => {
      const run = store_.createRun({
        title: 'self-check',
        workflow: 'quick-task',
        task: 'work',
        runner,
        steps: [],
      });
      store_.eventLog.appendEvent(run.id, {
        type: 'error',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      return run;
    };

    it('announces the recovery when the credentials were never gone', async () => {
      const onProviderStatus = watch();
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      failing(store);
      await verified(verifying);

      expect(onProviderStatus.mock.calls.map(([status]) => status)).toEqual([
        expect.objectContaining({ provider: 'claude', status: 'disconnected' }),
        { provider: 'claude', status: 'connected' },
      ]);
      await expect(providerAuth.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
    });

    it('leaves the latch standing when the CLI confirms the logout', async () => {
      providerAuth = loggedOutClaudeProviderAuth();
      const onProviderStatus = watch();
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      failing(store);
      await verified(verifying);

      expect(onProviderStatus).toHaveBeenCalledTimes(1);
      expect(onProviderStatus).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'claude',
        status: 'disconnected',
        authFailureId: 'auth-incident-1',
      }));
      await expect(providerAuth.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'disconnected' }),
        ]),
      });
    });

    it('self-checks once for a burst of auth-shaped lines under one latch', async () => {
      watch();
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');
      const run = failing(store);

      // Same run, same incident: the second and third line describe the latch already standing.
      for (const type of ['session.error', 'note'] as const) {
        store.eventLog.appendEvent(run.id, { type, message: 'unauthorized: 401 token expired' });
      }
      await verified(verifying);

      expect(verifying).toHaveBeenCalledTimes(1);
    });

    it('keeps the task transcript record of what the runner reported', async () => {
      watch();
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');
      const run = failing(store);
      await verified(verifying);

      // Recovery repairs workspace status, not history: the task still shows why it stopped.
      expect(store.eventLog.readEvents(run.id).filter(({ type }) => type === 'provider-auth-required'))
        .toEqual([expect.objectContaining({ provider: 'claude', authFailureId: 'auth-incident-1' })]);
    });

    // The CLI answers per login: the `work` account's config dir hears the truth about `work`, the
    // bare default about itself. The pair below only passes when the self-check asks the RIGHT one.
    const accountAwareRunCommand = (workAnswer: { stdout: string; exitCode: number }) => {
      const runCommand = vi.fn<RunProviderCommand>(async (_executable, _args, _timeout, env) => (
        env?.CLAUDE_CONFIG_DIR === '/work'
          ? { stdout: workAnswer.stdout, stderr: '', exitCode: workAnswer.exitCode }
          : { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 }
      ));
      providerAuth = new ProviderAuthService({
        platform: 'linux',
        runCommand,
        createAuthFailureId: () => 'auth-incident-1',
      });
      return runCommand;
    };
    const workAccountResolver = vi.fn<RuntimeAuthProfileResolver>(async (_provider, profileId) => (
      profileId === 'work' ? { kind: 'profile' as const, id: 'work', configDir: '/work' } : null
    ));

    const expectNamedRecovery = (publish: ReturnType<typeof watch>) => {
      expect(publish.mock.calls.map(([status]) => status)).toEqual([
        expect.objectContaining({
          provider: 'claude', profileId: 'work', status: 'disconnected', authFailureId: 'auth-incident-1',
        }),
        { provider: 'claude', profileId: 'work', status: 'connected' },
      ]);
    };

    it('self-checks the account the failing step recorded', async () => {
      const runCommand = accountAwareRunCommand({ stdout: '{"loggedIn":true}', exitCode: 0 });
      const onProviderStatus = watch(workAccountResolver);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'named account',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { profileId: 'work' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await verified(verifying);

      // The probe carried the account's config dir, and its answer cleared the latch.
      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/work',
      });
      expectNamedRecovery(onProviderStatus);
      expect(store.eventLog.readEvents(run.id).filter(({ type }) => type === 'provider-auth-required'))
        .toEqual([expect.objectContaining({ provider: 'claude', profileId: 'work', authFailureId: 'auth-incident-1' })]);
      expect(providerAuth.peekProfileStatus('claude', 'work'))
        .toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
    });

    it('keeps the latch when the recorded account itself confirms the logout', async () => {
      // The DEFAULT login is connected — that answer must not clear an incident raised by `work`,
      // or every later run on the broken account is waved through to fail again.
      accountAwareRunCommand({ stdout: '{"loggedIn":false}', exitCode: 1 });
      const onProviderStatus = watch(workAccountResolver);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'named account logged out',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { profileId: 'work' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await verified(verifying);

      expect(onProviderStatus).toHaveBeenCalledTimes(1);
      expect(onProviderStatus).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'claude',
        profileId: 'work',
        status: 'disconnected',
        authFailureId: 'auth-incident-1',
      }));
      await expect(providerAuth.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
    });

    it('falls back to the backend default, not the run profile, for a mixed-backend step', async () => {
      // A codex step failing inside a Claude run must be verified against CODEX's own login: the
      // run's agentProfile belongs to the run's runner, and asking for it under codex answers a
      // question nobody asked.
      const runCommand = vi.fn<RunProviderCommand>(async (executable) => ({
        stdout: CONNECTED_OUTPUT[providerForExecutable(executable)]!,
        stderr: '',
        exitCode: 0,
      }));
      providerAuth = new ProviderAuthService({
        platform: 'linux',
        runCommand,
        createAuthFailureId: () => 'auth-incident-1',
      });
      const profileResolver = vi.fn<RuntimeAuthProfileResolver>(async (provider, profileId) => (
        profileId === 'work'
          ? { kind: 'profile' as const, id: 'work', configDir: '/work' }
          : { kind: 'default' as const }
      ));
      const home = testHome();
      const onProviderStatus = watch(profileResolver, home);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'mixed backend',
        workflow: 'mixed',
        task: 'work',
        runner: 'claude',
        agentProfile: 'work',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { backend: 'codex' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'codex: turn failed: unauthorized',
      });
      await verified(verifying);

      // The codex step ran under codex's DEFAULT login — the run's claude profile is not asked
      // about, and codex is verified bare.
      expect(profileResolver).toHaveBeenCalledWith('codex', undefined, home);
      expect(runCommand).toHaveBeenCalledWith('codex', ['login', 'status'], 10_000);
      expect(onProviderStatus.mock.calls.map(([status]) => status)).toEqual([
        expect.objectContaining({ provider: 'codex', status: 'disconnected' }),
        { provider: 'codex', status: 'connected' },
      ]);
    });

    it('keeps an unresolved account failure on the task only', async () => {
      const runCommand = accountAwareRunCommand({ stdout: '{"loggedIn":true}', exitCode: 0 });
      const report = vi.spyOn(providerAuth, 'reportRuntimeAuthFailure');
      const onProviderStatus = watch(workAccountResolver);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'dangling account',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { profileId: 'gone' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await waitForRunActivity(store.lifecycle, () => {
        const events = store.eventLog.readEvents(run.id).filter(({ type }) => type === 'provider-auth-required');
        expect(events).toEqual([expect.objectContaining({ provider: 'claude', authFailureId: expect.any(String) })]);
        expect(events[0]).not.toHaveProperty('profileId');
      });
      expect(report).not.toHaveBeenCalled();
      expect(verifying).not.toHaveBeenCalled();
      expect(runCommand).not.toHaveBeenCalled();
      expect(onProviderStatus).not.toHaveBeenCalled();
    });

    it('deduplicates named and explicit default failures independently in a mixed run', async () => {
      const publish = watch(async (_provider, id) => id === 'work'
        ? { kind: 'profile', id, configDir: '/work' }
        : { kind: 'default' });
      const run = store.createRun({
        title: 'two logins', workflow: 'mixed', task: 'work', runner: 'codex', agentProfile: 'other',
        steps: ['work', 'default'].map((id) => ({ id, name: id, kind: STEP_KIND.agent })),
      });
      for (const stepId of ['work', 'default']) {
        store.updateStep(run.id, stepId, { backend: 'claude', profileId: stepId });
        for (const type of ['error', 'session.error']) {
          store.eventLog.appendEvent(run.id, { type, stepId, message: 'unauthorized: 401 token expired' });
        }
      }
      await waitForRunActivity(store.lifecycle, () => {
        const events = store.eventLog.readEvents(run.id).filter(({ type }) => type === 'provider-auth-required');
        expect(events).toHaveLength(2);
        for (const profileId of ['work', 'default']) {
          expect(events).toContainEqual(expect.objectContaining({ provider: 'claude', profileId, stepId: profileId }));
        }
      });
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('uses the run account for a run-level error', async () => {
      const runCommand = accountAwareRunCommand({ stdout: '{"loggedIn":true}', exitCode: 0 });
      const onProviderStatus = watch(workAccountResolver);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'run account',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        agentProfile: 'work',
        steps: [],
      });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await verified(verifying);

      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/work',
      });
      expectNamedRecovery(onProviderStatus);
    });

    it('uses the current step for an untagged error even when the default is cached', async () => {
      accountAwareRunCommand({ stdout: '{"loggedIn":true}', exitCode: 0 });
      // The workspace holds a complete default answer, as it does after any page load.
      await providerAuth.status();
      const onProviderStatus = watch(workAccountResolver);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'named recovery',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { profileId: 'work' });
      store.updateRun(run.id, { currentStepId: 'implement' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await verified(verifying);

      expectNamedRecovery(onProviderStatus);
    });

    it('fences the first check against another failure during account resolution', async () => {
      // A's check is triggered, but its account resolution stalls; while it stalls, another auth
      // failure advances the incident (a non-transition line the watcher skips). The stalled
      // check must answer the incident it was triggered by — or stand down entirely — never
      // clear the newer one.
      let releaseResolver!: (target: { kind: 'profile'; id: string; configDir: string }) => void;
      const resolverGate = new Promise<{ kind: 'profile'; id: string; configDir: string }>(
        (resolve) => { releaseResolver = resolve; },
      );
      const gatingResolver = vi.fn<RuntimeAuthProfileResolver>(async () => resolverGate);
      const runCommand = accountAwareRunCommand({ stdout: '{"loggedIn":true}', exitCode: 0 });
      watch(gatingResolver);
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'resolver race',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { profileId: 'work' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await vi.waitFor(() => expect(gatingResolver).toHaveBeenCalled(), { timeout: HANG_GUARD_MS });
      // Both failures wait for the same lookup. Only the first can start verification.
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      releaseResolver({ kind: 'profile', id: 'work', configDir: '/work' });
      await vi.waitFor(() => expect(verifying).toHaveBeenCalled(), { timeout: HANG_GUARD_MS });
      await verifying.mock.results[0]!.value;

      expect(gatingResolver).toHaveBeenCalledTimes(1);
      expect(verifying).toHaveBeenCalledTimes(1);
      // The stalled check stood down: A's CLI was never asked, and the incident stands.
      expect(runCommand).not.toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/work',
      });
      expect(providerAuth.peekProfileStatus('claude', 'work')).toMatchObject({
        provider: 'claude', profileId: 'work', status: 'disconnected', authFailureId: 'auth-incident-1',
      });
    });

    it('resolves a recorded account through the workspace store by default', async () => {
      await mergeWriteAgentAccounts((current) => ({
        ...current,
        accounts: [...current.accounts, {
          id: 'work',
          provider: 'claude' as const,
          configDir: '/work-from-store',
          label: 'Work',
          addedAt: '',
        }],
      }), testHome());
      const runCommand = vi.fn<RunProviderCommand>(async (_executable, _args, _timeout, env) => (
        env?.CLAUDE_CONFIG_DIR === '/work-from-store'
          ? { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 }
          : { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }
      ));
      providerAuth = new ProviderAuthService({
        platform: 'linux',
        runCommand,
        createAuthFailureId: () => 'auth-incident-1',
      });
      const onProviderStatus = watch();
      const verifying = vi.spyOn(providerAuth, 'verifyRuntimeAuthFailure');

      const run = store.createRun({
        title: 'stored account',
        workflow: 'quick-task',
        task: 'work',
        runner: 'claude',
        steps: [{ id: 'implement', name: 'Implement', kind: STEP_KIND.agent }],
      });
      store.updateStep(run.id, 'implement', { profileId: 'work' });
      store.eventLog.appendEvent(run.id, {
        type: 'error',
        stepId: 'implement',
        message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
      });
      await verified(verifying);

      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/work-from-store',
      });
      expectNamedRecovery(onProviderStatus);
      expect(providerAuth.peekProfileStatus('claude', 'work'))
        .toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });

      // Leave the shared per-worker sandbox as it was found.
      await mergeWriteAgentAccounts((current) => ({
        ...current,
        accounts: current.accounts.filter((account) => account.id !== 'work'),
      }), testHome());
    });
  });

  it('unsubscribes cleanly', () => {
    const onInvalidated = vi.fn();
    const unwatch = watchProviderRuntimeAuthFailures(store, providerAuth, onInvalidated, undefined, testHome());
    const run = store.createRun({
      title: 'unsubscribed',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });

    unwatch();
    store.eventLog.appendEvent(run.id, {
      type: 'error',
      message: 'Failed to authenticate. API Error: 401 OAuth token has been revoked.',
    });

    expect(onInvalidated).not.toHaveBeenCalled();
  });

  it('deduplicates observation when startup and app construction watch the same store', () => {
    const onInvalidated = vi.fn();
    const observer = new ProviderRuntimeAuthObserver(providerAuth, onInvalidated, undefined, testHome());
    const run = store.createRun({
      title: 'deduplicated',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });

    const report = vi.spyOn(providerAuth, 'reportRuntimeAuthFailure');
    onTestFinished(() => report.mockRestore());
    observer.watch(store);
    observer.watch(store);
    store.eventLog.appendEvent(run.id, {
      type: 'error',
      message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
    });

    expect(report).toHaveBeenCalledExactlyOnceWith('claude');
    expect(onInvalidated).toHaveBeenCalledTimes(1);
  });

  it('attaches boot-store observation before recovery can emit an auth failure', async () => {
    const run = store.createRun({
      title: 'boot recovery',
      workflow: 'quick-task',
      task: 'work',
      runner: 'claude',
      steps: [],
    });
    // A CLI that agrees the credentials are gone, so the self-check leaves the latch standing and
    // this case stays about its own subject: observation is attached BEFORE recovery runs.
    providerAuth = loggedOutClaudeProviderAuth();
    const observer = new ProviderRuntimeAuthObserver(providerAuth, vi.fn(), undefined, testHome());

    await recoverWithProviderRuntimeAuthObservation(
      store,
      async () => {
        store.eventLog.appendEvent(run.id, {
          type: 'error',
          message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
        });
      },
      observer,
    );

    await expect(providerAuth.status().then(({ providers }) => providers[0]))
      .resolves.toMatchObject({ provider: 'claude', status: 'disconnected' });
  });
});

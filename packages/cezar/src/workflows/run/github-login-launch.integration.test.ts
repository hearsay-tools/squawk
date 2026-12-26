import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../features/github/built-in-forges.testkit.ts';
import { classifyProviderError } from '../../core/provider-error.ts';
import { parseUsageLimit } from '../../core/usage-limit.ts';
import { BOT, githubLoginFixture, HOST_USER } from '../../core/github-login.testkit.ts';

/** A launch part that puts the host login back and adds a Git config entry of its own. */
const part = { GH_TOKEN: 'host-token', GH_CONFIG_DIR: '/host', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'less' };
const resolveLaunchParts = vi.hoisted(() => vi.fn());
vi.mock('../../core/launch-registry.ts', async () => ({
  ...await vi.importActual<typeof import('../../core/launch-registry.ts')>('../../core/launch-registry.ts'), resolveLaunchParts,
}));
vi.mock('../../core/completion-obligation-registry.ts', async () => ({
  ...await vi.importActual<typeof import('../../core/completion-obligation-registry.ts')>('../../core/completion-obligation-registry.ts'),
  hasPendingCompletionObligations: () => false, completionObligationsSealed: () => true,
}));
const { launchParts } = await import('./launch-context.ts');
const { launchPreamble } = await import('./session-events.ts');
const { createActiveRun } = await import('../active-run.ts');

let f: ReturnType<typeof githubLoginFixture>;
beforeEach(() => {
  f = githubLoginFixture();
  resolveLaunchParts.mockReset().mockImplementation(async () => ({ env: { ...part }, prompts: [], restrictCrossSessionMessaging: false, revokeAll() {}, revokeSession() {} }));
});
afterEach(() => f.dispose());

const launch = (run: { id: string; delegation?: unknown } = { id: 'root' }) => launchParts(
  { repoRoot: f.repo, dataDir: f.dataDir, home: f.home, store: { getRun: () => run, queries: { listWorkersOf: () => [] } } as never }, {}, run.id, { BASE: 'yes' }, 'codex');

describe('a launch with an Agents login', () => {
  it.each([
    ['a root task', { id: 'root' }],
    ['an isolated worker', { id: 'isolated', delegation: { role: 'worker', permissions: [], parentRunId: 'root', workspace: { kind: 'owned-isolated', path: '/tmp/isolated', baselineSha: 'a'.repeat(40) } } }],
    ['a shared worker', { id: 'shared', delegation: { role: 'worker', permissions: [], parentRunId: 'root', workspace: { kind: 'shared', path: '/repo' } } }],
  ])('puts the login over every launch part of %s', async (_label, run) => {
    f.select();
    f.answers('proxied', BOT);
    const launched = await launch(run);
    expect(launched.agentsLogin).toEqual(BOT);
    expect(f.child({ BASE: 'yes', ...launched.env })).toMatchObject({ GH_TOKEN: '', GH_CONFIG_DIR: f.configDir, GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_KEY_1: 'credential.helper' });
    expect(launched.agentsLoginEnv).toMatchObject({ login: BOT.login, author: { name: BOT.login, email: `${BOT.id}+${BOT.login}@users.noreply.github.com` } });
    // The names of the login only: not the Git entry of the launch part, and not the author variables that it removes.
    expect(launched.agentsLoginEnv!.variables).toEqual(expect.arrayContaining(['GH_CONFIG_DIR', 'GH_TOKEN', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_1']));
    // Codex keeps each name of this list under a policy of its own.
    expect(launched.env.HSQ_AGENTS_LOGIN).toBe('1');
    expect(launched.agentsLoginEnv!.variables).toContain('HSQ_AGENTS_LOGIN');
    expect(launched.agentsLoginEnv!.variables.filter(name => /^-|AUTHOR|COMMITTER|KEY_0$/.test(name))).toEqual([]);
  });

  it('stops before the launch parts when the login fails', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    await expect(launch()).rejects.toThrow(/The session did not start/);
    expect(resolveLaunchParts).not.toHaveBeenCalled();
  });

  const preamble = async (during: (state: ReturnType<typeof createActiveRun>) => void = () => undefined) => {
    const state = createActiveRun({ cwd: f.repo, pendingHumanAsk: false, autonomous: false });
    const deps = { launchSettings: {}, facade: { active: new Map([['root', state]]) }, workerExecutions: { isStopped: () => false } } as never;
    const context = { repoRoot: f.repo, dataDir: f.dataDir, home: f.home, store: { getRun: () => ({ id: 'root' }), queries: { listWorkersOf: () => [] } } } as never;
    const launching = launchPreamble(context, deps, 'root', state, {}, 'codex');
    during(state);
    return { state, launched: await launching };
  };

  it.each([
    ['is corrupt', () => '{', /setting cannot be read: .*corrupt/],
    ['has no login with the selected name', (store: string) => JSON.stringify({ ...JSON.parse(store), logins: [] }), /cannot be used: .*'bot' is missing/],
  ])('fails the step, not as a crash, when the login store %s', async (_label, change, reason) => {
    f.select();
    writeFileSync(f.home.githubLogins, change(readFileSync(f.home.githubLogins, 'utf8')));
    const { state, launched } = await preamble();
    expect(launched).toMatchObject({ stale: false, refusal: expect.stringMatching(reason) });
    expect(state.liveSession.agentsLogin).toBeUndefined();
    expect(classifyProviderError(`step "task" failed: ${launched.refusal}`)).toBeNull();
    // The host login repairs the setting, as the settings page saves it.
    writeFileSync(f.home.githubLogins, JSON.stringify({ version: 1, logins: [], projects: { [f.repo]: { agents: {} } } }));
    expect((await launch()).env).toEqual(part);
  });

  it('fails the step with the reason, not as a crash', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    const { state, launched } = await preamble();
    expect(launched).toMatchObject({ stale: false, refusal: expect.stringMatching(/^The session did not start.*answered as host-user\. Without a proxy: .*HTTP 401/) });
    expect(state.liveSession.revokeLaunch).toBeUndefined();
    expect(state.liveSession.agentsLogin).toBeUndefined();
    // GitHub's answer in the message is not a model provider error, so nothing retries the launch.
    expect(classifyProviderError(`step "task" failed: ${launched.refusal}`)).toBeNull();
    expect(parseUsageLimit(`${launched.refusal}: usage limit reached, resets at 2099-01-01T00:00:00Z`)).toBeNull();
  });

  it('is stale, not failed, when the task is stopped during a check that fails', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    const { launched } = await preamble(state => state.liveSession.cancel());
    expect(launched.stale).toBe(true);
  });

  it('changes nothing without a login', async () => {
    const launched = await launch();
    expect(launched.env).toEqual(part);
    expect(launched).not.toHaveProperty('agentsLogin');
    expect(launched).not.toHaveProperty('agentsLoginEnv');
    expect(f.calls()).toEqual([]);
  });
});

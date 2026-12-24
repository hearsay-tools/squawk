import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../features/github/built-in-forges.testkit.ts';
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
  });

  it('stops before the launch parts when the login fails', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    await expect(launch()).rejects.toThrow(/The session did not start/);
    expect(resolveLaunchParts).not.toHaveBeenCalled();
  });

  it('changes nothing without a login', async () => {
    const launched = await launch();
    expect(launched.env).toEqual(part);
    expect(launched).not.toHaveProperty('agentsLogin');
    expect(f.calls()).toEqual([]);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  remote: 'https://github.com/acme/demo.git',
  login: { id: 'agent', kind: 'folder' as const, configDir: '/tmp/gh-agent', account: { login: 'alice', id: 7 } },
  calls: [] as string[],
  actions: [] as Array<'success' | 'network' | 'rate-limit' | 'server-error' | 'mismatch'>,
}));

vi.mock('../git-command.ts', () => ({ gitSync: (args: string[], options?: { cwd?: string }) => args[0] === 'rev-parse' ? join(options?.cwd ?? '/repo', '.git') : state.remote }));
vi.mock('./github-logins.ts', () => ({
  githubAgentsLogin: () => state.login,
  githubLoginPath: (login: typeof state.login) => login.configDir,
  githubLoginToken: () => ({ user: 'alice', id: 7, fingerprint: 'fingerprint' }),
}));
vi.mock('./forge-registry.ts', () => ({
  forgeForRemote: () => ({ forge: { login: {
    environment: (_config: string, _root: string, route: 'host' | 'direct') => ({ env: { ROUTE: route } }),
    whoAmI: async (environment: { env: Record<string, string> }) => {
      state.calls.push(environment.env.ROUTE!);
      const action = state.actions.shift() ?? 'success';
      if (action === 'network') throw new Error('network unavailable');
      if (action === 'rate-limit') throw new Error('rate limit exceeded');
      if (action === 'server-error') throw new Error('GitHub returned 500');
      if (action === 'mismatch') return { login: 'mallory', id: 8 };
      return { login: 'alice', id: 7 };
    },
  } } }),
}));

const { resolveGithubAgentsEnv, clearGithubLoginVerificationCache } = await import('./github-login-runtime.ts');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('resolveGithubAgentsEnv', () => {
  it('verifies once and reuses the same-token cache with author environment', async () => {
    clearGithubLoginVerificationCache();
    state.calls.length = 0;
    state.actions = ['success'];
    const home = {} as Parameters<typeof resolveGithubAgentsEnv>[1];
    const repoRoot = mkdtempSync(join(tmpdir(), 'hsq-github-login-runtime-'));
    roots.push(repoRoot);
    const first = await resolveGithubAgentsEnv(repoRoot, home, { PATH: '/bin' });
    const second = await resolveGithubAgentsEnv(repoRoot, home, { PATH: '/bin' });
    expect(state.calls).toEqual(['host']);
    expect(first.identity).toEqual({ login: 'alice', id: 7 });
    expect(first.env).toMatchObject({ PATH: '/bin', ROUTE: 'host', GIT_CONFIG_KEY_0: `includeIf.gitdir:${repoRoot}/.git/.path` });
    expect(second.login?.account.login).toBe('alice');
    expect(first.loginEnvironment?.GIT_CONFIG_VALUE_0).toBe(join(repoRoot, '.ai', 'squawk', 'github-login', '7-alice.gitconfig'));
  });

  it.each([
    ['network', 'direct'],
    ['rate-limit', 'direct'],
    ['server-error', 'direct'],
  ] as const)('retries a transient fake-gh action on the direct route (%s)', async (action, route) => {
    clearGithubLoginVerificationCache();
    state.calls.length = 0;
    state.actions = [action, 'success'];
    const repoRoot = mkdtempSync(join(tmpdir(), 'hsq-github-login-runtime-'));
    roots.push(repoRoot);
    const result = await resolveGithubAgentsEnv(repoRoot, {} as Parameters<typeof resolveGithubAgentsEnv>[1], {});
    expect(state.calls).toEqual(['host', route]);
    expect(result.identity).toEqual({ login: 'alice', id: 7 });
    expect(result.loginEnvironment).toMatchObject({ ROUTE: 'direct' });
  });

  it('fails closed when the verified identity does not match', async () => {
    clearGithubLoginVerificationCache();
    state.calls.length = 0;
    state.actions = ['mismatch', 'mismatch'];
    const repoRoot = mkdtempSync(join(tmpdir(), 'hsq-github-login-runtime-'));
    roots.push(repoRoot);
    await expect(resolveGithubAgentsEnv(repoRoot, {} as Parameters<typeof resolveGithubAgentsEnv>[1], {})).rejects.toThrow(/configured for alice/);
    expect(state.calls).toEqual(['host', 'direct']);
  });

  it('does not call fake-gh or change the host environment in dry run', async () => {
    clearGithubLoginVerificationCache();
    state.calls.length = 0;
    vi.stubEnv('HSQ_DRY_RUN', '1');
    const base = { GH_TOKEN: 'host-token', PATH: '/bin', HSQ_DRY_RUN: '1' };
    const result = await resolveGithubAgentsEnv('/repo', {} as Parameters<typeof resolveGithubAgentsEnv>[1], base);
    expect(result).toEqual({ env: base });
    expect(state.calls).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('does not call fake-gh or change the host environment when no login is selected', async () => {
    clearGithubLoginVerificationCache();
    state.calls.length = 0;
    state.login = undefined as never;
    const base = { GH_TOKEN: 'host-token', PATH: '/bin' };
    const result = await resolveGithubAgentsEnv('/repo', {} as Parameters<typeof resolveGithubAgentsEnv>[1], base);
    expect(result).toEqual({ env: base });
    expect(state.calls).toEqual([]);
    state.login = { id: 'agent', kind: 'folder', configDir: '/tmp/gh-agent', account: { login: 'alice', id: 7 } };
  });
});

import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  remote: 'https://github.com/acme/demo.git',
  login: { id: 'agent', kind: 'folder' as const, configDir: '/tmp/gh-agent', account: { login: 'alice', id: 7 } },
  calls: [] as string[],
}));

vi.mock('../git-command.ts', () => ({ gitSync: (args: string[]) => args.includes('--push') ? state.remote : state.remote }));
vi.mock('./github-logins.ts', () => ({
  githubAgentsLogin: () => state.login,
  githubLoginPath: (login: typeof state.login) => login.configDir,
  githubLoginToken: () => ({ user: 'alice', id: 7, fingerprint: 'fingerprint' }),
}));
vi.mock('./forge-registry.ts', () => ({
  forgeForRemote: () => ({ forge: { login: {
    environment: (_config: string, _root: string, route: 'host' | 'direct') => ({ env: { ROUTE: route } }),
    whoAmI: async (environment: { env: Record<string, string> }) => { state.calls.push(environment.env.ROUTE!); return { login: 'alice', id: 7 }; },
  } } }),
}));

const { resolveGithubAgentsEnv, clearGithubLoginVerificationCache } = await import('./github-login-runtime.ts');

describe('resolveGithubAgentsEnv', () => {
  it('verifies once and reuses the same-token cache with author environment', async () => {
    clearGithubLoginVerificationCache();
    state.calls.length = 0;
    const home = {} as Parameters<typeof resolveGithubAgentsEnv>[1];
    const first = await resolveGithubAgentsEnv('/repo', home, { PATH: '/bin' });
    const second = await resolveGithubAgentsEnv('/repo', home, { PATH: '/bin' });
    expect(state.calls).toEqual(['host']);
    expect(first.identity).toEqual({ login: 'alice', id: 7 });
    expect(second.login?.account.login).toBe('alice');
  });

  it('fails closed when the verified identity does not match', async () => {
    clearGithubLoginVerificationCache();
    const forge = await import('./forge-registry.ts');
    vi.spyOn(forge, 'forgeForRemote').mockReturnValue({ forge: { login: {
      environment: () => ({ env: {} }),
      whoAmI: async () => ({ login: 'mallory', id: 8 }),
    } } } as never);
    await expect(resolveGithubAgentsEnv('/repo', {} as Parameters<typeof resolveGithubAgentsEnv>[1], {})).rejects.toThrow(/configured for alice/);
  });
});

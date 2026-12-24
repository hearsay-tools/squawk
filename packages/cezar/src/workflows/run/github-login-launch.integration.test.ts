import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  checked: vi.fn(),
  launches: [] as Array<{ runId: string; runner: string | undefined; role: string | undefined; workspaceKind: string | undefined; env: Record<string, string> }>,
}));

vi.mock('../../core/github-login-runtime.ts', () => ({
  resolveGithubAgentsEnv: state.checked,
}));
vi.mock('../../core/completion-obligation-registry.ts', async () => {
  const actual = await vi.importActual<typeof import('../../core/completion-obligation-registry.ts')>('../../core/completion-obligation-registry.ts');
  return { ...actual, hasPendingCompletionObligations: () => false, completionObligationsSealed: () => true };
});
vi.mock('../../core/launch-registry.ts', async () => {
  const actual = await vi.importActual<typeof import('../../core/launch-registry.ts')>('../../core/launch-registry.ts');
  return {
    ...actual,
    resolveLaunchParts: vi.fn(async (context: { runId: string; runner?: string; run?: { delegationRole?: string; workspace?: { kind?: string }; }; env: Record<string, string> }) => {
      state.launches.push({
        runId: context.runId,
        runner: context.runner,
        role: context.run?.delegationRole,
        workspaceKind: context.run?.workspace?.kind,
        env: context.env,
      });
      return { env: { 'LOGIN_ENV': 'applied' }, prompts: [], restrictCrossSessionMessaging: false, revokeAll: () => undefined, revokeSession: () => undefined };
    }),
  };
});

const { launchParts } = await import('./launch-context.ts');

describe('Agents login launch integration', () => {
  it.each([
    ['fresh root launch', { id: 'root', delegation: undefined }, 'root', undefined],
    ['Continue in an isolated worker', { id: 'isolated', delegation: { role: 'worker', permissions: [], parentRunId: 'root', workspace: { kind: 'owned-isolated', path: '/tmp/isolated', baselineSha: 'a'.repeat(40) } } }, 'worker', 'owned-isolated'],
    ['Continue in a shared worker', { id: 'shared', delegation: { role: 'worker', permissions: [], parentRunId: 'root', workspace: { kind: 'shared', path: '/repo' } } }, 'worker', 'shared'],
  ] as const)('passes the verified login through %s', async (_label, run, role, workspaceKind) => {
    state.checked.mockResolvedValue({
      env: { ...({ BASE: 'yes' } as Record<string, string>), LOGIN: 'agents' },
      identity: { login: 'alice', id: 7 },
      login: { id: 'agent', kind: 'folder', configDir: '/tmp/gh-agent', account: { login: 'alice', id: 7 } },
      loginEnvironment: { GH_CONFIG_DIR: '/tmp/gh-agent', GH_HOST: undefined },
    });
    state.launches.length = 0;
    const result = await launchParts(
      {
        repoRoot: '/repo', dataDir: '/data', home: {} as never,
        store: { getRun: () => run, queries: { listWorkersOf: () => [] } } as never,
      },
      {},
      run.id,
      { BASE: 'yes' },
      'codex',
    );
    expect(state.checked).toHaveBeenCalledWith('/repo', expect.anything(), { BASE: 'yes' });
    expect(result.env).toEqual({ LOGIN_ENV: 'applied' });
    expect(result.agentsLogin).toEqual({ identity: { login: 'alice', id: 7 }, env: { GH_CONFIG_DIR: '/tmp/gh-agent', GH_HOST: undefined } });
    expect(state.launches).toEqual([{ runId: run.id, runner: 'codex', role: role === 'root' ? undefined : role, workspaceKind, env: { BASE: 'yes', LOGIN: 'agents' } }]);
  });

  it('keeps the host environment unchanged when no Agents login is selected', async () => {
    state.checked.mockResolvedValue({ env: { PATH: '/bin' } });
    const result = await launchParts(
      { repoRoot: '/repo', dataDir: '/data', home: {} as never, store: { getRun: () => ({ id: 'root' }), queries: { listWorkersOf: () => [] } } as never },
      {}, 'root', { PATH: '/bin' }, 'codex',
    );
    expect(result.agentsLogin).toBeUndefined();
  });
});

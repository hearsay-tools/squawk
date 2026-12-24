import { describe, expect, it, vi } from 'vitest';
import { createActiveRun } from '../active-run.ts';

const state = vi.hoisted(() => ({ options: undefined as Record<string, unknown> | undefined, calls: 0 }));
vi.mock('../../autosave-commit.ts', () => ({
  autosaveCommit: vi.fn(async (_cwd: string, _reason: string, options: Record<string, unknown>) => {
    state.options = options;
    state.calls++;
    (options.onOutcome as ((outcome: unknown) => void) | undefined)?.({ result: 'committed', sha: 'abc123', branch: 'cez/test' });
    return 'committed';
  }),
}));

const { WorktreeAutosave } = await import('./worktree-autosave.ts');

describe('Agents login autosave integration', () => {
  it('uses the verified author environment for an owned worker and skips shared workers', async () => {
    const context = {
      repoRoot: '/repo', dataDir: '/data',
      store: { getRun: () => ({ branch: 'cez/test' }), eventLog: { appendEvent: vi.fn() } },
      work: { track: (_name: string, task: Promise<void>) => task },
    } as never;
    const autosave = new WorktreeAutosave(context, {
      holdForMaintenance: () => () => undefined,
      reapTerminalScratch: () => undefined,
      releaseSlot: () => undefined,
      trackTurn: () => undefined,
    });
    const owned = createActiveRun({ cwd: '/repo/worktree', pendingHumanAsk: false, autonomous: false });
    owned.liveSession.captureAgentsLogin({ identity: { login: 'alice', id: 7 }, env: { GH_CONFIG_DIR: '/tmp/gh-agent', GH_TOKEN: '', GITHUB_TOKEN: '' } });
    state.options = undefined;
    state.calls = 0;
    await autosave.saveWorktree('owned', owned, 'run finalize');
    expect(state.calls).toBe(1);
    expect((state.options as { env?: unknown } | undefined)?.env).toEqual({ GH_CONFIG_DIR: '/tmp/gh-agent', GH_TOKEN: '', GITHUB_TOKEN: '' });

    const shared = createActiveRun({ cwd: '/repo', pendingHumanAsk: false, autonomous: false });
    shared.liveSession.markSharedDirectory();
    await autosave.saveWorktree('shared', shared, 'run finalize');
    expect(state.calls).toBe(1);
  });
});

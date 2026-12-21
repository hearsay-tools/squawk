import { readdir } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';

const probes = vi.hoisted(() => [] as Array<{ runner: string; cwd: string; accountHome?: string }>);

vi.mock('./runner-registry.ts', () => ({
  knownRunnerIds: () => ['claude', 'codex'],
  runnerDefinition: (runner: string) => ({
    loadModelCatalog: async () => async (options: { cwd: string; accountHome?: string }) => {
      probes.push({ runner, ...options });
      return [{ id: `${runner}-model`, label: runner, description: '' }];
    },
  }),
}));

const { hostModelCatalogAdapters } = await import('./host-model-catalog.ts');
const { RunnerModelCatalog } = await import('./runner-model-catalog.ts');

describe('hostModelCatalogAdapters', () => {
  it('probes in the project root the caller names', async () => {
    probes.length = 0;
    const catalog = new RunnerModelCatalog({ adapters: hostModelCatalogAdapters({ neutralCwd: async () => '/neutral' }) });
    await catalog.get('claude', { cwd: '/projects/a' });
    await catalog.get('claude', { cwd: '/projects/b', accountHome: '/accounts/work' });
    expect(probes).toEqual([
      { runner: 'claude', cwd: '/projects/a' },
      { runner: 'claude', cwd: '/projects/b', accountHome: '/accounts/work' },
    ]);
  });

  it('probes without a project in a neutral directory, not the server start directory', async () => {
    probes.length = 0;
    const catalog = new RunnerModelCatalog({ adapters: hostModelCatalogAdapters({ neutralCwd: async () => '/neutral' }) });
    await catalog.get('codex');
    expect(probes).toEqual([{ runner: 'codex', cwd: '/neutral' }]);
    expect(probes[0]!.cwd).not.toBe(process.cwd());
  });

  it('defaults the neutral directory to one empty temp directory per process', async () => {
    probes.length = 0;
    const catalog = new RunnerModelCatalog({ adapters: hostModelCatalogAdapters() });
    await catalog.get('claude');
    await catalog.get('codex');
    const [first, second] = probes.map(probe => probe.cwd);
    expect(first).toBe(second);
    expect(first).not.toBe(process.cwd());
    expect(first).toMatch(/hsq-model-probe-/);
    expect(await readdir(first!)).toEqual([]);
  });
});

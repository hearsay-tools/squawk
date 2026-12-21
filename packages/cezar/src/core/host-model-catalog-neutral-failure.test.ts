import { describe, expect, it, vi } from 'vitest';

const probes = vi.hoisted(() => [] as string[]);
const mkdtemp = vi.hoisted(() => vi.fn());

vi.mock('node:fs/promises', async (importOriginal) => ({ ...await importOriginal<typeof import('node:fs/promises')>(), mkdtemp }));
vi.mock('./runner-registry.ts', () => ({
  knownRunnerIds: () => ['claude'],
  runnerDefinition: () => ({
    display: { modelListName: 'Claude' },
    loadModelCatalog: async () => async (options: { cwd: string }) => {
      probes.push(options.cwd);
      return [{ id: 'model', label: 'Model', description: '' }];
    },
  }),
}));

const { hostModelCatalogAdapters } = await import('./host-model-catalog.ts');
const { RunnerModelCatalog } = await import('./runner-model-catalog.ts');

describe('the neutral probe directory', () => {
  it('reports the catalog unavailable when the directory cannot be made, and retries later', async () => {
    mkdtemp.mockRejectedValueOnce(new Error('EACCES')).mockResolvedValueOnce('/tmp/hsq-model-probe-ok');
    const catalog = new RunnerModelCatalog({ adapters: hostModelCatalogAdapters() });
    expect(await catalog.get('claude')).toMatchObject({ source: 'unavailable', models: [] });
    expect(probes).toEqual([]);
    catalog.invalidate('claude');
    expect(await catalog.get('claude')).toMatchObject({ source: 'live' });
    expect(probes).toEqual(['/tmp/hsq-model-probe-ok']);
  });
});

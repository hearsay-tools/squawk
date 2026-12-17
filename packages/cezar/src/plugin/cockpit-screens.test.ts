import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

async function fresh() {
  vi.resetModules();
  const { runPluginSetup } = await import('./api.ts');
  const screens = await import('../core/cockpit-screen-registry.ts');
  const items = await import('../core/cockpit-items.ts');
  return { runPluginSetup, ...screens, ...items };
}

const entryPath = join(import.meta.dirname, '../../scripts/check-pack.mjs');
const screen = { id: 'notes', title: 'Notes', route: '/notes', entryPath };
const nav = { id: 'notes', scope: 'project', label: 'Notes', icon: 'Book', order: 2, target: { kind: 'page', path: '/notes' } } as const;

it('checks files, names and static route boundaries before publishing any item', async () => {
  const { runPluginSetup, sealCockpitItems, cockpitNavigation } = await fresh();
  for (const patch of [
    { id: 'Bad' }, { title: '' }, { title: ' x' }, { title: 'x\ny' }, { title: 'x'.repeat(81) },
    { entryPath: 'local.js' }, { entryPath: import.meta.filename }, { entryPath: `${entryPath}.js` },
    { entryPath: import.meta.dirname }, { stylePath: entryPath }, { stylePath: `${entryPath}.css` },
    ...['/', '/tasks/foo', '/api', '/activity', '/git', '/github', '/needs-you', '/needs-you/sub', '/new',
      '/settings', '/skills', '/tools', '/workflows', '/notes/', '/a//b', '/a?b'].map(route => ({ route })),
    { scope: 'workspace' as const, route: '/p/project' },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitNavigation({ ...nav, target: { kind: 'page', path: '/activity' } });
      api.registerCockpitScreen({ ...screen, ...patch });
    })).rejects.toThrow();
  }
  sealCockpitItems();
  expect(cockpitNavigation({})).toEqual([]);
});

it('checks overlaps in either order, snapshots definitions and seals at boot', async () => {
  const { runPluginSetup, cockpitScreens, sealCockpitScreens } = await fresh();
  const child = { ...screen, id: 'child', route: '/notes/all' };
  for (const other of [child, { ...child, route: '/notes' }, { ...screen, route: '/other' }]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitScreen(screen);
      api.registerCockpitScreen(other);
    })).rejects.toThrow();
  }
  await runPluginSetup(api => api.registerCockpitScreen(child));
  child.route = '/changed';
  await expect(runPluginSetup(api => api.registerCockpitScreen(screen))).rejects.toThrow();
  await runPluginSetup(api => api.registerCockpitScreen({ ...screen, scope: 'workspace' }));
  sealCockpitScreens();
  expect(cockpitScreens()[0]).toEqual({ id: 'child', title: 'Notes', route: '/notes/all', scope: 'project', entryUrl: '/api/v1/cockpit/screens/child/entry.mjs' });
  await expect(runPluginSetup(api => api.registerCockpitScreen({ ...screen, id: 'late', route: '/late' }))).rejects.toThrow(/sealed/);
});

it('requires local screen ownership at setup for navigation and at render for task links', async () => {
  const { runPluginSetup, cockpitTaskLines, sealCockpitItems, cockpitNavigation } = await fresh();
  for (const path of ['/unknown', '/notes/all', '/reports']) {
    await expect(runPluginSetup(api => {
      api.registerCockpitScreen(screen);
      api.registerCockpitNavigation({ ...nav, target: { kind: 'page', path } });
    })).rejects.toThrow(/screen/);
  }
  await expect(runPluginSetup(api => {
    api.registerCockpitScreen(screen);
    api.registerCockpitNavigation({ ...nav, scope: 'workspace' });
  })).rejects.toThrow(/screen/);
  const render = ({ id }: { id: string }) => ({ text: 'Open', link: { label: 'Notes', target: { kind: 'page' as const, path: id } } });
  await runPluginSetup(api => {
    api.registerCockpitNavigation(nav);
    api.registerCockpitTaskLine({ id: 'own', render });
    api.registerCockpitScreen(screen);
  });
  await expect(runPluginSetup(api => api.registerCockpitNavigation({ ...nav, id: 'other' }))).rejects.toThrow(/screen/);
  await runPluginSetup(api => api.registerCockpitTaskLine({ id: 'foreign', render }));
  sealCockpitItems();
  expect(cockpitNavigation({})).toEqual([nav]);
  const lines = (id: string) => cockpitTaskLines({ id, status: RUN_STATUS.done, archived: false }, {}).map(line => line.id);
  expect(lines('/notes/A_1/log')).toEqual(['own']);
  expect(lines('/notes')).toEqual(['own']);
  expect(lines('/notes-other')).toEqual([]);
  expect(lines('/automations/A_1/log')).toEqual([]);
});

it('rejects .ts and .tsx entries in a built package even for bundled features', async () => {
  const { prepareCockpitScreens } = await fresh();
  const tsxEntry = join(import.meta.dirname, '../features/reports/screen-src/index.tsx');
  const tsEntry = import.meta.filename;
  for (const entryPath of [tsxEntry, tsEntry]) {
    expect(() => prepareCockpitScreens([{ ...screen, entryPath }], 'reports', { sourceCheckout: false }))
      .toThrow(/requires a \.js or \.mjs entry/);
    expect(() => prepareCockpitScreens([{ ...screen, entryPath }], undefined, { sourceCheckout: true }))
      .toThrow(/requires a \.js or \.mjs entry/);
    expect(() => prepareCockpitScreens([{ ...screen, entryPath }], undefined, { sourceCheckout: false }))
      .toThrow(/requires a \.js or \.mjs entry/);
  }
  const staged = prepareCockpitScreens([{ ...screen, entryPath: tsxEntry }], 'reports', { sourceCheckout: true });
  expect(staged.entries).toHaveLength(1);
});

import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

async function fresh() {
  vi.resetModules();
  const { runPluginSetup } = await import('./api.ts');
  const places = await import('../core/cockpit-places/index.ts');
  return { runPluginSetup, ...places };
}

const entryPath = join(import.meta.dirname, '../../scripts/check-pack.mjs');
const screen = { id: 'notes', title: 'Notes', route: '/notes', entryPath };
const nav = { id: 'notes', scope: 'project', label: 'Notes', icon: 'Book', order: 2, target: { kind: 'page', path: '/notes' } } as const;

it('checks files, names and static route boundaries before publishing any item', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  for (const patch of [
    { id: 'Bad' }, { title: '' }, { title: ' x' }, { title: 'x\ny' }, { title: 'x'.repeat(81) },
    { entryPath: 'local.js' }, { entryPath: import.meta.filename }, { entryPath: `${entryPath}.js` },
    { entryPath: import.meta.dirname }, { stylePath: entryPath }, { stylePath: `${entryPath}.css` },
    ...['/', '/tasks/foo', '/api', '/working', '/working/sub', '/finished', '/finished/sub', '/git', '/github', '/needs-you', '/needs-you/sub', '/new',
      '/settings', '/skills', '/tools', '/workflows', '/notes/', '/a//b', '/a?b'].map(route => ({ route })),
    { scope: 'workspace' as const, route: '/p/project' },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerHttpRoute({ id: 'notes-api', method: 'GET', path: '/api/v1/notes', handle: () => new Response() });
      api.registerCockpitNavigation({ ...nav, target: { kind: 'route', path: '/api/v1/notes' } });
      api.registerCockpitScreen({ ...screen, ...patch });
    })).rejects.toThrow();
  }
  sealCockpitPlaces();
  expect(createCockpitPlaces({ env: {} }).health().navigation ?? []).toEqual([]);
});

it('checks overlaps in either order, snapshots definitions and seals at boot', async () => {
  const { runPluginSetup, createCockpitPlaces, sealCockpitPlaces } = await fresh();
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
  sealCockpitPlaces();
  expect(createCockpitPlaces().health().cockpitScreens?.[0]).toEqual({ id: 'child', title: 'Notes', route: '/notes/all', scope: 'project', entryUrl: '/api/v1/cockpit/screens/child/entry.mjs' });
  await expect(runPluginSetup(api => api.registerCockpitScreen({ ...screen, id: 'late', route: '/late' }))).rejects.toThrow(/sealed/);
});

it('requires local screen ownership at setup for navigation and at render for task links', async () => {
  const { runPluginSetup, createCockpitPlaces, sealCockpitPlaces } = await fresh();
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
  sealCockpitPlaces();
  const cockpit = createCockpitPlaces({ env: {} });
  expect(cockpit.health().navigation).toEqual([nav]);
  const fakeProject = { id: 'p1', root: '/repo', dataDir: '/repo/.ai/squawk' } as never;
  const lines = async (id: string) => (await cockpit.taskView(fakeProject, { id, status: RUN_STATUS.done, archived: false })).lines.map(line => line.id);
  expect(await lines('/notes/A_1/log')).toEqual(['own']);
  expect(await lines('/notes')).toEqual(['own']);
  expect(await lines('/notes-other')).toEqual([]);
  expect(await lines('/automations/A_1/log')).toEqual([]);
});

it('rejects .ts and .tsx entries in a built package even for bundled features', async () => {
  const { prepareCockpitPlaces, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const tsxEntry = join(import.meta.dirname, '../../../../plugins/reports/src/screen/index.tsx');
  const tsEntry = import.meta.filename;
  for (const entryPath of [tsxEntry, tsEntry]) {
    expect(() => prepareCockpitPlaces({ cockpitScreens: [{ ...screen, entryPath }] }, { bundledFeature: 'reports' }, { sourceCheckout: false }))
      .toThrow(/requires a \.js or \.mjs entry/);
    expect(() => prepareCockpitPlaces({ cockpitScreens: [{ ...screen, entryPath }] }, {}, { sourceCheckout: true }))
      .toThrow(/requires a \.js or \.mjs entry/);
    expect(() => prepareCockpitPlaces({ cockpitScreens: [{ ...screen, entryPath }] }, {}, { sourceCheckout: false }))
      .toThrow(/requires a \.js or \.mjs entry/);
  }
  const commit = prepareCockpitPlaces({ cockpitScreens: [{ ...screen, entryPath: tsxEntry }] }, { bundledFeature: 'reports' }, { sourceCheckout: true });
  commit();
  sealCockpitPlaces();
  expect(createCockpitPlaces().health().cockpitScreens).toHaveLength(1);
});

it('validates screen subRoutes, entityExists requirement, and workspaceEvents with atomic rollback', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const tooManySubRoutes = Array.from({ length: 17 }, (_, i) => ({ path: `sub-${i}` }));
  const tooManyEvents = Array.from({ length: 17 }, (_, i) => `ev-${i}`);

  for (const patch of [
    { subRoutes: [{ path: '' }] },
    { subRoutes: [{ path: '/leading' }] },
    { subRoutes: [{ path: 'trailing/' }] },
    { subRoutes: [{ path: '../escape' }] },
    { subRoutes: [{ path: 'a//b' }] },
    { subRoutes: [{ path: 'a?q=1' }] },
    { subRoutes: [{ path: 'a#hash' }] },
    { subRoutes: [{ path: 'bad\npath' }] },
    { subRoutes: [{ path: 'x'.repeat(161) }] },
    { subRoutes: [{ path: ':id/:id' }] },
    { subRoutes: [{ path: ':screenId' }] },
    { subRoutes: [{ path: ':path' }] },
    { subRoutes: [{ path: ':projectId' }] },
    { subRoutes: [{ path: ':__proto__' }] },
    { subRoutes: [{ path: ':constructor' }] },
    { subRoutes: [{ path: ':prototype' }] },
    { subRoutes: [{ path: 'dup' }, { path: 'dup' }] },
    { subRoutes: [{ path: 'new', title: 'x'.repeat(81) }] },
    { subRoutes: [{ path: 'new', title: 'bad\ntitle' }] },
    { subRoutes: tooManySubRoutes },
    // checkEntity: true requires entityExists handler and project scope
    { subRoutes: [{ path: ':noteId', checkEntity: true }] },
    { scope: 'workspace' as const, subRoutes: [{ path: ':noteId', checkEntity: true }], entityExists: () => true },
    // workspaceEvents bounds, syntax, duplicates, and reserved core event names
    { workspaceEvents: tooManyEvents },
    { workspaceEvents: ['Bad Event'] },
    { workspaceEvents: ['dup-event', 'dup-event'] },
    ...[
      'project-added', 'project-updated', 'project-removed', 'checkout-progress',
      'project-ready', 'cockpit-items-changed', 'cockpit-row-labels-changed',
      'health', 'provider-status', 'run-summary', 'run-deleted',
    ].map(name => ({ workspaceEvents: [name] })),
  ]) {
    await expect(runPluginSetup(api => {
      api.registerHttpRoute({ id: 'notes-api', method: 'GET', path: '/api/v1/notes', handle: () => new Response() });
      api.registerCockpitNavigation({ ...nav, target: { kind: 'route', path: '/api/v1/notes' } });
      api.registerCockpitScreen({ ...screen, ...patch });
    })).rejects.toThrow();
  }
  sealCockpitPlaces();
  const health = createCockpitPlaces({ env: {} }).health();
  expect(health.cockpitScreens).toEqual([]);
  expect(health.navigation ?? []).toEqual([]);
});

it('publishes subRoutes and workspaceEvents snapshots and evaluates checkCockpitScreenEntity through the redacted seam', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seenParams: Array<Readonly<Record<string, string>>> = [];
  const subRoutes = [
    { path: 'new', title: 'New note' },
    { path: ':noteId', title: 'Edit note', checkEntity: true },
    { path: ':noteId/revisions/:rev', checkEntity: true },
  ];
  const workspaceEvents = ['notes-change'];

  await runPluginSetup(api => {
    api.registerCockpitScreen({
      ...screen,
      subRoutes,
      workspaceEvents,
      async entityExists(_project, params, env) {
        seenParams.push(params);
        if (env.NOTES_OFF === '1') return null;
        if (params.noteId === 'boom') throw new Error('Authorization: Bearer top-secret-token');
        if (params.noteId === 'slow') return await new Promise<boolean>(() => {});
        if (params.noteId === 'invalid') return 'yes' as unknown as boolean;
        return params.noteId === 'exists';
      },
    });
  });

  // Mutating input arrays after registration does not affect stored snapshots.
  subRoutes.push({ path: 'mutated', title: 'Mutated' });
  workspaceEvents.push('mutated-event');
  sealCockpitPlaces();

  expect(createCockpitPlaces().health().cockpitScreens).toEqual([{
    id: 'notes',
    scope: 'project',
    title: 'Notes',
    route: '/notes',
    entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs',
    subRoutes: [
      { path: 'new', title: 'New note' },
      { path: ':noteId', title: 'Edit note', checkEntity: true },
      { path: ':noteId/revisions/:rev', checkEntity: true },
    ],
    workspaceEvents: ['notes-change'],
  }]);

  const fakeProject = { id: 'p1', root: '/repo', dataDir: '/repo/.ai/squawk' } as never;
  const check = (screenId: string, path: string, params: Record<string, string>, env: NodeJS.ProcessEnv = {}, timeoutMs?: number) =>
    createCockpitPlaces({ env, timeoutMs }).screenEntityExists(fakeProject, { screenId, path, ...params });
  expect(await check('notes', ':noteId', { noteId: 'exists', ignored: 'x' })).toBe(true);
  expect(seenParams[0]).toEqual({ noteId: 'exists' });
  expect(Object.isFrozen(seenParams[0])).toBe(true);
  expect(await check('notes', ':noteId', { noteId: 'missing' })).toBe(false);
  expect(await check('notes', ':noteId', { noteId: 'exists' }, { NOTES_OFF: '1' })).toBeNull();
  expect(await check('notes', ':noteId', { noteId: 'boom' })).toBeNull();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Bearer [redacted]'));
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('top-secret-token'));
  expect(await check('notes', ':noteId', { noteId: 'slow' }, {}, 25)).toBeNull();
  expect(await check('notes', ':noteId', { noteId: 'invalid' })).toBeNull();
  // Unknown screen, non-checkEntity sub-route, or missing declared param all answer null without throwing.
  expect(await check('unknown', ':noteId', { noteId: 'exists' })).toBeNull();
  expect(await check('notes', 'new', {})).toBeNull();
  expect(await check('notes', ':noteId/revisions/:rev', { noteId: 'exists' })).toBeNull();
  warn.mockRestore();
});

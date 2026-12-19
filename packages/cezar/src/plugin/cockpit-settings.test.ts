import { expect, it, vi } from 'vitest';
import type { SquawkPluginApi } from './api.ts';

const read = { id: 'read', method: 'GET', path: '/api/v1/p/:projectId/sample', handle: () => new Response() } as const;
const write = { ...read, id: 'write', method: 'PATCH', path: `${read.path}/save` } as const;
const field = { id: 'active', type: 'toggle', label: 'Active', hint: 'Use this option.' } as const;
const section = {
  id: 'sample', kind: 'fields' as const, scope: 'project' as const, order: 1, title: 'Sample', description: 'Sample settings.', icon: 'Bell',
  readRoute: read.path, writeRoute: write.path, fields: [field],
};
function routes(api: SquawkPluginApi) {
  api.registerHttpRoute(read);
  api.registerHttpRoute(write);
}
async function fresh() {
  vi.resetModules();
  const { runPluginSetup } = await import('./api.ts');
  const { createCockpitPlaces, sealCockpitPlaces } = await import('../core/cockpit-places/index.ts');
  return {
    runPluginSetup,
    sealCockpitPlaces,
    sections: (env: NodeJS.ProcessEnv) => createCockpitPlaces({ env }).health().cockpitSettingsSections ?? [],
    fields: (env: NodeJS.ProcessEnv) => createCockpitPlaces({ env }).health().cockpitSettingsFields ?? [],
  };
}

it('seals snapshots after setup and isolates hidden or failing sections', async () => {
  const { runPluginSetup, sealCockpitPlaces, sections } = await fresh();
  const mutable = structuredClone(section);
  const report = await runPluginSetup(api => {
    api.registerCockpitSettingsSection(mutable);
    api.registerCockpitSettingsSection({ ...section, id: 'broken', enabled: () => { throw new Error('broken'); } });
    api.registerCockpitSettingsSection({ ...section, id: 'beta', enabled: env => env.SHOW === '1' });
    api.registerCockpitSettingsSection({ ...section, id: 'first', order: 0 });
    routes(api);
  });
  expect(report.cockpitSettingsSections).toContain('sample');
  mutable.fields.length = 0;
  expect(sections({})).toEqual([]);
  sealCockpitPlaces();
  expect(sections({ SHOW: '1' }).map(s => s.id)).toEqual(['first', 'beta', 'sample']);
  expect(sections({})[1]).toEqual({ ...section, writeMethod: 'PATCH' });
  await expect(runPluginSetup(api => { routes(api); api.registerCockpitSettingsSection({ ...section, id: 'late' }); })).rejects.toThrow(/sealed/);
});

it('rolls back malformed fields, duplicate sections, reserved names, overflow and bad routes before any commit', async () => {
  const { runPluginSetup } = await fresh();
  for (const bad of [
    ...['general', 'skills', 'global', 'agents', 'worktrees'].map(id => ({ id })),
    { fields: [field, field] }, { fields: Array.from({ length: 25 }, (_, i) => ({ ...field, id: `f${i}` })) },
    { fields: [{ ...field, type: 'number', min: 2, max: 1 }] }, { fields: [{ ...field, unknown: true }] },
    { title: 'x'.repeat(61) }, { title: 'a\nb' }, { scope: 'global' }, { writeRoute: read.path },
    { readRoute: '/api/v1/p/:projectId/runs' }, { writeRoute: `${write.path}/../other` },
  ]) {
    await expect(runPluginSetup(api => {
      routes(api);
      api.registerCockpitSettingsSection({ ...section, ...bad } as typeof section);
    })).rejects.toThrow(/settings/i);
  }
  for (const count of [2, 17]) {
    await expect(runPluginSetup(api => {
      routes(api);
      for (let i = 0; i < count; i++) api.registerCockpitSettingsSection({ ...section, id: count === 2 ? 'same' : `s${i}` });
    })).rejects.toThrow(/settings/i);
  }
  await runPluginSetup(routes);
  await expect(runPluginSetup(api => api.registerCockpitSettingsSection(section))).rejects.toThrow(/settings/i);
});

it('requires explicit GET and PATCH or PUT on distinct owned paths', async () => {
  const { runPluginSetup } = await fresh();
  for (const method of ['GET', 'POST', 'ALL'] as const) {
    await expect(runPluginSetup(api => {
      api.registerHttpRoute(read);
      api.registerHttpRoute({ ...write, method });
      api.registerCockpitSettingsSection(section);
    })).rejects.toThrow(/settings/i);
  }
  await expect(runPluginSetup(api => {
    api.registerHttpRoute(read);
    api.registerHttpRoute({ ...write, path: read.path });
    api.registerCockpitSettingsSection(section);
  })).rejects.toThrow(/path/);
});

it.each([read, write])('rejects a $method handler shadowing just the shop project and rolls back both generic handlers', async handler => {
  const { runPluginSetup, sealCockpitPlaces, sections } = await fresh();
  await runPluginSetup(api => api.registerHttpRoute({ ...handler, id: 'foreign', path: handler.path.replace(':projectId', 'shop') }));
  await expect(runPluginSetup(api => {
    routes(api);
    api.registerCockpitSettingsSection(section);
  })).rejects.toThrow(/settings/i);
  await runPluginSetup(routes);
  sealCockpitPlaces();
  expect(sections({})).toEqual([]);
});

it('publishes the stronger grant on every section sharing a guarded write, even if its owner is hidden', async () => {
  const { runPluginSetup, sealCockpitPlaces, sections } = await fresh();
  await runPluginSetup(api => {
    routes(api);
    api.registerCockpitSettingsSection(section);
    api.registerCockpitSettingsSection({ ...section, id: 'guard', requiresSettingsAdmin: true, enabled: () => false });
  });
  sealCockpitPlaces();
  expect(sections({})).toEqual([{ ...section, writeMethod: 'PATCH', requiresSettingsAdmin: true }]);
});

const component = { id: 'editor', title: 'Editor', place: 'settings-field', entryPath: new URL('../../../../scripts/dev.mjs', import.meta.url).pathname } as const;
const embedded = { id: 'sample', section: 'project-general', order: 1, kind: 'component', componentId: 'editor' } as const;

it('checks component ownership and place before committing any settings, handlers or components', async () => {
  const { runPluginSetup, sealCockpitPlaces, sections, fields } = await fresh();
  await runPluginSetup(api => api.registerCockpitComponent({ ...component, id: 'foreign' }));
  for (const componentId of ['foreign', 'wrong', 'missing']) {
    await expect(runPluginSetup(api => {
      routes(api);
      api.registerCockpitComponent({ ...component, id: 'wrong', place: 'settings-section' });
      api.registerCockpitSettingsField({ ...embedded, componentId });
    })).rejects.toThrow(/settings/i);
  }
  await runPluginSetup(api => {
    routes(api);
    api.registerCockpitSettingsSection(section);
    api.registerCockpitSettingsField(embedded);
    api.registerCockpitComponent(component);
    api.registerCockpitSettingsField({ ...embedded, id: 'alpha' });
    api.registerCockpitSettingsField({ ...embedded, id: 'early', order: 0 });
    api.registerCockpitSettingsField({ ...embedded, id: 'hidden', enabled: () => false });
    api.registerCockpitSettingsField({ id: 'guard', section: 'project-general', order: 2, kind: 'fields', fields: [field],
      readRoute: read.path, writeRoute: write.path, requiresSettingsAdmin: true, enabled: () => false });
  });
  expect(fields({})).toEqual([]);
  sealCockpitPlaces();
  expect(fields({}).map(f => f.id)).toEqual(['early', 'alpha', 'sample']);
  expect(sections({})[0]?.requiresSettingsAdmin).toBe(true);
});

it('rejects unknown anchors, reserved and duplicate IDs, more than eight entries or twelve controls', async () => {
  const { runPluginSetup } = await fresh();
  for (const bad of [{ section: 'skills' }, { id: 'general' }, { id: 'skills' }, { fields: Array.from({ length: 13 }, (_, i) => ({ ...field, id: `f${i}` })) }]) {
    await expect(runPluginSetup(api => {
      routes(api);
      api.registerCockpitSettingsField({ id: 'test', section: 'project-general', order: 1, kind: 'fields', fields: [field],
        readRoute: read.path, writeRoute: write.path, ...bad } as Parameters<SquawkPluginApi['registerCockpitSettingsField']>[0]);
    })).rejects.toThrow(/settings/i);
  }
  for (const count of [2, 9]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitComponent(component);
      for (let i = 0; i < count; i++) api.registerCockpitSettingsField({ ...embedded, id: count === 2 ? 'same' : `f${i}` });
    })).rejects.toThrow(/settings/i);
  }
});

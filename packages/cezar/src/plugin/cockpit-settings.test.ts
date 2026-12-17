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
  return { runPluginSetup, ...await import('../core/cockpit-settings.ts') };
}

it('seals snapshots after setup and isolates hidden or failing sections', async () => {
  const { runPluginSetup, sealCockpitSettings, cockpitSettingsSections } = await fresh();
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
  expect(cockpitSettingsSections({})).toEqual([]);
  sealCockpitSettings();
  expect(cockpitSettingsSections({ SHOW: '1' }).map(s => s.id)).toEqual(['first', 'beta', 'sample']);
  expect(cockpitSettingsSections({})[1]).toEqual({ ...section, writeMethod: 'PATCH' });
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

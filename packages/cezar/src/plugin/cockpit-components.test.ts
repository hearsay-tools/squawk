import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cockpitComponentsSchema } from '@open-mercato/cezar-contract/cockpit-items';
import { runPluginSetup } from './api.ts';
import { cockpitComponent, componentHealth, prepareCockpitComponents, sealCockpitComponents } from '../core/cockpit-component-registry.ts';

const entryPath = join(import.meta.dirname, '../../scripts/check-pack.mjs');
const field = { id: 'notes', place: 'settings-field', title: 'Notes', entryPath } as const;
const dialog = { ...field, place: 'task-dialog', exportName: 'Open' } as const;

it('checks files, names, global IDs and ownership before committing any part of setup', async () => {
  expect(componentHealth()).toEqual({});
  expect(() => prepareCockpitComponents([{ ...field, entryPath: import.meta.filename }], 'notes', false)).toThrow(/entry/);
  for (const patch of [
    { id: 'Bad' }, { title: '' }, { title: ' x' }, { title: 'x\ny' }, { title: 'x'.repeat(81) },
    { entryPath: 'local.js' }, { entryPath: import.meta.filename }, { entryPath: `${entryPath}.js` },
    { entryPath: import.meta.dirname }, { stylePath: entryPath }, { stylePath: `${entryPath}.css` },
    { exportName: 'a.b' }, { exportName: '1abc' }, { exportName: '' }, { exportName: 'a\n' },
    { place: 'other' as never }, { owner: 'other' }, { entryUrl: '/override' },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerHttpRoute({ id: 'notes', method: 'GET', path: '/api/v1/notes', handle: () => new Response() });
      api.registerCockpitComponent({ ...field, ...patch });
    })).rejects.toThrow();
  }
  await expect(runPluginSetup(api => {
    api.registerCockpitComponent(field);
    api.registerCockpitComponent(dialog);
  })).rejects.toThrow(/duplicate/);
  const report = await runPluginSetup(api => {
    api.registerHttpRoute({ id: 'notes', method: 'GET', path: '/api/v1/notes', handle: () => new Response() });
    api.registerCockpitComponent(field);
  }, { pluginName: 'a' });
  expect(report.cockpitComponents).toEqual(['notes']);
  expect(cockpitComponent(field.id)).toBeUndefined();
  await expect(runPluginSetup(api => api.registerCockpitComponent(dialog), { pluginName: 'b' })).rejects.toThrow(/conflicting/);
  const staged = prepareCockpitComponents([{ ...dialog, id: 'open' }]);
  expect(staged.owns('notes', 'settings-field')).toBe(false);
  expect(staged.owns('open', 'settings-field')).toBe(false);
  expect(staged.owns('open', 'task-dialog')).toBe(true);
  staged.commit();
  sealCockpitComponents();
  expect(Object.isFrozen(cockpitComponent('notes'))).toBe(true);
  await expect(runPluginSetup(api => api.registerCockpitComponent({ ...field, id: 'late' }))).rejects.toThrow(/sealed/);
  const metadata = cockpitComponentsSchema.parse(componentHealth().cockpitComponents);
  expect(metadata[0]).toEqual({ id: 'notes', title: 'Notes', place: 'settings-field', entryUrl: '/api/v1/cockpit/components/notes/entry.mjs', exportName: 'default' });
  expect(metadata[1]?.exportName).toBe('Open');
  for (const bad of [metadata[0], { ...metadata[0], id: 'third' }, { ...metadata[1], styleUrl: '/bad' }]) {
    expect(cockpitComponentsSchema.safeParse([metadata[0], bad]).success).toBe(false);
  }
});

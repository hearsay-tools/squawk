import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cockpitComponentsSchema } from '@open-mercato/cezar-contract/cockpit-items';
import { runPluginSetup } from './api.ts';
import { createCockpitPlaces, prepareCockpitPlaces, sealCockpitPlaces } from '../core/cockpit-places/index.ts';

const entryPath = join(import.meta.dirname, '../../scripts/check-pack.mjs');
const field = { id: 'notes', place: 'settings-field', title: 'Notes', entryPath } as const;
const dialog = { ...field, place: 'task-dialog', exportName: 'Open' } as const;

it('checks files, names, global IDs and ownership before committing any part of setup', async () => {
  const cockpit = createCockpitPlaces();
  expect(cockpit.health()).toEqual({});
  expect(() => prepareCockpitPlaces(
    { cockpitComponents: [{ ...field, entryPath: import.meta.filename }] },
    { bundledFeature: 'notes' },
    { sourceCheckout: false },
  )).toThrow(/entry/);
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
  expect(cockpit.hostedAsset('component', field.id)).toBeUndefined();
  await expect(runPluginSetup(api => api.registerCockpitComponent(dialog), { pluginName: 'b' })).rejects.toThrow(/conflicting/);
  // Cross-plugin ownership and place mismatch are rejected atomically through the deepened interface.
  await expect(runPluginSetup(api => {
    api.registerCockpitSettingsField({
      id: 'foreign', kind: 'component', order: 1, section: 'project-general', componentId: 'notes',
    });
  })).rejects.toThrow(/matching component/);
  await expect(runPluginSetup(api => {
    api.registerCockpitComponent({ ...dialog, id: 'open' });
    api.registerCockpitSettingsField({
      id: 'wrong-place', kind: 'component', order: 1, section: 'project-general', componentId: 'open',
    });
  })).rejects.toThrow(/matching component/);
  await runPluginSetup(api => {
    api.registerCockpitComponent({ ...dialog, id: 'open' });
  });
  sealCockpitPlaces();
  expect(Object.isFrozen(cockpit.hostedAsset('component', 'notes'))).toBe(true);
  await expect(runPluginSetup(api => api.registerCockpitComponent({ ...field, id: 'late' }))).rejects.toThrow(/sealed/);
  const metadata = cockpitComponentsSchema.parse(cockpit.health().cockpitComponents);
  expect(metadata[0]).toEqual({ id: 'notes', title: 'Notes', place: 'settings-field', entryUrl: '/api/v1/cockpit/components/notes/entry.mjs', exportName: 'default' });
  expect(metadata[1]?.exportName).toBe('Open');
  for (const bad of [metadata[0], { ...metadata[0], id: 'third' }, { ...metadata[1], styleUrl: '/bad' }]) {
    expect(cockpitComponentsSchema.safeParse([metadata[0], bad]).success).toBe(false);
  }
});

import {
  cockpitSettingsSectionSchema, MAX_COCKPIT_SETTINGS_SECTIONS, type CockpitSettingsSection,
} from '@open-mercato/cezar-contract/cockpit-items';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { httpHandlerPathClaimed, type HttpRouteDefinition } from './http-route-registry.ts';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';

export type CockpitSettingsSectionDefinition = Omit<CockpitSettingsSection, 'writeMethod'> & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};
type Entry = { item: CockpitSettingsSection; enabled: CockpitSettingsSectionDefinition['enabled'] };
const sections = createKeyedRegistry<string, Entry>({ name: 'Cockpit settings', bootHint: 'sealCockpitSettings() at boot' });

/** Resolve after setup so handlers may be declared in either order. Never use a
 * bundle, ALL, or a handler already committed by another plugin. */
export function prepareCockpitSettings(definitions: CockpitSettingsSectionDefinition[], routes: HttpRouteDefinition[]) {
  const pending = new Map<string, Entry>();
  const methods = new Map(routes.filter(r => r.kind !== 'bundle').map(r => [r.path, r.method]));
  if (sections.peekKeys().length + definitions.length > MAX_COCKPIT_SETTINGS_SECTIONS) throw new Error('Too many cockpit settings sections');
  for (const { enabled, ...data } of definitions) {
    const parsed = cockpitSettingsSectionSchema.safeParse({ ...data, writeMethod: methods.get(data.writeRoute) });
    if (!parsed.success || 'writeMethod' in data || (enabled !== undefined && !isSyncFunction(enabled))) {
      throw new Error(`Invalid cockpit settings section '${data.id}': ${parsed.error?.message ?? 'unexpected method or enabled callback'}`);
    }
    const item = parsed.data;
    const entry = { item, enabled };
    sections.check(item.id, entry);
    if (pending.has(item.id)) throw new Error(`Duplicate cockpit settings section '${item.id}'`);
    if (methods.get(item.readRoute) !== 'GET' || httpHandlerPathClaimed(item.readRoute) || httpHandlerPathClaimed(item.writeRoute)) {
      throw new Error(`Cockpit settings '${item.id}' needs its own GET and PATCH or PUT handlers`);
    }
    pending.set(item.id, entry);
  }
  return () => { for (const [id, entry] of pending) sections.register(id, entry); };
}

export function sealCockpitSettings(): void { sections.seal(); }

/** Visibility never removes a write guard, including when several sections share a handler. */
export function settingsRoutePolicy(path: string) {
  if (!sections.isSealed()) return undefined;
  const owners = sections.values().filter(({ item }) => item.readRoute === path || item.writeRoute === path);
  if (!owners.length) return undefined;
  return {
    project: owners[0]!.item.scope === 'project',
    admin: owners.some(({ item }) => item.writeRoute === path && item.requiresSettingsAdmin),
  };
}

export function cockpitSettingsSections(env: NodeJS.ProcessEnv): CockpitSettingsSection[] {
  if (!sections.isSealed()) return [];
  return sections.values().filter(({ item, enabled }) => runPluginSeam('Cockpit settings', item.id, () => {
    const visible = enabled ? enabled(env) : true;
    return !isAsyncResult(visible) && visible === true;
  }, false)).map(({ item }) => structuredClone(item)).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

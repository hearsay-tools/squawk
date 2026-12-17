import {
  cockpitSettingsSectionSchema, MAX_COCKPIT_SETTINGS_SECTIONS, type CockpitSettingsSection,
} from '@open-mercato/cezar-contract/cockpit-items';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { claimedHttpHandlers, type HttpRouteDefinition } from './http-route-registry.ts';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';

export type CockpitSettingsSectionDefinition = Omit<CockpitSettingsSection, 'writeMethod'> & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};
type Entry = { item: CockpitSettingsSection; enabled: CockpitSettingsSectionDefinition['enabled'] };
const sections = createKeyedRegistry<string, Entry>({ name: 'Cockpit settings', bootHint: 'sealCockpitSettings() at boot' });

/** Health is host-wide: one shadowed project is enough to omit a section.
 * A plain parameter takes one segment; a wildcard, optional part or custom
 * expression could match the remaining suffix. Only disjoint literals prove safety. */
export function overlapsSettingsPath(pattern: string, path: string): boolean {
  const target = path.split('/');
  const segments = pattern.split('/');
  for (const [index, segment] of segments.entries()) {
    if (/[*?{]/.test(segment)) return true;
    if (segment.startsWith(':') || target[index] === ':projectId') continue;
    if (segment !== target[index]) return false;
  }
  return segments.length === target.length;
}

function checkOwnership(item: CockpitSettingsSection, handlers: ReturnType<typeof claimedHttpHandlers>) {
  for (const [path, method] of [[item.readRoute, 'GET'], [item.writeRoute, item.writeMethod]] as const) {
    const conflicts = (r: { path: string; method: string }) => r.path === path ||
      ((r.method === method || r.method === 'ALL') && overlapsSettingsPath(r.path, path));
    if (claimedHttpHandlers().some(conflicts) || handlers.some(r => r.path !== path && conflicts(r))) {
      throw new Error(`Cockpit settings '${item.id}' needs exclusive ownership of '${path}'`);
    }
  }
}

/** Resolve after setup so handlers may be declared in either order. Never use a
 * bundle, ALL, or a handler already committed by another plugin. */
export function prepareCockpitSettings(definitions: CockpitSettingsSectionDefinition[], routes: HttpRouteDefinition[]) {
  const pending = new Map<string, Entry>();
  const handlers = routes.filter(r => r.kind !== 'bundle');
  const methods = new Map(handlers.map(r => [r.path, r.method]));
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
    checkOwnership(item, handlers);
    if (methods.get(item.readRoute) !== 'GET') {
      throw new Error(`Cockpit settings '${item.id}' needs its own GET and PATCH or PUT handlers`);
    }
    pending.set(item.id, entry);
  }
  const guarded = new Set([...pending.values()].filter(e => e.item.requiresSettingsAdmin).map(e => e.item.writeRoute));
  for (const { item } of pending.values()) if (guarded.has(item.writeRoute)) item.requiresSettingsAdmin = true;
  return () => { for (const [id, entry] of pending) sections.register(id, entry); };
}

export function sealCockpitSettings(): void { sections.seal(); }
export function cockpitSettingsSealed(): boolean { return sections.isSealed(); }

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

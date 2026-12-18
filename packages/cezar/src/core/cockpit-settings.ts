import {
  cockpitSettingsEmbeddedFieldSchema, MAX_COCKPIT_SETTINGS_FIELDS, type CockpitSettingsEmbeddedField,
  cockpitSettingsSectionSchema, MAX_COCKPIT_SETTINGS_SECTIONS, type CockpitSettingsSection,
} from '@open-mercato/cezar-contract/cockpit-items';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { claimedHttpHandlers, type HttpRouteDefinition } from './http-route-registry.ts';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';

type Item = CockpitSettingsSection | CockpitSettingsEmbeddedField;
type Data = Extract<Item, { kind: 'fields' }>;
type Enabled = (env: NodeJS.ProcessEnv) => boolean;
type Definition<T> = T extends Item ? Omit<T, 'writeMethod'> & { enabled?: Enabled } : never;
export type CockpitSettingsSectionDefinition = Definition<CockpitSettingsSection>;
export type CockpitSettingsFieldDefinition = Definition<CockpitSettingsEmbeddedField>;
type Entry<T> = { item: T; enabled: Enabled | undefined };
const registry = <T>() => createKeyedRegistry<string, Entry<T>>({ name: 'Cockpit settings', bootHint: 'sealCockpitSettings() at boot' });
const sections = registry<CockpitSettingsSection>();
const fields = registry<CockpitSettingsEmbeddedField>();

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

function checkOwnership(item: Data, handlers: ReturnType<typeof claimedHttpHandlers>) {
  for (const [path, method] of [[item.readRoute, 'GET'], [item.writeRoute, item.writeMethod]] as const) {
    const conflicts = (r: { path: string; method: string }) => r.path === path ||
      ((r.method === method || r.method === 'ALL') && overlapsSettingsPath(r.path, path));
    if (claimedHttpHandlers().some(conflicts) || handlers.some(r => r.path !== path && conflicts(r))) {
      throw new Error(`Cockpit settings '${item.id}' needs exclusive ownership of '${path}'`);
    }
  }
}

type Owns = (id: string, place: 'settings-section' | 'settings-field') => boolean;
type Handlers = ReturnType<typeof claimedHttpHandlers>;

function stage<T extends Item>(
  definitions: Definition<Item>[], target: ReturnType<typeof registry<T>>, limit: number,
  parse: (value: unknown) => { data?: T; error?: Error }, handlers: Handlers, owns: Owns,
) {
  const pending = new Map<string, Entry<T>>();
  const methods = new Map(handlers.map(r => [r.path, r.method]));
  if (target.peekKeys().length + definitions.length > limit) throw new Error('Too many cockpit settings entries');
  for (const { enabled, ...data } of definitions) {
    const parsed = parse(data.kind === 'fields' ? { ...data, writeMethod: methods.get(data.writeRoute) } : data);
    if (!parsed.data || 'writeMethod' in data || (enabled !== undefined && !isSyncFunction(enabled))) {
      throw new Error(`Invalid cockpit settings '${data.id}': ${parsed.error?.message ?? 'unexpected method or enabled callback'}`);
    }
    const item = parsed.data;
    target.check(item.id, { item, enabled });
    if (pending.has(item.id)) throw new Error(`Duplicate cockpit settings '${item.id}'`);
    if (item.kind === 'component') {
      if (!owns(item.componentId, 'scope' in item ? 'settings-section' : 'settings-field')) {
        throw new Error(`Cockpit settings '${item.id}' needs its own matching component`);
      }
    } else {
      checkOwnership(item, handlers);
      if (methods.get(item.readRoute) !== 'GET') throw new Error(`Cockpit settings '${item.id}' needs its own GET handler`);
    }
    pending.set(item.id, { item, enabled });
  }
  return { entries: pending.values(), commit() { for (const [id, entry] of pending) target.register(id, entry); } };
}

/** Resolve after setup so handlers and components may be declared in either order. */
export function prepareCockpitSettings(
  definitions: CockpitSettingsSectionDefinition[], embedded: CockpitSettingsFieldDefinition[], routes: HttpRouteDefinition[], owns: Owns,
) {
  const handlers = routes.filter(r => r.kind !== 'bundle');
  const pages = stage(definitions, sections, MAX_COCKPIT_SETTINGS_SECTIONS, cockpitSettingsSectionSchema.safeParse, handlers, owns);
  const anchors = stage(embedded, fields, MAX_COCKPIT_SETTINGS_FIELDS, cockpitSettingsEmbeddedFieldSchema.safeParse, handlers, owns);
  const data = [...pages.entries, ...anchors.entries].map(e => e.item).filter(item => item.kind === 'fields');
  const guarded = new Set(data.filter(item => item.requiresSettingsAdmin).map(item => item.writeRoute));
  for (const item of data) if (guarded.has(item.writeRoute)) item.requiresSettingsAdmin = true;
  return () => { pages.commit(); anchors.commit(); };
}

export function sealCockpitSettings(): void { sections.seal(); fields.seal(); }
export function cockpitSettingsSealed(): boolean { return sections.isSealed(); }

/** Visibility never removes a write guard, including when several places share a handler. */
export function settingsRoutePolicy(path: string) {
  if (!sections.isSealed()) return undefined;
  const owners = [...sections.values(), ...fields.values()].map(e => e.item)
    .filter((item): item is Data => item.kind === 'fields' && (item.readRoute === path || item.writeRoute === path));
  const first = owners[0];
  if (!first) return undefined;
  return {
    project: !('scope' in first) || first.scope === 'project',
    admin: owners.some(item => item.writeRoute === path && item.requiresSettingsAdmin),
  };
}

function visible<T extends Item>(target: ReturnType<typeof registry<T>>, env: NodeJS.ProcessEnv): T[] {
  if (!target.isSealed()) return [];
  return target.values().filter(({ item, enabled }) => runPluginSeam('Cockpit settings', item.id, () => {
    const visible = enabled ? enabled(env) : true;
    return !isAsyncResult(visible) && visible === true;
  }, false)).map(({ item }) => structuredClone(item)).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

export const cockpitSettingsSections = (env: NodeJS.ProcessEnv) => visible(sections, env);
export const cockpitSettingsFields = (env: NodeJS.ProcessEnv) => visible(fields, env);

import {
  cockpitSettingsEmbeddedFieldSchema,
  cockpitSettingsSectionSchema,
  MAX_COCKPIT_SETTINGS_FIELDS,
  MAX_COCKPIT_SETTINGS_SECTIONS,
  type CockpitSettingsEmbeddedField,
  type CockpitSettingsSection,
} from '@open-mercato/cezar-contract/cockpit-items';
import { claimedHttpHandlers, type HttpRouteDefinition } from '../http-route-registry.ts';
import { createKeyedRegistry, detachedChecksActive } from '../registry.ts';
import { byOrderAndId, COCKPIT_PLACES_BOOT_HINT, isPlaceEnabled, isSyncFunction } from './primitives.ts';

type SettingsItem = CockpitSettingsSection | CockpitSettingsEmbeddedField;
type DataSettingsItem = Extract<SettingsItem, { kind: 'fields' }>;
type EnabledPredicate = (env: NodeJS.ProcessEnv) => boolean;
type SettingsDefinition<T> = T extends SettingsItem ? Omit<T, 'writeMethod'> & { enabled?: EnabledPredicate } : never;

export type CockpitSettingsSectionDefinition = SettingsDefinition<CockpitSettingsSection>;
export type CockpitSettingsFieldDefinition = SettingsDefinition<CockpitSettingsEmbeddedField>;

export interface CockpitSettingsRouteAccess {
  readonly project: boolean;
  readonly admin: boolean;
  readonly shadowed: boolean;
}

export interface MountedRouteRef {
  readonly method: string;
  readonly path: string;
  readonly handler: unknown;
}

type SettingsEntry<T> = { item: T; enabled: EnabledPredicate | undefined; pluginName?: string | undefined };
type ComponentOwnership = (id: string, place: 'settings-section' | 'settings-field') => boolean;
type ClaimedHandlers = ReturnType<typeof claimedHttpHandlers>;

const SETTINGS_SEAM = 'Cockpit settings';
const makeRegistry = <T>() => createKeyedRegistry<string, SettingsEntry<T>>({
  name: SETTINGS_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitSettingsSectionsRegistry = makeRegistry<CockpitSettingsSection>();
export const cockpitSettingsFieldsRegistry = makeRegistry<CockpitSettingsEmbeddedField>();

/**
 * Health is host-wide: one shadowed project is enough to omit a section.
 * A plain parameter takes one segment; a wildcard, optional part or custom
 * expression could match the remaining suffix. Only disjoint literals prove safety.
 */
function overlapsSettingsPath(pattern: string, path: string): boolean {
  const target = path.split('/');
  const segments = pattern.split('/');
  for (const [index, segment] of segments.entries()) {
    if (/[*?{]/.test(segment)) return true;
    if (segment.startsWith(':') || target[index] === ':projectId') continue;
    if (segment !== target[index]) return false;
  }
  return segments.length === target.length;
}

function checkRouteOwnership(item: DataSettingsItem, handlers: ClaimedHandlers): void {
  for (const [path, method] of [[item.readRoute, 'GET'], [item.writeRoute, item.writeMethod]] as const) {
    const conflicts = (r: { path: string; method: string }) => r.path === path ||
      ((r.method === method || r.method === 'ALL') && overlapsSettingsPath(r.path, path));
    if (claimedHttpHandlers().some(conflicts) || handlers.some(r => r.path !== path && conflicts(r))) {
      throw new Error(`Cockpit settings '${item.id}' needs exclusive ownership of '${path}'`);
    }
  }
}

function stageSettingsGroup<T extends SettingsItem>(
  definitions: readonly SettingsDefinition<SettingsItem>[],
  target: ReturnType<typeof makeRegistry<T>>,
  limit: number,
  parse: (value: unknown) => { data?: T; error?: Error },
  handlers: ClaimedHandlers,
  ownsComponent: ComponentOwnership,
  pluginName?: string,
) {
  const pending = new Map<string, SettingsEntry<T>>();
  const methods = new Map(handlers.map(r => [r.path, r.method]));
  if ((detachedChecksActive() ? 0 : target.peekKeys().length) + definitions.length > limit) throw new Error('Too many cockpit settings entries');
  for (const { enabled, ...data } of definitions) {
    const parsed = parse(data.kind === 'fields' ? { ...data, writeMethod: methods.get(data.writeRoute) } : data);
    if (!parsed.data || 'writeMethod' in data || (enabled !== undefined && !isSyncFunction(enabled))) {
      throw new Error(`Invalid cockpit settings '${data.id}': ${parsed.error?.message ?? 'unexpected method or enabled callback'}`);
    }
    const item = parsed.data;
    target.check(item.id, { item, enabled, pluginName });
    if (pending.has(item.id)) throw new Error(`Duplicate cockpit settings '${item.id}'`);
    if (item.kind === 'component') {
      if (!ownsComponent(item.componentId, 'scope' in item ? 'settings-section' : 'settings-field')) {
        throw new Error(`Cockpit settings '${item.id}' needs its own matching component`);
      }
    } else {
      checkRouteOwnership(item, handlers);
      if (methods.get(item.readRoute) !== 'GET') throw new Error(`Cockpit settings '${item.id}' needs its own GET handler`);
    }
    pending.set(item.id, { item, enabled, pluginName });
  }
  return {
    entries: pending.values(),
    commit() {
      for (const [id, entry] of pending) target.register(id, entry);
    },
  };
}

/** Resolve after setup so handlers and components may be declared in either order. */
export function prepareSettings(
  sectionDefs: readonly CockpitSettingsSectionDefinition[],
  fieldDefs: readonly CockpitSettingsFieldDefinition[],
  routes: readonly HttpRouteDefinition[],
  ownsComponent: ComponentOwnership,
  pluginName?: string,
): () => void {
  const handlers = routes.filter(r => r.kind !== 'bundle');
  const pages = stageSettingsGroup(sectionDefs, cockpitSettingsSectionsRegistry, MAX_COCKPIT_SETTINGS_SECTIONS, cockpitSettingsSectionSchema.safeParse, handlers, ownsComponent, pluginName);
  const anchors = stageSettingsGroup(fieldDefs, cockpitSettingsFieldsRegistry, MAX_COCKPIT_SETTINGS_FIELDS, cockpitSettingsEmbeddedFieldSchema.safeParse, handlers, ownsComponent, pluginName);
  const data = [...pages.entries, ...anchors.entries].map(e => e.item).filter((item): item is DataSettingsItem => item.kind === 'fields');
  const guarded = new Set(data.filter(item => item.requiresSettingsAdmin).map(item => item.writeRoute));
  for (const item of data) if (guarded.has(item.writeRoute)) item.requiresSettingsAdmin = true;
  return () => {
    pages.commit();
    anchors.commit();
  };
}

/** Visibility never removes a write guard, including when several places share a handler. */
export function resolveSettingsRouteAccess(
  route: { readonly path: string; readonly method: string },
  earlierRoutes: readonly MountedRouteRef[] = [],
  settingsMiddleware?: ReadonlySet<unknown>,
): CockpitSettingsRouteAccess | undefined {
  if (!cockpitSettingsSectionsRegistry.isSealed()) return undefined;
  const owners = [...cockpitSettingsSectionsRegistry.values(), ...cockpitSettingsFieldsRegistry.values()]
    .map(e => e.item)
    .filter((item): item is DataSettingsItem => item.kind === 'fields' && (item.readRoute === route.path || item.writeRoute === route.path));
  const first = owners[0];
  if (!first) return undefined;
  const project = !('scope' in first) || first.scope === 'project';
  const admin = owners.some(item => item.writeRoute === route.path && item.requiresSettingsAdmin);
  // Bundles are mounted only after setup. Unlike a navigation link, a
  // project section must reach this handler for every possible project id.
  const shadowed = Boolean(project && earlierRoutes.some(earlier =>
    !settingsMiddleware?.has(earlier.handler)
    && (earlier.method === route.method || earlier.method === 'ALL')
    && overlapsSettingsPath(earlier.path, route.path)));
  return { project, admin, shadowed };
}

function visibleSettings<T extends SettingsItem>(
  target: ReturnType<typeof makeRegistry<T>>,
  servesCockpitLink: ((path: string, method?: string) => boolean) | undefined,
  env: NodeJS.ProcessEnv,
): T[] {
  if (!target.isSealed()) return [];
  return target.values()
    .filter(({ item, enabled, pluginName }) => isPlaceEnabled(SETTINGS_SEAM, item.id, enabled, env, pluginName))
    .map(({ item }) => structuredClone(item))
    .filter(item => !servesCockpitLink || item.kind === 'component' || (servesCockpitLink(item.readRoute) && servesCockpitLink(item.writeRoute, item.writeMethod)))
    .sort(byOrderAndId);
}

export function settingsHealth(
  servesCockpitLink: ((path: string, method?: string) => boolean) | undefined,
  env: NodeJS.ProcessEnv,
): {
  cockpitSettingsFields?: CockpitSettingsEmbeddedField[];
  cockpitSettingsSections?: CockpitSettingsSection[];
} {
  const fields = visibleSettings(cockpitSettingsFieldsRegistry, servesCockpitLink, env);
  const sections = visibleSettings(cockpitSettingsSectionsRegistry, servesCockpitLink, env);
  return {
    ...(fields.length ? { cockpitSettingsFields: fields } : {}),
    ...(sections.length ? { cockpitSettingsSections: sections } : {}),
  };
}

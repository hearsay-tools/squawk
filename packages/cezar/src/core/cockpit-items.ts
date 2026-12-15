import { z } from 'zod';
import {
  automationLogPage, builtInPage, cockpitItemIdSchema, cockpitNavigationItemSchema, cockpitTaskLineSchema,
  type CockpitNavigationItem, type CockpitTaskLine,
} from '@open-mercato/cezar-contract/cockpit-items';
import type { RegisteredScreen } from './cockpit-screen-registry.ts';
import type { HttpRouteDefinition } from './http-route-registry.ts';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';

export type CockpitNavigationDefinition = CockpitNavigationItem & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};

export interface CockpitTaskSummary {
  readonly id: string;
  readonly status: string;
  readonly automationId?: string | undefined;
}

export interface CockpitTaskLineDefinition {
  id: string;
  render: (run: CockpitTaskSummary, env: NodeJS.ProcessEnv) => Omit<CockpitTaskLine, 'id'> | null;
}

function synchronous(value: unknown): boolean {
  return typeof value === 'function' && value.constructor?.name !== 'AsyncFunction';
}

const navigationSchema = cockpitNavigationItemSchema.extend({
  enabled: z.custom<NonNullable<CockpitNavigationDefinition['enabled']>>(synchronous, 'expected synchronous enabled function').optional(),
});
const providerSchema = z.strictObject({
  id: cockpitItemIdSchema,
  render: z.custom<CockpitTaskLineDefinition['render']>(synchronous, 'expected synchronous render function'),
});

type Entry =
  | { item: CockpitNavigationItem; enabled: CockpitNavigationDefinition['enabled'] }
  | { provider: CockpitTaskLineDefinition; paths: ReadonlySet<string>; pages: string[] };

const items = createKeyedRegistry<string, Entry>({ name: 'Cockpit items', bootHint: 'Call sealCockpitItems() at boot.' });
const destinations = new Set<string>();

/** Resolve ownership from this setup alone, including handlers staged after their links. */
export function prepareCockpitItems(staged: {
  httpRoutes: HttpRouteDefinition[];
  cockpitNavigation: CockpitNavigationDefinition[];
  cockpitTaskLines: CockpitTaskLineDefinition[];
}, screens: readonly RegisteredScreen[]): () => void {
  const pages = screens.filter(screen => screen.scope === 'project').map(screen => screen.route);
  const paths = new Set(staged.httpRoutes.flatMap(route => route.kind !== 'bundle' && route.method === 'GET' ? [route.path] : []));
  const pending = new Map<string, Entry>();
  const claimed = new Set<string>();
  function add(id: string, entry: Entry) {
    items.check(id, entry);
    if (pending.has(id)) throw new Error(`Cockpit items: the plugin registers '${id}' twice.`);
    pending.set(id, entry);
  }
  for (const definition of staged.cockpitNavigation) {
    const result = navigationSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit navigation: ${result.error.message}`);
    const { enabled, ...item } = result.data;
    if (item.target.kind === 'route' && !paths.has(item.target.path)) {
      throw new Error(`Cockpit navigation: '${item.id}' needs its own GET handler for '${item.target.path}'.`);
    }
    if (item.target.kind === 'page' && !builtInPage.safeParse(item.target.path).success
      && !screens.some(screen => screen.scope === item.scope && screen.route === item.target.path)) {
      throw new Error(`Cockpit navigation: '${item.id}' needs its own ${item.scope} screen for '${item.target.path}'.`);
    }
    const key = `${item.scope}:${item.target.path}`;
    if (destinations.has(key) || claimed.has(key)) throw new Error(`Cockpit navigation: conflicting destination '${key}'.`);
    claimed.add(key);
    add(item.id, { item, enabled });
  }
  for (const definition of staged.cockpitTaskLines) {
    const result = providerSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task line: ${result.error.message}`);
    add(result.data.id, { provider: result.data, paths, pages });
  }
  return () => {
    for (const [id, entry] of pending) items.register(id, entry);
    for (const destination of claimed) destinations.add(destination);
  };
}

export function sealCockpitItems(): void { items.seal(); }
export function cockpitItemsSealed(): boolean { return items.isSealed(); }

// A non-async function can still return a promise. Consume its rejection before omitting the item.
function isAsyncResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('then' in value) || typeof value.then !== 'function') return false;
  void Promise.resolve(value).catch(() => undefined);
  return true;
}

export function cockpitNavigation(env: NodeJS.ProcessEnv): CockpitNavigationItem[] {
  if (!items.isSealed()) return [];
  const visible: CockpitNavigationItem[] = [];
  for (const entry of items.values()) {
    if (!('item' in entry)) continue;
    const { enabled, item } = entry;
    runPluginSeam('Cockpit navigation', item.id, () => {
      const show = enabled ? enabled(env) : true;
      if (!isAsyncResult(show) && show === true) visible.push(structuredClone(item));
    }, undefined);
  }
  return visible.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function cockpitTaskLines(run: CockpitTaskSummary, env: NodeJS.ProcessEnv): CockpitTaskLine[] {
  if (!items.isSealed()) return [];
  const { id, status, automationId } = run;
  const summary = Object.freeze({ id, status, automationId });
  const lines: CockpitTaskLine[] = [];
  for (const entry of items.values()) {
    if (!('provider' in entry)) continue;
    const { render, id: providerId } = entry.provider;
    runPluginSeam('Cockpit task line', providerId, () => {
      const output = render(summary, env);
      if (!output || isAsyncResult(output) || 'id' in output) return;
      const line = cockpitTaskLineSchema.safeParse({ ...output, id: providerId });
      if (!line.success) return;
      const target = line.data.link?.target;
      if (target?.kind === 'route' && !entry.paths.has(target.path)) return;
      if (target?.kind === 'page' && !builtInPage.safeParse(target.path).success && !automationLogPage.safeParse(target.path).success
        && !entry.pages.some(page => target.path === page || target.path.startsWith(`${page}/`))) return;
      lines.push(line.data);
    }, undefined);
  }
  return lines;
}

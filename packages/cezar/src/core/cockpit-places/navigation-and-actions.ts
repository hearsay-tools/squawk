import { z } from 'zod';
import {
  cockpitItemIdSchema,
  cockpitNavigationItemSchema,
  cockpitPageActionSchema,
  cockpitTaskLineSchema,
  MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE,
  type CockpitNavigationItem,
  type CockpitPageAction,
  type CockpitTaskLine,
} from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry, detachedChecksActive, runPluginSeam, warnPluginOnce } from '../registry.ts';
import type { RegisteredScreen } from './hosted-assets.ts';
import {
  byOrderAndId,
  COCKPIT_PLACES_BOOT_HINT,
  isAsyncResult,
  isPlaceEnabled,
  safeSchemaFailureReason,
  syncFunction,
  type CockpitTaskSummary,
} from './primitives.ts';

export type CockpitNavigationDefinition = CockpitNavigationItem & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};

export type CockpitPageActionDefinition = CockpitPageAction & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};

export interface CockpitTaskLineDefinition {
  id: string;
  render: (run: CockpitTaskSummary, env: NodeJS.ProcessEnv) => Omit<CockpitTaskLine, 'id'> | null;
}

const navigationSchema = cockpitNavigationItemSchema.extend({
  enabled: syncFunction<NonNullable<CockpitNavigationDefinition['enabled']>>('expected synchronous enabled function').optional(),
});

const pageActionSchema = cockpitPageActionSchema.extend({
  enabled: syncFunction<NonNullable<CockpitPageActionDefinition['enabled']>>('expected synchronous enabled function').optional(),
});

const taskLineSchema = z.strictObject({
  id: cockpitItemIdSchema,
  render: syncFunction<CockpitTaskLineDefinition['render']>('expected synchronous render function'),
});

type ItemEntry =
  | { item: CockpitNavigationItem; enabled: CockpitNavigationDefinition['enabled']; pluginName?: string | undefined }
  | { provider: CockpitTaskLineDefinition; paths: ReadonlySet<string>; pages: readonly string[]; pluginName?: string | undefined };

type PageActionEntry = {
  item: CockpitPageAction;
  enabled: CockpitPageActionDefinition['enabled'];
  pluginName?: string | undefined;
};

const TASK_LINE_FIELDS = new Set(Object.keys(cockpitTaskLineSchema.shape));

export const cockpitItemsRegistry = createKeyedRegistry<string, ItemEntry>({
  name: 'Cockpit items',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitPageActionsRegistry = createKeyedRegistry<string, PageActionEntry>({
  name: 'Cockpit page actions',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

const claimedDestinations = new Set<string>();

export function prepareNavigationAndActions(
  navigationDefs: readonly CockpitNavigationDefinition[],
  taskLineDefs: readonly CockpitTaskLineDefinition[],
  pageActionDefs: readonly CockpitPageActionDefinition[],
  paths: ReadonlySet<string>,
  screens: readonly RegisteredScreen[],
  pages: readonly string[],
  pluginName?: string,
): () => void {
  const pendingItems = new Map<string, ItemEntry>();
  const pendingDestinations = new Set<string>();
  const addItem = (id: string, entry: ItemEntry) => {
    cockpitItemsRegistry.check(id, entry);
    if (pendingItems.has(id)) throw new Error(`Cockpit items: the plugin registers '${id}' twice.`);
    pendingItems.set(id, entry);
  };

  for (const definition of navigationDefs) {
    const result = navigationSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit navigation: ${result.error.message}`);
    const { enabled, ...item } = result.data;
    if (item.target.kind === 'route' && !paths.has(item.target.path)) {
      throw new Error(`Cockpit navigation: '${item.id}' needs its own GET handler for '${item.target.path}'.`);
    }
    if (item.target.kind === 'page'
      && !screens.some(screen => screen.scope === item.scope && screen.route === item.target.path)) {
      throw new Error(`Cockpit navigation: '${item.id}' needs its own ${item.scope} screen for '${item.target.path}'.`);
    }
    const key = `${item.scope}:${item.target.path}`;
    if ((!detachedChecksActive() && claimedDestinations.has(key)) || pendingDestinations.has(key)) {
      throw new Error(`Cockpit navigation: conflicting destination '${key}'.`);
    }
    pendingDestinations.add(key);
    addItem(item.id, { item, enabled, pluginName });
  }

  for (const definition of taskLineDefs) {
    const result = taskLineSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task line: ${result.error.message}`);
    addItem(result.data.id, { provider: result.data, paths, pages, pluginName });
  }

  const pendingActions = new Map<string, PageActionEntry>();
  for (const definition of pageActionDefs) {
    const result = pageActionSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit page action: ${result.error.message}`);
    const { enabled, ...item } = result.data;
    if (item.target.kind === 'route' && !paths.has(item.target.path)) {
      throw new Error(`Cockpit page action: '${item.id}' needs its own GET handler for '${item.target.path}'.`);
    }
    if (item.target.kind === 'page'
      && !pages.some(screenRoute => item.target.path === screenRoute || item.target.path.startsWith(`${screenRoute}/`))) {
      throw new Error(`Cockpit page action: '${item.id}' needs its own project screen for '${item.target.path}'.`);
    }
    const entry: PageActionEntry = { item: structuredClone(item), enabled, pluginName };
    cockpitPageActionsRegistry.check(item.id, entry);
    if (pendingActions.has(item.id)) throw new Error(`Cockpit page actions: the plugin registers '${item.id}' twice.`);
    pendingActions.set(item.id, entry);
  }

  return () => {
    for (const [id, entry] of pendingItems) cockpitItemsRegistry.register(id, entry);
    for (const destination of pendingDestinations) claimedDestinations.add(destination);
    for (const [id, entry] of pendingActions) cockpitPageActionsRegistry.register(id, entry);
  };
}

export function navigationAndActionsHealth(
  servesCockpitLink: ((path: string, method?: string) => boolean) | undefined,
  env: NodeJS.ProcessEnv,
): {
  navigation?: CockpitNavigationItem[];
  cockpitPageActions?: CockpitPageAction[];
} {
  const navigation: CockpitNavigationItem[] = [];
  if (cockpitItemsRegistry.isSealed()) {
    for (const entry of cockpitItemsRegistry.values()) {
      if (!('item' in entry)) continue;
      if (entry.item.target.kind === 'route' && servesCockpitLink && !servesCockpitLink(entry.item.target.path)) continue;
      if (isPlaceEnabled('Cockpit navigation', entry.item.id, entry.enabled, env, entry.pluginName)) {
        navigation.push(structuredClone(entry.item));
      }
    }
    navigation.sort(byOrderAndId);
  }

  const visibleActions: CockpitPageAction[] = [];
  if (cockpitPageActionsRegistry.isSealed()) {
    for (const entry of cockpitPageActionsRegistry.values()) {
      const { enabled, item, pluginName } = entry;
      if (item.target.kind === 'route' && servesCockpitLink && !servesCockpitLink(item.target.path)) continue;
      if (isPlaceEnabled('Cockpit page action', item.id, enabled, env, pluginName)) {
        visibleActions.push(structuredClone(item));
      }
    }
    visibleActions.sort(byOrderAndId);
  }
  const perPage = new Map<string, number>();
  const pageActions: CockpitPageAction[] = [];
  for (const action of visibleActions) {
    const count = perPage.get(action.page) ?? 0;
    if (count >= MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE) continue;
    perPage.set(action.page, count + 1);
    pageActions.push(action);
  }

  return {
    ...(navigation.length ? { navigation } : {}),
    ...(pageActions.length ? { cockpitPageActions: pageActions } : {}),
  };
}

function parseTaskLineOutput(
  entry: Extract<ItemEntry, { provider: CockpitTaskLineDefinition }>,
  output: unknown,
  servesCockpitLink?: (path: string, method?: string) => boolean,
): CockpitTaskLine | undefined {
  const { id: providerId } = entry.provider;
  if (output === null || output === undefined) return undefined;
  if (isAsyncResult(output)) {
    warnPluginOnce('Cockpit task line', providerId, entry.pluginName, 'returned a Promise');
    return undefined;
  }
  if (typeof output !== 'object' || Array.isArray(output)) {
    warnPluginOnce('Cockpit task line', providerId, entry.pluginName, 'must return an object or null');
    return undefined;
  }
  if ('id' in output) {
    warnPluginOnce('Cockpit task line', providerId, entry.pluginName, "must not set 'id'");
    return undefined;
  }
  const line = cockpitTaskLineSchema.safeParse({ ...output, id: providerId });
  if (!line.success) {
    warnPluginOnce('Cockpit task line', providerId, entry.pluginName, safeSchemaFailureReason(line.error.issues, TASK_LINE_FIELDS));
    return undefined;
  }
  const target = line.data.link?.target;
  if (target?.kind === 'route') {
    if (!entry.paths.has(target.path)) {
      warnPluginOnce('Cockpit task line', providerId, entry.pluginName, 'link route target is not owned by this plugin');
      return undefined;
    }
    if (servesCockpitLink && !servesCockpitLink(target.path)) return undefined;
  }
  if (target?.kind === 'page'
    && !entry.pages.some(page => target.path === page || target.path.startsWith(`${page}/`))) {
    warnPluginOnce('Cockpit task line', providerId, entry.pluginName, 'link page target is not owned by this plugin');
    return undefined;
  }
  return line.data;
}

export function evaluateTaskLines(
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  servesCockpitLink?: (path: string, method?: string) => boolean,
): CockpitTaskLine[] {
  if (!cockpitItemsRegistry.isSealed()) return [];
  const lines: CockpitTaskLine[] = [];
  for (const entry of cockpitItemsRegistry.values()) {
    if (!('provider' in entry)) continue;
    const { render, id: providerId } = entry.provider;
    runPluginSeam('Cockpit task line', providerId, () => {
      const line = parseTaskLineOutput(entry, render(summary, env), servesCockpitLink);
      if (line) lines.push(line);
    }, undefined, entry.pluginName ?? providerId);
  }
  return lines;
}

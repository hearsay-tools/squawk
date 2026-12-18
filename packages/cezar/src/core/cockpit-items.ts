import { transcriptRegistry } from './cockpit-transcript-event.ts';
import type { NewTaskOptionEntry } from './cockpit-new-task-options.ts';
import type { CockpitTaskBadgeDefinition } from './cockpit-task-badges.ts';
import type { TaskActionEntry } from './cockpit-task-actions.ts';
import { z } from 'zod';
import {
  cockpitItemIdSchema, cockpitNavigationItemSchema, cockpitPageActionSchema,
  cockpitTaskFilterItemSchema, cockpitTaskLineSchema, cockpitTaskRowLabelSchema,
  MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE, MAX_COCKPIT_TASK_FILTERS, MAX_COCKPIT_TASK_ROW_LABELS,
  type CockpitNavigationItem, type CockpitPageAction, type CockpitTaskFilterItem, type CockpitTaskLine, type CockpitTaskRowLabel,
} from '@open-mercato/cezar-contract/cockpit-items';
import type { RegisteredScreen } from './cockpit-screen-registry.ts';
import type { HttpRouteDefinition } from './http-route-registry.ts';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';
import {
  COCKPIT_TASK_TAB_TIMEOUT_MS,
  cockpitTaskTabGroups,
  commitTaskTabs,
  freezeTaskSummary,
  isAsyncResult,
  isSyncFunction,
  sealTaskTabs,
  stageTaskTabs,
  startCockpitTaskTabWatches,
  type CockpitTaskTabDefinition,
} from './cockpit-task-tabs.ts';

export {
  COCKPIT_TASK_TAB_TIMEOUT_MS,
  MAX_COCKPIT_TASK_FILTERS,
  cockpitTaskTabGroups,
  startCockpitTaskTabWatches,
  type CockpitTaskTabDefinition,
};

export type CockpitNavigationDefinition = CockpitNavigationItem & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};

export type CockpitPageActionDefinition = CockpitPageAction & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
};

export interface CockpitTaskSummary {
  readonly id: string;
  readonly status: string;
  readonly archived: boolean;
  readonly notify?: boolean | undefined;
  readonly automationId?: string | undefined;
}

export interface CockpitTaskLineDefinition {
  id: string;
  render: (run: CockpitTaskSummary, env: NodeJS.ProcessEnv) => Omit<CockpitTaskLine, 'id'> | null;
}

export type CockpitTaskFilterDefinition = CockpitTaskFilterItem & {
  enabled?: (env: NodeJS.ProcessEnv) => boolean;
  matches: (run: CockpitTaskSummary, env: NodeJS.ProcessEnv) => boolean;
};

export interface CockpitTaskRowLabelProject {
  readonly id: string;
  readonly root: string;
  readonly dataDir: string;
}

export type CockpitTaskRowLabelOutput = Omit<CockpitTaskRowLabel, 'id'>;

export type CockpitTaskRowLabelResolver = (
  run: CockpitTaskSummary,
) => CockpitTaskRowLabelOutput | null;

export interface CockpitTaskRowLabelDefinition {
  id: string;
  order: number;
  enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  prepare: (project: CockpitTaskRowLabelProject, env: NodeJS.ProcessEnv) => CockpitTaskRowLabelResolver | null;
}

export interface PreparedCockpitTaskRowLabels {
  /** True when at least one enabled provider returned a resolver for this project batch. */
  readonly hasProviders: boolean;
  project(run: CockpitTaskSummary): CockpitTaskRowLabel[] | undefined;
}

const navigationSchema = cockpitNavigationItemSchema.extend({
  enabled: z.custom<NonNullable<CockpitNavigationDefinition['enabled']>>(isSyncFunction, 'expected synchronous enabled function').optional(),
});
const pageActionSchema = cockpitPageActionSchema.extend({
  enabled: z.custom<NonNullable<CockpitPageActionDefinition['enabled']>>(isSyncFunction, 'expected synchronous enabled function').optional(),
});
const providerSchema = z.strictObject({
  id: cockpitItemIdSchema,
  render: z.custom<CockpitTaskLineDefinition['render']>(isSyncFunction, 'expected synchronous render function'),
});
const taskFilterSchema = cockpitTaskFilterItemSchema.extend({
  enabled: z.custom<NonNullable<CockpitTaskFilterDefinition['enabled']>>(isSyncFunction, 'expected synchronous enabled function').optional(),
  matches: z.custom<CockpitTaskFilterDefinition['matches']>(isSyncFunction, 'expected synchronous matches function'),
});
const taskRowLabelSchema = z.strictObject({
  id: cockpitItemIdSchema,
  order: z.int(),
  enabled: z.custom<NonNullable<CockpitTaskRowLabelDefinition['enabled']>>(isSyncFunction, 'expected synchronous enabled function').optional(),
  prepare: z.custom<CockpitTaskRowLabelDefinition['prepare']>(isSyncFunction, 'expected synchronous prepare function'),
});

type Entry =
  | { item: CockpitNavigationItem; enabled: CockpitNavigationDefinition['enabled'] }
  | { provider: CockpitTaskLineDefinition; paths: ReadonlySet<string>; pages: string[] };

type TaskFilterEntry = {
  item: CockpitTaskFilterItem;
  enabled: CockpitTaskFilterDefinition['enabled'];
  matches: CockpitTaskFilterDefinition['matches'];
};

type PageActionEntry = {
  item: CockpitPageAction;
  enabled: CockpitPageActionDefinition['enabled'];
};

type TaskRowLabelEntry = {
  definition: CockpitTaskRowLabelDefinition;
  pluginName?: string | undefined;
};

export type ActiveCockpitTaskFilters = readonly TaskFilterEntry[];

export const newTaskOptionProviders = createKeyedRegistry<string, NewTaskOptionEntry>({ name: 'Cockpit new-task options', bootHint: 'Call sealCockpitItems() at boot.' });
export const taskBadgeProviders = createKeyedRegistry<string, CockpitTaskBadgeDefinition>({ name: 'Cockpit task badges', bootHint: 'Call sealCockpitItems() at boot.' });
export const taskActionProviders = createKeyedRegistry<string, TaskActionEntry>({ name: 'Cockpit task actions', bootHint: 'Call sealCockpitItems() at boot.' });
const items = createKeyedRegistry<string, Entry>({ name: 'Cockpit items', bootHint: 'Call sealCockpitItems() at boot.' });
const taskFilters = createKeyedRegistry<string, TaskFilterEntry>({ name: 'Cockpit task filters', bootHint: 'Call sealCockpitItems() at boot.' });
const taskRowLabels = createKeyedRegistry<string, TaskRowLabelEntry>({ name: 'Cockpit task row labels', bootHint: 'Call sealCockpitItems() at boot.' });
const pageActions = createKeyedRegistry<string, PageActionEntry>({ name: 'Cockpit page actions', bootHint: 'Call sealCockpitItems() at boot.' });
const destinations = new Set<string>();

function stageNavigationItems(
  definitions: readonly CockpitNavigationDefinition[],
  paths: ReadonlySet<string>,
  screens: readonly RegisteredScreen[],
  claimed: Set<string>,
  add: (id: string, entry: Entry) => void,
): void {
  for (const definition of definitions) {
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
    if (destinations.has(key) || claimed.has(key)) throw new Error(`Cockpit navigation: conflicting destination '${key}'.`);
    claimed.add(key);
    add(item.id, { item, enabled });
  }
}

function stageTaskFilters(definitions: readonly CockpitTaskFilterDefinition[]): Map<string, TaskFilterEntry> {
  const pendingFilters = new Map<string, TaskFilterEntry>();
  for (const definition of definitions) {
    const result = taskFilterSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task filter: ${result.error.message}`);
    const { enabled, matches, ...item } = result.data;
    const entry: TaskFilterEntry = { item, enabled, matches };
    taskFilters.check(item.id, entry);
    if (pendingFilters.has(item.id)) throw new Error(`Cockpit task filters: the plugin registers '${item.id}' twice.`);
    pendingFilters.set(item.id, entry);
  }
  if (taskFilters.peekKeys().length + pendingFilters.size > MAX_COCKPIT_TASK_FILTERS) {
    throw new Error(`Cockpit task filters: at most ${MAX_COCKPIT_TASK_FILTERS} filters per host.`);
  }
  return pendingFilters;
}

function stageTaskRowLabels(
  definitions: readonly CockpitTaskRowLabelDefinition[],
  pluginName?: string,
): Map<string, TaskRowLabelEntry> {
  const pendingRowLabels = new Map<string, TaskRowLabelEntry>();
  for (const definition of definitions) {
    const result = taskRowLabelSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task row label: ${result.error.message}`);
    const entry: TaskRowLabelEntry = { definition: result.data, pluginName };
    taskRowLabels.check(result.data.id, entry);
    if (pendingRowLabels.has(result.data.id)) throw new Error(`Cockpit task row labels: the plugin registers '${result.data.id}' twice.`);
    pendingRowLabels.set(result.data.id, entry);
  }
  return pendingRowLabels;
}

function stagePageActions(
  definitions: readonly CockpitPageActionDefinition[],
  paths: ReadonlySet<string>,
  pages: readonly string[],
): Map<string, PageActionEntry> {
  const pendingActions = new Map<string, PageActionEntry>();
  for (const definition of definitions) {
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
    const entry: PageActionEntry = { item: structuredClone(item), enabled };
    pageActions.check(item.id, entry);
    if (pendingActions.has(item.id)) throw new Error(`Cockpit page actions: the plugin registers '${item.id}' twice.`);
    pendingActions.set(item.id, entry);
  }
  return pendingActions;
}

/** Resolve ownership from this setup alone, including handlers staged after their links. */
export function prepareCockpitItems(staged: {
  httpRoutes: HttpRouteDefinition[];
  cockpitNavigation: CockpitNavigationDefinition[];
  cockpitTaskLines: CockpitTaskLineDefinition[];
  cockpitTaskTabs?: CockpitTaskTabDefinition[];
  cockpitTaskFilters?: CockpitTaskFilterDefinition[];
  cockpitTaskRowLabels?: CockpitTaskRowLabelDefinition[];
  cockpitPageActions?: CockpitPageActionDefinition[];
}, screens: readonly RegisteredScreen[], pluginName?: string): () => void {
  const pages = screens.filter(screen => screen.scope === 'project').map(screen => screen.route);
  const paths = new Set(staged.httpRoutes.flatMap(route => route.kind !== 'bundle' && route.method === 'GET' ? [route.path] : []));
  const pending = new Map<string, Entry>();
  const claimed = new Set<string>();
  function add(id: string, entry: Entry) {
    items.check(id, entry);
    if (pending.has(id)) throw new Error(`Cockpit items: the plugin registers '${id}' twice.`);
    pending.set(id, entry);
  }
  stageNavigationItems(staged.cockpitNavigation, paths, screens, claimed, add);
  for (const definition of staged.cockpitTaskLines) {
    const result = providerSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task line: ${result.error.message}`);
    add(result.data.id, { provider: result.data, paths, pages });
  }
  const pendingTabs = stageTaskTabs(staged.cockpitTaskTabs ?? [], paths, pages);
  const pendingFilters = stageTaskFilters(staged.cockpitTaskFilters ?? []);
  const pendingRowLabels = stageTaskRowLabels(staged.cockpitTaskRowLabels ?? [], pluginName);
  const pendingPageActions = stagePageActions(staged.cockpitPageActions ?? [], paths, pages);
  return () => {
    for (const [id, entry] of pending) items.register(id, entry);
    commitTaskTabs(pendingTabs);
    for (const [id, entry] of pendingFilters) taskFilters.register(id, entry);
    for (const [id, entry] of pendingRowLabels) taskRowLabels.register(id, entry);
    for (const [id, entry] of pendingPageActions) pageActions.register(id, entry);
    for (const destination of claimed) destinations.add(destination);
  };
}

export function sealCockpitItems(): void {
  items.seal();
  transcriptRegistry.seal();
  taskBadgeProviders.seal();
  taskActionProviders.seal();
  newTaskOptionProviders.seal();
  sealTaskTabs();
  taskFilters.seal();
  taskRowLabels.seal();
  pageActions.seal();
}
export function cockpitItemsSealed(): boolean { return items.isSealed(); }

export function activeTaskFilters(env: NodeJS.ProcessEnv): ActiveCockpitTaskFilters {
  if (!taskFilters.isSealed()) return [];
  const visible: TaskFilterEntry[] = [];
  for (const entry of taskFilters.values()) {
    const { enabled, item } = entry;
    runPluginSeam('Cockpit task filter', item.id, () => {
      const show = enabled ? enabled(env) : true;
      if (!isAsyncResult(show) && show === true) visible.push(entry);
    }, undefined);
  }
  return visible
    .sort((a, b) => a.item.order - b.item.order || (a.item.id < b.item.id ? -1 : Number(a.item.id > b.item.id)))
    .slice(0, MAX_COCKPIT_TASK_FILTERS);
}

export function cockpitTaskFilters(env: NodeJS.ProcessEnv): CockpitTaskFilterItem[] {
  return activeTaskFilters(env).map(entry => structuredClone(entry.item));
}

function evaluateTaskFilter(
  entry: TaskFilterEntry,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
): boolean | 'unknown' {
  return runPluginSeam('Cockpit task filter', entry.item.id, () => {
    const matched = entry.matches(summary, env);
    if (isAsyncResult(matched) || typeof matched !== 'boolean') {
      console.warn(`Cockpit task filter '${entry.item.id}' returned a non-boolean result`);
      return 'unknown' as const;
    }
    return matched;
  }, 'unknown' as const);
}

export function projectCockpitTaskFilters(
  run: CockpitTaskSummary,
  env: NodeJS.ProcessEnv,
  active: ActiveCockpitTaskFilters = activeTaskFilters(env),
): { cockpitFilters?: string[]; cockpitFilterUnknown?: true } {
  if (active.length === 0) return {};
  const summary = freezeTaskSummary(run);
  const matched: string[] = [];
  let unknown = false;
  for (const entry of active) {
    const outcome = evaluateTaskFilter(entry, summary, env);
    if (outcome === 'unknown') unknown = true;
    else if (outcome === true) matched.push(entry.item.id);
  }
  return {
    ...(matched.length > 0 ? { cockpitFilters: matched } : {}),
    ...(unknown ? { cockpitFilterUnknown: true as const } : {}),
  };
}

/**
 * Resolve a bulk route's `filter` argument into a run predicate:
 * - `undefined`: no filter (returns `undefined` so every eligible run matches).
 * - `'direct'`: matches only runs where every active registered filter returned `false` without error.
 * - `<filterId>`: matches runs where that active enabled filter returns `true`; returns `null` if unknown or disabled.
 */
export function resolveCockpitTaskFilterPredicate(
  filter: string | undefined,
  env: NodeJS.ProcessEnv,
): ((run: CockpitTaskSummary) => boolean) | undefined | null {
  if (filter === undefined) return undefined;
  const active = activeTaskFilters(env);
  if (filter === 'direct') {
    return (run: CockpitTaskSummary): boolean => {
      if (active.length === 0) return true;
      const summary = freezeTaskSummary(run);
      for (const entry of active) {
        if (evaluateTaskFilter(entry, summary, env) !== false) return false;
      }
      return true;
    };
  }
  const entry = active.find(candidate => candidate.item.id === filter);
  if (!entry) return null;
  return (run: CockpitTaskSummary): boolean => evaluateTaskFilter(entry, freezeTaskSummary(run), env) === true;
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

export function cockpitPageActions(
  env: NodeJS.ProcessEnv,
  servesCockpitLink?: (path: string) => boolean,
): CockpitPageAction[] {
  if (!pageActions.isSealed()) return [];
  const visible: CockpitPageAction[] = [];
  for (const entry of pageActions.values()) {
    const { enabled, item } = entry;
    if (item.target.kind === 'route' && servesCockpitLink && !servesCockpitLink(item.target.path)) continue;
    runPluginSeam('Cockpit page action', item.id, () => {
      const show = enabled ? enabled(env) : true;
      if (!isAsyncResult(show) && show === true) visible.push(structuredClone(item));
    }, undefined);
  }
  visible.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id)));
  const perPage = new Map<string, number>();
  const bounded: CockpitPageAction[] = [];
  for (const action of visible) {
    const count = perPage.get(action.page) ?? 0;
    if (count >= MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE) continue;
    perPage.set(action.page, count + 1);
    bounded.push(action);
  }
  return bounded;
}

export function cockpitTaskLines(run: CockpitTaskSummary, env: NodeJS.ProcessEnv): CockpitTaskLine[] {
  if (!items.isSealed()) return [];
  const summary = freezeTaskSummary(run);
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
      if (target?.kind === 'page'
        && !entry.pages.some(page => target.path === page || target.path.startsWith(`${page}/`))) return;
      lines.push(line.data);
    }, undefined);
  }
  return lines;
}

const EMPTY_ROW_LABELS: PreparedCockpitTaskRowLabels = { hasProviders: false, project: () => undefined };
const ALLOWED_ROW_LABEL_FIELDS = new Set(['id', 'text', 'icon', 'title', 'sidebarMark', 'sidebarOnly', 'searchText']);
const MAX_INVALID_ROW_LABEL_WARNINGS = 256;
const warnedInvalidRowLabels = new Set<string>();

function safeSchemaFailureReason(issues: readonly z.core.$ZodIssue[]): string {
  const parts: string[] = [];
  for (const issue of issues.slice(0, 4)) {
    const first = issue.path[0];
    const field = typeof first === 'string' && ALLOWED_ROW_LABEL_FIELDS.has(first) ? first : undefined;
    const code = String(issue.code).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
    parts.push(field ? `${field}:${code}` : code);
  }
  return parts.length > 0 ? `schema validation failed (${parts.join(', ')})` : 'schema validation failed';
}

function warnInvalidRowLabelOnce(id: string, pluginName: string | undefined, reason: string): void {
  const owner = pluginName ?? id;
  const key = `${owner}:${id}:${reason}`;
  if (warnedInvalidRowLabels.has(key)) return;
  if (warnedInvalidRowLabels.size >= MAX_INVALID_ROW_LABEL_WARNINGS) {
    const oldest = warnedInvalidRowLabels.values().next().value;
    if (oldest !== undefined) warnedInvalidRowLabels.delete(oldest);
  }
  warnedInvalidRowLabels.add(key);
  console.warn(`Cockpit task row label '${id}' from plugin '${owner}' returned an invalid label: ${reason}`);
}

function projectRowLabelOutput(
  id: string,
  pluginName: string | undefined,
  output: unknown,
): CockpitTaskRowLabel | undefined {
  if (output === null || output === undefined) return undefined;
  if (isAsyncResult(output)) {
    warnInvalidRowLabelOnce(id, pluginName, 'returned a Promise');
    return undefined;
  }
  if (typeof output !== 'object' || Array.isArray(output)) {
    warnInvalidRowLabelOnce(id, pluginName, 'must return an object or null');
    return undefined;
  }
  if ('id' in output) {
    warnInvalidRowLabelOnce(id, pluginName, "must not set 'id'");
    return undefined;
  }
  const parsed = cockpitTaskRowLabelSchema.safeParse({ ...output, id });
  if (!parsed.success) {
    warnInvalidRowLabelOnce(id, pluginName, safeSchemaFailureReason(parsed.error.issues));
    return undefined;
  }
  const { sidebarMark, ...rest } = parsed.data;
  return sidebarMark ? { ...rest, sidebarMark: true } : rest;
}

/**
 * Prepare every enabled task-row label provider once for a single project batch (open or cold),
 * returning an `O(1)` per-row projector. Throws, Promises, invalid schemas, and spoofed IDs omit
 * only that provider's label without affecting sibling providers or the row.
 */
export function prepareCockpitTaskRowLabels(
  project: CockpitTaskRowLabelProject,
  env: NodeJS.ProcessEnv,
): PreparedCockpitTaskRowLabels {
  if (!taskRowLabels.isSealed()) return EMPTY_ROW_LABELS;
  const active: TaskRowLabelEntry[] = [];
  for (const entry of taskRowLabels.values()) {
    runPluginSeam('Cockpit task row label', entry.definition.id, () => {
      const show = entry.definition.enabled ? entry.definition.enabled(env) : true;
      if (!isAsyncResult(show) && show === true) active.push(entry);
    }, undefined);
  }
  if (active.length === 0) return EMPTY_ROW_LABELS;
  active.sort((a, b) => a.definition.order - b.definition.order || (a.definition.id < b.definition.id ? -1 : Number(a.definition.id > b.definition.id)));
  const frozenProject: Readonly<CockpitTaskRowLabelProject> = Object.freeze({
    id: project.id,
    root: project.root,
    dataDir: project.dataDir,
  });
  const resolvers: Array<{ id: string; pluginName: string | undefined; resolve: CockpitTaskRowLabelResolver }> = [];
  for (const entry of active) {
    runPluginSeam('Cockpit task row label', entry.definition.id, () => {
      const resolver = entry.definition.prepare(frozenProject, env);
      if (resolver === null || resolver === undefined) return;
      if (isAsyncResult(resolver) || typeof resolver !== 'function' || resolver.constructor?.name === 'AsyncFunction') {
        console.warn(`Cockpit task row label '${entry.definition.id}' prepare returned an invalid resolver`);
        return;
      }
      resolvers.push({ id: entry.definition.id, pluginName: entry.pluginName, resolve: resolver });
    }, undefined);
  }
  if (resolvers.length === 0) return EMPTY_ROW_LABELS;
  return {
    hasProviders: true,
    project(run: CockpitTaskSummary): CockpitTaskRowLabel[] | undefined {
      const summary = Object.freeze({ ...freezeTaskSummary(run), notify: run.notify });
      const labels: CockpitTaskRowLabel[] = [];
      for (const { id, pluginName, resolve } of resolvers) {
        if (labels.length >= MAX_COCKPIT_TASK_ROW_LABELS) break;
        runPluginSeam('Cockpit task row label', id, () => {
          const label = projectRowLabelOutput(id, pluginName, resolve(summary));
          if (label) labels.push(label);
        }, undefined);
      }
      return labels.length > 0 ? labels : undefined;
    },
  };
}

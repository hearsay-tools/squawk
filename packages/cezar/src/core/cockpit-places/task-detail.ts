import { z } from 'zod';
import {
  cockpitItemIdSchema,
  cockpitTaskActionSchema,
  cockpitTaskBadgeSchema,
  cockpitTaskTabGroupSchema,
  cockpitTaskTabSchema,
  MAX_COCKPIT_TASK_ACTIONS,
  MAX_COCKPIT_TASK_BADGES,
  MAX_COCKPIT_TASK_TAB_MATCH_IDS,
  MAX_COCKPIT_TASK_TABS,
  type CockpitTaskAction,
  type CockpitTaskBadge,
  type CockpitTaskRequest,
  type CockpitTaskTab,
  type CockpitTaskTabGroup,
} from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry, runPluginSeam, runPluginSeamAsync, warnPluginOnce, withPluginTimeout } from '../registry.ts';
import type { ServerPluginContext, ServerProjectHandle } from '../server-hook-registry.ts';
import {
  byOrderAndId,
  COCKPIT_PLACES_BOOT_HINT,
  DEFAULT_COCKPIT_TIMEOUT_MS,
  isAsyncResult,
  isPlaceEnabled,
  safeSchemaFailureReason,
  syncFunction,
  type CockpitTaskSummary,
} from './primitives.ts';

export const COCKPIT_TASK_TAB_TIMEOUT_MS = DEFAULT_COCKPIT_TIMEOUT_MS;

export interface CockpitTaskTabDefinition {
  id: string;
  order: number;
  groupLabel?: string | undefined;
  icon?: string | undefined;
  targetKind?: 'artifact' | undefined;
  enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  tabs: (
    project: ServerProjectHandle,
    run: Readonly<CockpitTaskSummary>,
    env: NodeJS.ProcessEnv,
  ) => readonly CockpitTaskTab[] | Promise<readonly CockpitTaskTab[]>;
  watch?: ((
    project: ServerProjectHandle,
    context: ServerPluginContext,
  ) => (() => void) | void) | undefined;
}

type ActionKind = CockpitTaskAction['action'];
type ActionItem = Omit<CockpitTaskAction, 'action'> & {
  action: Omit<Extract<ActionKind, { kind: 'dialog' }>, 'providerId'> | Omit<Extract<ActionKind, { kind: 'request' }>, 'providerId'>;
};
type ActionHandler = (project: ServerProjectHandle, run: Readonly<CockpitTaskSummary>, payload: CockpitTaskRequest['payload'], env: NodeJS.ProcessEnv) => Promise<void>;
type ActionsProducer = (project: ServerProjectHandle, run: Readonly<CockpitTaskSummary>, env: NodeJS.ProcessEnv) => readonly ActionItem[] | Promise<readonly ActionItem[]>;

const taskTabSchema = z.strictObject({
  id: cockpitItemIdSchema,
  order: z.int(),
  groupLabel: cockpitTaskTabGroupSchema.shape.label,
  icon: cockpitTaskTabGroupSchema.shape.icon,
  targetKind: cockpitTaskTabGroupSchema.shape.targetKind,
  enabled: syncFunction<NonNullable<CockpitTaskTabDefinition['enabled']>>('expected synchronous enabled function').optional(),
  tabs: z.custom<CockpitTaskTabDefinition['tabs']>(value => typeof value === 'function', 'expected tabs function'),
  watch: syncFunction<NonNullable<CockpitTaskTabDefinition['watch']>>('expected synchronous watch function').optional(),
});

const taskActionSchema = z.strictObject({
  id: cockpitItemIdSchema,
  order: z.int(),
  enabled: syncFunction<(env: NodeJS.ProcessEnv) => boolean>().optional(),
  actions: z.custom<ActionsProducer>(value => typeof value === 'function'),
  handlers: z.record(cockpitItemIdSchema, z.custom<ActionHandler>(value => typeof value === 'function')).optional(),
});

type BadgeOutput = Omit<CockpitTaskBadge, 'id' | 'order'> | null;
type BadgeProducer = (project: ServerProjectHandle, run: Readonly<CockpitTaskSummary>, env: NodeJS.ProcessEnv) => BadgeOutput | Promise<BadgeOutput>;

const taskBadgeSchema = z.strictObject({
  id: cockpitItemIdSchema,
  order: z.int(),
  enabled: syncFunction<(env: NodeJS.ProcessEnv) => boolean>().optional(),
  describe: z.custom<BadgeProducer>(value => typeof value === 'function'),
});

export type CockpitTaskActionDefinition = z.infer<typeof taskActionSchema>;
export type CockpitTaskBadgeDefinition = z.infer<typeof taskBadgeSchema>;

/** One task tab provider as the cockpit evaluates it: its parsed definition and the GET paths and project pages its plugin owns. */
export type TaskTabEntry = {
  definition: CockpitTaskTabDefinition;
  paths: ReadonlySet<string>;
  pages: readonly string[];
  pluginName?: string | undefined;
};
/** One task action provider as the cockpit evaluates it, with the check for the dialogs its plugin owns. */
export type TaskActionEntry = CockpitTaskActionDefinition & {
  ownsDialog: (id: string) => boolean;
  pluginName?: string | undefined;
};
export type TaskBadgeEntry = CockpitTaskBadgeDefinition & {
  pluginName?: string | undefined;
};

const TASK_TABS_SEAM = 'Cockpit task tab';
const TASK_ACTIONS_SEAM = 'Cockpit task actions';
const TASK_BADGES_SEAM = 'Cockpit task badges';
const TASK_TAB_FIELDS = new Set(Object.keys(cockpitTaskTabSchema.shape));
const TASK_ACTION_FIELDS = new Set(Object.keys(cockpitTaskActionSchema.shape));
const TASK_BADGE_FIELDS = new Set(Object.keys(cockpitTaskBadgeSchema.shape));

export const cockpitTaskTabsRegistry = createKeyedRegistry<string, TaskTabEntry>({
  name: 'Cockpit task tabs',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitTaskActionsRegistry = createKeyedRegistry<string, TaskActionEntry>({
  name: TASK_ACTIONS_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitTaskBadgesRegistry = createKeyedRegistry<string, TaskBadgeEntry>({
  name: TASK_BADGES_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

/** Parse one provider definition into the entry the cockpit evaluates. Throws on an invalid definition. */
export function taskTabEntry(
  definition: CockpitTaskTabDefinition,
  paths: ReadonlySet<string>,
  pages: readonly string[],
  pluginName?: string,
): TaskTabEntry {
  const result = taskTabSchema.safeParse(definition);
  if (!result.success) throw new Error(`Cockpit task tab: ${result.error.message}`);
  return { definition: result.data, paths, pages, pluginName };
}

export function prepareTaskDetail(
  tabDefs: readonly CockpitTaskTabDefinition[],
  actionDefs: readonly CockpitTaskActionDefinition[],
  badgeDefs: readonly CockpitTaskBadgeDefinition[],
  paths: ReadonlySet<string>,
  pages: readonly string[],
  ownsDialog: (id: string) => boolean,
  pluginName?: string,
): () => void {
  const pendingTabs = new Map<string, TaskTabEntry>();
  for (const definition of tabDefs) {
    const entry = taskTabEntry(definition, paths, pages, pluginName);
    const { id } = entry.definition;
    cockpitTaskTabsRegistry.check(id, entry);
    if (pendingTabs.has(id)) throw new Error(`Cockpit task tabs: the plugin registers '${id}' twice.`);
    pendingTabs.set(id, entry);
  }

  const pendingActions = new Map<string, TaskActionEntry>();
  for (const raw of actionDefs) {
    const entry: TaskActionEntry = { ...taskActionSchema.parse(raw), ownsDialog, pluginName };
    cockpitTaskActionsRegistry.check(entry.id, entry);
    if (pendingActions.has(entry.id)) throw new Error(`${TASK_ACTIONS_SEAM}: duplicate provider '${entry.id}'.`);
    pendingActions.set(entry.id, entry);
  }

  const pendingBadges = new Map<string, TaskBadgeEntry>();
  for (const raw of badgeDefs) {
    const badge: TaskBadgeEntry = { ...taskBadgeSchema.parse(raw), pluginName };
    if (pendingBadges.has(badge.id)) throw new Error(`${TASK_BADGES_SEAM}: duplicate provider '${badge.id}'.`);
    cockpitTaskBadgesRegistry.check(badge.id, badge);
    pendingBadges.set(badge.id, badge);
  }

  return () => {
    for (const [id, entry] of pendingTabs) cockpitTaskTabsRegistry.register(id, entry);
    for (const [id, entry] of pendingActions) cockpitTaskActionsRegistry.register(id, entry);
    for (const [id, badge] of pendingBadges) cockpitTaskBadgesRegistry.register(id, badge);
  };
}

function sortedTabEntries(entries: readonly TaskTabEntry[]): TaskTabEntry[] {
  return [...entries].sort((a, b) => byOrderAndId(a.definition, b.definition));
}

function buildTabGroup(
  definition: CockpitTaskTabDefinition,
  tabs: CockpitTaskTab[],
  flags: { truncated?: boolean; incomplete?: boolean } = {},
): CockpitTaskTabGroup {
  return {
    id: definition.id,
    ...(definition.groupLabel !== undefined ? { label: definition.groupLabel } : {}),
    ...(definition.icon !== undefined ? { icon: definition.icon } : {}),
    ...(definition.targetKind !== undefined ? { targetKind: definition.targetKind } : {}),
    ...(flags.truncated ? { truncated: true } : {}),
    ...(flags.incomplete ? { incomplete: true } : {}),
    tabs,
  };
}

function incompleteTabGroup(definition: CockpitTaskTabDefinition): CockpitTaskTabGroup | null {
  return definition.targetKind === 'artifact' ? buildTabGroup(definition, [], { incomplete: true }) : null;
}

function parseSingleTab(
  entry: TaskTabEntry,
  raw: unknown,
  seenIds: Set<string>,
): { tab: CockpitTaskTab; matchTruncated: boolean } | { invalid: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { invalid: 'tab item must be an object' };
  const candidate = raw as Record<string, unknown>;
  let normalized = candidate;
  let matchTruncated = false;
  if (Array.isArray(candidate.matchIds) && candidate.matchIds.length > MAX_COCKPIT_TASK_TAB_MATCH_IDS) {
    matchTruncated = true;
    normalized = { ...candidate, matchIds: candidate.matchIds.slice(0, MAX_COCKPIT_TASK_TAB_MATCH_IDS) };
  }
  const parsed = cockpitTaskTabSchema.safeParse(normalized);
  if (!parsed.success) return { invalid: safeSchemaFailureReason(parsed.error.issues, TASK_TAB_FIELDS) };
  const tab = parsed.data;
  if (seenIds.has(tab.id)) return { invalid: 'duplicate tab id' };
  const { target } = tab;
  if (target.kind === 'page' && !entry.pages.some(page => target.path === page || target.path.startsWith(`${page}/`))) {
    return { invalid: 'tab page target is not owned by this plugin' };
  }
  if (target.kind === 'route' && !entry.paths.has(target.path)) {
    return { invalid: 'tab route target is not owned by this plugin' };
  }
  return { tab, matchTruncated };
}

function parseProviderTabs(
  entry: TaskTabEntry,
  rawTabs: unknown,
  servesCockpitLink?: (path: string, method?: string) => boolean,
): { tabs: CockpitTaskTab[]; truncated: boolean } | { invalid: string } {
  if (!Array.isArray(rawTabs)) return { invalid: 'must return an array' };
  let truncated = rawTabs.length > MAX_COCKPIT_TASK_TABS;
  const bounded = truncated ? rawTabs.slice(0, MAX_COCKPIT_TASK_TABS) : rawTabs;
  const tabs: CockpitTaskTab[] = [];
  const seenIds = new Set<string>();
  for (const raw of bounded) {
    const result = parseSingleTab(entry, raw, seenIds);
    if ('invalid' in result) return result;
    if (result.matchTruncated) truncated = true;
    const { tab } = result;
    if (tab.target.kind === 'route' && servesCockpitLink && !servesCockpitLink(tab.target.path)) {
      if (entry.definition.targetKind === 'artifact') truncated = true;
      continue;
    }
    seenIds.add(tab.id);
    tabs.push(tab);
  }
  return { tabs, truncated };
}

function checkTabEnabled(entry: TaskTabEntry, env: NodeJS.ProcessEnv): 'enabled' | 'disabled' | 'failed' {
  const { enabled, id } = entry.definition;
  if (!enabled) return 'enabled';
  return runPluginSeam<'enabled' | 'disabled' | 'failed'>(TASK_TABS_SEAM, id, () => {
    const show = enabled(env);
    if (isAsyncResult(show)) {
      warnPluginOnce(TASK_TABS_SEAM, id, entry.pluginName, 'enabled returned a Promise');
      return 'failed';
    }
    if (typeof show !== 'boolean') {
      warnPluginOnce(TASK_TABS_SEAM, id, entry.pluginName, 'enabled must return a boolean');
      return 'failed';
    }
    return show ? 'enabled' : 'disabled';
  }, 'failed', entry.pluginName ?? id);
}

const TABS_FAILED = Symbol('tabs-failed');

/** What one task tab evaluation reads besides the entries. */
type TaskTabEvaluation = [
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  servesCockpitLink: ((path: string, method?: string) => boolean) | undefined,
  timeoutMs: number,
];

export async function evaluateTaskTabs(...evaluation: TaskTabEvaluation): Promise<CockpitTaskTabGroup[]> {
  if (!cockpitTaskTabsRegistry.isSealed()) return [];
  return evaluateTaskTabEntries(cockpitTaskTabsRegistry.values(), ...evaluation);
}

/** The tab groups of `entries` for one task, in provider order. The plugin test kit passes one plugin's entries. */
export async function evaluateTaskTabEntries(
  entries: readonly TaskTabEntry[],
  ...[project, summary, env, servesCockpitLink, timeoutMs]: TaskTabEvaluation
): Promise<CockpitTaskTabGroup[]> {
  if (entries.length === 0) return [];
  const outcomes = await Promise.allSettled(sortedTabEntries(entries).map(async (entry) => {
    const state = checkTabEnabled(entry, env);
    if (state === 'disabled') return null;
    if (state === 'failed') return incompleteTabGroup(entry.definition);
    const { definition } = entry;
    const owner = entry.pluginName ?? definition.id;
    const rawTabs = await runPluginSeamAsync<unknown>(
      TASK_TABS_SEAM,
      definition.id,
      () => withPluginTimeout(Promise.resolve().then(() => definition.tabs(project, summary, env)), timeoutMs),
      TABS_FAILED,
      owner,
    );
    if (rawTabs === TABS_FAILED) return incompleteTabGroup(definition);
    const parsed = runPluginSeam(TASK_TABS_SEAM, definition.id, () => parseProviderTabs(entry, rawTabs, servesCockpitLink), null, owner);
    if (!parsed) return incompleteTabGroup(definition);
    if ('invalid' in parsed) {
      warnPluginOnce(TASK_TABS_SEAM, definition.id, entry.pluginName, parsed.invalid);
      return incompleteTabGroup(definition);
    }
    if (parsed.tabs.length === 0 && definition.targetKind !== 'artifact') return null;
    return buildTabGroup(definition, parsed.tabs, parsed.truncated ? { truncated: true } : undefined);
  }));
  const groups: CockpitTaskTabGroup[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled' && outcome.value !== null) groups.push(outcome.value);
  }
  return groups;
}

function actionHandler(entry: TaskActionEntry, id: string): ActionHandler | undefined {
  return entry.handlers && Object.hasOwn(entry.handlers, id) ? entry.handlers[id] : undefined;
}

function ownedActionItem(entry: TaskActionEntry, raw: unknown): CockpitTaskAction | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    warnPluginOnce(TASK_ACTIONS_SEAM, entry.id, entry.pluginName, 'action item must be an object');
    return null;
  }
  const rawAction = (raw as { action?: unknown }).action;
  const actionObj = typeof rawAction === 'object' && rawAction !== null && !Array.isArray(rawAction) ? rawAction : undefined;
  const candidate = { ...raw, action: actionObj ? { ...actionObj, providerId: entry.id } : rawAction };
  const parsed = cockpitTaskActionSchema.safeParse(candidate);
  if (!parsed.success) {
    warnPluginOnce(TASK_ACTIONS_SEAM, entry.id, entry.pluginName, safeSchemaFailureReason(parsed.error.issues, TASK_ACTION_FIELDS));
    return null;
  }
  const { action } = parsed.data;
  const owned = action.kind === 'dialog' ? entry.ownsDialog(action.componentId) : actionHandler(entry, action.actionId);
  if (!owned) {
    warnPluginOnce(
      TASK_ACTIONS_SEAM,
      entry.id,
      entry.pluginName,
      action.kind === 'dialog' ? 'dialog component is not owned by this plugin' : 'action handler is not registered by this plugin',
    );
    return null;
  }
  return parsed.data;
}

const registeredTaskActions = (): readonly TaskActionEntry[] => cockpitTaskActionsRegistry.isSealed() ? cockpitTaskActionsRegistry.values() : [];

/** The actions of `providers` for one task. The plugin test kit passes one plugin's providers. */
export async function evaluateTaskActions(
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  providers = registeredTaskActions(),
): Promise<CockpitTaskAction[]> {
  const entries = providers
    .filter(entry => isPlaceEnabled(TASK_ACTIONS_SEAM, entry.id, entry.enabled, env, entry.pluginName))
    .sort(byOrderAndId);
  const groups = await Promise.all(entries.map(entry => {
    const owner = entry.pluginName ?? entry.id;
    return runPluginSeamAsync<CockpitTaskAction[]>(TASK_ACTIONS_SEAM, entry.id, async () => {
      const rows = await withPluginTimeout(Promise.resolve(entry.actions(project, summary, env)), timeoutMs);
      if (!Array.isArray(rows)) {
        warnPluginOnce(TASK_ACTIONS_SEAM, entry.id, entry.pluginName, 'must return an array');
        return [];
      }
      const items: CockpitTaskAction[] = [];
      for (const row of rows) {
        const item = runPluginSeam(TASK_ACTIONS_SEAM, entry.id, () => ownedActionItem(entry, row), null, owner);
        if (item) items.push(item);
      }
      return items;
    }, [], owner);
  }));
  const unique = new Map<string, CockpitTaskAction>();
  for (const item of groups.flat().sort(byOrderAndId)) {
    if (!unique.has(item.id)) unique.set(item.id, item);
    if (unique.size === MAX_COCKPIT_TASK_ACTIONS) break;
  }
  return [...unique.values()];
}

export async function dispatchTaskAction(
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  actionId: string,
  request: CockpitTaskRequest,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  providers = registeredTaskActions(),
): Promise<'ok' | 'missing' | 'failed'> {
  const entry = providers.find(provider => provider.id === request.providerId);
  if (!entry || !isPlaceEnabled(TASK_ACTIONS_SEAM, entry.id, entry.enabled, env, entry.pluginName)) return 'missing';
  const execute = actionHandler(entry, actionId);
  if (!execute) return 'missing';
  return runPluginSeamAsync<'ok' | 'failed'>(TASK_ACTIONS_SEAM, entry.id, async () => {
    await withPluginTimeout(Promise.resolve(execute(project, summary, request.payload, env)), timeoutMs);
    return 'ok';
  }, 'failed', entry.pluginName ?? entry.id);
}

function parseTaskBadgeOutput(entry: TaskBadgeEntry, value: unknown): CockpitTaskBadge | null {
  const { id, order, pluginName } = entry;
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    warnPluginOnce(TASK_BADGES_SEAM, id, pluginName, 'must return an object or null');
    return null;
  }
  if ('id' in value || 'order' in value) {
    warnPluginOnce(TASK_BADGES_SEAM, id, pluginName, "must not set 'id' or 'order'");
    return null;
  }
  const parsed = cockpitTaskBadgeSchema.safeParse({ ...value, id, order });
  if (!parsed.success) {
    warnPluginOnce(TASK_BADGES_SEAM, id, pluginName, safeSchemaFailureReason(parsed.error.issues, TASK_BADGE_FIELDS));
    return null;
  }
  return parsed.data;
}

const registeredTaskBadges = (): readonly TaskBadgeEntry[] => cockpitTaskBadgesRegistry.isSealed() ? cockpitTaskBadgesRegistry.values() : [];

/** One result per provider; completion order cannot displace an earlier badge. The plugin test kit passes one plugin's providers. */
export async function evaluateTaskBadges(
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  providers = registeredTaskBadges(),
): Promise<CockpitTaskBadge[]> {
  const entries = [...providers].sort(byOrderAndId);
  const rows = await Promise.all(entries.map(entry => runPluginSeamAsync(TASK_BADGES_SEAM, entry.id, async () => {
    if (!isPlaceEnabled(TASK_BADGES_SEAM, entry.id, entry.enabled, env, entry.pluginName)) return null;
    const value = await withPluginTimeout(Promise.resolve(entry.describe(project, summary, env)), timeoutMs);
    return parseTaskBadgeOutput(entry, value);
  }, null, entry.pluginName ?? entry.id)));
  return rows.filter(row => row !== null).slice(0, MAX_COCKPIT_TASK_BADGES);
}

/**
 * Start every enabled task-tab provider's optional `watch(project, context)` demand hook.
 * Returns one idempotent disposer that stops every started watch isolated with `runPluginSeam`.
 */
export function startTaskTabWatches(
  project: ServerProjectHandle,
  context: ServerPluginContext,
  env: NodeJS.ProcessEnv,
): () => void {
  if (!cockpitTaskTabsRegistry.isSealed()) return () => undefined;
  const disposers: Array<{ id: string; pluginName?: string | undefined; stop: () => void }> = [];
  for (const entry of sortedTabEntries(cockpitTaskTabsRegistry.values())) {
    const { id, watch } = entry.definition;
    if (!watch || checkTabEnabled(entry, env) !== 'enabled') continue;
    runPluginSeam('Cockpit task tab watch', id, () => {
      const stop = watch(project, context);
      if (isAsyncResult(stop)) {
        warnPluginOnce('Cockpit task tab watch', id, entry.pluginName, 'watch returned a Promise');
        return;
      }
      if (typeof stop === 'function') disposers.push({ id, pluginName: entry.pluginName, stop });
    }, undefined, entry.pluginName ?? id);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    for (const { id, pluginName, stop } of disposers) {
      void runPluginSeamAsync('Cockpit task tab watch', id, () => Promise.resolve(stop()), undefined, pluginName ?? id);
    }
  };
}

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
import { createKeyedRegistry, runPluginSeam, runPluginSeamAsync, withPluginTimeout } from '../registry.ts';
import type { ServerPluginContext, ServerProjectHandle } from '../server-hook-registry.ts';
import {
  byOrderAndId,
  COCKPIT_PLACES_BOOT_HINT,
  DEFAULT_COCKPIT_TIMEOUT_MS,
  isAsyncResult,
  isPlaceEnabled,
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

type TaskTabEntry = {
  definition: CockpitTaskTabDefinition;
  paths: ReadonlySet<string>;
  pages: readonly string[];
};
type TaskActionEntry = CockpitTaskActionDefinition & { ownsDialog: (id: string) => boolean };

const TASK_ACTIONS_SEAM = 'Cockpit task actions';
const TASK_BADGES_SEAM = 'Cockpit task badges';

export const cockpitTaskTabsRegistry = createKeyedRegistry<string, TaskTabEntry>({
  name: 'Cockpit task tabs',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitTaskActionsRegistry = createKeyedRegistry<string, TaskActionEntry>({
  name: TASK_ACTIONS_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitTaskBadgesRegistry = createKeyedRegistry<string, CockpitTaskBadgeDefinition>({
  name: TASK_BADGES_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export function prepareTaskDetail(
  tabDefs: readonly CockpitTaskTabDefinition[],
  actionDefs: readonly CockpitTaskActionDefinition[],
  badgeDefs: readonly CockpitTaskBadgeDefinition[],
  paths: ReadonlySet<string>,
  pages: readonly string[],
  ownsDialog: (id: string) => boolean,
): () => void {
  const pendingTabs = new Map<string, TaskTabEntry>();
  for (const definition of tabDefs) {
    const result = taskTabSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task tab: ${result.error.message}`);
    const entry: TaskTabEntry = { definition: result.data, paths, pages };
    cockpitTaskTabsRegistry.check(result.data.id, entry);
    if (pendingTabs.has(result.data.id)) throw new Error(`Cockpit task tabs: the plugin registers '${result.data.id}' twice.`);
    pendingTabs.set(result.data.id, entry);
  }

  const pendingActions = new Map<string, TaskActionEntry>();
  for (const raw of actionDefs) {
    const entry = { ...taskActionSchema.parse(raw), ownsDialog };
    cockpitTaskActionsRegistry.check(entry.id, entry);
    if (pendingActions.has(entry.id)) throw new Error(`${TASK_ACTIONS_SEAM}: duplicate provider '${entry.id}'.`);
    pendingActions.set(entry.id, entry);
  }

  const pendingBadges = new Map<string, CockpitTaskBadgeDefinition>();
  for (const raw of badgeDefs) {
    const badge = taskBadgeSchema.parse(raw);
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

function sortedTabEntries(): TaskTabEntry[] {
  return cockpitTaskTabsRegistry.values().sort((a, b) => byOrderAndId(a.definition, b.definition));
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

function parseProviderTabs(
  entry: TaskTabEntry,
  rawTabs: unknown,
  servesCockpitLink?: (path: string, method?: string) => boolean,
): { tabs: CockpitTaskTab[]; truncated: boolean } | null {
  if (!Array.isArray(rawTabs)) return null;
  let truncated = rawTabs.length > MAX_COCKPIT_TASK_TABS;
  const bounded = truncated ? rawTabs.slice(0, MAX_COCKPIT_TASK_TABS) : rawTabs;
  const tabs: CockpitTaskTab[] = [];
  const seenIds = new Set<string>();
  for (const raw of bounded) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const candidate = raw as Record<string, unknown>;
    let normalized = candidate;
    if (Array.isArray(candidate.matchIds) && candidate.matchIds.length > MAX_COCKPIT_TASK_TAB_MATCH_IDS) {
      truncated = true;
      normalized = { ...candidate, matchIds: candidate.matchIds.slice(0, MAX_COCKPIT_TASK_TAB_MATCH_IDS) };
    }
    const parsed = cockpitTaskTabSchema.safeParse(normalized);
    if (!parsed.success) return null;
    const tab = parsed.data;
    if (seenIds.has(tab.id)) return null;
    const { target } = tab;
    if (target.kind === 'page' && !entry.pages.some(page => target.path === page || target.path.startsWith(`${page}/`))) {
      return null;
    }
    if (target.kind === 'route') {
      if (!entry.paths.has(target.path)) return null;
      if (servesCockpitLink && !servesCockpitLink(target.path)) {
        if (entry.definition.targetKind === 'artifact') truncated = true;
        continue;
      }
    }
    seenIds.add(tab.id);
    tabs.push(tab);
  }
  return { tabs, truncated };
}

function checkTabEnabled(entry: TaskTabEntry, env: NodeJS.ProcessEnv): 'enabled' | 'disabled' | 'failed' {
  const { enabled, id } = entry.definition;
  if (!enabled) return 'enabled';
  return runPluginSeam<'enabled' | 'disabled' | 'failed'>('Cockpit task tab', id, () => {
    const show = enabled(env);
    if (isAsyncResult(show)) {
      console.warn(`Cockpit task tab '${id}' enabled returned a Promise`);
      return 'failed';
    }
    return show === true ? 'enabled' : 'disabled';
  }, 'failed');
}

const TABS_FAILED = Symbol('tabs-failed');

export async function evaluateTaskTabs(
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  servesCockpitLink: ((path: string, method?: string) => boolean) | undefined,
  timeoutMs: number,
): Promise<CockpitTaskTabGroup[]> {
  if (!cockpitTaskTabsRegistry.isSealed()) return [];
  const entries = sortedTabEntries();
  if (entries.length === 0) return [];
  const outcomes = await Promise.allSettled(entries.map(async (entry) => {
    const state = checkTabEnabled(entry, env);
    if (state === 'disabled') return null;
    if (state === 'failed') return incompleteTabGroup(entry.definition);
    const { definition } = entry;
    const rawTabs = await runPluginSeamAsync<unknown>(
      'Cockpit task tab',
      definition.id,
      () => withPluginTimeout(Promise.resolve().then(() => definition.tabs(project, summary, env)), timeoutMs),
      TABS_FAILED,
    );
    if (rawTabs === TABS_FAILED) return incompleteTabGroup(definition);
    const parsed = runPluginSeam('Cockpit task tab', definition.id, () => parseProviderTabs(entry, rawTabs, servesCockpitLink), null);
    if (!parsed) {
      console.warn(`Cockpit task tab '${definition.id}' returned invalid tabs`);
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

function ownedActionItem(entry: TaskActionEntry, raw: ActionItem): CockpitTaskAction | null {
  const candidate = { ...raw, action: { ...raw?.action, providerId: entry.id } };
  const parsed = cockpitTaskActionSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const { action } = parsed.data;
  const owned = action.kind === 'dialog' ? entry.ownsDialog(action.componentId) : actionHandler(entry, action.actionId);
  return owned ? parsed.data : null;
}

export async function evaluateTaskActions(
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CockpitTaskAction[]> {
  if (!cockpitTaskActionsRegistry.isSealed()) return [];
  const entries = cockpitTaskActionsRegistry.values()
    .filter(entry => isPlaceEnabled(TASK_ACTIONS_SEAM, entry.id, entry.enabled, env))
    .sort(byOrderAndId);
  const groups = await Promise.all(entries.map(entry => runPluginSeamAsync<CockpitTaskAction[]>(TASK_ACTIONS_SEAM, entry.id, async () => {
    const rows = await withPluginTimeout(Promise.resolve(entry.actions(project, summary, env)), timeoutMs);
    if (!Array.isArray(rows)) return [];
    const items: CockpitTaskAction[] = [];
    for (const row of rows) {
      const item = runPluginSeam(TASK_ACTIONS_SEAM, entry.id, () => ownedActionItem(entry, row), null);
      if (item) items.push(item);
    }
    return items;
  }, [])));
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
): Promise<'ok' | 'missing' | 'failed'> {
  const entry = cockpitTaskActionsRegistry.isSealed() && cockpitTaskActionsRegistry.get(request.providerId);
  if (!entry || !isPlaceEnabled(TASK_ACTIONS_SEAM, entry.id, entry.enabled, env)) return 'missing';
  const execute = actionHandler(entry, actionId);
  if (!execute) return 'missing';
  return runPluginSeamAsync<'ok' | 'failed'>(TASK_ACTIONS_SEAM, entry.id, async () => {
    await withPluginTimeout(Promise.resolve(execute(project, summary, request.payload, env)), timeoutMs);
    return 'ok';
  }, 'failed');
}

/** One result per provider; completion order cannot displace an earlier badge. */
export async function evaluateTaskBadges(
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskSummary>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CockpitTaskBadge[]> {
  if (!cockpitTaskBadgesRegistry.isSealed()) return [];
  const entries = cockpitTaskBadgesRegistry.values().sort(byOrderAndId);
  const rows = await Promise.all(entries.map(({ id, order, enabled, describe }) => runPluginSeamAsync(TASK_BADGES_SEAM, id, async () => {
    if (!isPlaceEnabled(TASK_BADGES_SEAM, id, enabled, env)) return null;
    const value = await withPluginTimeout(Promise.resolve(describe(project, summary, env)), timeoutMs);
    if (!value || 'id' in value || 'order' in value) return null;
    return cockpitTaskBadgeSchema.safeParse({ ...value, id, order }).data ?? null;
  }, null)));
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
  const disposers: Array<{ id: string; stop: () => void }> = [];
  for (const entry of sortedTabEntries()) {
    const { id, watch } = entry.definition;
    if (!watch || checkTabEnabled(entry, env) !== 'enabled') continue;
    runPluginSeam('Cockpit task tab watch', id, () => {
      const stop = watch(project, context);
      if (isAsyncResult(stop)) {
        console.warn(`Cockpit task tab watch '${id}' returned a Promise`);
        return;
      }
      if (typeof stop === 'function') disposers.push({ id, stop });
    }, undefined);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    for (const { id, stop } of disposers) {
      void runPluginSeamAsync('Cockpit task tab watch', id, () => Promise.resolve(stop()), undefined);
    }
  };
}

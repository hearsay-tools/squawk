import { z } from 'zod';
import {
  cockpitItemIdSchema,
  cockpitTaskTabGroupSchema,
  cockpitTaskTabSchema,
  MAX_COCKPIT_TASK_TAB_MATCH_IDS,
  MAX_COCKPIT_TASK_TABS,
  type CockpitTaskTab,
  type CockpitTaskTabGroup,
} from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';
import type { ServerPluginContext, ServerProjectHandle } from './server-hook-registry.ts';

export const COCKPIT_TASK_TAB_TIMEOUT_MS = 5_000;

export interface CockpitTaskTabRunSummary {
  readonly id: string;
  readonly status: string;
  readonly archived: boolean;
  readonly automationId?: string | undefined;
}

export interface CockpitTaskTabDefinition {
  id: string;
  order: number;
  groupLabel?: string | undefined;
  icon?: string | undefined;
  targetKind?: 'artifact' | undefined;
  enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  tabs: (
    project: ServerProjectHandle,
    run: Readonly<CockpitTaskTabRunSummary>,
    env: NodeJS.ProcessEnv,
  ) => readonly CockpitTaskTab[] | Promise<readonly CockpitTaskTab[]>;
  watch?: ((
    project: ServerProjectHandle,
    context: ServerPluginContext,
  ) => (() => void) | void) | undefined;
}

type TaskTabEntry = {
  definition: CockpitTaskTabDefinition;
  paths: ReadonlySet<string>;
  pages: readonly string[];
};

export function isSyncFunction(value: unknown): boolean {
  return typeof value === 'function' && value.constructor?.name !== 'AsyncFunction';
}

// A non-async function can still return a promise. Consume its rejection before omitting the item.
export function isAsyncResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('then' in value) || typeof value.then !== 'function') return false;
  void Promise.resolve(value).catch(() => undefined);
  return true;
}

export function freezeTaskSummary<T extends CockpitTaskTabRunSummary>(run: T): Readonly<CockpitTaskTabRunSummary> {
  const { id, status, archived, automationId } = run;
  return Object.freeze({ id, status, archived, automationId });
}

const taskTabSchema = z.strictObject({
  id: cockpitItemIdSchema,
  order: z.int(),
  groupLabel: cockpitTaskTabGroupSchema.shape.label,
  icon: cockpitTaskTabGroupSchema.shape.icon,
  targetKind: cockpitTaskTabGroupSchema.shape.targetKind,
  enabled: z.custom<NonNullable<CockpitTaskTabDefinition['enabled']>>(isSyncFunction, 'expected synchronous enabled function').optional(),
  tabs: z.custom<CockpitTaskTabDefinition['tabs']>(value => typeof value === 'function', 'expected tabs function'),
  watch: z.custom<NonNullable<CockpitTaskTabDefinition['watch']>>(isSyncFunction, 'expected synchronous watch function').optional(),
});

const taskTabs = createKeyedRegistry<string, TaskTabEntry>({
  name: 'Cockpit task tabs',
  bootHint: 'Call sealCockpitItems() at boot.',
});

export function stageTaskTabs(
  definitions: readonly CockpitTaskTabDefinition[],
  paths: ReadonlySet<string>,
  pages: readonly string[],
): Map<string, TaskTabEntry> {
  const pending = new Map<string, TaskTabEntry>();
  for (const definition of definitions) {
    const result = taskTabSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task tab: ${result.error.message}`);
    const entry: TaskTabEntry = { definition: result.data, paths, pages };
    taskTabs.check(result.data.id, entry);
    if (pending.has(result.data.id)) throw new Error(`Cockpit task tabs: the plugin registers '${result.data.id}' twice.`);
    pending.set(result.data.id, entry);
  }
  return pending;
}

export function commitTaskTabs(pending: ReadonlyMap<string, TaskTabEntry>): void {
  for (const [id, entry] of pending) taskTabs.register(id, entry);
}

export function sealTaskTabs(): void {
  taskTabs.seal();
}

function sortedEntries(): TaskTabEntry[] {
  return taskTabs.values().sort(
    (a, b) => a.definition.order - b.definition.order
      || (a.definition.id < b.definition.id ? -1 : Number(a.definition.id > b.definition.id)),
  );
}

function buildGroup(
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

function incompleteGroup(definition: CockpitTaskTabDefinition): CockpitTaskTabGroup | null {
  return definition.targetKind === 'artifact' ? buildGroup(definition, [], { incomplete: true }) : null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, id: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  }).catch(error => {
    throw error instanceof Error ? error : new Error(`Cockpit task tab '${id}' failed: ${String(error)}`);
  });
}

function parseProviderTabs(
  entry: TaskTabEntry,
  rawTabs: unknown,
  servesCockpitLink?: (path: string) => boolean,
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
      if (servesCockpitLink && !servesCockpitLink(target.path)) continue;
    }
    seenIds.add(tab.id);
    tabs.push(tab);
  }
  return { tabs, truncated };
}

function checkEnabled(entry: TaskTabEntry, env: NodeJS.ProcessEnv): 'enabled' | 'disabled' | 'failed' {
  const { enabled, id } = entry.definition;
  if (!enabled) return 'enabled';
  try {
    const show = enabled(env);
    if (isAsyncResult(show)) {
      console.warn(`Cockpit task tab '${id}' enabled returned a Promise`);
      return 'failed';
    }
    return show === true ? 'enabled' : 'disabled';
  } catch (error) {
    console.warn(`Cockpit task tab '${id}' failed:`, error instanceof Error ? error.message : String(error));
    return 'failed';
  }
}

async function evaluateTaskTabProvider(
  entry: TaskTabEntry,
  project: ServerProjectHandle,
  summary: Readonly<CockpitTaskTabRunSummary>,
  env: NodeJS.ProcessEnv,
  servesCockpitLink: ((path: string) => boolean) | undefined,
  timeoutMs: number,
): Promise<CockpitTaskTabGroup | null> {
  const { definition } = entry;
  let rawTabs: unknown;
  try {
    rawTabs = await withTimeout(
      Promise.resolve().then(() => definition.tabs(project, summary, env)),
      timeoutMs,
      definition.id,
    );
  } catch (error) {
    console.warn(`Cockpit task tab '${definition.id}' failed:`, error instanceof Error ? error.message : String(error));
    return incompleteGroup(definition);
  }
  const parsed = parseProviderTabs(entry, rawTabs, servesCockpitLink);
  if (!parsed) {
    console.warn(`Cockpit task tab '${definition.id}' returned invalid tabs`);
    return incompleteGroup(definition);
  }
  if (parsed.tabs.length === 0 && definition.targetKind !== 'artifact') return null;
  return buildGroup(definition, parsed.tabs, parsed.truncated ? { truncated: true } : undefined);
}

/**
 * Evaluate every enabled task-tab provider for one run in parallel, isolating throws, timeouts,
 * and invalid data per provider. `targetKind: 'artifact'` providers always emit a group when
 * enabled (with `incomplete: true` on failure) so the cockpit can distinguish an active artifact
 * provider from an absent plugin or a degraded read.
 */
export async function cockpitTaskTabGroups(
  project: ServerProjectHandle,
  run: CockpitTaskTabRunSummary,
  env: NodeJS.ProcessEnv,
  servesCockpitLink?: (path: string) => boolean,
  timeoutMs = COCKPIT_TASK_TAB_TIMEOUT_MS,
): Promise<CockpitTaskTabGroup[]> {
  if (!taskTabs.isSealed()) return [];
  const entries = sortedEntries();
  if (entries.length === 0) return [];
  const summary = freezeTaskSummary(run);
  const outcomes = await Promise.allSettled(entries.map(async (entry) => {
    const state = checkEnabled(entry, env);
    if (state === 'disabled') return null;
    if (state === 'failed') return incompleteGroup(entry.definition);
    return evaluateTaskTabProvider(entry, project, summary, env, servesCockpitLink, timeoutMs);
  }));
  const groups: CockpitTaskTabGroup[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled' && outcome.value !== null) groups.push(outcome.value);
  }
  return groups;
}

/**
 * Start every enabled task-tab provider's optional `watch(project, context)` demand hook.
 * Returns one idempotent disposer that stops every started watch isolated with `runPluginSeam`.
 */
export function startCockpitTaskTabWatches(
  project: ServerProjectHandle,
  context: ServerPluginContext,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  if (!taskTabs.isSealed()) return () => undefined;
  const disposers: Array<{ id: string; stop: () => void }> = [];
  for (const entry of sortedEntries()) {
    const { id, watch } = entry.definition;
    if (!watch || checkEnabled(entry, env) !== 'enabled') continue;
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
      runPluginSeam('Cockpit task tab watch', id, () => { stop(); }, undefined);
    }
  };
}

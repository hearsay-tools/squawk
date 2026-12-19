import { z } from 'zod';
import {
  cockpitItemIdSchema,
  cockpitTaskFilterItemSchema,
  cockpitTaskRowLabelSchema,
  MAX_COCKPIT_TASK_FILTERS,
  MAX_COCKPIT_TASK_ROW_LABELS,
  type CockpitTaskFilterItem,
  type CockpitTaskRowLabel,
} from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry, runPluginSeam } from '../registry.ts';
import {
  byOrderAndId,
  COCKPIT_PLACES_BOOT_HINT,
  freezeTaskSummary,
  isAsyncResult,
  isPlaceEnabled,
  syncFunction,
  type CockpitTaskInput,
  type CockpitTaskSummary,
} from './primitives.ts';

export { MAX_COCKPIT_TASK_FILTERS };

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

export interface CockpitTaskRunProjection {
  cockpitFilters?: string[];
  cockpitFilterUnknown?: true;
  cockpitRowLabels?: CockpitTaskRowLabel[];
}

export interface CockpitTaskListBatch {
  /** True when at least one enabled row-label provider returned a resolver for this project batch. */
  readonly hasProviders: boolean;
  /** O(1) per-row combined projection (active filters + prepared row labels). */
  projectRun(run: CockpitTaskInput): CockpitTaskRunProjection;
  /** Strips stale cockpit projection keys and applies fresh projections (plus optional extra fields), keeping identity when unchanged. */
  applyToSummary<T extends CockpitTaskInput & {
    cockpitFilters?: string[] | undefined;
    cockpitFilterUnknown?: boolean | undefined;
    cockpitRowLabels?: CockpitTaskRowLabel[] | undefined;
  }>(summary: T, extra?: Partial<T>): T;
  /** O(1) per-row label projection. */
  projectRowLabels(run: CockpitTaskInput): CockpitTaskRowLabel[] | undefined;
  /** Searchable row-label text (`!sidebarOnly`, preferring `searchText ?? text`). */
  searchTerms(run: CockpitTaskInput): string[];
  /** Bulk-route filter predicate (`undefined` => no filter, `'direct'` => none matched, `<id>` => matched or `null`). */
  filterPredicate(filter: string | undefined): ((run: CockpitTaskSummary) => boolean) | undefined | null;
}

const taskFilterSchema = cockpitTaskFilterItemSchema.extend({
  enabled: syncFunction<NonNullable<CockpitTaskFilterDefinition['enabled']>>('expected synchronous enabled function').optional(),
  matches: syncFunction<CockpitTaskFilterDefinition['matches']>('expected synchronous matches function'),
});

const taskRowLabelSchema = z.strictObject({
  id: cockpitItemIdSchema,
  order: z.int(),
  enabled: syncFunction<NonNullable<CockpitTaskRowLabelDefinition['enabled']>>('expected synchronous enabled function').optional(),
  prepare: syncFunction<CockpitTaskRowLabelDefinition['prepare']>('expected synchronous prepare function'),
});

type TaskFilterEntry = {
  item: CockpitTaskFilterItem;
  enabled: CockpitTaskFilterDefinition['enabled'];
  matches: CockpitTaskFilterDefinition['matches'];
};

type TaskRowLabelEntry = {
  definition: CockpitTaskRowLabelDefinition;
  pluginName?: string | undefined;
};

type PreparedRowLabelResolver = {
  id: string;
  pluginName: string | undefined;
  resolve: CockpitTaskRowLabelResolver;
};

export const cockpitTaskFiltersRegistry = createKeyedRegistry<string, TaskFilterEntry>({
  name: 'Cockpit task filters',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitTaskRowLabelsRegistry = createKeyedRegistry<string, TaskRowLabelEntry>({
  name: 'Cockpit task row labels',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export function prepareTaskListPlaces(
  filterDefs: readonly CockpitTaskFilterDefinition[],
  rowLabelDefs: readonly CockpitTaskRowLabelDefinition[],
  pluginName?: string,
): () => void {
  const pendingFilters = new Map<string, TaskFilterEntry>();
  for (const definition of filterDefs) {
    const result = taskFilterSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task filter: ${result.error.message}`);
    const { enabled, matches, ...item } = result.data;
    const entry: TaskFilterEntry = { item, enabled, matches };
    cockpitTaskFiltersRegistry.check(item.id, entry);
    if (pendingFilters.has(item.id)) throw new Error(`Cockpit task filters: the plugin registers '${item.id}' twice.`);
    pendingFilters.set(item.id, entry);
  }
  if (cockpitTaskFiltersRegistry.peekKeys().length + pendingFilters.size > MAX_COCKPIT_TASK_FILTERS) {
    throw new Error(`Cockpit task filters: at most ${MAX_COCKPIT_TASK_FILTERS} filters per host.`);
  }

  const pendingRowLabels = new Map<string, TaskRowLabelEntry>();
  for (const definition of rowLabelDefs) {
    const result = taskRowLabelSchema.safeParse(definition);
    if (!result.success) throw new Error(`Cockpit task row label: ${result.error.message}`);
    const entry: TaskRowLabelEntry = { definition: result.data, pluginName };
    cockpitTaskRowLabelsRegistry.check(result.data.id, entry);
    if (pendingRowLabels.has(result.data.id)) throw new Error(`Cockpit task row labels: the plugin registers '${result.data.id}' twice.`);
    pendingRowLabels.set(result.data.id, entry);
  }

  return () => {
    for (const [id, entry] of pendingFilters) cockpitTaskFiltersRegistry.register(id, entry);
    for (const [id, entry] of pendingRowLabels) cockpitTaskRowLabelsRegistry.register(id, entry);
  };
}

function activeTaskFilters(env: NodeJS.ProcessEnv): readonly TaskFilterEntry[] {
  if (!cockpitTaskFiltersRegistry.isSealed()) return [];
  const visible: TaskFilterEntry[] = [];
  for (const entry of cockpitTaskFiltersRegistry.values()) {
    if (isPlaceEnabled('Cockpit task filter', entry.item.id, entry.enabled, env)) visible.push(entry);
  }
  return visible
    .sort((a, b) => byOrderAndId(a.item, b.item))
    .slice(0, MAX_COCKPIT_TASK_FILTERS);
}

export function taskFiltersHealth(env: NodeJS.ProcessEnv): { cockpitTaskFilters?: CockpitTaskFilterItem[] } {
  const filters = activeTaskFilters(env).map(entry => structuredClone(entry.item));
  return filters.length ? { cockpitTaskFilters: filters } : {};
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

function prepareResolvers(project: CockpitTaskRowLabelProject, env: NodeJS.ProcessEnv): readonly PreparedRowLabelResolver[] {
  if (!cockpitTaskRowLabelsRegistry.isSealed()) return [];
  const active: TaskRowLabelEntry[] = [];
  for (const entry of cockpitTaskRowLabelsRegistry.values()) {
    if (isPlaceEnabled('Cockpit task row label', entry.definition.id, entry.definition.enabled, env)) active.push(entry);
  }
  if (active.length === 0) return [];
  active.sort((a, b) => byOrderAndId(a.definition, b.definition));
  const frozenProject: Readonly<CockpitTaskRowLabelProject> = Object.freeze({
    id: project.id,
    root: project.root,
    dataDir: project.dataDir,
  });
  const resolvers: PreparedRowLabelResolver[] = [];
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
  return resolvers;
}

const RESOLVERS_SYM = Symbol('cockpit-task-list-resolvers');

type InternalTaskListBatch = CockpitTaskListBatch & {
  readonly [RESOLVERS_SYM]: readonly PreparedRowLabelResolver[];
};

function isTaskListBatch(target: CockpitTaskRowLabelProject | CockpitTaskListBatch | undefined): target is CockpitTaskListBatch {
  return target !== undefined && 'projectRun' in target;
}

export function createTaskListBatch(
  target: CockpitTaskRowLabelProject | CockpitTaskListBatch | undefined,
  env: NodeJS.ProcessEnv,
): CockpitTaskListBatch {
  const active = activeTaskFilters(env);
  const customBatch = isTaskListBatch(target) && !(RESOLVERS_SYM in target) ? target : undefined;
  const resolvers = isTaskListBatch(target)
    ? ((target as Partial<InternalTaskListBatch>)[RESOLVERS_SYM] ?? [])
    : (target ? prepareResolvers(target, env) : []);

  const projectRowLabels = (run: CockpitTaskInput): CockpitTaskRowLabel[] | undefined => {
    if (customBatch) return customBatch.projectRowLabels(run);
    if (resolvers.length === 0) return undefined;
    const summary = freezeTaskSummary(run);
    const labels: CockpitTaskRowLabel[] = [];
    for (const { id, pluginName, resolve } of resolvers) {
      if (labels.length >= MAX_COCKPIT_TASK_ROW_LABELS) break;
      runPluginSeam('Cockpit task row label', id, () => {
        const label = projectRowLabelOutput(id, pluginName, resolve(summary));
        if (label) labels.push(label);
      }, undefined);
    }
    return labels.length > 0 ? labels : undefined;
  };

  const projectFilters = (summary: Readonly<CockpitTaskSummary>): { cockpitFilters?: string[]; cockpitFilterUnknown?: true } => {
    if (active.length === 0) return {};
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
  };

  const projectRun = (run: CockpitTaskInput): CockpitTaskRunProjection => {
    const summary = freezeTaskSummary(run);
    const filters = projectFilters(summary);
    const cockpitRowLabels = projectRowLabels(summary);
    return {
      ...filters,
      ...(cockpitRowLabels ? { cockpitRowLabels } : {}),
    };
  };

  const batch: InternalTaskListBatch = {
    [RESOLVERS_SYM]: resolvers,
    hasProviders: customBatch ? customBatch.hasProviders : resolvers.length > 0,
    projectRun,
    applyToSummary(summary, extra) {
      const projected = projectRun(summary);
      const hasExtra = extra !== undefined && Object.keys(extra).length > 0;
      if (!hasExtra && !projected.cockpitFilters && !projected.cockpitFilterUnknown && !projected.cockpitRowLabels) {
        if (
          summary.cockpitFilters === undefined
          && summary.cockpitFilterUnknown === undefined
          && summary.cockpitRowLabels === undefined
        ) return summary as never;
        const { cockpitFilters: _filters, cockpitFilterUnknown: _unknown, cockpitRowLabels: _labels, ...rest } = summary;
        return rest as never;
      }
      const { cockpitFilters: _filters, cockpitFilterUnknown: _unknown, cockpitRowLabels: _labels, ...base } = summary;
      return {
        ...base,
        ...(hasExtra ? extra : {}),
        ...projected,
      } as never;
    },
    projectRowLabels,
    searchTerms(run) {
      return projectRowLabels(run)
        ?.filter(label => !label.sidebarOnly)
        .map(label => label.searchText ?? label.text) ?? [];
    },
    filterPredicate(filter) {
      if (filter === undefined) return undefined;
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
    },
  };
  return batch;
}

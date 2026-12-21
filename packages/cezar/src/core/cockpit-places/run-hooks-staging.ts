import { z } from 'zod';
import {
  cockpitItemIdSchema,
  cockpitNewTaskOptionSchema,
  MAX_COCKPIT_NEW_TASK_OPTIONS,
  type CockpitNewTaskOption,
} from '@open-mercato/cezar-contract/cockpit-items';
import { runPluginSeamAsync, warnPluginOnce, withPluginTimeout } from '../registry.ts';
import {
  assertLegacyNotifyOptionOwnership,
  isAllowedLegacyWebhookEventType,
  isLegacyWebhookEventType,
} from './legacy-webhooks-compat.ts';
import { byOrderAndId, isPlaceEnabled, safeSchemaFailureReason, syncFunction } from './primitives.ts';
import {
  NEW_TASK_OPTIONS_SEAM,
  newTaskOptionProviders,
  type NewTaskOptionProject,
  type RegisteredNewTaskOptionEntry,
} from './run-options.ts';
import {
  TRANSCRIPT_EVENTS_SEAM,
  transcriptEventsById,
  transcriptEventsByType,
  type RegisteredTranscriptEventEntry,
  type TranscriptEventTranslator,
} from './transcript.ts';

type MaybePromise<T> = T | Promise<T>;
const optionIdentity = cockpitNewTaskOptionSchema.pick({ id: true, order: true, group: true });
const optionDescription = cockpitNewTaskOptionSchema.omit({ id: true, order: true, group: true });
type DescribeOption = (project: NewTaskOptionProject, env: NodeJS.ProcessEnv) => MaybePromise<z.infer<typeof optionDescription> | null>;
type ValidateOption = (project: NewTaskOptionProject, value: boolean, env: NodeJS.ProcessEnv) => MaybePromise<{ error: string } | undefined>;

const newTaskOptionDefinitionSchema = optionIdentity.extend({
  enabled: syncFunction<(env: NodeJS.ProcessEnv) => boolean>().optional(),
  describe: z.custom<DescribeOption>(fn => typeof fn === 'function'),
  validate: z.custom<ValidateOption>(fn => typeof fn === 'function').optional(),
});

export type CockpitNewTaskOptionDefinition = z.infer<typeof newTaskOptionDefinitionSchema>;

const transcriptEventDefinitionSchema = z.strictObject({
  id: cockpitItemIdSchema,
  eventTypes: z.array(cockpitItemIdSchema).min(1).max(32),
  createTranslator: syncFunction<() => TranscriptEventTranslator>(),
});

export type CockpitTranscriptEventDefinition = z.infer<typeof transcriptEventDefinitionSchema>;

const CORE_EVENT_PREFIXES = /^(?:ask|card|permission|session|turn|item|usage|plan|preview|cockpit|run|step|tool|agent|task|worker|supervisor|thread|message|model|provider|context|response|input)\./;
const PLUGIN_EVENT_PATTERN = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/;

const OPTION_DESCRIPTION_FIELDS = new Set(Object.keys(optionDescription.shape));

export function prepareRunHookPlaces(
  optionDefs: readonly CockpitNewTaskOptionDefinition[],
  transcriptDefs: readonly CockpitTranscriptEventDefinition[],
  bundledFeature?: string,
  pluginName?: string,
): () => void {
  const pendingOptions = new Map<string, RegisteredNewTaskOptionEntry>();
  for (const raw of optionDefs) {
    const entry: RegisteredNewTaskOptionEntry = { ...newTaskOptionDefinitionSchema.parse(raw), bundledFeature, pluginName };
    assertLegacyNotifyOptionOwnership(NEW_TASK_OPTIONS_SEAM, entry.id, bundledFeature);
    newTaskOptionProviders.check(entry.id, entry);
    if (pendingOptions.has(entry.id)) throw new Error(`${NEW_TASK_OPTIONS_SEAM}: duplicate option '${entry.id}'.`);
    pendingOptions.set(entry.id, entry);
  }

  const seenIds = new Set<string>();
  const seenTypes = new Set<string>();
  const pendingTranscripts: RegisteredTranscriptEventEntry[] = transcriptDefs.map(raw => ({
    ...transcriptEventDefinitionSchema.parse(raw),
    pluginName,
  }));
  for (const entry of pendingTranscripts) {
    transcriptEventsById.check(entry.id, entry);
    if (seenIds.has(entry.id)) throw Error(`${TRANSCRIPT_EVENTS_SEAM}: duplicate '${entry.id}'`);
    seenIds.add(entry.id);
    for (const type of entry.eventTypes) {
      const invalid = isLegacyWebhookEventType(type)
        ? !isAllowedLegacyWebhookEventType(type, bundledFeature)
        : CORE_EVENT_PREFIXES.test(type) || !PLUGIN_EVENT_PATTERN.test(type);
      if (invalid) throw Error(`${TRANSCRIPT_EVENTS_SEAM}: reserved or invalid event '${type}'`);
      transcriptEventsByType.check(type, entry);
      if (seenTypes.has(type)) throw Error(`${TRANSCRIPT_EVENTS_SEAM}: duplicate event '${type}'`);
      seenTypes.add(type);
    }
  }

  return () => {
    for (const [id, entry] of pendingOptions) newTaskOptionProviders.register(id, entry);
    for (const entry of pendingTranscripts) {
      transcriptEventsById.register(entry.id, entry);
      for (const type of entry.eventTypes) transcriptEventsByType.register(type, entry);
    }
  };
}

function projectView({ id, root, home }: NewTaskOptionProject): NewTaskOptionProject {
  return Object.freeze({ id, root, home });
}

export async function listNewTaskOptions(
  project: NewTaskOptionProject,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CockpitNewTaskOption[]> {
  if (!newTaskOptionProviders.isSealed()) return [];
  const entries = newTaskOptionProviders.values()
    .filter(entry => isPlaceEnabled(NEW_TASK_OPTIONS_SEAM, entry.id, entry.enabled, env, entry.pluginName));
  const rows = await Promise.all(entries.map(entry => runPluginSeamAsync(NEW_TASK_OPTIONS_SEAM, entry.id, async () => {
    const raw = await withPluginTimeout(Promise.resolve(entry.describe(projectView(project), env)), timeoutMs);
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      warnPluginOnce(NEW_TASK_OPTIONS_SEAM, entry.id, entry.pluginName, 'must return an object or null');
      return null;
    }
    const parsed = optionDescription.safeParse(raw);
    if (!parsed.success) {
      warnPluginOnce(NEW_TASK_OPTIONS_SEAM, entry.id, entry.pluginName, safeSchemaFailureReason(parsed.error.issues, OPTION_DESCRIPTION_FIELDS));
      return null;
    }
    const { id, order, group } = entry;
    return { ...parsed.data, id, order, group };
  }, null, entry.pluginName ?? entry.id)));
  return rows
    .filter((row): row is CockpitNewTaskOption => row !== null)
    .sort(byOrderAndId)
    .slice(0, MAX_COCKPIT_NEW_TASK_OPTIONS);
}

export async function validateNewTaskOptions(
  project: NewTaskOptionProject,
  options: Record<string, boolean> | undefined,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ error: string; status: 400 } | undefined> {
  const results = await Promise.all(Object.entries(options ?? {}).map(async ([id, value]) => {
    const entry = newTaskOptionProviders.isSealed() && newTaskOptionProviders.get(id);
    if (!entry || !isPlaceEnabled(NEW_TASK_OPTIONS_SEAM, id, entry.enabled, env, entry.pluginName)) return `Unknown task option: ${id}`;
    return runPluginSeamAsync<string | undefined>(NEW_TASK_OPTIONS_SEAM, id, async () => {
      const result = await withPluginTimeout(Promise.resolve(entry.validate?.(projectView(project), value, env)), timeoutMs);
      if (result === undefined) return undefined;
      const error = typeof result === 'object' && result !== null ? (result as { error?: unknown }).error : undefined;
      if (typeof error === 'string' && error.length > 0) return error;
      warnPluginOnce(NEW_TASK_OPTIONS_SEAM, id, entry.pluginName, 'validate must return { error } or undefined');
      return `Invalid task option: ${id}`;
    }, `Invalid task option: ${id}`, entry.pluginName ?? id);
  }));
  const error = results.find(result => result !== undefined);
  return error ? { error, status: 400 as const } : undefined;
}

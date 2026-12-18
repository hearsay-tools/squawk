import { newTaskOptionProviders as providers } from './cockpit-items.ts';
import { z } from 'zod';
import { cockpitNewTaskOptionSchema, MAX_COCKPIT_NEW_TASK_OPTIONS, type CockpitNewTaskOption } from '@open-mercato/cezar-contract/cockpit-items';
import type { ServerProjectHandle } from './server-hook-registry.ts';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { runPluginSeam, runPluginSeamAsync, withPluginTimeout } from './registry.ts';

type Project = Pick<ServerProjectHandle, 'id' | 'root' | 'home'>;
type Env = NodeJS.ProcessEnv;
type MaybePromise<T> = T | Promise<T>;
const identity = cockpitNewTaskOptionSchema.pick({ id: true, order: true, group: true });
const description = cockpitNewTaskOptionSchema.omit({ id: true, order: true, group: true });
const initialFields = z.strictObject({ notify: z.boolean().optional() });
type Describe = (project: Project, env: Env) => MaybePromise<z.infer<typeof description> | null>;
type Validate = (project: Project, value: boolean, env: Env) => MaybePromise<{ error: string } | undefined>;
const definition = identity.extend({
  enabled: z.custom<(env: Env) => boolean>(isSyncFunction).optional(),
  describe: z.custom<Describe>(fn => typeof fn === 'function'),
  validate: z.custom<Validate>(fn => typeof fn === 'function').optional(),
  onRunStart: z.custom<(value: boolean) => z.infer<typeof initialFields>>(isSyncFunction).optional(),
});
export type CockpitNewTaskOptionDefinition = z.infer<typeof definition>;
export type NewTaskOptionEntry = CockpitNewTaskOptionDefinition & { bundledFeature: string | undefined };
const seam = 'Cockpit new-task options';
const timeout = 5_000;

function ownsNotification(entry: NewTaskOptionEntry) {
  return entry.id === 'notify' && entry.bundledFeature === 'webhooks';
}

export function prepareNewTaskOptions(definitions: CockpitNewTaskOptionDefinition[], bundledFeature?: string) {
  const pending = new Map<string, NewTaskOptionEntry>();
  for (const raw of definitions) {
    const entry = { ...definition.parse(raw), bundledFeature };
    if (entry.id === 'notify' && !ownsNotification(entry)) throw new Error(`${seam}: reserved id 'notify'.`);
    providers.check(entry.id, entry);
    if (pending.has(entry.id)) throw new Error(`${seam}: duplicate option '${entry.id}'.`);
    pending.set(entry.id, entry);
  }
  return () => { for (const [id, entry] of pending) providers.register(id, entry); };
}

function enabled(entry: NewTaskOptionEntry, env: Env) {
  return runPluginSeam(seam, entry.id, () => {
    const result = entry.enabled ? entry.enabled(env) : true;
    return !isAsyncResult(result) && result === true;
  }, false);
}

function projectView({ id, root, home }: Project): Project { return Object.freeze({ id, root, home }); }

export async function cockpitNewTaskOptions(project: Project, env: Env): Promise<CockpitNewTaskOption[]> {
  if (!providers.isSealed()) return [];
  const entries = providers.values().filter(entry => enabled(entry, env));
  const rows = await Promise.all(entries.map(entry => runPluginSeamAsync(seam, entry.id, async () => {
    const raw = await withPluginTimeout(Promise.resolve(entry.describe(projectView(project), env)), timeout);
    const { id, order, group } = entry;
    return raw === null ? null : { ...description.parse(raw), id, order, group };
  }, null)));
  return rows.filter(row => row !== null)
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id)))
    .slice(0, MAX_COCKPIT_NEW_TASK_OPTIONS);
}

export async function validateNewTaskOptions(project: Project, options: Record<string, boolean> | undefined, env: Env) {
  const results = await Promise.all(Object.entries(options ?? {}).map(async ([id, value]) => {
    const entry = providers.isSealed() && providers.get(id);
    if (!entry || !enabled(entry, env)) return `Unknown task option: ${id}`;
    return runPluginSeamAsync<string | undefined>(seam, id, async () => {
      const result = await withPluginTimeout(Promise.resolve(entry.validate?.(projectView(project), value, env)), timeout);
      if (result === undefined) return undefined;
      return z.string().min(1).parse(result.error);
    }, `Invalid task option: ${id}`);
  }));
  const error = results.find(result => result !== undefined);
  return error ? { error, status: 400 as const } : undefined;
}

export class TaskOptionError extends Error {}

/** Called only for a fresh row. Never expose the row or merge arbitrary plugin data into it. */
export function initialRunOptions(options: Record<string, boolean> | undefined) {
  const fields: z.infer<typeof initialFields> = {};
  for (const [id, value] of Object.entries(options ?? {})) {
    const entry = providers.isSealed() && providers.get(id);
    const failed = new TaskOptionError(`Invalid task option: ${id}`);
    if (!entry) throw failed;
    const initialize = entry.onRunStart;
    if (!initialize) continue;
    const patch = runPluginSeam(seam, id, () => {
      const result = initialize(value);
      return isAsyncResult(result) ? null : initialFields.parse(result);
    }, null);
    if (!patch || ('notify' in patch && !ownsNotification(entry))) throw failed;
    if (patch.notify === true) fields.notify = true;
  }
  return fields;
}

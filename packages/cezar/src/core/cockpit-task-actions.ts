import { z } from 'zod';
import {
  cockpitItemIdSchema, cockpitTaskActionSchema, MAX_COCKPIT_TASK_ACTIONS,
  type CockpitTaskAction, type CockpitTaskRequest,
} from '@open-mercato/cezar-contract/cockpit-items';
import { isAsyncResult, isSyncFunction, type CockpitTaskTabRunSummary } from './cockpit-task-tabs.ts';
import { createKeyedRegistry, runPluginSeam, runPluginSeamAsync, withPluginTimeout } from './registry.ts';
import type { ServerProjectHandle } from './server-hook-registry.ts';

type Run = CockpitTaskTabRunSummary & { readonly notify?: boolean | undefined };
type Action = CockpitTaskAction['action'];
type Item = Omit<CockpitTaskAction, 'action'> & {
  action: Extract<Action, { kind: 'dialog' }> | Omit<Extract<Action, { kind: 'request' }>, 'providerId'>;
};
type Handler = (project: ServerProjectHandle, run: Run, payload: CockpitTaskRequest['payload'], env: NodeJS.ProcessEnv) => Promise<void>;
type Actions = (project: ServerProjectHandle, run: Run, env: NodeJS.ProcessEnv) => readonly Item[] | Promise<readonly Item[]>;
const definition = z.strictObject({
  id: cockpitItemIdSchema, order: z.int(),
  enabled: z.custom<(env: NodeJS.ProcessEnv) => boolean>(isSyncFunction).optional(),
  actions: z.custom<Actions>(value => typeof value === 'function'),
  handlers: z.record(cockpitItemIdSchema, z.custom<Handler>(value => typeof value === 'function')).optional(),
});
export type CockpitTaskActionDefinition = z.infer<typeof definition>;
type Entry = CockpitTaskActionDefinition & { ownsDialog: (id: string) => boolean };
const seam = 'Cockpit task actions';
const providers = createKeyedRegistry<string, Entry>({ name: seam, bootHint: 'Call sealCockpitItems() at boot.' });
const timeout = 5_000;

export function prepareTaskActions(definitions: CockpitTaskActionDefinition[], ownsDialog: Entry['ownsDialog']) {
  const pending = new Map<string, Entry>();
  for (const raw of definitions) {
    const entry = { ...definition.parse(raw), ownsDialog };
    providers.check(entry.id, entry);
    if (pending.has(entry.id)) throw new Error(`${seam}: duplicate provider '${entry.id}'.`);
    pending.set(entry.id, entry);
  }
  return () => { for (const [id, entry] of pending) providers.register(id, entry); };
}

export function sealTaskActions() { providers.seal(); }

function enabled(entry: Entry, env: NodeJS.ProcessEnv) {
  return runPluginSeam(seam, entry.id, () => {
    const value = entry.enabled ? entry.enabled(env) : true;
    return !isAsyncResult(value) && value === true;
  }, false);
}

function handler(entry: Entry, id: string) {
  return entry.handlers && Object.hasOwn(entry.handlers, id) ? entry.handlers[id] : undefined;
}

function ownedItem(entry: Entry, raw: Item): CockpitTaskAction | null {
  const candidate = raw?.action && 'actionId' in raw.action
    ? { ...raw, action: { ...raw.action, providerId: entry.id } } : raw;
  const parsed = cockpitTaskActionSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const { action } = parsed.data;
  const owned = action.kind === 'dialog' ? entry.ownsDialog(action.componentId) : handler(entry, action.actionId);
  return owned ? parsed.data : null;
}

function byOrder(a: { order: number; id: string }, b: { order: number; id: string }) {
  return a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id));
}

export async function cockpitTaskActions(project: ServerProjectHandle, run: Run, env: NodeJS.ProcessEnv): Promise<CockpitTaskAction[]> {
  if (!providers.isSealed()) return [];
  const entries = providers.values().filter(entry => enabled(entry, env)).sort(byOrder);
  const groups = await Promise.all(entries.map(entry => runPluginSeamAsync<CockpitTaskAction[]>(seam, entry.id, async () => {
    const rows = await withPluginTimeout(Promise.resolve(entry.actions(project, run, env)), timeout);
    if (!Array.isArray(rows)) return [];
    const items: CockpitTaskAction[] = [];
    for (const row of rows) {
      const item = runPluginSeam(seam, entry.id, () => ownedItem(entry, row), null);
      if (item) items.push(item);
    }
    return items;
  }, [])));
  const unique = new Map<string, CockpitTaskAction>();
  for (const item of groups.flat().sort(byOrder)) {
    if (!unique.has(item.id)) unique.set(item.id, item);
    if (unique.size === MAX_COCKPIT_TASK_ACTIONS) break;
  }
  return [...unique.values()];
}

export async function dispatchTaskAction(project: ServerProjectHandle, run: Run, id: string, request: CockpitTaskRequest, env: NodeJS.ProcessEnv) {
  const entry = providers.isSealed() && providers.get(request.providerId);
  if (!entry || !enabled(entry, env)) return 'missing';
  const execute = handler(entry, id);
  if (!execute) return 'missing';
  return runPluginSeamAsync(seam, entry.id, async () => {
    await withPluginTimeout(Promise.resolve(execute(project, run, request.payload, env)), timeout);
    return 'ok';
  }, 'failed');
}

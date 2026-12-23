import { pluginOptionsSchema } from '@open-mercato/cezar-contract/runs';
import { newTaskOptionProviders, TaskOptionError, type RegisteredNewTaskOptionEntry } from '../core/cockpit-places/run-options.ts';
import type { RunLookup, RunWrites } from './ports.ts';
import type { RunRecord } from './store.ts';

type OptionWrites = Pick<RunWrites, 'updateRun'>;

/** A new-task option as its plugin registered it. `describe` proves the owner: another plugin does not have that function. */
export type OwnedTaskOption = Pick<RegisteredNewTaskOptionEntry, 'id' | 'describe'>;

export type SetTaskOptionResult =
  | { readonly ok: true; readonly run: RunRecord }
  /** `not-found`: this server has no such task, or another process owns it. `full`: the task has no room for one more option. */
  | { readonly ok: false; readonly reason: 'not-found' | 'full'; readonly error: string };

const optionsOfStore = new WeakMap<object, ReadonlyMap<string, OwnedTaskOption>>();

/**
 * Make `setTaskOption` accept exactly `options` for tasks of `store`, in place of the options
 * registered in this process. For a host that keeps a plugin's registrations out of the
 * process-wide registries, as the plugin test kit does.
 */
export function acceptTaskOptions(store: OptionWrites, options: readonly OwnedTaskOption[]): void {
  optionsOfStore.set(store, new Map(options.map(option => [option.id, option])));
}

function assertOwned(store: OptionWrites, option: OwnedTaskOption): void {
  const accepted = optionsOfStore.get(store);
  const registered = accepted ? accepted.get(option.id) : newTaskOptionProviders.get(option.id);
  if (!registered) throw new TaskOptionError(`Task option '${option.id}' is not registered.`);
  if (registered.describe !== option.describe) throw new TaskOptionError(`Task option '${option.id}' belongs to another plugin.`);
}

/**
 * Turn one of your new-task options on or off for a task that already started, running or finished.
 * `option` is the definition your plugin passed to `registerCockpitNewTaskOption`; an option that
 * was never registered, or that another plugin registered under the same id, throws.
 *
 * It writes only that option. A task can hold 32 options: one that the task already has still
 * changes, and one more is refused with `full`. Turning off an option that the task does not have
 * succeeds and writes nothing. The call is synchronous, so no other change in this process comes
 * between the check of the limit and the write: do every asynchronous check of your own before it.
 */
export function setTaskOption(
  store: RunLookup & OptionWrites & { readonly isClosed: boolean },
  runId: string,
  option: OwnedTaskOption,
  value: boolean,
): SetTaskOptionResult {
  assertOwned(store, option);
  if (typeof value !== 'boolean') throw new TaskOptionError(`Task option '${option.id}' takes true or false.`);
  const { id } = option;
  const missing = { ok: false, reason: 'not-found', error: `This server cannot change task ${runId}: it does not have it.` } as const;
  const saved = store.isClosed ? undefined : store.getRun(runId);
  if (!saved) return missing;
  const options = saved.pluginOptions ?? {};
  const current = Object.hasOwn(options, id) ? options[id] : undefined;
  if (current === value || (current === undefined && !value)) return { ok: true, run: saved };
  const next = pluginOptionsSchema.safeParse({ ...options, [id]: value });
  if (!next.success) {
    return { ok: false, reason: 'full', error: `This task already has ${Object.keys(options).length} options, the most a task can have, so it cannot take '${id}'.` };
  }
  const run = store.updateRun(runId, { pluginOptions: next.data });
  return run ? { ok: true, run } : missing;
}

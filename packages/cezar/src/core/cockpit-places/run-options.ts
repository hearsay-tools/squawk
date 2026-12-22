/**
 * Narrow leaf subpath for `runs/store.ts`. Imports only shared primitives, legacy compat,
 * and `core/registry.ts` so UI-place changes never widen `runs/store.ts`'s test blast radius.
 */
import { createKeyedRegistry } from '../registry.ts';
import type { ServerProjectHandle } from '../server-hook-registry.ts';
import { ownsLegacyNotifyOption } from './legacy-webhooks-compat.ts';
import { COCKPIT_PLACES_BOOT_HINT } from './primitives.ts';

export type NewTaskOptionProject = Pick<ServerProjectHandle, 'id' | 'root' | 'home'>;

export interface RegisteredNewTaskOptionEntry {
  readonly id: string;
  readonly order: number;
  readonly group: string;
  readonly enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  readonly describe: (project: NewTaskOptionProject, env: NodeJS.ProcessEnv) => unknown;
  readonly validate?: ((project: NewTaskOptionProject, value: boolean, env: NodeJS.ProcessEnv) => unknown) | undefined;
  readonly bundledFeature: string | undefined;
  readonly pluginName?: string | undefined;
}

export interface InitialRunOptions {
  readonly pluginOptions?: Record<string, boolean> | undefined;
  readonly notify?: true | undefined;
}

export const NEW_TASK_OPTIONS_SEAM = 'Cockpit new-task options';
const MAX_PLUGIN_OPTIONS = 16;

export const newTaskOptionProviders = createKeyedRegistry<string, RegisteredNewTaskOptionEntry>({
  name: NEW_TASK_OPTIONS_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export class TaskOptionError extends Error {}

/** Called only for a fresh row. Never expose the row or merge arbitrary plugin data into it. */
export function initialRunOptions(options: Record<string, boolean> | undefined): InitialRunOptions {
  if (!options) return {};
  const validated: Record<string, boolean> = {};
  let notify: true | undefined;
  let count = 0;
  for (const [id, value] of Object.entries(options)) {
    const entry = newTaskOptionProviders.isSealed() && newTaskOptionProviders.get(id);
    if (!entry || typeof value !== 'boolean' || count >= MAX_PLUGIN_OPTIONS) {
      throw new TaskOptionError(`Invalid task option: ${id}`);
    }
    validated[id] = value;
    count += 1;
    if (value === true && ownsLegacyNotifyOption(entry.id, entry.bundledFeature)) {
      notify = true;
    }
  }
  return {
    ...(count > 0 ? { pluginOptions: validated } : {}),
    ...(notify ? { notify } : {}),
  };
}

/**
 * Narrow leaf subpath for `runs/store.ts`. Imports only shared primitives and
 * `core/registry.ts` so UI-place changes never widen `runs/store.ts`'s test blast radius.
 */
import { createKeyedRegistry } from '../registry.ts';
import type { ServerProjectHandle } from '../server-hook-registry.ts';
import { COCKPIT_PLACES_BOOT_HINT } from './primitives.ts';

export type NewTaskOptionProject = Pick<ServerProjectHandle, 'id' | 'root' | 'home'>;

export interface RegisteredNewTaskOptionEntry {
  readonly id: string;
  readonly order: number;
  readonly group: string;
  readonly enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  readonly describe: (project: NewTaskOptionProject, env: NodeJS.ProcessEnv) => unknown;
  readonly validate?: ((project: NewTaskOptionProject, value: boolean, env: NodeJS.ProcessEnv) => unknown) | undefined;
  readonly pluginName?: string | undefined;
}

export const NEW_TASK_OPTIONS_SEAM = 'Cockpit new-task options';
const MAX_PLUGIN_OPTIONS = 16;

export const newTaskOptionProviders = createKeyedRegistry<string, RegisteredNewTaskOptionEntry>({
  name: NEW_TASK_OPTIONS_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const registeredNewTaskOptions = (): readonly RegisteredNewTaskOptionEntry[] => newTaskOptionProviders.isSealed() ? newTaskOptionProviders.values() : [];

export class TaskOptionError extends Error {}

/** Called only for a fresh row. Never expose the row or merge arbitrary plugin data into it. */
export function initialRunOptions(
  options: Record<string, boolean> | undefined,
  providers: readonly Pick<RegisteredNewTaskOptionEntry, 'id'>[] = registeredNewTaskOptions(),
): Record<string, boolean> | undefined {
  const entries = Object.entries(options ?? {});
  entries.forEach(([id, value], index) => {
    const known = providers.some(provider => provider.id === id);
    if (!known || typeof value !== 'boolean' || index >= MAX_PLUGIN_OPTIONS) throw new TaskOptionError(`Invalid task option: ${id}`);
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

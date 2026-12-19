/**
 * Narrow leaf subpath for `runs/store.ts`. Imports only shared primitives, legacy compat,
 * and `core/registry.ts` so UI-place changes never widen `runs/store.ts`'s test blast radius.
 */
import { createKeyedRegistry, runPluginSeam } from '../registry.ts';
import type { ServerProjectHandle } from '../server-hook-registry.ts';
import {
  legacyInitialRunFieldsSchema,
  ownsLegacyNotifyOption,
  type LegacyInitialRunFields,
} from './legacy-webhooks-compat.ts';
import { COCKPIT_PLACES_BOOT_HINT, isAsyncResult } from './primitives.ts';

export type NewTaskOptionProject = Pick<ServerProjectHandle, 'id' | 'root' | 'home'>;

export interface RegisteredNewTaskOptionEntry {
  readonly id: string;
  readonly order: number;
  readonly group: string;
  readonly enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  readonly describe: (project: NewTaskOptionProject, env: NodeJS.ProcessEnv) => unknown;
  readonly validate?: ((project: NewTaskOptionProject, value: boolean, env: NodeJS.ProcessEnv) => unknown) | undefined;
  readonly onRunStart?: ((value: boolean) => LegacyInitialRunFields) | undefined;
  readonly bundledFeature: string | undefined;
}

export const NEW_TASK_OPTIONS_SEAM = 'Cockpit new-task options';

export const newTaskOptionProviders = createKeyedRegistry<string, RegisteredNewTaskOptionEntry>({
  name: NEW_TASK_OPTIONS_SEAM,
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export class TaskOptionError extends Error {}

/** Called only for a fresh row. Never expose the row or merge arbitrary plugin data into it. */
export function initialRunOptions(options: Record<string, boolean> | undefined): LegacyInitialRunFields {
  const fields: LegacyInitialRunFields = {};
  for (const [id, value] of Object.entries(options ?? {})) {
    const entry = newTaskOptionProviders.isSealed() && newTaskOptionProviders.get(id);
    const failed = new TaskOptionError(`Invalid task option: ${id}`);
    if (!entry) throw failed;
    const initialize = entry.onRunStart;
    if (!initialize) continue;
    const patch = runPluginSeam(NEW_TASK_OPTIONS_SEAM, id, () => {
      const result = initialize(value);
      return isAsyncResult(result) ? null : legacyInitialRunFieldsSchema.parse(result);
    }, null);
    if (!patch || ('notify' in patch && !ownsLegacyNotifyOption(entry.id, entry.bundledFeature))) throw failed;
    if (patch.notify === true) fields.notify = true;
  }
  return fields;
}

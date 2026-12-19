import { z } from 'zod';
import { runPluginSeam } from '../registry.ts';

export const DEFAULT_COCKPIT_TIMEOUT_MS = 5_000;
export const COCKPIT_PLACES_BOOT_HINT = 'Seal the cockpit places at boot.';

export interface CockpitTaskSummary {
  readonly id: string;
  readonly status: string;
  readonly archived: boolean;
  readonly notify?: boolean | undefined;
  readonly automationId?: string | undefined;
}

/** Accepts a `CockpitTaskSummary`, `RunSummary`, or `RunRecord` (derives `automationId` when absent). */
export type CockpitTaskInput = CockpitTaskSummary & {
  readonly automation?: { readonly automationId?: string | undefined } | undefined;
  readonly automationTrigger?: { readonly automationId?: string | undefined } | undefined;
};

export function isSyncFunction(value: unknown): boolean {
  return typeof value === 'function' && value.constructor?.name !== 'AsyncFunction';
}

/** A non-async function can still return a promise. Consume its rejection before omitting the item. */
export function isAsyncResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('then' in value) || typeof value.then !== 'function') return false;
  void Promise.resolve(value).catch(() => undefined);
  return true;
}

export function syncFunction<T>(message?: string) {
  return message ? z.custom<T>(isSyncFunction, message) : z.custom<T>(isSyncFunction);
}

export function freezeTaskSummary(run: CockpitTaskInput): Readonly<CockpitTaskSummary> {
  const automationId = run.automationId ?? run.automation?.automationId ?? run.automationTrigger?.automationId;
  return Object.freeze({
    id: run.id,
    status: run.status,
    archived: run.archived,
    automationId,
    ...(run.notify !== undefined ? { notify: run.notify } : {}),
  });
}

export function byOrderAndId(a: { order: number; id: string }, b: { order: number; id: string }): number {
  return a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id));
}

export function isPlaceEnabled(
  seam: string,
  id: string,
  enabled: ((env: NodeJS.ProcessEnv) => boolean) | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!enabled) return true;
  return runPluginSeam(seam, id, () => {
    const result = enabled(env);
    return !isAsyncResult(result) && result === true;
  }, false);
}

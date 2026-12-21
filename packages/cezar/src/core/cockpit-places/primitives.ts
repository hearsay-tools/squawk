import { z } from 'zod';
import { runPluginSeam, warnPluginOnce } from '../registry.ts';

export const DEFAULT_COCKPIT_TIMEOUT_MS = 5_000;
export const COCKPIT_PLACES_BOOT_HINT = 'Seal the cockpit places at boot.';

export interface CockpitTaskSummary {
  readonly id: string;
  readonly status: string;
  readonly archived: boolean;
  readonly notify?: boolean | undefined;
  readonly pluginOptions?: Readonly<Record<string, boolean>> | undefined;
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
  const pluginOptions = run.pluginOptions && Object.keys(run.pluginOptions).length > 0
    ? Object.freeze({ ...run.pluginOptions })
    : undefined;
  return Object.freeze({
    id: run.id,
    status: run.status,
    archived: run.archived,
    automationId,
    ...(run.notify !== undefined ? { notify: run.notify } : {}),
    ...(pluginOptions ? { pluginOptions } : {}),
  });
}

export function byOrderAndId(a: { order: number; id: string }, b: { order: number; id: string }): number {
  return a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id));
}

export function safeSchemaFailureReason(
  issues: readonly z.core.$ZodIssue[],
  allowedFields: ReadonlySet<string>,
): string {
  const parts: string[] = [];
  for (const issue of issues.slice(0, 4)) {
    const first = issue.path[0];
    const field = typeof first === 'string' && allowedFields.has(first) ? first : undefined;
    const code = String(issue.code).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
    parts.push(field ? `${field}:${code}` : code);
  }
  return parts.length > 0 ? `schema validation failed (${parts.join(', ')})` : 'schema validation failed';
}

export function isPlaceEnabled(
  seam: string,
  id: string,
  enabled: ((env: NodeJS.ProcessEnv) => boolean) | undefined,
  env: NodeJS.ProcessEnv,
  pluginName?: string,
): boolean {
  if (!enabled) return true;
  return runPluginSeam(seam, id, () => {
    const result = enabled(env);
    if (isAsyncResult(result)) {
      warnPluginOnce(seam, id, pluginName, 'enabled returned a Promise');
      return false;
    }
    if (typeof result !== 'boolean') {
      warnPluginOnce(seam, id, pluginName, 'enabled must return a boolean');
      return false;
    }
    return result;
  }, false, pluginName ?? id);
}

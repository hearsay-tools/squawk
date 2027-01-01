import { z } from 'zod';
import type { PluginOperationErrorCode, PluginOperationRequest, PluginOperationResult } from '@open-mercato/cezar-contract/plugin-management';
import { PLUGIN_ERROR_CODES } from '../../plugin/command-error.ts';
import { installedPluginEntrySchema, PLUGIN_DIGEST_PATTERN } from '../../plugin/trust-store.ts';
import type { CommandEnd } from './child-process.ts';

/** The `hsq plugins` command of each request, and what its JSON says (spec 2026-12-25-plugin-marketplace § HTTP routes and § CLI). */

const MINUTE = 60_000;
export const REVIEW_TIMEOUT_MS = 3 * MINUTE;
export const CHANGE_TIMEOUT_MS = 10 * MINUTE;

const named = (name: string | undefined) => name === undefined ? [] : ['--name', name];
const expected = (revision: string | undefined) => revision === undefined ? [] : ['--expect-entry', revision];
const accepted = (digest: string) => ['--yes', '--expect-digest', digest];

/** The arguments of the command, each one list element. The request schema admits no value that starts with `-`. */
export function commandArguments(request: PluginOperationRequest): string[] {
  switch (request.action) {
    case 'review-install': return ['plugins', 'inspect', request.source, ...named(request.name), '--json'];
    case 'review-update': return ['plugins', 'inspect', '--update', request.id, ...expected(request.expectEntry), '--json'];
    case 'install': return ['plugins', 'install', request.source, ...named(request.name), ...accepted(request.expectDigest), '--json'];
    case 'update': return ['plugins', 'update', request.id, ...expected(request.expectEntry), ...accepted(request.expectDigest), '--json'];
    case 'remove': return ['plugins', 'remove', request.id, ...expected(request.expectEntry), '--json'];
  }
}

export function commandTimeout({ action }: PluginOperationRequest): number {
  return action.startsWith('review-') ? REVIEW_TIMEOUT_MS : CHANGE_TIMEOUT_MS;
}

// The child can be a newer Squawk than this server, so an unknown field is no error.
const { id, packageName, version, squawkEngine, source } = installedPluginEntrySchema.shape;
const digest = z.string().regex(PLUGIN_DIGEST_PATTERN);
const inspectionSchema = z.object({
  id, packageName, version, squawkEngine, source, digest,
  previous: z.object({ version, digest: z.string().optional() }).optional(),
  unchanged: z.boolean().optional(),
});
/** The checked output of `hsq plugins inspect`. */
export type Inspection = z.infer<typeof inspectionSchema>;

const release = z.object({ id, version, digest });
const updateSchema = z.tuple([z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('unchanged'), id, version }),
  z.object({ outcome: z.literal('updated'), id, from: z.object({ version }), to: release }),
])]);
const failureSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const failedUpdateSchema = z.tuple([z.object({ outcome: z.literal('failed'), code: z.string(), error: z.string() })])
  .transform(([{ code, error }]) => ({ error: { code, message: error } }));

export interface CommandFailure {
  readonly code: PluginOperationErrorCode;
  /** The message of the command, which can name host paths. */
  readonly message?: string;
}
type ChangeResult = Exclude<PluginOperationResult, { kind: 'review' }>;
export type CommandOutcome =
  | { readonly ok: true; readonly result: ChangeResult | { readonly kind: 'review'; readonly inspection: Inspection } }
  | { readonly ok: false; readonly failure: CommandFailure };

type CommandResult = Extract<CommandOutcome, { ok: true }>['result'];

/** The schema of a successful command for each action. */
const RESULTS: Readonly<Record<PluginOperationRequest['action'], z.ZodType<CommandResult>>> = {
  'review-install': inspectionSchema.transform(inspection => ({ kind: 'review' as const, inspection })),
  'review-update': inspectionSchema.required({ previous: true, unchanged: true }).transform(inspection => ({ kind: 'review' as const, inspection })),
  install: release.transform(installed => ({ kind: 'installed' as const, ...installed })),
  update: updateSchema.transform(([update]) => update.outcome === 'unchanged'
    ? { kind: 'unchanged' as const, id: update.id, version: update.version }
    : { kind: 'updated' as const, id: update.id, previousVersion: update.from.version, version: update.to.version, digest: update.to.digest }),
  remove: z.object({ id }).transform(removed => ({ kind: 'removed' as const, ...removed })),
};

const failed = (code: PluginOperationErrorCode, message?: string): CommandOutcome => ({ ok: false, failure: { code, ...(message === undefined ? {} : { message }) } });
const isCode = (code: string): code is PluginOperationErrorCode => (PLUGIN_ERROR_CODES as readonly string[]).includes(code);

/** What the end of the command means for its request. Anything but the expected JSON is `failed`. */
export function readOutcome(request: PluginOperationRequest, end: CommandEnd): CommandOutcome {
  if (end.kind !== 'exited') return failed(end.kind === 'timeout' ? 'timeout' : 'failed');
  let output: unknown;
  try {
    output = JSON.parse(end.stdout);
  } catch {
    return failed('failed');
  }
  if (end.code === 0) {
    const result = RESULTS[request.action].safeParse(output);
    return result.success ? { ok: true, result: result.data } : failed('failed');
  }
  const failure = z.union([failureSchema, failedUpdateSchema]).safeParse(output);
  if (!failure.success) return failed('failed');
  const { code, message } = failure.data.error;
  return failed(isCode(code) ? code : 'failed', message);
}

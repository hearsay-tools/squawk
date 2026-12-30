import { z } from 'zod';
import { attachmentInputSchema } from './create-run-input.ts';
import { workerDestroyWorkSchema } from './delegation.ts';
import { queuedMessageSchema } from './queued-messages.ts';
import { runnerSchema } from './runner.ts';
import { parseSquawkCode } from './run-limits.ts';

export const squawkResolveQuerySchema = z.object({
  operation: z.enum(['inspect', 'diff', 'steer', 'answer', 'continue', 'stop', 'destroy']),
}).strict();
export type AddressOperation = z.infer<typeof squawkResolveQuerySchema>['operation'];
export const TASK_ADDRESS_HELP = 'A task or worker ID can be a UUID or a Squawk code (0814, @0814, 3529.2.1). Keep leading zeroes.';

/** Resolve only addresses. The server checks the requested operation, not a broader read grant. */
export function resolutionPath(address: string, operation: AddressOperation): string | undefined {
  const code = parseSquawkCode(address);
  return code && `/runs/${encodeURIComponent(code)}/resolve?operation=${operation}`;
}

export const resolvedTaskSchema = z.object({ id: z.uuid() });

// PATCH semantics are load-bearing here: an omitted field keeps its current value.
// In particular, the cockpit edits text without re-uploading existing attachments.
export const queuedMessagePatchSchema = z
  .object({
    text: z.string().max(100_000).optional(),
    images: z.array(attachmentInputSchema).max(4).optional(),
  })
  .refine((m) => m.text !== undefined || m.images !== undefined, {
    message: 'message edit needs text or attachments',
  });

/** The result the person acted on (`observedResult`). The server refuses the action with
 *  `stale_result` when the task is past it. Absent: the caller saw no result and checks none. */
const expectedResultSchema = z.string().min(1).max(200);

// "Continue"/"Send back" body (spec 003 / legacy reference 401): every field optional, so an empty POST reopens
// the last session on the run's current backend (backward compat). A runner/model override
// lets the follow-up composer choose which engine handles the continuation. `text` stays bounded
// like the live-session message `text` (legacy reference 429), and `images` like a live-session message's — the
// follow-up composer is a full composer, so a screenshot pasted into it must reach the reopened
// session rather than being silently dropped.
export const continueSchema = z.object({
  text: z.string().max(100_000, 'must be at most 100000 characters').optional(),
  images: z.array(attachmentInputSchema).max(4).optional(),
  runner: runnerSchema.optional(),
  model: z.string().max(200).optional(),
  /** Reasoning-effort pin (legacy reference 45). Omitted keeps the run's pin; empty string clears it. */
  effort: z.string().max(32).optional(),
  askSeq: z.number().int().nonnegative().optional(),
  expectedResult: expectedResultSchema.optional(),
});

/** `POST /runs/:id/read` body; optional. */
export const markReadSchema = z.object({ expectedResult: expectedResultSchema.optional() }).strict();
export type MarkReadInput = z.infer<typeof markReadSchema>;

// `POST /api/runs/:id/archive` (legacy reference 429) — no body archives; `{archived:false}`
// un-archives. With `receipt` it is the Undo of that one archive, with its pin.
export const archiveSchema = z.object({
  archived: z.boolean().optional(),
  expectedResult: expectedResultSchema.optional(),
  receipt: z.string().min(1).max(200).optional(),
}).strict().refine(({ archived, expectedResult, receipt }) => archived === false ? expectedResult === undefined : receipt === undefined, {
  message: 'expectedResult goes with an archive, receipt with an unarchive',
});
export type ArchiveInput = z.infer<typeof archiveSchema>;

// "Open in…" (#open-in / legacy reference 365): `target` selects the app; `path` (optional, worktree-relative)
// narrows the target's own worktree/repo-root default to one file — used by the diff pane's
// "open in default app" action for images. Containment is re-checked server-side via
// `readWorktreePath`; this schema only shapes the request.
export const openInSchema = z.object({
  // A short bound (legacy reference 429): matched against a downstream allowlist, so an editor id is never long.
  target: z.string().trim().min(1, 'target required').max(200),
  path: z.string().max(1_000).optional(),
});

/** Query params for `DELETE /runs/:id` (P5: operator defaults `discardWork: true`; task actor defaults `false`). */
export const deleteRunQuerySchema = z.object({
  discardWork: z.enum(['0', '1', 'true', 'false']).optional(),
});
export type DeleteRunQuery = z.infer<typeof deleteRunQuerySchema>;

/** Unified `DELETE /runs/:id` response (spec 2026-12-03-task-actors Decision 1 & P5). */
export const taskRemoveResultSchema = z.object({
  id: z.string().min(1),
  state: z.enum(['complete', 'incomplete']),
  removedWorktree: z.boolean(),
  removedHistory: z.boolean(),
  teardownWarning: z.string().min(1).optional(),
  work: workerDestroyWorkSchema.optional(),
  remaining: z.array(z.enum(['process', 'worktree', 'branch'])).max(3).optional(),
  retryAt: z.iso.datetime().optional(),
  error: z.string().max(2_000).optional(),
}).strict();
export type TaskRemoveResult = z.infer<typeof taskRemoveResultSchema>;

export const deleteRunResponseSchema = taskRemoveResultSchema;
export type DeleteRunResponse = TaskRemoveResult;

/** Per-project pin mutation. An absent flag pins; false removes both pin fields. */
export const pinRunInputSchema = z.object({ pinned: z.boolean().optional() });
export type PinRunInput = z.infer<typeof pinRunInputSchema>;

/**
 * `POST /runs/:id/messages` — text and/or pasted attachments for a live session. Both keys have
 * server-side defaults, so an omitted `text` is `''` and an omitted `images` is `[]`; the refine
 * is what rejects a message that is empty in both.
 */
export const messageInputSchema = z
  .object({
    text: z.string().max(100_000).default(''),
    images: z.array(attachmentInputSchema).max(4).default([]),
    askSeq: z.number().int().nonnegative().optional(),
  })
  .refine((m) => m.text.trim().length > 0 || m.images.length > 0, {
    message: 'message needs text or at least one attachment',
  });
export type MessageInput = z.input<typeof messageInputSchema>;

/** `POST /runs/:id/cancel` — genuinely a boolean: an already-settled run answers 200 + `false`. */
export const cancelResponseSchema = z.object({ cancelled: z.boolean() });
export type CancelResponse = z.infer<typeof cancelResponseSchema>;

/** `DELETE /runs/:id/auto-resume` — idempotent per-task off switch for a pending usage-limit resume. */
export const cancelAutoResumeResponseSchema = z.object({ cancelled: z.literal(true) });
export type CancelAutoResumeResponse = z.infer<typeof cancelAutoResumeResponseSchema>;

/** Which finished runs a sweep takes: unpinned, pinned, or both when absent. */
export const archiveFinishedScopeSchema = z.enum(['unpinned', 'pinned']);
export type ArchiveFinishedScope = z.infer<typeof archiveFinishedScopeSchema>;

export const ARCHIVE_READ_MAX_IDS = 1000;

/** An explicit list takes only the named results that are still read. Without it, sweep by scope and filter. */
export const archiveFinishedRequestSchema = z.object({
  results: z.array(z.object({ id: z.string().min(1), expectedResult: expectedResultSchema }).strict()).min(1).max(ARCHIVE_READ_MAX_IDS).optional(),
  scope: archiveFinishedScopeSchema.optional(),
  filter: z.string().min(1).max(80).optional(),
}).strict().refine(({ results, scope, filter }) => results === undefined || (scope === undefined && filter === undefined), {
  message: 'results cannot be combined with scope or filter',
});
export type ArchiveFinishedRequest = z.infer<typeof archiveFinishedRequestSchema>;

/** `POST /runs/archive-finished` response. */
export const archiveFinishedResponseSchema = z.object({
  archived: z.number(),
  ids: z.array(z.string()),
  pinnedIds: z.array(z.string()),
  /** The receipt of each archive in `ids`, for its Undo. */
  receipts: z.record(z.string(), z.string()),
  /** Each named result that was not archived, with the reason. Empty for a sweep. */
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
});
export type ArchiveFinishedResponse = z.infer<typeof archiveFinishedResponseSchema>;

/** `POST /runs/read-all` body — optional; absent body stamps every filter. */
export const markAllReadRequestSchema = z.object({ filter: z.string().min(1).max(80).optional() }).strict();
export type MarkAllReadRequest = z.infer<typeof markAllReadRequestSchema>;

export const markAllReadResponseSchema = z.object({ read: z.number() });
export type MarkAllReadResponse = z.infer<typeof markAllReadResponseSchema>;

/** `POST /runs/:id/finish` — "no open session" is a 409. */
export const finishResponseSchema = z.object({ finished: z.literal(true) });
export type FinishResponse = z.infer<typeof finishResponseSchema>;

/** `POST /runs/:id/continue` — a refusal to reopen is a 409 carrying the engine's reason. */
export const continueResponseSchema = z.object({ continued: z.literal(true) });
export type ContinueResponse = z.infer<typeof continueResponseSchema>;

/** `POST /runs/:id/pr` (201, spec 009) — the draft PR's URL and dry-run flag. */
export const createPrResponseSchema = z.object({
  url: z.string(),
  dryRun: z.boolean(),
});
export type CreatePrResponse = z.infer<typeof createPrResponseSchema>;

/** `POST /runs/:id/messages` — one of three shapes (#472): `delivered`, `queued`, or `deferred`. */
export const messageResponseSchema = z.union([
  z.object({ delivered: z.literal(true) }),
  z.object({ queued: z.literal(true), message: queuedMessageSchema }),
  z.object({ deferred: z.literal(true) }),
]);
export type MessageResponse = z.infer<typeof messageResponseSchema>;

/** `PATCH /runs/:id/queued-messages/:msgId` (#472) — the replaced entry. */
export const editQueuedMessageResponseSchema = z.object({ message: queuedMessageSchema });
export type EditQueuedMessageResponse = z.infer<typeof editQueuedMessageResponseSchema>;

/** `DELETE /runs/:id/queued-messages/:msgId` (#472) — `409 run already started` otherwise. */
export const removeQueuedMessageResponseSchema = z.object({ removed: z.literal(true) });
export type RemoveQueuedMessageResponse = z.infer<typeof removeQueuedMessageResponseSchema>;

/** `POST /runs/:id/open-in-cli` — terminal spawned with `command`. */
export const openInCliResponseSchema = z.object({
  opened: z.literal(true),
  command: z.string(),
});
export type OpenInCliResponse = z.infer<typeof openInCliResponseSchema>;

/** `POST /runs/:id/remove-worktree` — per-row delete in the worktrees panel (#483). */
export const removeWorktreeResponseSchema = z.object({ removed: z.literal(true) });
export type RemoveWorktreeResponse = z.infer<typeof removeWorktreeResponseSchema>;

/** Path parameters for `POST /runs/:id/waits/:waitId/actions`. */
export const waitRowActionParamsSchema = z.object({
  id: z.string().min(1),
  waitId: z.uuid(),
});
export type WaitRowActionParams = z.infer<typeof waitRowActionParamsSchema>;

/** One action of one display row, as `run.waitDisplay` offered it. */
export const waitRowActionRequestSchema = z.object({
  rowId: z.string().min(1).max(256),
  actionId: z.string().min(1).max(64),
}).strict();
export type WaitRowActionRequest = z.infer<typeof waitRowActionRequestSchema>;

export const waitRowActionResponseSchema = z.object({ performed: z.literal(true) }).strict();
export type WaitRowActionResponse = z.infer<typeof waitRowActionResponseSchema>;

export {
  cardParamsSchema,
  dismissCardRequestSchema,
  dismissCardResponseSchema,
  submitCardRequestSchema,
  submitCardResponseSchema,
  type CardParams,
  type DismissCardRequest,
  type DismissCardResponse,
  type SubmitCardRequest,
  type SubmitCardResponse,
} from './cards.ts';

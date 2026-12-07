import { z } from 'zod';
import { attachmentInputSchema } from './create-run-input.ts';
import { workerDestroyWorkSchema } from './delegation.ts';
import { runnerSchema } from './runner.ts';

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
});

// `POST /api/runs/:id/archive` (legacy reference 429) — no body archives; `{archived:false}`
// un-archives. A tiny schema so the route follows the safeParse convention.
export const archiveSchema = z.object({
  archived: z.boolean().optional(),
});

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
 * `POST /runs/:id/notify` (#589) — turn the task webhook on or off for one run, in any state.
 * `message` is the hand-off note: it goes to the webhook only (never into the agent session)
 * and is recorded as a `handoff` thread event. Bounded like a session message.
 */
export const notifyRunInputSchema = z.object({
  notify: z.boolean(),
  message: z.string().trim().max(100_000).optional().transform((text) => (text ? text : undefined)),
});
export type NotifyRunInput = z.input<typeof notifyRunInputSchema>;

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

import { z } from 'zod';
import { ATTENTION_BUCKETS } from './attention-constants.ts';
import { runStatusSchema } from './run-status.ts';

/**
 * Server-held task wait HTTP contract (E3 S3, spec `.ai/specs/2026-12-02-task-waits.md` Decision 3).
 *
 * `POST /api/v1/p/:projectId/runs/wait` (mirrored at `/api/v1/runs/wait`) holds client waits on the
 * server in proxy-safe bounded long-poll windows (`holdSeconds`). External callers have no task
 * inbox, so `for` allows only `'attention'` and `'settled'` (refusing `'message'` with `400`).
 *
 * Kept separate from `./waits.ts` (which defines the stored `taskWaitEntrySchema` for agent
 * `kind: 'task'` waits); the per-target HTTP response entry is named `taskWaitHttpEntrySchema`
 * so the package barrel exports both modules without collision.
 */

export const TASK_WAIT_HTTP_MAX_IDS = 32;
export const TASK_WAIT_HTTP_DEFAULT_TIMEOUT_SECONDS = 120;
export const TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS = 1_800;
export const TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS = 7_200;
export const TASK_WAIT_HTTP_DEFAULT_HOLD_SECONDS = 25;
export const TASK_WAIT_HTTP_MAX_HOLD_SECONDS = 60;

export const taskWaitHttpForSchema = z.enum(['attention', 'settled', 'message']);
export type TaskWaitHttpFor = z.infer<typeof taskWaitHttpForSchema>;

export const taskWaitHttpModeSchema = z.enum(['one', 'any', 'all']);
export type TaskWaitHttpMode = z.infer<typeof taskWaitHttpModeSchema>;

export const taskWaitHttpRequestSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(TASK_WAIT_HTTP_MAX_IDS),
  mode: taskWaitHttpModeSchema.default('any'),
  for: z.array(taskWaitHttpForSchema).min(1).max(3).default(['attention']),
  timeoutSeconds: z.number().int().min(1).max(TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS).default(TASK_WAIT_HTTP_DEFAULT_TIMEOUT_SECONDS),
  /** Per-request hold window for proxy-safe bounded long-poll (default 25 s). */
  holdSeconds: z.number().int().min(1).max(TASK_WAIT_HTTP_MAX_HOLD_SECONDS).default(TASK_WAIT_HTTP_DEFAULT_HOLD_SECONDS),
}).strict().superRefine((req, ctx) => {
  if (new Set(req.ids).size !== req.ids.length) {
    ctx.addIssue({ code: 'custom', message: 'ids must be unique', path: ['ids'] });
  }
  if (req.mode === 'one' && req.ids.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
  if (new Set(req.for).size !== req.for.length) {
    ctx.addIssue({ code: 'custom', message: 'for entries must be unique', path: ['for'] });
  }
});
export type TaskWaitHttpRequest = z.infer<typeof taskWaitHttpRequestSchema>;

export const taskWaitHttpEntrySchema = z.object({
  id: z.string().min(1),
  status: z.union([runStatusSchema, z.enum(['missing', 'unreadable', 'unknown'])]),
  attention: z.enum(ATTENTION_BUCKETS).optional(),
  attentionLabel: z.string().optional(),
  /** Whether this task matched `for` (from `matchTaskWait`), and why. */
  matched: z.boolean(),
  reason: z.enum(['settled', 'attention', 'deleted', 'message']).optional(),
}).strict();
export type TaskWaitHttpEntry = z.infer<typeof taskWaitHttpEntrySchema>;

export const taskWaitHttpResponseSchema = z.object({
  done: z.boolean(),
  timedOut: z.boolean(),
  parked: z.literal(true).optional(),
  waitId: z.uuid().optional(),
  deadline: z.iso.datetime().optional(),
  deduplicated: z.literal(true).optional(),
  for: z.array(taskWaitHttpForSchema),
  mode: taskWaitHttpModeSchema,
  runs: z.array(taskWaitHttpEntrySchema),
}).strict();
export type TaskWaitHttpResponse = z.infer<typeof taskWaitHttpResponseSchema>;

import { z } from 'zod';
import { workerDestroyWorkSchema } from './delegation.ts';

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

import { z } from 'zod';

/** Opt-in completion controls on a run and its start, patch and automation inputs. Missing values are off. */
export const completionControlsShape = {
  archiveWhenDone: z.boolean().optional(),
  autoMergePr: z.boolean().optional(),
};

/** Task access (hearsay-tools/cezarion#2784): may the task's agents start and resume Squawk workers,
 *  and message peer tasks. New runs store an explicit value; a missing value is on. */
export const taskAccessShape = {
  allowWorkers: z.boolean().optional(),
  allowMessaging: z.boolean().optional(),
};

export const WAKE_LIMIT_DEFAULT = 40;
export const WAKE_LIMIT_MAX = 10_000;
/** How many timer wake-ups a task may spend before it waits for the user, or `none`
 *  (hearsay-tools/squawk#188). */
export const wakeLimitSchema = z.union([z.number().int().min(1).max(WAKE_LIMIT_MAX), z.literal('none')]);
export type WakeLimit = z.infer<typeof wakeLimitSchema>;
/** Without a value, timers share the budget of every automatic turn (`WAKE_LIMIT_DEFAULT`). */
export const wakeLimitShape = { wakeLimit: wakeLimitSchema.optional() };

export const workersAllowed = (run: { allowWorkers?: boolean | undefined }): boolean => run.allowWorkers !== false;
export const messagingAllowed = (run: { allowMessaging?: boolean | undefined }): boolean => run.allowMessaging !== false;

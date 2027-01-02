import { z } from 'zod';

/**
 * A task's conversation as its agents search and read it (hearsay-tools/squawk#6369): what was
 * said, once each, in order. `number` is the `seq` of the saved event, counted from the start of
 * the task, so it names the same message after the conversation grows. The first prompt is 0.
 */

export const TASK_HISTORY_LIMITS = {
  queryChars: 500,
  matches: { default: 20, max: 50 },
  excerptChars: 300,
  readChars: { default: 8_000, max: 50_000 },
  /** One read holds at most this many entries, however short they are. */
  entries: 100,
} as const;

const entryNumberSchema = z.number().int().nonnegative();

const searchFields = {
  query: z.string().max(TASK_HISTORY_LIMITS.queryChars).refine(text => text.trim().length > 0, 'must not be empty'),
  includeTools: z.boolean().optional(),
  limit: z.number().int().min(1).max(TASK_HISTORY_LIMITS.matches.max).optional(),
  after: entryNumberSchema.optional(),
};
const readFields = {
  around: entryNumberSchema.optional(),
  before: entryNumberSchema.optional(),
  after: entryNumberSchema.optional(),
  includeTools: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(TASK_HISTORY_LIMITS.readChars.max).optional(),
};
const onePosition = (input: { around?: number | undefined; before?: number | undefined; after?: number | undefined }) =>
  [input.around, input.before, input.after].filter(position => position !== undefined).length <= 1;
const ONE_POSITION = { message: 'pass only one of around, before and after' };
const taskId = { id: z.string().trim().min(1) };

export const taskHistorySearchRequestSchema = z.object(searchFields).strict();
export type TaskHistorySearchRequest = z.infer<typeof taskHistorySearchRequestSchema>;
export const taskHistoryReadRequestSchema = z.object(readFields).strict().refine(onePosition, ONE_POSITION);
export type TaskHistoryReadRequest = z.infer<typeof taskHistoryReadRequestSchema>;

/** The same requests for a task that the caller names. */
export const addressedHistorySearchRequestSchema = z.object({ ...taskId, ...searchFields }).strict();
export const addressedHistoryReadRequestSchema = z.object({ ...taskId, ...readFields }).strict().refine(onePosition, ONE_POSITION);

const queryNumber = z.string().max(16).regex(/^\d+$/).transform(Number);
const queryFlag = z.literal('1').transform(() => true).optional();
/** The requests as a URL query. */
export const taskHistorySearchQuerySchema = z.object({
  query: z.string(), includeTools: queryFlag, limit: queryNumber.optional(), after: queryNumber.optional(),
}).strict().pipe(taskHistorySearchRequestSchema);
export const taskHistoryReadQuerySchema = z.object({
  around: queryNumber.optional(), before: queryNumber.optional(), after: queryNumber.optional(), includeTools: queryFlag, maxChars: queryNumber.optional(),
}).strict().pipe(taskHistoryReadRequestSchema);

/** `incomplete`: what is returned is real, but saved messages can be missing. `unavailable`: the
 *  saved history could not be read, so an empty answer says nothing about what was said. */
export const taskHistoryStateSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('complete') }).strict(),
  z.object({ state: z.literal('incomplete'), reason: z.string() }).strict(),
  z.object({ state: z.literal('unavailable'), reason: z.string() }).strict(),
]);
export type TaskHistoryState = z.infer<typeof taskHistoryStateSchema>;

const entryFields = {
  number: entryNumberSchema,
  at: z.string(),
  kind: z.enum(['message', 'question', 'tool-call', 'tool-result', 'error']),
  /** `assistant` is the task's own agent; `agent` is another task, named by `from`. */
  speaker: z.enum(['user', 'assistant', 'agent', 'tool', 'squawk']),
  from: z.string().optional(),
  /** The task that an `assistant` message was sent to, when it was not the user. */
  to: z.string().optional(),
};

export const taskHistoryEntrySchema = z.object({
  ...entryFields,
  text: z.string(),
  /** Present when `text` is cut: the length of the whole text in characters. */
  fullLength: z.number().int().positive().optional(),
}).strict();
export type TaskHistoryEntry = z.infer<typeof taskHistoryEntrySchema>;

export const taskHistoryMatchSchema = z.object({ ...entryFields, excerpt: z.string() }).strict();
export type TaskHistoryMatch = z.infer<typeof taskHistoryMatchSchema>;

export const taskHistorySearchResultSchema = z.object({
  taskId: z.string(),
  history: taskHistoryStateSchema,
  matches: z.array(taskHistoryMatchSchema),
  /** More matches exist: pass this as `after`. */
  next: entryNumberSchema.optional(),
}).strict();
export type TaskHistorySearchResult = z.infer<typeof taskHistorySearchResultSchema>;

export const taskHistoryPageSchema = z.object({
  taskId: z.string(),
  history: taskHistoryStateSchema,
  entries: z.array(taskHistoryEntrySchema),
  /** Older entries exist: pass this as `before`. */
  older: entryNumberSchema.optional(),
  /** Newer entries exist: pass this as `after`. */
  newer: entryNumberSchema.optional(),
}).strict();
export type TaskHistoryPage = z.infer<typeof taskHistoryPageSchema>;

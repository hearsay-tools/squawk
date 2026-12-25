import { z } from 'zod';
import { askContextSchema, askRequestSchema } from './ask-schema.ts';
import { cardAttachmentsInputSchema } from './card-attachments.ts';
import { ciWaitRequestSchema } from './ci-wait.ts';
import { workerIdsSchema } from './delegation.ts';
import { workerWaitModeSchema } from './worker-outcome.ts';
import { NOTE_MAX, PID_MIN, PEER_WAIT_DEFAULT_SECONDS, PEER_WAIT_MAX_SECONDS, PROCESS_EXIT_FILE_MAX, PROCESS_TIMEOUT_DEFAULT_SECONDS, PROCESS_TIMEOUT_MAX_SECONDS, TIMER_MAX_SECONDS, TIMER_MIN_SECONDS, WAIT_LIMIT, WAIT_MESSAGE_MAX } from './wait-limits.ts';
import { supervisorCardSummarySchema } from './cards.ts';
import { askErrorCodeSchema, doneDeliveredInputSchema, doneErrorCodeSchema, doneOwedInputSchema, openWaitSchema, waitErrorCodeSchema, waitPhaseSchema } from './waits.ts';

/**
 * The agent tools' requests and answers: `squawk_wait`, `squawk_ask`, `squawk_cancel_wait` and
 * `squawk_done`. They live apart from the stored wait list in `waits.ts`, so a module that reads only
 * a wait entry does not load the tool schemas (hearsay-tools/squawk#4143).
 */

const pidSchema = z.number().int().min(PID_MIN);

const oneModeTakesOneId = (ids: readonly string[], mode: string | undefined, ctx: z.RefinementCtx) => {
  if (mode === 'one' && ids.length !== 1) ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
};
const waitTimeoutSeconds = z.number().int().min(1).max(PEER_WAIT_MAX_SECONDS).default(PEER_WAIT_DEFAULT_SECONDS);

/** The fields every kind takes, a registered plugin kind included. */
const registrationFields = { operation_id: z.uuid().optional(), note: z.string().max(NOTE_MAX).optional() };

/** `squawk_wait`. The `pr` branch keeps the removed `cezar_wait_for_ci`'s bounds and default;
 *  it replaced kind `ci` (hearsay-tools/cezarion#1425). Kind `task` moved to `task_wait`
 *  (E6 S4, hearsay-tools/squawk#4808), while kind `request` waits on request replies. */
export const builtInSquawkWaitRequestSchema = z.discriminatedUnion('kind', [
  ciWaitRequestSchema.extend({ kind: z.literal('pr'), ...registrationFields }).strict(),
  z.object({
    kind: z.literal('request'), ...registrationFields,
    request_ids: workerIdsSchema,
    mode: workerWaitModeSchema.optional(),
    timeout_seconds: waitTimeoutSeconds,
  }).strict().superRefine((request, ctx) => oneModeTakesOneId(request.request_ids, request.mode, ctx)),
  z.object({
    kind: z.literal('timer'), ...registrationFields,
    seconds: z.number().int().min(TIMER_MIN_SECONDS).max(TIMER_MAX_SECONDS),
    close_session: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('process'), ...registrationFields,
    pid: pidSchema,
    exit_file: z.string().min(1).max(PROCESS_EXIT_FILE_MAX).optional(),
    timeout_seconds: z.number().int().min(1).max(PROCESS_TIMEOUT_MAX_SECONDS).default(PROCESS_TIMEOUT_DEFAULT_SECONDS),
  }).strict(),
]);
export type BuiltInSquawkWaitRequest = z.infer<typeof builtInSquawkWaitRequestSchema>;
export type BuiltInSquawkWaitRequestInput = z.input<typeof builtInSquawkWaitRequestSchema>;

const builtInRequestKinds = new Set(['pr', 'request', 'timer', 'process']);
const deadlineRequiredAnswerKinds = new Set([...builtInRequestKinds, 'task']);
const reservedRequestKinds = new Set([...builtInRequestKinds, 'task', 'ci', 'worker', 'peer', 'human', 'subagent', 'plugin']);
const pluginWaitRequestSchema = z.object({
  kind: z.string().min(1).max(64), ...registrationFields,
}).catchall(z.unknown()).refine((request) => !reservedRequestKinds.has(request.kind), { path: ['kind'], message: 'built-in wait kinds require their built-in request shape' });

const waitRequestInputSchema = z.union([builtInSquawkWaitRequestSchema, pluginWaitRequestSchema]);

const standingPrWaitRequestSchema = ciWaitRequestSchema
  .omit({ until: true, wake_on_conflict: true, checks: true })
  .extend({ kind: z.literal('pr'), ...registrationFields, watch: ciWaitRequestSchema.shape.watch.unwrap() })
  .strict();

/** Dispatch before validation so a malformed built-in retains its original Zod issues.
 *  Standing PR Watch requests (`watch` present) route through `standingPrWaitRequestSchema` so explicit
 *  one-shot `until`/`wake_on_conflict` keys are rejected while re-parsing parsed output stays idempotent. */
export const squawkWaitRequestSchema = z.custom<z.input<typeof waitRequestInputSchema>>().transform((request, ctx) => {
  const kind = request && typeof request === 'object' && 'kind' in request ? request.kind : undefined;
  const isStandingPr = kind === 'pr' && request && typeof request === 'object'
    && 'watch' in request && (request as { watch?: unknown }).watch !== undefined;
  const schema = isStandingPr
    ? standingPrWaitRequestSchema
    : (typeof kind === 'string' && builtInRequestKinds.has(kind) ? builtInSquawkWaitRequestSchema : pluginWaitRequestSchema);
  const parsed = schema.safeParse(request);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({ ...issue });
    return z.NEVER;
  }
  return parsed.data as BuiltInSquawkWaitRequest | z.infer<typeof pluginWaitRequestSchema>;
});
export type SquawkWaitRequest = z.infer<typeof squawkWaitRequestSchema>;
/** What a caller may send: the defaults (`until`, `wake_on_conflict`, `timeout_seconds`) still unset. */
export type SquawkWaitRequestInput = z.input<typeof squawkWaitRequestSchema>;

export const squawkCancelWaitRequestSchema = z.object({ wait_id: z.uuid() }).strict();
export type SquawkCancelWaitRequest = z.infer<typeof squawkCancelWaitRequestSchema>;

const message = z.string().max(WAIT_MESSAGE_MAX);

const registrationAnswerFields = {
  operation_id: z.uuid().optional(),
};
export const squawkWaitAnswerSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true), ...registrationAnswerFields,
    effect: z.enum(['applied', 'unchanged']).optional(),
    deduplicated: z.boolean().optional(), replayed: z.boolean().optional(), wait_phase: z.enum([...waitPhaseSchema.options, 'unavailable']).optional(),
    wait_id: z.uuid(),
    /** The kind the call asked for: a `request` wait is stored as a `worker` entry. */
    kind: z.string().min(1).max(64),
    deadline: z.iso.datetime().optional(),
    /** What to do about work still running in a session that this wait lets close. */
    reminder: message.optional(),
    open_waits: z.array(openWaitSchema).max(WAIT_LIMIT),
  }).strict().superRefine((answer, ctx) => {
    if (deadlineRequiredAnswerKinds.has(answer.kind) && answer.deadline === undefined) {
      ctx.addIssue({ code: 'invalid_type', expected: 'string', path: ['deadline'], message: 'Invalid input: expected string, received undefined' });
    }
  }),
  z.object({
    ok: z.literal(false), ...registrationAnswerFields,
    effect: z.enum(['refused', 'unknown']).optional(),
    retained_wait: openWaitSchema.optional(),
    code: waitErrorCodeSchema,
    message,
    open_waits: z.array(openWaitSchema).max(WAIT_LIMIT).optional(),
  }).strict(),
]);
export type SquawkWaitAnswer = z.infer<typeof squawkWaitAnswerSchema>;

/**
 * `squawk_ask` (hearsay-tools/cezarion#1234): the user's answer, asked with a card. A question
 * without options is open, and the user types its answer. The wait it opens has no deadline.
 * `context` is required here (hearsay-tools/cezarion#1458), optional in every stored shape.
 */
export const squawkAskRequestSchema = askRequestSchema.extend({ context: askContextSchema, attachments: cardAttachmentsInputSchema.optional() });
export type SquawkAskRequest = z.infer<typeof squawkAskRequestSchema>;


/** `wait_id` is the run's blocking card barrier wait; `card_id` is the `question` card the call
 *  opened, or the open one an exact repeat returns (hearsay-tools/squawk#5226). */
export const squawkAskAnswerSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), wait_id: z.uuid(), card_id: z.uuid(), open_waits: z.array(openWaitSchema).max(WAIT_LIMIT) }).strict(),
  z.object({
    ok: z.literal(false),
    code: askErrorCodeSchema,
    message,
    open_waits: z.array(openWaitSchema).max(WAIT_LIMIT).optional(),
    open_cards: z.array(supervisorCardSummarySchema).optional(),
  }).strict(),
]);
export type SquawkAskAnswer = z.infer<typeof squawkAskAnswerSchema>;

/** `already_resolved`: the result is owed and arrives with the next wake; cancelling is a no-op.
 *  `human_question`: the question already reached the user, so only their answer ends it.
 *  `blocking_card`: open blocking supervisor cards control the barrier wait; submit or clear them instead. */
export const squawkCancelWaitAnswerSchema = z.discriminatedUnion('cancelled', [
  z.object({
    cancelled: z.literal(true),
    wait_id: z.uuid(),
    open_waits: z.array(openWaitSchema).max(WAIT_LIMIT),
  }).strict(),
  z.object({
    cancelled: z.literal(false),
    code: z.enum(['not_found', 'already_resolved', 'human_question', 'blocking_card', 'invalid_request', 'unavailable']),
    message,
    open_waits: z.array(openWaitSchema).max(WAIT_LIMIT).optional(),
  }).strict(),
]);
export type SquawkCancelWaitAnswer = z.infer<typeof squawkCancelWaitAnswerSchema>;

/** `squawk_done`: the run finishes when this turn ends. The summary becomes the closing note. */
export const squawkDoneRequestSchema = z.object({ summary: z.string().max(2000).optional() }).strict();
export type SquawkDoneRequest = z.infer<typeof squawkDoneRequestSchema>;

const doneAccepted = {
  ok: z.literal(true),
  finishes: z.literal('at_turn_end'),
  open_waits: z.array(openWaitSchema).max(WAIT_LIMIT),
  /** Work the finish does not wait for, such as a root task's missing report. */
  reminder: message.optional(),
};

/** An accepted done finishes the task, completes a non-final workflow step and starts `next_step`
 *  (hearsay-tools/cezarion#1620), or enters Pending Finish (`finishes: 'on_merge'`) when the final
 *  step has a merge-in-flight Standing PR Watch (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §6). */
export const squawkDoneAnswerSchema = z.discriminatedUnion('ok', [
  z.discriminatedUnion('finishes', [
    z.discriminatedUnion('completes', [
      z.object({ ...doneAccepted, completes: z.literal('task') }).strict(),
      z.object({ ...doneAccepted, completes: z.literal('step'), next_step: z.string().min(1) }).strict(),
    ]),
    z.object({
      ok: z.literal(true),
      finishes: z.literal('on_merge'),
      completes: z.literal('task'),
      watch_id: z.uuid(),
      pr_key: z.string().min(1).max(512),
      open_waits: z.array(openWaitSchema).max(WAIT_LIMIT),
      reminder: message.optional(),
    }).strict(),
  ]),
  z.object({
    ok: z.literal(false),
    code: doneErrorCodeSchema,
    message,
    /** The workers that block the finish, and why each one does. */
    workers: z.array(z.object({
      worker_id: z.string(),
      reason: z.enum(['outstanding', 'uncollected', 'question']),
    }).strict()).max(64).optional(),
    open_waits: z.array(openWaitSchema).max(WAIT_LIMIT).optional(),
    /** `input_pending` (hearsay-tools/squawk#2587): what the run still owes the agent. */
    owed: z.array(doneOwedInputSchema).max(64).optional(),
    /** `input_pending` (hearsay-tools/squawk#4697): ready wait results and queued messages delivered directly in this refusal. */
    delivered: z.array(doneDeliveredInputSchema).max(64).optional(),
  }).strict(),
]);
export type SquawkDoneAnswer = z.infer<typeof squawkDoneAnswerSchema>;

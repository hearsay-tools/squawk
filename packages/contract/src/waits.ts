import { z } from 'zod';
import { askContextSchema, askRequestSchema } from './ask-schema.ts';
import { ATTENTION_BUCKETS } from './attention-constants.ts';
import { CARD_OPEN_LIMIT } from './cards.ts';
import { ciPrIdentitySchema, ciWaitErrorCodeSchema, ciWaitResultSchema, prWaitChecksSchema, prWaitUntilSchema, prWatchCursorSchema, prWatchSummarySchema, prWatchTriggerSchema } from './ci-wait.ts';
import { listsWorkers, peerWaitResultSchema, refinePeerWaitResult, workerIdsSchema } from './delegation.ts';
import { SQUAWK_CODE_PATTERN } from './run-limits.ts';
import { runStatusSchema } from './run-status.ts';
import { workerOutcomeSchema, workerWaitModeSchema, type WorkerOutcome } from './worker-outcome.ts';
import type { PeerWaitResult, PeerWaitView, WorkerCompletionWait, WorkerWait } from './delegation.ts';
import { requestOutcomeSchema } from './conversations.ts';
import type { RunRecord } from './runs.ts';
import { isUsageLimitHold, usageLimitHoldOf } from './usage-limit-hold.ts';
import {
  WAIT_LIMIT,
  LAST_WAITS_LIMIT,
  TIMER_MIN_SECONDS,
  TIMER_MAX_SECONDS,
  TIMER_SESSION_MAX_SECONDS,
  PROCESS_TIMEOUT_DEFAULT_SECONDS,
  PROCESS_TIMEOUT_MAX_SECONDS,
  PROCESS_EXIT_FILE_MAX,
  PEER_WAIT_DEFAULT_SECONDS,
  PEER_WAIT_MAX_SECONDS,
  SUBAGENT_WAIT_DEADLINE_SECONDS,
  SUBAGENT_WAIT_GRACE_SECONDS,
  SUBAGENT_WAIT_CHILD_LIMIT,
  WAIT_MESSAGE_MAX,
  NOTE_MAX,
  PID_MIN,
} from './wait-limits.ts';
import { asksHuman } from './waiting-on.ts';

export {
  withRootLedger,
  requestsToPeers,
  workerWaitTargets,
  computeWaitingOn,
  asksHuman,
  hasOpenCardWait,
  asksQuestion,
  questionWaits,
  hasResolvedWait,
  resolveWaitingOn,
  runningStandingPrWatchNumber,
  prWaitEndsAt,
  type WaitingOnInput,
  type WorkerWaitTarget,
} from './waiting-on.ts';
export {
  isUsageLimitHold,
  usageLimitHoldOf,
  WAIT_LIMIT,
  LAST_WAITS_LIMIT,
  TIMER_MIN_SECONDS,
  TIMER_MAX_SECONDS,
  TIMER_SESSION_MAX_SECONDS,
  PROCESS_TIMEOUT_DEFAULT_SECONDS,
  PROCESS_TIMEOUT_MAX_SECONDS,
  PROCESS_EXIT_FILE_MAX,
  PEER_WAIT_DEFAULT_SECONDS,
  PEER_WAIT_MAX_SECONDS,
  SUBAGENT_WAIT_DEADLINE_SECONDS,
  SUBAGENT_WAIT_GRACE_SECONDS,
  SUBAGENT_WAIT_CHILD_LIMIT,
  WAIT_MESSAGE_MAX,
  NOTE_MAX,
  PID_MIN,
};

/**
 * The wait list (spec `.ai/specs/2026-10-17-unified-waits.md`; phase 1 is
 * hearsay-tools/cezarion#1233). A run holds its open and recently settled waits in
 * `RunRecord.waits`; the agent opens one with `squawk_wait` and closes it with
 * `squawk_cancel_wait`. A wait ends only when its own event fires, its deadline passes, or someone
 * cancels it. Phase 1 carries the `ci` and `timer` kinds; phase 2 (hearsay-tools/cezarion#1234)
 * adds `human`, which the agent opens with `squawk_ask` and which has no deadline: it ends when
 * the user answers or the agent cancels it.
 * Phase 3a (hearsay-tools/cezarion#1235) adds `worker`, which waits on workers' outcomes or on
 * replies to requests and has a deadline. Phase 3b (hearsay-tools/cezarion#1301) moves the
 * completion gate's own wait into the list as a `source: 'cezar'`, `via: 'completion'` worker
 * entry with no deadline, so the list is all `computeWaitingOn` reads.
 * hearsay-tools/cezarion#1995 adds `peer` (spec `2026-10-27-task-communication-protocol` § 7): a root
 * task waits for named peer root tasks to write or to settle, with a deadline.
 * hearsay-tools/cezarion#2431 adds `subagent`: Squawk's own wait on the native subagents a turn left
 * running, with a safety deadline.
 */

const pidSchema = z.number().int().min(PID_MIN);

/** `open` → `resolved` (its event fired or its deadline passed) → `delivered`, or `cancelled`. */
export const waitPhaseSchema = z.enum(['open', 'resolved', 'delivered', 'cancelled']);
export type WaitPhase = z.infer<typeof waitPhaseSchema>;
/** What opened the wait: the tool itself, or one of the aliases that map into the same list.
 *  `no-wait` is the human wait Squawk opens when a nudged turn still ends without one; `budget`
 *  is the one it opens when the automatic-wake budget is spent; `cez-worker-wait` is
 *  `cez worker wait`, the alias that opens a `worker` wait; `completion` is the worker wait
 *  Squawk opens for a root whose done is refused twice (hearsay-tools/cezarion#1301).
 *  `cez-message-wait` is `cez message wait --peer` (hearsay-tools/cezarion#1995); a request wait
 *  from `cez message wait --request` keeps `cez-worker-wait`. `native-subagents` is the subagent
 *  wait Squawk opens when a turn ends with native subagents still running (hearsay-tools/cezarion#2431). */
export const waitViaSchema = z.enum([
  // `cezar_wait`, `cezar_wait_for_ci` and `cezar_ask` are kept for stored rows and schema-16/17 boundary mapping (hearsay-tools/cezarion#1236, E6 P3).
  'squawk_wait', 'squawk_ask', 'squawk_action', 'task_wait', 'cezar_wait', 'cezar_wait_for_ci', 'cezar_ask', 'monitoring-line', 'schedule-wakeup', 'ask-line', 'native-ask', 'no-wait', 'budget',
  'cez-worker-wait', 'completion', 'cez-message-wait', 'native-subagents',
]);
export type WaitVia = z.infer<typeof waitViaSchema>;

const waitBaseShape = {
  id: z.uuid(),
  source: z.enum(['agent', 'cezar']),
  via: waitViaSchema,
  registeredAt: z.iso.datetime(),
  phase: waitPhaseSchema,
  resolvedAt: z.iso.datetime().optional(),
  deliveredAt: z.iso.datetime().optional(),
  cancelledAt: z.iso.datetime().optional(),
  turnId: z.string().min(1).max(256),
  /** What the agent asked to get back at the wake. Every `squawk_wait` kind takes it (hearsay-tools/squawk#5866). */
  note: z.string().max(NOTE_MAX).optional(),
};

/** A pull request's checks or its merge (hearsay-tools/cezarion#1425; kind `ci` before it, which
 *  the store reads as `until: 'checks'`, `wakeOnConflict: true`). */
export const prWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('pr'),
  deadline: z.iso.datetime(),
  ...ciPrIdentitySchema.shape,
  generation: z.string().min(1).max(256),
  timeoutSeconds: z.number().int().min(1).max(7200),
  until: prWaitUntilSchema,
  wakeOnConflict: z.boolean(),
  /** Absent on waits stored before hearsay-tools/squawk#4392: they waited on every check. */
  checks: prWaitChecksSchema.optional(),
  /** The caller named a head GitHub did not show yet at registration (hearsay-tools/squawk#3972). */
  callerHead: z.literal(true).optional(),
  /** Standing PR Watch fields (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §1); absent on one-shot PR waits. */
  watchId: z.uuid().optional(),
  wakeOn: z.array(prWatchTriggerSchema).min(1).max(6).optional(),
  seenCursor: prWatchCursorSchema.optional(),
  blockerFingerprint: z.string().max(512).optional(),
  blockerFirstSeenAt: z.iso.datetime().optional(),
  watchWakeCount: z.number().int().nonnegative().optional(),
  watchExpiresAt: z.iso.datetime().optional(),
  lastObservedAt: z.iso.datetime().optional(),
  lastObservationSummary: prWatchSummarySchema.optional(),
  result: ciWaitResultSchema.optional(),
}).strict();
export type PrWaitEntry = z.infer<typeof prWaitEntrySchema>;

export const timerWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('timer'),
  deadline: z.iso.datetime(),
  seconds: z.number().int().min(TIMER_MIN_SECONDS).max(TIMER_MAX_SECONDS),
  /** The agent releases the session and slot while a short timer runs (hearsay-tools/squawk#188). */
  closeSession: z.literal(true).optional(),
}).strict();
export type TimerWaitEntry = z.infer<typeof timerWaitEntrySchema>;

/**
 * How a process wait ended (hearsay-tools/cezarion#1446): the exit file has content (`exitCode`
 * when its first line is an integer, else `exitFileNote`), the process is gone with no exit file
 * or an empty one (`exited`, code unknown), it still ran at the deadline, or the check failed (`error`).
 */
export const processWaitResultSchema = z.object({
  outcome: z.enum(['exit_file', 'exited', 'deadline', 'error']),
  observedAt: z.iso.datetime(),
  exitCode: z.number().int().min(-2147483648).max(2147483647).optional(),
  exitFileNote: z.literal('not-an-exit-code').optional(),
  diagnostic: z.string().max(512).optional(),
}).strict();
export type ProcessWaitResult = z.infer<typeof processWaitResultSchema>;

/**
 * A command the agent started in the background, watched by its PID (hearsay-tools/cezarion#1446).
 * `startToken` pins the process incarnation, so a reused PID never matches; it is absent when the
 * PID was already gone at registration or the platform cannot say. `exitFile` is the resolved
 * absolute path the command writes its exit code to.
 */
export const processWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('process'),
  deadline: z.iso.datetime(),
  timeoutSeconds: z.number().int().min(1).max(PROCESS_TIMEOUT_MAX_SECONDS),
  pid: pidSchema,
  startToken: z.string().min(1).max(256).optional(),
  exitFile: z.string().min(1).max(PROCESS_EXIT_FILE_MAX).optional(),
  result: processWaitResultSchema.optional(),
}).strict();
export type ProcessWaitEntry = z.infer<typeof processWaitEntrySchema>;

/** The user. `questions` is the card the agent asked with, absent for a plain "your turn";
 *  `askSeq` is the event Squawk showed it as, once the turn ended: its `ask.requested`, the human
 *  gate a wait without a card raises, or the note that shows Squawk's own wait. */
export const humanWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('human'),
  questions: askRequestSchema.shape.questions.optional(),
  /** The card's Markdown context (hearsay-tools/cezarion#1458); absent on waits recorded before it. */
  context: askContextSchema.optional(),
  askSeq: z.number().int().nonnegative().optional(),
}).strict();
export type HumanWaitEntry = z.infer<typeof humanWaitEntrySchema>;

/** One submitted blocking card outcome held on the `card` barrier wait until delivery. */
export const cardBarrierOutcomeSchema = z.object({
  cardId: z.uuid(),
  kind: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  resolvedBy: z.enum(['operator', 'parent', 'agent', 'auto-clear', 'archive', 'stop']),
  resolvedAt: z.string(),
  outcomeSummary: z.string().max(1_000).optional(),
  outcomeData: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type CardBarrierOutcome = z.infer<typeof cardBarrierOutcomeSchema>;

/** Wait kind discriminator for blocking Supervisor Card barrier waits. */
export const CARD_WAIT_KIND = 'card' as const;

/** Maximum accumulated blocking card outcomes retained on a single `kind: 'card'` barrier wait. */
export const CARD_BARRIER_OUTCOMES_MAX = 32;

/** Dedicated blocking barrier wait shared by all open `blocking: true` Supervisor Cards on a run
 *  (spec `.ai/specs/2026-12-06-supervisor-cards.md` §2). `cardIds` holds currently open/submitting
 *  blocking card ids; `outcomes` accumulates submitted barrier outcomes in submission order until
 *  delivery so closed-card eviction can never drop them. */
export const cardWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('card'),
  // Up to CARD_OPEN_LIMIT non-native cards plus the one live native question card (hearsay-tools/squawk#5233).
  cardIds: z.array(z.uuid()).max(CARD_OPEN_LIMIT + 1),
  outcomes: z.array(cardBarrierOutcomeSchema).max(CARD_BARRIER_OUTCOMES_MAX).optional(),
}).strict();
export type CardWaitEntry = z.infer<typeof cardWaitEntrySchema>;

export const attentionBucketSchema = z.enum(ATTENTION_BUCKETS);

export const taskWaitForSchema = z.enum(['settled', 'attention', 'message']);
export type TaskWaitFor = z.infer<typeof taskWaitForSchema>;

export const taskWaitRelationSchema = z.enum(['supervised', 'peer']);
export type TaskWaitRelation = z.infer<typeof taskWaitRelationSchema>;

export const taskWaitOutcomeSchema = z.object({
  taskId: z.uuid(),
  revision: z.number().int().nonnegative(),
  reason: z.enum(['settled', 'attention', 'message', 'deleted']),
  relation: taskWaitRelationSchema,
  status: runStatusSchema.optional(),
  attention: attentionBucketSchema.optional(),
  messageId: z.uuid().optional(),
  observedAt: z.iso.datetime(),
  summary: z.string().max(4_000).optional(),
}).strict();
export type TaskWaitOutcome = z.infer<typeof taskWaitOutcomeSchema>;

function checkCompletionDeadline(
  wait: { source: 'agent' | 'cezar'; via: WaitVia; deadline?: string | undefined; timeoutSeconds?: number | undefined },
  kindLabel: string,
  ctx: z.RefinementCtx,
): void {
  const hasDeadline = wait.deadline !== undefined;
  const hasTimeout = wait.timeoutSeconds !== undefined;
  const completionWait = wait.source === 'cezar' && wait.via === 'completion';
  if (!completionWait) {
    if (!hasDeadline) ctx.addIssue({ code: 'custom', message: `a ${kindLabel} wait requires a deadline`, path: ['deadline'] });
    if (!hasTimeout) ctx.addIssue({ code: 'custom', message: `a ${kindLabel} wait requires timeoutSeconds`, path: ['timeoutSeconds'] });
  } else if (hasDeadline !== hasTimeout) {
    ctx.addIssue({ code: 'custom', message: `a cezar completion ${kindLabel} wait takes deadline and timeoutSeconds together or neither`, path: [hasDeadline ? 'timeoutSeconds' : 'deadline'] });
  }
}

/**
 * Unified task wait (E3, spec `2026-12-02-task-waits.md` Decision 2): waits on 1..32 supervised
 * or peer tasks for any non-empty subset of `settled`, `attention`, and `message` (peer only).
 * Persisted to schema 16 via `runs/task-wait-codec.ts` as `worker`/`peer` + `taskWaitExtras`.
 */
export const taskWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('task'),
  // Omitted only on source: 'cezar', via: 'completion' (Squawk's completion wait).
  deadline: z.iso.datetime().optional(),
  timeoutSeconds: z.number().int().min(1).max(PEER_WAIT_MAX_SECONDS).optional(),
  ids: workerIdsSchema,
  mode: workerWaitModeSchema,
  /** Sorted unique non-empty subset: ['settled'], ['message', 'settled'], ['attention', 'settled']. */
  for: z.array(taskWaitForSchema).min(1).max(3),
  /** Caller-to-target relation checked at registration (governs wake charging and WaitingOn). */
  relation: taskWaitRelationSchema,
  revisions: z.array(z.object({ taskId: z.uuid(), revision: z.number().int().nonnegative() }).strict()).max(32),
  outcomes: z.array(taskWaitOutcomeSchema).max(32),
  result: z.object({ reason: z.enum(['outcome', 'timeout']) }).strict().optional(),
  wakeInputId: z.uuid().optional(),
}).strict().superRefine((wait, ctx) => {
  checkCompletionDeadline(wait, 'task', ctx);
  if (wait.mode === 'one' && wait.ids.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
  if (new Set(wait.for).size !== wait.for.length) {
    ctx.addIssue({ code: 'custom', message: 'for entries must be unique', path: ['for'] });
  }
  if (wait.relation === 'supervised' && wait.for.includes('message')) {
    ctx.addIssue({ code: 'custom', message: 'supervised task waits cannot wait for message', path: ['for'] });
  }
});
export type TaskWaitEntry = z.infer<typeof taskWaitEntrySchema>;
export type DeadlinedTaskWaitEntry = TaskWaitEntry & { deadline: string };
export const hasTaskDeadline = (entry: TaskWaitEntry): entry is DeadlinedTaskWaitEntry => entry.deadline !== undefined;

/**
 * Replies to requests the run sent (E3, split from `worker` into its own wait kind owned by
 * delegation/conversations). Persisted to schema 16 via `runs/task-wait-codec.ts`.
 */
export const requestWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('request'),
  // Omitted only on source: 'cezar', via: 'completion' (Squawk's completion wait).
  deadline: z.iso.datetime().optional(),
  timeoutSeconds: z.number().int().min(1).max(PEER_WAIT_MAX_SECONDS).optional(),
  mode: workerWaitModeSchema.optional(),
  requestIds: workerIdsSchema,
  requestOutcomes: z.array(requestOutcomeSchema).max(32),
  result: z.object({ reason: z.enum(['outcome', 'timeout']) }).strict().optional(),
  wakeInputId: z.uuid().optional(),
}).strict().superRefine((wait, ctx) => {
  checkCompletionDeadline(wait, 'request', ctx);
  if (wait.mode === 'one' && wait.requestIds.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
});
export type RequestWaitEntry = z.infer<typeof requestWaitEntrySchema>;
export type DeadlinedRequestWaitEntry = RequestWaitEntry & { deadline: string };
export const hasRequestDeadline = (entry: RequestWaitEntry): entry is DeadlinedRequestWaitEntry => entry.deadline !== undefined;

/**
 * One E3-only extra stored beside schema-16 on-disk `worker`/`peer` entries (Decision 4).
 * Keyed by `location` (`wait` + `waitId`, or `receipt` + `operationId`); `basis` detects a stale
 * extra written before a schema-16 binary mutated the on-disk entry.
 */
export const taskWaitExtraSchema = z.object({
  waitId: z.uuid(),
  location: z.enum(['wait', 'receipt']),
  /** Required when `location` is `receipt`: the receipt's `operationId` (`waitRegistrations[].operationId`). */
  operationId: z.string().min(1).optional(),
  /** SHA-256 of the canonical JSON of the on-disk worker/peer entry this extra was written with. */
  basis: z.string().regex(/^[0-9a-f]{64}$/),
  for: z.array(taskWaitForSchema).min(1).max(3).optional(),
  mode: workerWaitModeSchema.optional(),
  revisions: z.array(z.object({ taskId: z.uuid(), revision: z.number().int().nonnegative() }).strict()).max(32).optional(),
  outcomes: z.array(taskWaitOutcomeSchema).max(32).optional(),
  wakeInputId: z.uuid().optional(),
}).strict().superRefine((extra, ctx) => {
  if (extra.location === 'receipt' && extra.operationId === undefined) {
    ctx.addIssue({ code: 'custom', message: 'operationId is required when location is receipt', path: ['operationId'] });
  }
  if (extra.location === 'wait' && extra.operationId !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'operationId is not allowed when location is wait', path: ['operationId'] });
  }
});
export type TaskWaitExtra = z.infer<typeof taskWaitExtraSchema>;

/**
 * Schema-16 on-disk `worker` wait shape, retained for the store boundary codec
 * (`runs/task-wait-codec.ts`) so `runs.db` stays at schema version 16 across upgrades and
 * downgrades (Decision 4). Never appears in decoded in-memory `Wait` lists.
 */
export const storedWorkerWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('worker'),
  // Squawk's completion wait has neither: it ends when its workers settle (hearsay-tools/cezarion#1301).
  deadline: z.iso.datetime().optional(),
  timeoutSeconds: z.number().int().min(1).max(PEER_WAIT_MAX_SECONDS).optional(),
  mode: workerWaitModeSchema.optional(),
  workerIds: workerIdsSchema.optional(),
  revisions: z.array(z.object({ workerId: z.uuid(), revision: z.number().int().nonnegative() }).strict()).max(32).optional(),
  outcomes: z.array(workerOutcomeSchema).max(32).optional(),
  requestIds: workerIdsSchema.optional(),
  requestOutcomes: z.array(requestOutcomeSchema).max(32).optional(),
  result: z.object({ reason: z.enum(['outcome', 'timeout']) }).strict().optional(),
  wakeInputId: z.uuid().optional(),
}).strict().superRefine((wait, ctx) => {
  const hasDeadline = wait.deadline !== undefined;
  const hasTimeout = wait.timeoutSeconds !== undefined;
  if (wait.source === 'agent') {
    if (!hasDeadline) ctx.addIssue({ code: 'custom', message: 'an agent worker wait requires a deadline', path: ['deadline'] });
    if (!hasTimeout) ctx.addIssue({ code: 'custom', message: 'an agent worker wait requires timeoutSeconds', path: ['timeoutSeconds'] });
  } else if (hasDeadline !== hasTimeout) {
    ctx.addIssue({ code: 'custom', message: 'a cezar worker wait takes deadline and timeoutSeconds together or neither', path: [hasDeadline ? 'timeoutSeconds' : 'deadline'] });
  }
  const byWorker = wait.workerIds !== undefined;
  const byRequest = wait.requestIds !== undefined;
  if (byWorker === byRequest) {
    ctx.addIssue({ code: 'custom', message: 'a worker wait names workerIds or requestIds, exactly one', path: [byWorker ? 'requestIds' : 'workerIds'] });
    return;
  }
  if (wait.mode === 'one' && (wait.workerIds ?? wait.requestIds)?.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
  const own = byWorker ? ['revisions', 'outcomes'] as const : ['requestOutcomes'] as const;
  const other = byWorker ? ['requestOutcomes'] as const : ['revisions', 'outcomes'] as const;
  for (const key of own) {
    if (wait[key] === undefined) ctx.addIssue({ code: 'custom', message: `${key} is required with ${byWorker ? 'workerIds' : 'requestIds'}`, path: [key] });
  }
  for (const key of other) {
    if (wait[key] !== undefined) ctx.addIssue({ code: 'custom', message: `${key} does not go with ${byWorker ? 'workerIds' : 'requestIds'}`, path: [key] });
  }
});
export type StoredWorkerWaitEntry = z.infer<typeof storedWorkerWaitEntrySchema>;

/** Why a peer wait resolved (hearsay-tools/cezarion#1995): `delegation.ts` defines the union, which
 *  the CLI view shares. */
export { peerWaitResultSchema, type PeerWaitResult } from './delegation.ts';

/**
 * Schema-16 on-disk `peer` wait shape, retained for the store boundary codec
 * (`runs/task-wait-codec.ts`). Never appears in decoded in-memory `Wait` lists.
 */
export const storedPeerWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('peer'),
  deadline: z.iso.datetime(),
  timeoutSeconds: z.number().int().min(1).max(PEER_WAIT_MAX_SECONDS),
  peerIds: workerIdsSchema,
  result: peerWaitResultSchema.optional(),
}).strict().superRefine(refinePeerWaitResult);
export type StoredPeerWaitEntry = z.infer<typeof storedPeerWaitEntrySchema>;

/** Project a peer `task` wait's settled outcome onto the schema-16 `PeerWaitResult` shape. */
export function peerResultFromTaskWait(entry: Pick<TaskWaitEntry, 'phase' | 'result' | 'outcomes'>): PeerWaitResult | undefined {
  if (entry.phase !== 'resolved' && entry.phase !== 'delivered') return undefined;
  if (entry.result?.reason === 'timeout') return { reason: 'timeout' };
  const first = entry.outcomes[0];
  if (first?.reason === 'message' && first.messageId !== undefined) {
    return { reason: 'message', peerRunId: first.taskId, messageId: first.messageId };
  }
  if (first) return { reason: 'settled', peerRunId: first.taskId };
  return { reason: 'timeout' };
}

/** A peer `task` wait as `hsq message wait --peer` and `hsq message cancel-wait` answer it. */
export function peerWaitView(entry: DeadlinedTaskWaitEntry): PeerWaitView {
  const result = peerResultFromTaskWait(entry);
  return { id: entry.id, peerIds: entry.ids, deadline: entry.deadline, phase: entry.phase, ...(result ? { result } : {}) };
}

/** One native subagent a subagent wait follows: the runner's id for its root task item, and its
 *  last status. `cancelled` is a child the runner stopped or declined. */
export const subagentChildSchema = z.object({
  id: z.string().min(1).max(256),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
}).strict();
export type SubagentChild = z.infer<typeof subagentChildSchema>;

/** Why a subagent wait ended (hearsay-tools/cezarion#2431): every child ended (`settled`), the safety
 *  deadline passed (`timeout`), a restart found no session to hold the children (`interrupted`), or
 *  the runner resumed the parent itself (`superseded`, a cancelled entry). */
export const subagentWaitResultSchema = z.object({ reason: z.enum(['settled', 'timeout', 'interrupted', 'superseded']) }).strict();
export type SubagentWaitResult = z.infer<typeof subagentWaitResultSchema>;

/**
 * The native subagents a turn left running (hearsay-tools/cezarion#2431). Squawk opens it at the
 * turn end instead of a monitoring timer: the park keeps its session, which holds the children, and
 * a monitoring-pool slot. It resolves when every child ended and the runner did not resume the
 * parent within a grace, or at its deadline, which each child event moves.
 */
export const subagentWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('subagent'),
  source: z.literal('cezar'),
  via: z.literal('native-subagents'),
  deadline: z.iso.datetime(),
  children: z.array(subagentChildSchema).min(1).max(SUBAGENT_WAIT_CHILD_LIMIT),
  result: subagentWaitResultSchema.optional(),
}).strict();
export type SubagentWaitEntry = z.infer<typeof subagentWaitEntrySchema>;

/** The children a subagent wait still waits on. */
export function runningSubagents(wait: Pick<SubagentWaitEntry, 'children'>): number {
  return wait.children.filter((child) => child.status === 'running').length;
}

/** An open plugin-owned wait; its data remains readable without the plugin installed. */
export const pluginWaitEntrySchema = z.object({
  ...waitBaseShape,
  via: z.string().min(1).max(64),
  kind: z.literal('plugin'),
  pluginKind: z.string().min(1).max(64),
  deadline: z.iso.datetime().optional(),
  summary: z.string().max(256),
  payload: z.record(z.string(), z.unknown()),
  result: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type PluginWaitEntry = z.infer<typeof pluginWaitEntrySchema>;

export const waitSchema = z.discriminatedUnion('kind', [
  prWaitEntrySchema,
  timerWaitEntrySchema,
  humanWaitEntrySchema,
  cardWaitEntrySchema,
  taskWaitEntrySchema,
  requestWaitEntrySchema,
  processWaitEntrySchema,
  subagentWaitEntrySchema,
  pluginWaitEntrySchema,
]);
export type Wait = z.infer<typeof waitSchema>;

// ---- what the tool answers share ----------------------------------------------------------

/** One still-open wait as both tools list it back to the agent. A PR, timer, task, request,
 *  process or subagent wait carries its deadline; a human wait has none. */
const openWaitFields = { wait_id: z.uuid(), summary: z.string().max(256) };
export const openWaitSchema = z.discriminatedUnion('kind', [
  z.object({ ...openWaitFields, kind: z.enum(['pr', 'timer', 'task', 'request', 'process', 'subagent']), deadline: z.iso.datetime() }).strict(),
  z.object({ ...openWaitFields, kind: z.enum(['human', 'card']) }).strict(),
  z.object({ ...openWaitFields, kind: z.literal('plugin'), pluginKind: z.string().min(1).max(64), deadline: z.iso.datetime().optional() }).strict(),
]);
export type OpenWait = z.infer<typeof openWaitSchema>;

export const waitErrorCodeSchema = z.enum([...ciWaitErrorCodeSchema.options, 'timers_disabled', 'wake_budget_spent', 'denied_scope',
  'exit_file_outside', 'process_not_allowed', 'process_not_owned', 'duplicate_deadline', 'operation_conflict', 'outcome_unknown',
  // hearsay-tools/cezarion#2784: a peer wait on a task whose messaging switch is off.
  'messaging_off']);
export type WaitErrorCode = z.infer<typeof waitErrorCodeSchema>;

export const waitRegistrationReceiptSchema = z.object({
  operationId: z.uuid(), requestHash: z.string().regex(/^[0-9a-f]{64}$/),
  wait: waitSchema, deduplicated: z.boolean(),
}).strict();
export type WaitRegistrationReceipt = z.infer<typeof waitRegistrationReceiptSchema>;

/** The refusals a question can meet: the session's, the run's capacity, the open card limit
 *  (`cards_full`), and an autonomous run. */
export const askErrorCodeSchema = z.enum([
  'invalid_request', 'capacity', 'cards_full', 'persistence', 'unavailable', 'unauthorized', 'autonomous_run',
  'manager_disposed', 'capability_revoked', 'run_missing', 'run_not_running', 'run_stopping', 'session_replaced',
  'session_closed', 'run_cancelled', 'finish_requested', 'generation_mismatch', 'worker_wait_pending',
  'worker_execution_stopped', 'root_finish_pending', 'attachment_not_found',
]);
export type AskErrorCode = z.infer<typeof askErrorCodeSchema>;

// `worker_wait_pending` (here and in the ask and CI wait codes) was the old completion wait's
// refusal; it is kept for old clients and never returned since hearsay-tools/cezarion#1301.
// `not_final_step` is kept the same way: every agent step accepts a done since
// hearsay-tools/cezarion#1620.
export const doneErrorCodeSchema = z.enum([
  'workers_outstanding', 'workers_uncollected', 'worker_questions', 'requests_outstanding', 'requests_unanswered', 'human_question_pending', 'blocking_card_pending', 'process_wait_active', 'pr_watch_active', 'pr_unwatched_open', 'worker_wait_pending',
  'root_finish_pending', 'not_final_step', 'manager_disposed', 'capability_revoked', 'run_missing', 'run_not_running', 'run_stopping',
  'session_replaced', 'session_closed', 'run_cancelled', 'finish_requested', 'generation_mismatch', 'invalid_request',
  'unavailable', 'input_pending', 'native_subagent',
]);
export type DoneErrorCode = z.infer<typeof doneErrorCodeSchema>;

/** Input the run owes the agent when it calls `squawk_done`: a resolved wait's result not yet
 *  delivered (`wait_result`, with the wait's kind), a message or result queued for delivery
 *  (`queued`; a human message has no `input_id`), a submission still waiting for its
 *  acknowledgement (`in_flight`), or an acknowledged one the model has not read (`unread`). */
export const doneOwedInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wait_result'), wait_id: z.string(), wait_kind: z.string() }).strict(),
  z.object({ kind: z.literal('queued'), input_id: z.string().optional(), source: z.string() }).strict(),
  z.object({ kind: z.literal('in_flight'), input_id: z.string() }).strict(),
  z.object({ kind: z.literal('unread'), input_id: z.string() }).strict(),
]);
export type DoneOwedInput = z.infer<typeof doneOwedInputSchema>;

/** Deliverable wait results and queued messages returned directly inside a `squawk_done`
 *  `input_pending` refusal (hearsay-tools/squawk#4697). */
export const doneDeliveredInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wait_result'), wait_id: z.string(), wait_kind: z.string(), text: z.string() }).strict(),
  z.object({ kind: z.literal('queued'), input_id: z.string(), source: z.string(), text: z.string() }).strict(),
]);
export type DoneDeliveredInput = z.infer<typeof doneDeliveredInputSchema>;


// ---- what the run is waiting on -----------------------------------------------------------

/**
 * The run's top open wait, by the spec's order: human > usage limit > workers > peers > subagents >
 * PR > process > plugin > timer. A summary field: lists and `deriveAttention` read it instead of the wait list.
 */
const waitingOnUnionSchema = z.discriminatedUnion('kind', [
  /** `shown` once the user sees the question (its `askSeq`): attention reads that as Needs you at
   *  any status, a wake turn's included (phase 4b, hearsay-tools/cezarion#1236). */
  z.object({ kind: z.literal('human'), shown: z.literal(true).optional() }),
  /** Blocking Supervisor Cards barrier (spec `2026-12-06-supervisor-cards.md` §2). */
  z.object({ kind: z.literal('card'), count: z.number().int().nonnegative() }),
  // `autoResumeAt` is free text on the record, so the instant it carries is too.
  z.object({ kind: z.literal('usage-limit'), at: z.string() }),
  /** The workers still owed an outcome, or the replies awaited; 0 when the row cannot count.
   *  `replies` when every open worker entry waits on request replies, so a summary, which carries
   *  no `waits`, can still say so (hearsay-tools/cezarion#1235). `peers` when one of those
   *  requests went to a peer task (hearsay-tools/cezarion#1995). */
  z.object({ kind: z.literal('workers'), count: z.number().int().nonnegative(), replies: z.literal(true).optional(), peers: z.literal(true).optional() }),
  /** The peer tasks the open peer waits name, counted once each (hearsay-tools/cezarion#1995). */
  z.object({ kind: z.literal('peers'), count: z.number().int().nonnegative() }),
  /** The native subagents still running, over every open subagent wait (hearsay-tools/cezarion#2431). */
  z.object({ kind: z.literal('subagents'), count: z.number().int().nonnegative() }),
  z.object({
    kind: z.literal('pr'),
    until: prWaitUntilSchema,
    waitId: z.uuid(),
    prUrl: ciPrIdentitySchema.shape.prUrl,
    repository: ciPrIdentitySchema.shape.repository,
    prNumber: ciPrIdentitySchema.shape.prNumber,
    deadline: z.iso.datetime(),
    wakeOn: z.array(prWatchTriggerSchema).min(1).max(6).optional(),
    /** What a standing watch's stored observation shows the pull request waits on
     *  (hearsay-tools/squawk#5288): a watched check still runs, or a merge queue or auto-merge
     *  holds it. Absent when the observation shows neither, or there is none yet. */
    observed: z.enum(['checks-pending', 'merging']).optional(),
  }),
  /** A background command (hearsay-tools/cezarion#1446). */
  z.object({ kind: z.literal('process'), waitId: z.uuid(), pid: pidSchema, deadline: z.iso.datetime(), note: z.string().max(NOTE_MAX).optional() }),
  z.object({ kind: z.literal('plugin'), pluginKind: z.string().min(1).max(64), waitId: z.uuid(), summary: z.string().max(256), deadline: z.iso.datetime().optional() }),
  z.object({ kind: z.literal('timer'), waitId: z.uuid(), at: z.iso.datetime(), note: z.string().max(NOTE_MAX).optional() }),
]);
/** Stored summaries written before hearsay-tools/cezarion#1425 carry `{ kind: 'ci' }`: a checks wait.
 *  Stored summaries written before hearsay-tools/squawk#5189 may carry `until: 'merge_or_blocked'`: upgrade on read to `'merge'`. */
export const waitingOnSchema = z.preprocess(
  (value) => {
    if (!value || typeof value !== 'object') return value;
    const record = value as { kind?: unknown; until?: unknown };
    if (record.kind === 'ci') return { ...record, kind: 'pr', until: 'checks' };
    if (record.kind === 'pr' && record.until === 'merge_or_blocked') return { ...record, until: 'merge' };
    return value;
  },
  waitingOnUnionSchema,
);
export type WaitingOn = z.infer<typeof waitingOnSchema>;

/** An entry the legacy `WorkerWait` shape can render: a deadlined supervised `task` wait or a
 *  deadlined `request` wait. Squawk's deadline-less completion wait is not one. */
export type DeadlinedWorkerOrRequestWaitEntry =
  | (DeadlinedTaskWaitEntry & { relation: 'supervised' })
  | DeadlinedRequestWaitEntry;

function isDeadlinedWorkerOrRequestWait(wait: Wait): wait is DeadlinedWorkerOrRequestWaitEntry {
  return (wait.kind === 'task' && wait.relation === 'supervised' && hasTaskDeadline(wait))
    || (wait.kind === 'request' && hasRequestDeadline(wait));
}

function terminalWorkerOutcomes(outcomes: readonly TaskWaitOutcome[]): WorkerOutcome[] {
  return outcomes.flatMap((outcome) =>
    outcome.status === 'review' || outcome.status === 'done' || outcome.status === 'failed' || outcome.status === 'cancelled'
      ? [{
          workerId: outcome.taskId,
          status: outcome.status,
          observedAt: outcome.observedAt,
          revision: outcome.revision,
          ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
        }]
      : []);
}

/**
 * A run's worker wait in the old `WorkerWait` shape, for views that still show one: the newest
 * open or owed supervised `task` or `request` entry the agent registered (hearsay-tools/cezarion#1235).
 * Squawk's completion wait has no deadline, which that shape requires, so it is not one
 * (hearsay-tools/cezarion#1301). An open entry reads `parked` once the run waits on it, unless a
 * pending question holds the run.
 */
export function workerWaitView(run: Partial<Pick<RunRecord, 'status' | 'waits' | 'delegation'>>): WorkerWait | undefined {
  const delegation = run.delegation;
  if (!delegation || delegation.role === 'invalid') return undefined;
  const entry = (run.waits ?? []).filter((wait): wait is DeadlinedWorkerOrRequestWaitEntry =>
    isDeadlinedWorkerOrRequestWait(wait) && (wait.phase === 'open' || wait.phase === 'resolved')).at(-1);
  if (!entry) return undefined;
  const legacy = workerWaitEntryToLegacy(entry);
  return entry.phase === 'open' && run.status === 'waiting' && !asksHuman(run) ? { ...legacy, phase: 'parked' } : legacy;
}

/** The newest open or owed deadline-less completion entry, which `workerWaitView` leaves out. */
export function completionWaitEntry(waits: readonly Wait[] | undefined, workerId?: string): TaskWaitEntry | RequestWaitEntry | undefined {
  return (waits ?? []).filter((wait): wait is TaskWaitEntry | RequestWaitEntry => {
    if (wait.via !== 'completion' || (wait.phase !== 'open' && wait.phase !== 'resolved')) return false;
    if (wait.kind === 'task') return wait.relation === 'supervised' && !hasTaskDeadline(wait) && (workerId === undefined || wait.ids.includes(workerId));
    if (wait.kind === 'request') return !hasRequestDeadline(wait) && workerId === undefined;
    return false;
  }).at(-1);
}

function completionWaitState(entry: TaskWaitEntry | RequestWaitEntry, run: Partial<Pick<RunRecord, 'status' | 'waits'>>) {
  const reason: WorkerCompletionWait['reason'] = entry.phase === 'cancelled' ? 'cancelled' : entry.phase === 'open' ? undefined : entry.result?.reason;
  const parked = entry.phase === 'open' && run.status === 'waiting' && !asksHuman(run);
  const phase: WorkerCompletionWait['phase'] = parked ? 'parked' : entry.phase === 'open' ? 'registered' : 'wake-pending';
  return {
    phase,
    ...(reason === undefined ? {} : { reason }),
    ...(entry.mode === undefined ? {} : { mode: entry.mode }),
    wakeId: entry.wakeInputId ?? entry.id,
  };
}

export const waitDisplayIconSchema = z.enum(['pr', 'timer', 'task', 'request', 'process', 'subagent', 'plugin']);
export type WaitDisplayIcon = z.infer<typeof waitDisplayIconSchema>;

export const waitDisplayToneSchema = z.enum(['success', 'danger']);
export type WaitDisplayTone = z.infer<typeof waitDisplayToneSchema>;

export const waitDisplayLinkSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('external'),
    label: z.string().min(1).max(240).optional(),
    url: z.string().min(1).max(2048),
  }).strict(),
  z.object({
    kind: z.literal('run'),
    runId: z.uuid(),
    inActivity: z.boolean().optional(),
    squawkCode: z.string().regex(SQUAWK_CODE_PATTERN).optional(),
  }).strict(),
]);
export type WaitDisplayLink = z.infer<typeof waitDisplayLinkSchema>;

/** One operator action a wait kind offers on one display row. The cockpit draws it in that row's
 *  menu and sends back the row id and this id. */
export const waitDisplayActionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64),
  label: z.string().min(1).max(80),
}).strict();
export type WaitDisplayAction = z.infer<typeof waitDisplayActionSchema>;

/** Read-time projected wait line for the cockpit Overview card (hearsay-tools/squawk#5421). */
export const waitDisplayRowSchema = z.object({
  id: z.string().min(1).max(256),
  waitId: z.uuid(),
  icon: waitDisplayIconSchema,
  slot: z.string().min(1).max(64),
  kind: z.string().min(1).max(64),
  label: z.string().min(1).max(240),
  detail: z.string().min(1).max(240).optional(),
  link: waitDisplayLinkSchema.optional(),
  at: z.iso.datetime().optional(),
  owed: z.boolean().optional(),
  tone: waitDisplayToneSchema.optional(),
  /** Each id once: the server finds the action by its id and the cockpit keys its menu items by it. */
  actions: z.array(waitDisplayActionSchema).min(1).max(4).refine(actions => new Set(actions.map(action => action.id)).size === actions.length).optional(),
}).strict();
export type WaitDisplayRow = z.infer<typeof waitDisplayRowSchema>;

export const waitDisplaySchema = z.object({
  open: z.array(waitDisplayRowSchema).max(512),
  /** Number of additional open rows omitted when open exceeds the 512-row wire cap. */
  openTruncated: z.number().int().positive().optional(),
  settled: z.array(waitDisplayRowSchema).max(8),
  error: z.string().max(1024).optional(),
}).strict();
export type WaitDisplay = z.infer<typeof waitDisplaySchema>;

/**
 * Squawk's completion wait as inspection and the relationships view show it, read from the list
 * like `workerWaitView` (hearsay-tools/cezarion#1301): its phases map as the legacy shape's do.
 */
export function workerCompletionWaitProjection(entry: TaskWaitEntry | RequestWaitEntry, run: Partial<Pick<RunRecord, 'status' | 'waits'>>): WorkerCompletionWait {
  const shared = completionWaitState(entry, run);
  if (entry.kind === 'request') {
    return { id: entry.id, via: 'completion', workerIds: [], outcomes: [], ...shared };
  }
  const revisions = (entry.revisions ?? []).map((item) => ({ workerId: item.taskId, revision: item.revision }));
  return {
    id: entry.id,
    via: 'completion',
    workerIds: entry.ids ?? [],
    ...(revisions.length ? { revisions } : {}),
    outcomes: terminalWorkerOutcomes(entry.outcomes ?? []),
    ...shared,
  };
}

/** A run's deadline-less completion wait in its projection, for the relationships view: for every
 *  run that lists workers, a supervising worker included. */
export function completionWaitView(run: Partial<Pick<RunRecord, 'status' | 'waits' | 'delegation'>>): WorkerCompletionWait | undefined {
  if (!listsWorkers(run.delegation)) return undefined;
  const entry = completionWaitEntry(run.waits);
  return entry ? workerCompletionWaitProjection(entry, run) : undefined;
}

/**
 * A supervised `task` or `request` wait as `hsq worker wait`, `hsq message wait --request` and
 * `hsq worker cancel-wait` answer it: the legacy `WorkerWait` shape, whose wire stays unchanged
 * until E6 (hearsay-tools/cezarion#1235). Open is `registered`; every settled phase is
 * `wake-pending` and the reason says how it ended.
 */
export function workerWaitEntryToLegacy(entry: DeadlinedTaskWaitEntry | DeadlinedRequestWaitEntry): WorkerWait {
  const reason = entry.phase === 'cancelled' ? 'cancelled' : entry.phase === 'open' ? undefined : entry.result?.reason;
  if (entry.kind === 'request') {
    return {
      id: entry.id,
      workerIds: [],
      requestIds: entry.requestIds,
      requestOutcomes: entry.requestOutcomes,
      deadline: entry.deadline,
      ...(entry.mode === undefined ? {} : { mode: entry.mode }),
      ...(reason === undefined ? {} : { reason }),
      phase: entry.phase === 'open' ? 'registered' : 'wake-pending',
      outcomes: [],
      wakeId: entry.wakeInputId ?? entry.id,
    };
  }
  const revisions = entry.revisions.map((item) => ({ workerId: item.taskId, revision: item.revision }));
  return {
    id: entry.id,
    workerIds: entry.ids,
    deadline: entry.deadline,
    // An upgraded legacy wait with no stored mode defaulted to 'any' on decode; the legacy shape had none.
    ...(entry.turnId === 'upgraded' && entry.mode === 'any' && revisions.length === 0 ? {} : { mode: entry.mode }),
    // An upgraded wait that never recorded revisions carries an empty list; the legacy shape had none.
    ...(revisions.length ? { revisions } : {}),
    ...(reason === undefined ? {} : { reason }),
    phase: entry.phase === 'open' ? 'registered' : 'wake-pending',
    outcomes: terminalWorkerOutcomes(entry.outcomes),
    wakeId: entry.wakeInputId ?? entry.id,
  };
}

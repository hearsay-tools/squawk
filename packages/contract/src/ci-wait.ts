import { z } from 'zod';
import { pullRequestUrlParts } from './pull-request-urls.ts';
import { utf8Bytes } from './utf8.ts';

/** CI observations never authorize merging, accepting review, or completing a task. */
export const CI_WAIT_LIMITATION = 'Passing reported checks does not prove that every expected workflow has appeared or that the PR is merge-ready. This observation is not merge approval.';
export const CI_WAIT_RECEIPT_INSTRUCTION = 'End your turn to wait for CI; no marker is needed. ' + CI_WAIT_LIMITATION;

// Node-free: strict lexical validation also rejects URL normalization. `pullRequestUrlParts`
// owns the host, port and number rules; this pattern adds the exact form and the owner charset.
const prPattern = /^https:\/\/[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::[0-9]+)?\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+\/pulls?\/[1-9][0-9]*$/;
export const ciPrUrlSchema = z.string().max(2048).regex(prPattern).refine(value => pullRequestUrlParts(value) !== undefined,
  'Expected an HTTPS PR URL with a positive integer PR number');
/** What a one-shot PR wait waits for (hearsay-tools/cezarion#1425): its checks' outcome, or its merge. */
export const prWaitUntilSchema = z.enum(['checks', 'merge']);
export type PrWaitUntil = z.infer<typeof prWaitUntilSchema>;
/**
 * Which checks a checks wait waits on (hearsay-tools/squawk#4392): the checks GitHub requires for
 * this PR, or every check. With no required check on the PR, `required` covers every check.
 */
export const prWaitChecksSchema = z.enum(['required', 'all']);
export type PrWaitChecks = z.infer<typeof prWaitChecksSchema>;
/** Triggers that wake a Standing PR Watch (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §2). */
export const prWatchTriggerSchema = z.enum([
  'checks_settled',
  'check_failed',
  'feedback',
  'merge_blocked',
  'conflict',
  'head_changed',
]);
export type PrWatchTrigger = z.infer<typeof prWatchTriggerSchema>;
/** Upsert options for `squawk_wait(kind: "pr", watch: ...)` standing PR supervision. */
export const MAX_WATCH_CURSOR_BYTES = 12_288;
export const prWatchRequestSchema = z.object({
  wake_on: z.array(prWatchTriggerSchema).min(1).max(6).refine(
    items => new Set(items).size === items.length,
    'wake_on triggers must be unique',
  ),
  checks: prWaitChecksSchema.optional(),
  seen: z.string().min(1).max(MAX_WATCH_CURSOR_BYTES).optional(),
}).strict();
export type PrWatchRequest = z.infer<typeof prWatchRequestSchema>;
export const ciWaitRequestSchema = z.object({
  pr: ciPrUrlSchema,
  until: prWaitUntilSchema.default('checks'),
  /** False keeps a conflicting PR from ending the wait: for a PR the agent does not own. */
  wake_on_conflict: z.boolean().default(true),
  /** `until: "checks"` only: wait on the required checks (default) or on every check. */
  checks: prWaitChecksSchema.default('required'),
  timeout_seconds: z.number().int().min(1).max(7200).default(1800),
  /** The commit the caller just pushed: the wait watches it while GitHub still shows the previous head. */
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
  /** Standing PR Watch subscription (upserts one chained watch per `(run, PR)`). */
  watch: prWatchRequestSchema.optional(),
}).strict();
export type CiWaitRequest = z.infer<typeof ciWaitRequestSchema>;
const sha = z.string().regex(/^[0-9a-f]{40}$/i);
export const ciPrIdentitySchema = z.object({
  prUrl: ciPrUrlSchema,
  repository: z.string().max(2048).regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/),
  prNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  headSha: sha,
}).strict();
export type CiPrIdentity = z.infer<typeof ciPrIdentitySchema>;
export const ciWaitOutcomeSchema = z.enum(['passed', 'failed', 'cancelled', 'skipped', 'no_checks', 'stuck', 'startup_failure', 'head_changed', 'conflicting', 'deadline', 'error', 'merged', 'closed', 'blocked', 'feedback', 'wake_cap']);
export const ciWaitErrorCodeSchema = z.enum(['invalid_request', 'unsupported_host', 'gh_missing', 'authentication', 'inaccessible_pr', 'malformed_data', 'output_limit', 'query_timeout', 'command_failed', 'wait_conflict', 'capacity', 'unavailable', 'unauthorized', 'persistence',
  'manager_disposed', 'capability_revoked', 'run_missing', 'run_not_running', 'run_stopping',
  'session_replaced', 'session_closed', 'run_cancelled', 'finish_requested', 'generation_mismatch',
  'worker_wait_pending', 'worker_execution_stopped',
  'root_finish_pending', 'registration_aborted', 'turn_changed',
]);
export const ciWaitErrorSchema = z.object({ code: ciWaitErrorCodeSchema, message: z.string().max(4096) }).strict();
export type CiWaitError = z.infer<typeof ciWaitErrorSchema>;
export type CiWaitErrorCode = z.infer<typeof ciWaitErrorCodeSchema>;
/** Current merge progress, not attribution to a particular command or permission to retry it. */
export const mergeBlockSchema = z.object({
  reason: z.enum(['conflict', 'no_pending_merge', 'merge_state_blocked', 'checks_failed', 'draft']),
  isInMergeQueue: z.boolean(),
  autoMergeEnabled: z.boolean(),
  event: z.object({
    kind: z.enum(['queue_removal', 'auto_merge_disabled']),
    createdAt: z.iso.datetime({ offset: true }),
    reason: z.string().max(256).optional(),
    reasonCode: z.string().max(256).optional(),
  }).strict().optional(),
}).strict();
export type MergeBlock = z.infer<typeof mergeBlockSchema>;
export const prWatchReviewDecisionSchema = z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'NONE']);
export type PrWatchReviewDecision = z.infer<typeof prWatchReviewDecisionSchema>;
export interface PrWatchChecksSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  skipped: number;
  cancelled: number;
}
const rawPrWatchChecksSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
}).strict();
export const prWatchChecksSummarySchema: z.ZodType<PrWatchChecksSummary> = rawPrWatchChecksSummarySchema;
export interface PrWatchSummary {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headSha: string;
  baseRefName: string;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | undefined;
  mergeStateStatus?: string | undefined;
  reviewDecision: PrWatchReviewDecision;
  unresolvedThreads: number;
  outdatedThreads: number;
  answeredThreads: number;
  isInMergeQueue: boolean;
  autoMergeEnabled: boolean;
  lastMergeEvent?: MergeBlock['event'] | undefined;
  checks?: PrWatchChecksSummary | undefined;
  observedAt: string;
}
const rawPrWatchSummarySchema = z.object({
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  headSha: sha,
  baseRefName: z.string().max(256),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).optional(),
  mergeStateStatus: z.string().max(64).optional(),
  reviewDecision: prWatchReviewDecisionSchema,
  unresolvedThreads: z.number().int().nonnegative(),
  outdatedThreads: z.number().int().nonnegative(),
  answeredThreads: z.number().int().nonnegative(),
  isInMergeQueue: z.boolean(),
  autoMergeEnabled: z.boolean(),
  lastMergeEvent: mergeBlockSchema.shape.event,
  checks: prWatchChecksSummarySchema.optional(),
  observedAt: z.iso.datetime(),
}).strict();
/** Persisted bounded PR observation summary for synchronous gates and cockpit progress. */
export const prWatchSummarySchema: z.ZodType<PrWatchSummary> = rawPrWatchSummarySchema;

const REVIEW_DECISION_LABEL: Readonly<Record<PrWatchReviewDecision, string | undefined>> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Review required',
  NONE: undefined,
};

/** The observation fields a Standing PR Watch snapshot states in plain words. */
export interface PrWatchSnapshotFactsInput {
  counts?: { pass: number; fail: number; pending: number; skipping: number; cancel: number } | undefined;
  reviewDecision?: PrWatchReviewDecision | undefined;
  unresolvedThreads?: number | undefined;
  outdatedThreads?: number | undefined;
  answeredThreads?: number | undefined;
  isInMergeQueue?: boolean | undefined;
  autoMergeEnabled?: boolean | undefined;
  mergeStateStatus?: string | undefined;
}

function formatChecksFact(counts: PrWatchSnapshotFactsInput['counts']): string | undefined {
  if (!counts) return undefined;
  const active = counts.pass + counts.fail + counts.pending + counts.cancel;
  if (active === 0) return undefined;
  const issues: string[] = [];
  if (counts.fail > 0) issues.push(`${counts.fail} failing`);
  if (counts.cancel > 0) issues.push(`${counts.cancel} cancelled`);
  if (issues.length > 0) return `${counts.pass}/${active} checks (${issues.join(', ')})`;
  if (counts.pending > 0) return `${counts.pass}/${active} checks`;
  return `${counts.pass}/${active} checks passed`;
}

/** Concise plain-English facts for a Standing PR Watch snapshot (zero extra API calls). The server
 *  and the cockpit both read this one formatter. */
export function formatPrWatchSnapshotFacts(snapshot: PrWatchSnapshotFactsInput, opts: { includeChecks?: boolean } = {}): string[] {
  const facts: string[] = [];
  if (snapshot.isInMergeQueue) facts.push('In merge queue');
  else if (snapshot.autoMergeEnabled) facts.push('Auto-merge armed');
  if (opts.includeChecks !== false) {
    const checks = formatChecksFact(snapshot.counts);
    if (checks) facts.push(checks);
  }
  const decision = snapshot.reviewDecision ? REVIEW_DECISION_LABEL[snapshot.reviewDecision] : undefined;
  if (decision) facts.push(decision);
  if ((snapshot.unresolvedThreads ?? 0) > 0) facts.push(`${snapshot.unresolvedThreads} unresolved`);
  if ((snapshot.answeredThreads ?? 0) > 0) facts.push(`${snapshot.answeredThreads} answered`);
  return facts;
}

/** Format persisted `PrWatchSummary` on a `PrWaitEntry` into the same plain-English fact list. */
export function formatPrWatchSummaryFacts(summary: PrWatchSummary | undefined, opts: { includeChecks?: boolean } = {}): string[] {
  if (!summary) return [];
  return formatPrWatchSnapshotFacts({
    reviewDecision: summary.reviewDecision,
    unresolvedThreads: summary.unresolvedThreads,
    outdatedThreads: summary.outdatedThreads,
    answeredThreads: summary.answeredThreads,
    isInMergeQueue: summary.isInMergeQueue,
    autoMergeEnabled: summary.autoMergeEnabled,
    mergeStateStatus: summary.mergeStateStatus,
    ...(summary.checks
      ? { counts: { pass: summary.checks.passed, fail: summary.checks.failed, pending: summary.checks.pending, skipping: summary.checks.skipped, cancel: summary.checks.cancelled } }
      : {}),
  }, opts);
}
export interface PrWatchCursor {
  digest?: string | undefined;
  reviewDecision?: PrWatchReviewDecision | undefined;
  reviews: Array<{ id: string; state: string; submittedAt?: string | undefined }>;
  threads: Array<{ id: string; isResolved: boolean; isOutdated: boolean; commentCount: number; latestCommentId?: string | undefined }>;
  commentIds: string[];
  acknowledgedIds?: string[] | undefined;
  baseRefName?: string | undefined;
  firedTriggersHeadSha?: string | undefined;
  firedTriggers?: PrWatchTrigger[] | undefined;
  checksHeadSha?: string | undefined;
  checksSettledOutcome?: string | undefined;
  failedChecksFingerprint?: string | undefined;
  cancelledChecksFingerprint?: string | undefined;
  stuckChecksFingerprint?: string | undefined;
  stuckCheckKeys?: string[] | undefined;
  workflowFailureFingerprint?: string | undefined;
  conflictHeadSha?: string | undefined;
  lastDeliveredMergeEvent?: string | undefined;
  /** The head whose wake already carried the "can merge now" hint (hearsay-tools/squawk#5288). */
  mergeHintHeadSha?: string | undefined;
}
const prWatchThreadFields = {
  id: z.string().min(1).max(256),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  commentCount: z.number().int().nonnegative(),
  latestCommentId: z.string().min(1).max(256).optional(),
};
/** Persisted node-ID feedback cursor and per-head edge-trigger state on a Standing PR Watch entry. */
export const prWatchCursorSchema: z.ZodType<PrWatchCursor> = z.object({
  digest: z.string().max(128).optional(),
  reviewDecision: prWatchReviewDecisionSchema.optional(),
  reviews: z.array(z.object({
    id: z.string().min(1).max(256),
    state: z.string().min(1).max(64),
    submittedAt: z.iso.datetime({ offset: true }).optional(),
  }).strict()).max(200),
  threads: z.array(z.object(prWatchThreadFields).strict()).max(1100),
  commentIds: z.array(z.string().min(1).max(256)).max(200),
  acknowledgedIds: z.array(z.string().min(1).max(256)).max(500).optional(),
  baseRefName: z.string().max(256).optional(),
  firedTriggersHeadSha: sha.optional(),
  firedTriggers: z.array(prWatchTriggerSchema).max(6).optional(),
  checksHeadSha: sha.optional(),
  checksSettledOutcome: z.string().max(64).optional(),
  failedChecksFingerprint: z.string().max(128).optional(),
  cancelledChecksFingerprint: z.string().max(128).optional(),
  stuckChecksFingerprint: z.string().max(128).optional(),
  stuckCheckKeys: z.array(z.string().min(1).max(128)).max(200).optional(),
  workflowFailureFingerprint: z.string().max(128).optional(),
  conflictHeadSha: sha.optional(),
  lastDeliveredMergeEvent: z.string().max(512).optional(),
  mergeHintHeadSha: sha.optional(),
}).strict();
export interface PrWatchFeedbackDelta {
  reviews: Array<{ id: string; author: string; state: string; submittedAt?: string | undefined }>;
  reviewThreads: Array<{ id: string; isResolved: boolean; isOutdated: boolean; commentCount: number; latestCommentId?: string | undefined; latestCommentAuthor?: string | undefined }>;
  comments: Array<{ id: string; author: string }>;
  reviewDecisionChanged?: boolean | undefined;
}
export const prWatchFeedbackDeltaSchema: z.ZodType<PrWatchFeedbackDelta> = z.object({
  reviews: z.array(z.object({
    id: z.string().min(1).max(256),
    author: z.string().max(128),
    state: z.string().max(64),
    submittedAt: z.iso.datetime({ offset: true }).optional(),
  }).strict()).max(50),
  reviewThreads: z.array(z.object({
    ...prWatchThreadFields,
    latestCommentAuthor: z.string().max(128).optional(),
  }).strict()).max(100),
  comments: z.array(z.object({
    id: z.string().min(1).max(256),
    author: z.string().max(128),
  }).strict()).max(50),
  reviewDecisionChanged: z.boolean().optional(),
}).strict();
export interface PrWatchSnapshot extends PrWatchSummary {
  watchId: string;
  wakeCount: number;
  trigger?: PrWatchTrigger | undefined;
  cursor?: string | undefined;
  newFeedback?: PrWatchFeedbackDelta | undefined;
}
/** Bounded PR snapshot delivered on every Standing PR Watch wake (zero comment bodies). */
export const prWatchSnapshotSchema: z.ZodType<PrWatchSnapshot> = rawPrWatchSummarySchema.extend({
  watchId: z.uuid(),
  wakeCount: z.number().int().nonnegative(),
  trigger: prWatchTriggerSchema.optional(),
  cursor: z.string().max(MAX_WATCH_CURSOR_BYTES).optional(),
  newFeedback: prWatchFeedbackDeltaSchema.optional(),
}).strict();
export interface CiWaitResult {
  outcome: z.infer<typeof ciWaitOutcomeSchema>;
  headSha: string;
  observedHeadSha?: string | undefined;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | undefined;
  mergeStateStatus?: string | undefined;
  mergedAt?: string | undefined;
  mergeCommitSha?: string | undefined;
  mergeBlock?: MergeBlock | undefined;
  watchTrigger?: PrWatchTrigger | undefined;
  watchSnapshot?: PrWatchSnapshot | undefined;
  observedAt: string;
  checks: Array<{ name: string; state: string; link: string }>;
  totalChecks: number;
  truncated: boolean;
  diagnostic?: string | undefined;
}
export const ciWaitResultSchema: z.ZodType<CiWaitResult> = z.object({
  outcome: ciWaitOutcomeSchema,
  headSha: sha,
  observedHeadSha: sha.optional(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).optional(),
  mergeStateStatus: z.string().max(64).optional(),
  /** A merge wait's `merged` outcome: when, and as which commit, GitHub merged the PR. */
  mergedAt: z.iso.datetime({ offset: true }).optional(),
  mergeCommitSha: sha.optional(),
  mergeBlock: mergeBlockSchema.optional(),
  /** Trigger and bounded snapshot on Standing PR Watch deliveries. */
  watchTrigger: prWatchTriggerSchema.optional(),
  watchSnapshot: prWatchSnapshotSchema.optional(),
  observedAt: z.iso.datetime(),
  checks: z.array(z.object({ name: z.string().max(256), state: z.string().max(256), link: z.string().max(2048) }).strict()).max(100),
  totalChecks: z.number().int().nonnegative(),
  truncated: z.boolean(),
  diagnostic: z.string().max(4096).refine(value => utf8Bytes(value) <= 4096).optional(),
}).strict().refine(value => { return (value.outcome === 'blocked') === (value.mergeBlock !== undefined); }, 'Only blocked outcomes require mergeBlock')
  .refine(value => utf8Bytes(JSON.stringify(value)) <= 32 * 1024, 'CI result exceeds 32 KiB');
export const ciWaitSchema = ciPrIdentitySchema.extend({
  id: z.uuid(),
  generation: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256),
  timeoutSeconds: z.number().int().min(1).max(7200),
  // Legacy `ciWait` rows predate the target (hearsay-tools/cezarion#1425): they waited for checks.
  until: prWaitUntilSchema.default('checks'),
  wakeOnConflict: z.boolean().default(true),
  /** Absent on waits stored before hearsay-tools/squawk#4392: they waited on every check. */
  checks: prWaitChecksSchema.optional(),
  /** The caller named a head GitHub did not show yet at registration (hearsay-tools/squawk#3972). */
  callerHead: z.literal(true).optional(),
  registeredAt: z.iso.datetime(),
  deadline: z.iso.datetime(),
  phase: z.enum(['registered', 'parked', 'wake-pending', 'delivered', 'withdrawn']),
  result: ciWaitResultSchema.optional(),
  wakeId: z.string().min(1).max(256).optional(),
  deliveredAt: z.iso.datetime().optional(),
}).strict();
export type CiWait = z.infer<typeof ciWaitSchema>;
/** Model-facing acknowledgement; internal authority and delivery checkpoints stay private. */
export const ciWaitReceiptSchema = ciPrIdentitySchema.extend({
  waitId: z.uuid(),
  registeredAt: z.iso.datetime(),
  deadline: z.iso.datetime(),
  phase: ciWaitSchema.shape.phase,
}).strict();
export type CiWaitReceipt = z.infer<typeof ciWaitReceiptSchema>;

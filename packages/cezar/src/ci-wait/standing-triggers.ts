import { createHash, randomUUID } from 'node:crypto';
import type {
  CiWaitResult,
  MergeBlock,
  PrWaitEntry,
  PrWaitUntil,
  PrWatchChecksSummary,
  PrWatchCursor,
  PrWatchFeedbackDelta,
  PrWatchSnapshot,
  PrWatchSummary,
  PrWatchTrigger,
} from '@open-mercato/cezar-contract';
import type { ForgeCheck, ForgeMergeRequest, ForgePrLifecycle } from '../core/forge-pr-wait.ts';
import { encodeWatchCursor } from './standing-cursor.ts';

/**
 * Pure trigger evaluation, blocker fingerprinting, wake accounting, and successor construction
 * for Standing PR Watch (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §1–§5, Decisions D5 & D6).
 * Zero hardcoded review-bot literals (SC1).
 */

/** Maximum concurrent standing PR watches per cockpit process (spec §3). */
export const STANDING_WATCH_LIMIT = 16;
/** Maximum deliveries per `watchId` before terminating with `wake_cap` (spec §5, D6). */
export const STANDING_WATCH_MAX_WAKES = 20;
/** Absolute 7-day watch chain lifetime (spec §5, D6). */
export const STANDING_WATCH_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** Adaptive poll cadence while checks are pending or merge queue / auto-merge is active (spec §3). */
export const STANDING_POLL_FAST_MS = 30_000;
/** Adaptive poll cadence when only feedback (or idle triggers) are armed (spec §3: 2–5 min). */
export const STANDING_POLL_FEEDBACK_MS = 180_000;
/** Quiet window after the newest feedback event before waking (spec §5: 60–120 s). */
export const FEEDBACK_COALESCE_QUIET_MS = 60_000;
/** Hard burst cap from the first unseen feedback event so continuous streams still deliver (spec §5). */
export const FEEDBACK_COALESCE_MAX_MS = 120_000;
/** Minimum separation between two consecutive `BLOCKED` reads before firing `merge_blocked` (spec §2, D5). */
export const BLOCKED_DEBOUNCE_MS = 30_000;

/** Derive legacy-compatible `until` summary field from `wakeOn` without adding S3 attention rungs yet. */
export function standingWatchUntil(wakeOn: readonly PrWatchTrigger[]): PrWaitUntil {
  return wakeOn.includes('checks_settled') ? 'checks' : 'merge';
}

/** True when a `PrWaitEntry` is a Standing PR Watch (chained by `watchId`). */
export function isStandingPrWatch(wait: Pick<PrWaitEntry, 'watchId'>): boolean {
  return wait.watchId !== undefined;
}

/** The queue removed the PR because it merged; GitHub can still read the PR as `OPEN` for a moment. */
export function isQueueMergedEvent(request: ForgeMergeRequest): boolean {
  return request.event?.kind === 'queue_removal' && request.event.reason?.toLowerCase() === 'merged';
}

/**
 * Wake accounting for PR waits (spec §5, Decision D6):
 * - One-shot PR waits: free (0 wakes).
 * - Terminal outcomes (`merged`, `closed`, `deadline`, `error`, `wake_cap`): free (0 wakes).
 * - Standing watch trigger delivery: first delivery of each trigger kind per `headSha` is free (0 wakes);
 *   every repeat delivery of the same trigger on the same `headSha` charges 1 wake against the 40-wake budget.
 */
export function standingChargesWake(wait: PrWaitEntry): boolean {
  if (!wait.watchId) return false;
  const result = wait.result;
  if (!result) return false;
  const outcome = result.outcome;
  if (outcome === 'merged' || outcome === 'closed' || outcome === 'deadline' || outcome === 'error' || outcome === 'wake_cap') {
    return false;
  }
  const trigger = result.watchTrigger ?? result.watchSnapshot?.trigger;
  if (!trigger) return false;
  return wait.seenCursor?.firedTriggersHeadSha === result.headSha
    && (wait.seenCursor.firedTriggers?.includes(trigger) ?? false);
}

/** Summarize checks counts for `PrWatchSummary` / `PrWatchSnapshot`. */
export function summarizeChecks(checks: readonly ForgeCheck[]): PrWatchChecksSummary {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skipped = 0;
  let cancelled = 0;
  for (const check of checks) {
    if (check.bucket === 'pass') passed++;
    else if (check.bucket === 'fail') failed++;
    else if (check.bucket === 'pending') pending++;
    else if (check.bucket === 'skipping') skipped++;
    else if (check.bucket === 'cancel') cancelled++;
  }
  return { total: checks.length, passed, failed, pending, skipped, cancelled };
}

/** Deterministic fingerprint of failed/cancelled/stuck deciding checks on a head so `check_failed` is edge-triggered. */
export function failedChecksFingerprint(names: readonly string[]): string {
  const sorted = [...new Set(names)].sort();
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 32);
}

export interface BlockerEvaluation {
  /** Present when `merge_blocked` should fire immediately or after debounce satisfied. */
  fired?: {
    fingerprint: string;
    mergeBlock: MergeBlock;
    diagnostic: string;
    deliveredMergeEvent?: string | undefined;
  };
  /** Updated `blockerFirstSeenAt` for persistent `BLOCKED` debounce (undefined clears it). */
  nextBlockerFirstSeenAt: string | undefined;
  /** Updated `blockerFingerprint` when cleared (e.g. PR left blocked state). */
  clearedFingerprint: boolean;
  /** True while waiting for the 2nd consecutive `BLOCKED` read >=30 s apart. */
  debouncing: boolean;
}

function evaluateMergeEventBlocker(
  req: ForgeMergeRequest,
  lastDeliveredMergeEvent: string | undefined,
  previousFingerprint: string | undefined,
  watchStartedAtMs: number | undefined,
  observedPendingMerge: boolean | undefined,
): BlockerEvaluation | undefined {
  if (req.isInMergeQueue || req.autoMergeEnabled || !req.event) return undefined;
  const eventMs = Date.parse(req.event.createdAt);
  if (!observedPendingMerge && watchStartedAtMs !== undefined && Number.isFinite(eventMs) && eventMs < watchStartedAtMs) {
    return undefined;
  }
  const eventHash = createHash('sha256')
    .update(JSON.stringify([req.event.kind, req.event.createdAt, req.event.reason ?? '', req.event.reasonCode ?? '']))
    .digest('hex')
    .slice(0, 32);
  const eventKey = `event:${eventHash}`;
  // Suppress an already-delivered timeline event without blocking evaluation of persistent BLOCKED state.
  if (eventKey === lastDeliveredMergeEvent || eventKey === previousFingerprint) {
    return undefined;
  }
  return {
    fired: {
      fingerprint: eventKey,
      mergeBlock: { ...req, reason: 'no_pending_merge' },
      diagnostic: req.event.kind === 'queue_removal'
        ? 'The pull request was removed from the merge queue without merging. Inspect the PR before taking action.'
        : 'Auto-merge was disabled on the pull request. Inspect the PR before taking action.',
      deliveredMergeEvent: eventKey,
    },
    nextBlockerFirstSeenAt: undefined,
    clearedFingerprint: false,
    debouncing: false,
  };
}

/** Check state the `BLOCKED` rule reads; absent when the watch read no checks on this tick. */
export interface MergeBlockedChecks {
  /** A deciding check runs, or a required check is missing while a workflow run is active or within the discovery window. */
  pending: boolean;
  /** Failed or cancelled deciding checks (required ones when the head has any) on the current head. */
  failing: readonly ForgeCheck[];
  failingFp?: string | undefined;
  /** A workflow run ended in `startup_failure`, so its required checks never appear. */
  startupFailure?: { diagnostic: string; fp: string } | undefined;
  /** `check_failed` is armed and wakes for `failing` itself. */
  checkFailedArmed: boolean;
}

const QUIET: BlockerEvaluation = { nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false };
/** UTF-8 byte budget for the named checks; the result schema caps the diagnostic at 4096 bytes. */
const NAMED_CHECKS_MAX_BYTES = 2048;
const NAMED_CHECK_MAX_CHARS = 200;

export function failedChecksDiagnostic(failing: readonly ForgeCheck[]): string {
  const names = [...new Set(failing.map(c => c.name))];
  const shown: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const part = [...name].slice(0, NAMED_CHECK_MAX_CHARS).join('');
    const partBytes = Buffer.byteLength(part) + 2;
    if (shown.length > 0 && bytes + partBytes > NAMED_CHECKS_MAX_BYTES) break;
    shown.push(part);
    bytes += partBytes;
  }
  const more = names.length > shown.length ? ` and ${names.length - shown.length} more` : '';
  return `The pull request cannot merge because these checks failed or were cancelled: ${shown.join(', ')}${more}.`;
}

/**
 * A `BLOCKED` read that checks explain: a failed check fires `checks_failed` (unless `check_failed`
 * owns it), and a running check is no blocker yet. `undefined` leaves the read to the debounce rule.
 */
function evaluateChecksBlocker(
  req: ForgeMergeRequest,
  headSha: string,
  checks: MergeBlockedChecks | undefined,
  previousFingerprint: string | undefined,
): BlockerEvaluation | undefined {
  if (!checks || req.isInMergeQueue) return undefined;
  const failingRows = checks.failing.length > 0;
  if (failingRows || checks.startupFailure) {
    if (checks.checkFailedArmed) return QUIET;
    const fingerprint = `checks_failed:${headSha}:${(failingRows ? checks.failingFp : checks.startupFailure?.fp) ?? ''}`;
    if (fingerprint === previousFingerprint) return QUIET;
    const diagnostic = failingRows ? failedChecksDiagnostic(checks.failing) : checks.startupFailure!.diagnostic;
    return { fired: { fingerprint, mergeBlock: { ...req, reason: 'checks_failed' }, diagnostic }, ...QUIET };
  }
  return checks.pending ? QUIET : undefined;
}

/**
 * Evaluate `merge_blocked` trigger (spec §2, Decision D5):
 * - Immediate on: conflict, converted_to_draft, non-merge `RemovedFromMergeQueueEvent`, `AutoMergeDisabledEvent`.
 * - Immediate on: `BLOCKED` with a failed or cancelled check in scope (`checks_failed`), unless `check_failed` is armed.
 * - Held while: `BLOCKED` with a check in scope still running; GitHub reports running required checks as `BLOCKED`.
 * - Debounced on: any other persistent `mergeStateStatus === 'BLOCKED'` across 2 consecutive reads >= 30 s apart.
 * - Edge-triggered by `blockerFingerprint`: clears when PR leaves the blocked state.
 */
export function evaluateMergeBlocked(input: {
  lifecycle: ForgePrLifecycle;
  headSha: string;
  unresolvedThreads: number;
  outdatedThreads: number;
  previousFingerprint?: string | undefined;
  lastDeliveredMergeEvent?: string | undefined;
  blockerFirstSeenAt?: string | undefined;
  watchStartedAtMs?: number | undefined;
  observedPendingMerge?: boolean | undefined;
  checks?: MergeBlockedChecks | undefined;
  nowMs: number;
}): BlockerEvaluation {
  const { lifecycle, headSha, unresolvedThreads, outdatedThreads, previousFingerprint, lastDeliveredMergeEvent, blockerFirstSeenAt, watchStartedAtMs, observedPendingMerge, nowMs } = input;
  const req = lifecycle.mergeRequest;
  if (isQueueMergedEvent(req)) {
    return { nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false };
  }

  // 1. Conflict blocks merge immediately.
  if (lifecycle.mergeable === 'CONFLICTING') {
    const fingerprint = `conflict:${headSha}`;
    if (fingerprint === previousFingerprint) return { nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false };
    return {
      fired: { fingerprint, mergeBlock: { ...req, reason: 'conflict' }, diagnostic: 'The pull request conflicts with its base and cannot merge until resolved.' },
      nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false,
    };
  }

  // 2. Draft PR blocks merge immediately.
  if (lifecycle.isDraft) {
    const fingerprint = `draft:${headSha}`;
    if (fingerprint === previousFingerprint) return { nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false };
    return {
      fired: { fingerprint, mergeBlock: { ...req, reason: 'draft' }, diagnostic: 'The pull request is a draft and cannot merge while draft.' },
      nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false,
    };
  }

  // 3. Explicit non-merge queue removal or auto-merge disabled event (when neither queued nor armed).
  const eventEval = evaluateMergeEventBlocker(req, lastDeliveredMergeEvent, previousFingerprint, watchStartedAtMs, observedPendingMerge);
  if (eventEval) return eventEval;

  // 4. Persistent mergeStateStatus === BLOCKED across 2 consecutive reads >= 30 s apart (D5).
  if (lifecycle.mergeStateStatus === 'BLOCKED') {
    const explained = evaluateChecksBlocker(req, headSha, input.checks, previousFingerprint);
    if (explained) return explained;
    const fingerprint = `blocked:${headSha}:${lifecycle.reviewDecision}:${unresolvedThreads}:${outdatedThreads}:${req.isInMergeQueue ? 1 : 0}:${req.autoMergeEnabled ? 1 : 0}`;
    if (fingerprint === previousFingerprint) return { nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false };
    const firstMs = blockerFirstSeenAt ? Date.parse(blockerFirstSeenAt) : Number.NaN;
    if (!Number.isFinite(firstMs)) return { nextBlockerFirstSeenAt: new Date(nowMs).toISOString(), clearedFingerprint: false, debouncing: true };
    if (nowMs - firstMs < BLOCKED_DEBOUNCE_MS) return { nextBlockerFirstSeenAt: blockerFirstSeenAt, clearedFingerprint: false, debouncing: true };
    return {
      fired: {
        fingerprint,
        mergeBlock: { ...req, reason: 'merge_state_blocked' },
        diagnostic: `Pull request merge state remained BLOCKED across consecutive reads (reviewDecision=${lifecycle.reviewDecision}, unresolvedThreads=${unresolvedThreads}, outdatedThreads=${outdatedThreads}).`,
      },
      nextBlockerFirstSeenAt: undefined,
      clearedFingerprint: false,
      debouncing: false,
    };
  }

  // PR is not blocked: clear debounce clock and allow re-firing if it becomes blocked again later.
  return { nextBlockerFirstSeenAt: undefined, clearedFingerprint: previousFingerprint !== undefined, debouncing: false };
}

export function buildWatchSummary(input: {
  lifecycle: ForgePrLifecycle;
  headSha: string;
  unresolvedThreads: number;
  outdatedThreads: number;
  answeredThreads: number;
  checksSummary?: PrWatchChecksSummary | undefined;
  observedAt: string;
}): PrWatchSummary {
  const { lifecycle, headSha, unresolvedThreads, outdatedThreads, answeredThreads, checksSummary, observedAt } = input;
  return {
    state: lifecycle.state,
    isDraft: lifecycle.isDraft,
    headSha,
    baseRefName: lifecycle.baseRefName,
    ...(lifecycle.mergeable ? { mergeable: lifecycle.mergeable } : {}),
    ...(lifecycle.mergeStateStatus !== undefined ? { mergeStateStatus: lifecycle.mergeStateStatus } : {}),
    reviewDecision: lifecycle.reviewDecision,
    unresolvedThreads,
    outdatedThreads,
    answeredThreads,
    isInMergeQueue: lifecycle.mergeRequest.isInMergeQueue,
    autoMergeEnabled: lifecycle.mergeRequest.autoMergeEnabled,
    ...(lifecycle.mergeRequest.event ? { lastMergeEvent: lifecycle.mergeRequest.event } : {}),
    ...(checksSummary ? { checks: checksSummary } : {}),
    observedAt,
  };
}

export function buildWatchSnapshot(input: {
  watchId: string;
  wakeCount: number;
  summary: PrWatchSummary;
  trigger?: PrWatchTrigger | undefined;
  cursor?: PrWatchCursor | undefined;
  newFeedback?: PrWatchFeedbackDelta | undefined;
}): PrWatchSnapshot {
  const hasFeedback = input.newFeedback && (
    input.newFeedback.reviewDecisionChanged ||
    input.newFeedback.reviews.length > 0 ||
    input.newFeedback.reviewThreads.length > 0 ||
    input.newFeedback.comments.length > 0
  );
  return {
    ...input.summary,
    watchId: input.watchId,
    wakeCount: input.wakeCount,
    ...(input.trigger ? { trigger: input.trigger } : {}),
    ...(input.cursor ? { cursor: encodeWatchCursor(input.cursor) } : {}),
    ...(hasFeedback ? { newFeedback: input.newFeedback } : {}),
  };
}

/** Adaptive poll interval for the next tick (spec §3, §5). */
export function standingWatchNextPollMs(input: {
  wakeOn: readonly PrWatchTrigger[];
  lifecycle?: ForgePrLifecycle | undefined;
  checksPending: boolean;
  awaitingHead: boolean;
  debouncingBlocked: boolean;
  coalesceRemainingMs?: number | undefined;
  settlingQueueMerge: boolean;
  settleAttempt: number;
  retryScheduleMs: readonly number[];
  pausedUntilMs?: number | undefined;
  nowMs: number;
}): number {
  let delayMs: number;
  if (input.settlingQueueMerge) {
    delayMs = input.retryScheduleMs[input.settleAttempt] ?? STANDING_POLL_FAST_MS;
  } else if (input.coalesceRemainingMs !== undefined) {
    delayMs = Math.max(0, Math.min(STANDING_POLL_FAST_MS, input.coalesceRemainingMs));
  } else if (
    input.checksPending ||
    input.awaitingHead ||
    input.debouncingBlocked ||
    input.lifecycle?.mergeRequest.isInMergeQueue ||
    input.lifecycle?.mergeRequest.autoMergeEnabled
  ) {
    delayMs = STANDING_POLL_FAST_MS;
  } else {
    // Idle PR (no pending checks, not in merge queue, auto-merge not enabled): slow cadence (spec §3: 2–5 min).
    delayMs = STANDING_POLL_FEEDBACK_MS;
  }
  if (input.pausedUntilMs !== undefined && input.pausedUntilMs > input.nowMs) {
    delayMs = Math.max(delayMs, input.pausedUntilMs - input.nowMs);
  }
  return delayMs;
}

export interface StandingWatchNextState {
  headSha: string;
  seenCursor?: PrWatchCursor | undefined;
  blockerFingerprint?: string | undefined;
  blockerFirstSeenAt?: string | undefined;
  lastObservedAt: string;
  lastObservationSummary?: PrWatchSummary | undefined;
  /** Terminal endings (merged, closed, wake_cap, watchExpiresAt deadline, fatal error) insert no successor. */
  terminal: boolean;
}

/** Record that `trigger` fired on `headSha` so repeat deliveries on the same head charge 1 wake. */
export function withRecordedTrigger(
  cursor: PrWatchCursor | undefined,
  headSha: string,
  trigger: PrWatchTrigger | undefined,
): PrWatchCursor | undefined {
  if (!trigger) return cursor;
  const base: PrWatchCursor = cursor ?? { reviews: [], threads: [], commentIds: [] };
  const sameHead = base.firedTriggersHeadSha === headSha;
  const existing = sameHead ? (base.firedTriggers ?? []) : [];
  const nextTriggers = existing.includes(trigger) ? existing : [...existing, trigger];
  return { ...base, firedTriggersHeadSha: headSha, firedTriggers: nextTriggers };
}

/** GitHub's merge states that say the pull request cannot merge as it stands. */
const NOT_MERGEABLE_STATES: ReadonlySet<string> = new Set(['BLOCKED', 'DIRTY']);

/** The pull request can merge now and nobody is merging it (hearsay-tools/squawk#5288): open, not
 *  a draft, no conflict or block, no change request, no queue entry and no auto-merge, and its checks passed. A wake
 *  that read no checks (a `merge_blocked` or `feedback` watch) has GitHub's `CLEAN` as the proof. */
export function mergeReadyUnclaimed(summary: PrWatchSummary | undefined): boolean {
  if (!summary || summary.state !== 'OPEN' || summary.isDraft || summary.mergeable === 'CONFLICTING') return false;
  if (summary.isInMergeQueue || summary.autoMergeEnabled || NOT_MERGEABLE_STATES.has(summary.mergeStateStatus ?? '')) return false;
  if (summary.reviewDecision === 'CHANGES_REQUESTED') return false;
  const checks = summary.checks;
  if (!checks) return summary.mergeStateStatus === 'CLEAN';
  return checks.total > 0 && checks.passed + checks.skipped === checks.total;
}

/** Whether this wake's text carries the merge hint: the snapshot shows the ready state, and no
 *  earlier wake of the watch carried the hint for this head. */
export function mergeHintDue(settled: Pick<PrWaitEntry, 'seenCursor'>, result: CiWaitResult | undefined): boolean {
  const snapshot = result?.watchSnapshot;
  // A head change reports the old head's state: the new head's checks are not read yet.
  if (result?.observedHeadSha && result.observedHeadSha.toLowerCase() !== snapshot?.headSha.toLowerCase()) return false;
  return mergeReadyUnclaimed(snapshot) && settled.seenCursor?.mergeHintHeadSha !== snapshot!.headSha;
}

const TERMINAL_STANDING_OUTCOMES: ReadonlySet<CiWaitResult['outcome']> = new Set([
  'merged', 'closed', 'wake_cap', 'error',
]);

function successorOptionals(
  settled: PrWaitEntry,
  nextState: StandingWatchNextState,
  nextCursor: PrWatchCursor | undefined,
): Partial<PrWaitEntry> {
  return {
    ...(settled.checks ? { checks: settled.checks } : {}),
    ...(settled.wakeOn ? { wakeOn: settled.wakeOn } : {}),
    ...(nextCursor ? { seenCursor: nextCursor } : {}),
    ...(nextState.blockerFingerprint !== undefined ? { blockerFingerprint: nextState.blockerFingerprint } : {}),
    ...(nextState.blockerFirstSeenAt !== undefined ? { blockerFirstSeenAt: nextState.blockerFirstSeenAt } : {}),
    ...(settled.watchExpiresAt ? { watchExpiresAt: settled.watchExpiresAt } : {}),
    ...(nextState.lastObservationSummary ? { lastObservationSummary: nextState.lastObservationSummary } : {}),
  };
}

/**
 * Build the atomic successor `open` entry for a non-terminal Standing PR Watch delivery (spec §1).
 * Returns `undefined` when the outcome is terminal, the 20-delivery cap is reached, or `watchExpiresAt` passed.
 */
export function buildStandingSuccessor(
  settled: PrWaitEntry,
  result: CiWaitResult,
  nextState: StandingWatchNextState,
  nowMs: number,
): PrWaitEntry | undefined {
  if (!settled.watchId || nextState.terminal || TERMINAL_STANDING_OUTCOMES.has(result.outcome)) return undefined;
  const expiresMs = settled.watchExpiresAt ? Date.parse(settled.watchExpiresAt) : Number.NaN;
  if (Number.isFinite(expiresMs) && nowMs >= expiresMs) return undefined;
  const nextWakeCount = (settled.watchWakeCount ?? 0) + 1;
  if (nextWakeCount >= STANDING_WATCH_MAX_WAKES) return undefined;

  const trigger = result.watchTrigger ?? result.watchSnapshot?.trigger;
  const recorded = withRecordedTrigger(nextState.seenCursor, result.headSha, trigger);
  const nextCursor = mergeHintDue(settled, result)
    ? { ...(recorded ?? { reviews: [], threads: [], commentIds: [] }), mergeHintHeadSha: result.watchSnapshot!.headSha }
    : recorded;
  const rawDeadlineMs = nowMs + settled.timeoutSeconds * 1000;
  const nextDeadlineMs = Number.isFinite(expiresMs) ? Math.min(rawDeadlineMs, expiresMs) : rawDeadlineMs;

  return {
    id: randomUUID(),
    kind: settled.kind,
    source: settled.source,
    via: settled.via,
    registeredAt: new Date(nowMs).toISOString(),
    deadline: new Date(nextDeadlineMs).toISOString(),
    phase: 'open',
    turnId: settled.turnId,
    prUrl: settled.prUrl,
    repository: settled.repository,
    prNumber: settled.prNumber,
    headSha: nextState.headSha,
    generation: settled.generation,
    timeoutSeconds: settled.timeoutSeconds,
    until: settled.until,
    wakeOnConflict: settled.wakeOnConflict,
    watchId: settled.watchId,
    watchWakeCount: nextWakeCount,
    lastObservedAt: nextState.lastObservedAt,
    ...successorOptionals(settled, nextState, nextCursor),
  };
}

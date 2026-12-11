import { setTimeout as delay } from 'node:timers/promises';
import type {
  CiPrIdentity,
  CiWaitResult,
  PrWaitEntry,
  PrWatchChecksSummary,
  PrWatchCursor,
  PrWatchFeedbackDelta,
  PrWatchSummary,
  PrWatchTrigger,
} from '@open-mercato/cezar-contract';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import {
  PrWaitError,
  type ForgeCheck,
  type ForgePrFeedbackDelta,
  type ForgePrFeedbackFingerprint,
  type ForgePrLifecycle,
} from '../core/forge-pr-wait.ts';
import { githubRequestGate } from '../core/github-request-gate.ts';
import { canAdoptRemoteHead } from './head-adoption.ts';
import type { PrWaitPort } from './pr-wait-port.ts';
import type { CiProgressRegistry } from './progress.ts';
import { QueuedCheckClock } from './queued-checks.ts';
import { RequiredChecks } from './required-checks.ts';
import {
  buildBaselineCursor,
  buildDeliveredCursor,
  diffFeedbackAgainstCursor,
  encodeWatchCursor,
  fingerprintFromCursor,
  isCursorBaselineInitialized,
  mergeFeedbackIntoCursor,
  stripCheckCursorState,
  type FeedbackDiffResult,
} from './standing-cursor.ts';
import {
  buildWatchSnapshot,
  buildWatchSummary,
  evaluateMergeBlocked,
  FEEDBACK_COALESCE_MAX_MS,
  type MergeBlockedChecks,
  FEEDBACK_COALESCE_QUIET_MS,
  isQueueMergedEvent,
  STANDING_POLL_FAST_MS,
  STANDING_WATCH_MAX_LIFETIME_MS,
  STANDING_WATCH_MAX_WAKES,
  standingWatchNextPollMs,
  type StandingWatchNextState,
} from './standing-triggers.ts';
import { evaluateChecksTick, type ChecksEval } from './standing-checks.ts';
import {
  buildBoundedCiWaitResult as buildResult,
  CI_RESULT_LIMIT,
  isTransientPrQuery as transientQuery,
  prWatchFailureDiagnostic,
  type CiWaitResultExtra as ResultExtra,
} from './watch-helpers.ts';

/**
 * Poll-only Standing PR Watch runner (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §1–§5).
 * Never acquires a `CI_WATCHER_LIMIT = 4` permit and never calls `port.watchChecks` (`gh --watch`).
 * Zero hardcoded review-bot names (SC1).
 */

const CI_DISCOVERY_MS = 60_000;
const CI_RETRY_MS = [1_000, 5_000, 15_000] as const;
const IDLE_PROGRESS_HEARTBEAT_MS = 15 * 60_000;

export interface StandingWatchProgressUpdate {
  headSha?: string;
  deadline?: string;
  seenCursor?: PrWatchCursor;
  blockerFingerprint?: string | null;
  blockerFirstSeenAt?: string | null;
  lastObservedAt: string;
  lastObservationSummary: PrWatchSummary;
}

export interface StandingWatchOptions {
  wait: PrWaitEntry;
  port: PrWaitPort;
  callerSignal: AbortSignal;
  lifetimeSignal: AbortSignal;
  progress: CiProgressRegistry;
  pausedUntil?: () => number | undefined;
  worktreeDir?: string | undefined;
  isAncestor?: (worktreeDir: string, sha: string, signal?: AbortSignal) => Promise<boolean>;
  onPersistProgress?: (update: StandingWatchProgressUpdate) => void;
  now?: () => number;
}

export interface StandingWatchOutcome {
  result: CiWaitResult;
  nextState: StandingWatchNextState;
}

function failureDiagnostic(error: unknown): string {
  return prWatchFailureDiagnostic(error, 'unavailable: Standing PR watcher failed; register a new watch.');
}

function mergeabilityExtra(lifecycle: ForgePrLifecycle): ResultExtra {
  return {
    ...(lifecycle.mergeable ? { mergeable: lifecycle.mergeable } : {}),
    ...(lifecycle.mergeStateStatus !== undefined ? { mergeStateStatus: lifecycle.mergeStateStatus } : {}),
  };
}

interface WatchState {
  headSha: string;
  headSeen: boolean;
  needsFeedbackBaseline: boolean;
  entryDeadlineMs: number;
  discoveryDeadlineMs: number;
  cursor: PrWatchCursor | undefined;
  lastFingerprint: ForgePrFeedbackFingerprint | undefined;
  blockerFingerprint: string | undefined;
  blockerFirstSeenAt: string | undefined;
  observedPendingMerge: boolean;
  pendingFeedbackFirstAt: number | undefined;
  pendingFeedbackLatestAt: number | undefined;
  pendingFeedbackDigest: string | undefined;
  pendingFeedbackDelta: ForgePrFeedbackDelta | undefined;
  latestFeedbackDiff: FeedbackDiffResult | undefined;
  retry: number;
  settleAttempt: number;
  lastQueryError: PrWaitError | undefined;
  lastSummary: PrWatchSummary | undefined;
  lastPersistedKey: string | undefined;
  lastPersistedAtMs: number;
  queued: QueuedCheckClock;
  required: RequiredChecks;
}

interface WatchCtx {
  options: StandingWatchOptions;
  signal: AbortSignal;
  now: () => number;
  pausedUntil: () => number | undefined;
  watchId: string;
  wakeOn: readonly PrWatchTrigger[];
  checksMode: 'required' | 'all';
  wakeCount: number;
  registeredAtMs: number;
  watchStartedAtMs: number;
  watchExpiresMs: number;
  wantsFeedback: boolean;
  wantsMergeBlocked: boolean;
  wantsChecks: boolean;
  wantsConflict: boolean;
  wantsHeadChanged: boolean;
  state: WatchState;
}

function terminalState(state: WatchState, observedAt: string, headSha = state.headSha, cursor = state.cursor, summary = state.lastSummary): StandingWatchNextState {
  return {
    headSha,
    seenCursor: cursor,
    blockerFingerprint: state.blockerFingerprint,
    blockerFirstSeenAt: state.blockerFirstSeenAt,
    lastObservedAt: observedAt,
    lastObservationSummary: summary,
    terminal: true,
  };
}

function makeOutcome(headSha: string, outcome: CiWaitResult['outcome'], rows: ForgeCheck[], extra: ResultExtra, nextState: StandingWatchNextState): StandingWatchOutcome {
  return { result: buildResult(headSha, outcome, rows, nextState.lastObservedAt, extra), nextState };
}

function popOneFeedbackItem(fb: PrWatchFeedbackDelta): boolean {
  if (fb.reviewThreads.length) { fb.reviewThreads.pop(); return true; }
  if (fb.comments.length) { fb.comments.pop(); return true; }
  if (fb.reviews.length) { fb.reviews.pop(); return true; }
  return false;
}

function reconcileTrimmedFeedbackCursor(
  ctx: WatchCtx,
  summary: PrWatchSummary,
  result: CiWaitResult,
  nextCursor: PrWatchCursor | undefined,
  newFeedback: PrWatchFeedbackDelta | undefined,
): PrWatchCursor | undefined {
  if (!newFeedback || !result.truncated || !ctx.state.lastFingerprint || !result.watchSnapshot) return nextCursor;
  for (;;) {
    const delivered = result.watchSnapshot.newFeedback;
    const trimmedCursor = buildDeliveredCursor(ctx.state.cursor, ctx.state.lastFingerprint, delivered);
    const adjusted = mergeFeedbackIntoCursor(nextCursor, trimmedCursor, summary.baseRefName);
    result.watchSnapshot = { ...result.watchSnapshot, cursor: encodeWatchCursor(adjusted) };
    if (Buffer.byteLength(JSON.stringify(result)) <= CI_RESULT_LIMIT) return adjusted;
    if (delivered && popOneFeedbackItem(delivered)) continue;
    if (delivered) {
      const { newFeedback: _dropped, ...slim } = result.watchSnapshot;
      result.watchSnapshot = slim;
      continue;
    }
    if (result.checks.length) { result.checks.pop(); continue; }
    return adjusted;
  }
}

function finalizeTrigger(
  ctx: WatchCtx,
  trigger: PrWatchTrigger,
  outcome: CiWaitResult['outcome'],
  rows: ForgeCheck[],
  summary: PrWatchSummary,
  nextCursor: PrWatchCursor | undefined,
  extra: ResultExtra = {},
  newFeedback?: PrWatchFeedbackDelta,
  nextHeadSha = ctx.state.headSha,
): StandingWatchOutcome {
  const hitCap = ctx.wakeCount + 1 >= STANDING_WATCH_MAX_WAKES;
  const snapshot = buildWatchSnapshot({
    watchId: ctx.watchId,
    wakeCount: hitCap ? STANDING_WATCH_MAX_WAKES : ctx.wakeCount + 1,
    summary,
    ...(hitCap ? {} : { trigger }),
    cursor: nextCursor,
    newFeedback,
  });
  if (hitCap) {
    const { mergeBlock: _drop, ...rest } = extra;
    const result = buildResult(ctx.state.headSha, 'wake_cap', rows, summary.observedAt, {
      ...rest,
      watchSnapshot: snapshot,
      diagnostic: `Standing PR watch ${ctx.watchId} reached the ${STANDING_WATCH_MAX_WAKES}-delivery safety cap. Inspect the PR and register a new watch if supervision is still needed.`,
    });
    const finalCursor = reconcileTrimmedFeedbackCursor(ctx, summary, result, nextCursor, newFeedback);
    return { result, nextState: terminalState(ctx.state, summary.observedAt, nextHeadSha, finalCursor, summary) };
  }
  const result = buildResult(ctx.state.headSha, outcome, rows, summary.observedAt, { ...extra, watchTrigger: trigger, watchSnapshot: snapshot });
  const finalCursor = reconcileTrimmedFeedbackCursor(ctx, summary, result, nextCursor, newFeedback);
  return {
    result,
    nextState: {
      headSha: nextHeadSha,
      seenCursor: finalCursor,
      blockerFingerprint: ctx.state.blockerFingerprint,
      blockerFirstSeenAt: ctx.state.blockerFirstSeenAt,
      lastObservedAt: summary.observedAt,
      lastObservationSummary: summary,
      terminal: false,
    },
  };
}

function mergeBurstDelta(prev: ForgePrFeedbackDelta | undefined, incoming: ForgePrFeedbackDelta | undefined): ForgePrFeedbackDelta | undefined {
  if (!incoming) return prev;
  if (!prev) return incoming;
  const reviews = new Map(prev.reviews.map(r => [r.id, r]));
  for (const r of incoming.reviews) reviews.set(r.id, r);
  const threads = new Map(prev.reviewThreads.map(t => [t.id, t]));
  for (const t of incoming.reviewThreads) threads.set(t.id, t);
  const comments = new Map(prev.comments.map(c => [c.id, c]));
  for (const c of incoming.comments) comments.set(c.id, c);
  return { reviews: [...reviews.values()], reviewThreads: [...threads.values()], comments: [...comments.values()] };
}

async function readLifecycleOrFeedback(ctx: WatchCtx, identity: CiPrIdentity): Promise<{
  lifecycle: ForgePrLifecycle;
  fingerprint?: ForgePrFeedbackFingerprint;
  feedbackDiff?: FeedbackDiffResult;
}> {
  const { port } = ctx.options;
  if ((ctx.wantsFeedback || ctx.wantsMergeBlocked) && port.readFeedback) {
    const obs = await port.readFeedback(identity, ctx.signal, ctx.state.lastFingerprint ? { previous: ctx.state.lastFingerprint } : undefined);
    ctx.signal.throwIfAborted();
    ctx.state.lastFingerprint = obs.fingerprint;
    ctx.state.pendingFeedbackDelta = mergeBurstDelta(ctx.state.pendingFeedbackDelta, obs.delta);
    const rawDiff = diffFeedbackAgainstCursor(ctx.state.cursor, obs.fingerprint, ctx.state.pendingFeedbackDelta);
    // Fresh watch registered without `seen`: seed baseline cursor from the first observation so existing PR history does not wake.
    // Preserve any saved `baseRefName` so `handleHeadAndBaseChanges` still detects a base retarget on the same tick.
    if (ctx.state.needsFeedbackBaseline) {
      ctx.state.needsFeedbackBaseline = false;
      ctx.state.pendingFeedbackDelta = undefined;
      const savedBase = ctx.state.cursor?.baseRefName;
      ctx.state.cursor = {
        ...buildBaselineCursor(ctx.state.cursor, obs.fingerprint),
        ...(savedBase !== undefined ? { baseRefName: savedBase } : {}),
      };
      return {
        lifecycle: obs.lifecycle,
        fingerprint: obs.fingerprint,
        feedbackDiff: { hasUnseen: false, newFeedback: { reviews: [], reviewThreads: [], comments: [] }, answeredThreads: rawDiff.answeredThreads, advancedCursor: ctx.state.cursor },
      };
    }
    return { lifecycle: obs.lifecycle, fingerprint: obs.fingerprint, feedbackDiff: rawDiff };
  }
  if (port.readLifecycle) {
    const lifecycle = await port.readLifecycle(identity, ctx.signal);
    ctx.signal.throwIfAborted();
    return { lifecycle };
  }
  throw new PrWaitError('unsupported_host', `Forge \`${port.forge}\` cannot report pull request lifecycle state for standing PR watch.`);
}

function checkTerminalPrState(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  feedbackDiff: FeedbackDiffResult | undefined,
): StandingWatchOutcome | undefined {
  if (lifecycle.state !== 'MERGED' && lifecycle.state !== 'CLOSED') return undefined;
  const cursor = feedbackDiff?.advancedCursor ?? ctx.state.cursor;
  const snapshot = buildWatchSnapshot({ watchId: ctx.watchId, wakeCount: ctx.wakeCount, summary, cursor });
  const extra: ResultExtra = lifecycle.state === 'MERGED'
    ? { ...mergeabilityExtra(lifecycle), ...(lifecycle.mergedAt ? { mergedAt: lifecycle.mergedAt } : {}), ...(lifecycle.mergeCommitSha ? { mergeCommitSha: lifecycle.mergeCommitSha } : {}), watchSnapshot: snapshot }
    : { ...mergeabilityExtra(lifecycle), diagnostic: 'The pull request was closed without merging.', watchSnapshot: snapshot };
  return makeOutcome(ctx.state.headSha, lifecycle.state === 'MERGED' ? 'merged' : 'closed', [], extra, terminalState(ctx.state, summary.observedAt, lifecycle.headSha, cursor, summary));
}

interface HeadBaseStepInput {
  ctx: WatchCtx;
  lifecycle: ForgePrLifecycle;
  feedbackDiff: FeedbackDiffResult | undefined;
  makeSummary: () => PrWatchSummary;
  tickNow: number;
  observedAt: string;
}

interface HeadBaseStepResult {
  awaitingHead: boolean;
  outcome?: StandingWatchOutcome;
}

function fireHeadChanged(
  input: HeadBaseStepInput,
  diagnostic: string,
  observedHeadSha?: string,
): StandingWatchOutcome {
  const { ctx, lifecycle, feedbackDiff, makeSummary } = input;
  const merged = mergeFeedbackIntoCursor(ctx.state.cursor, feedbackDiff?.advancedCursor, lifecycle.baseRefName);
  const { conflictHeadSha: _cf, ...nextCursor } = stripCheckCursorState(merged);
  return finalizeTrigger(
    ctx, 'head_changed', 'head_changed', [], makeSummary(), nextCursor,
    { ...(observedHeadSha ? { observedHeadSha } : {}), ...mergeabilityExtra(lifecycle), diagnostic },
    feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined,
    observedHeadSha ?? ctx.state.headSha,
  );
}

async function checkRemoteHead(input: HeadBaseStepInput): Promise<HeadBaseStepResult> {
  const { ctx, lifecycle, makeSummary, tickNow, observedAt } = input;
  const { state, options } = ctx;
  const awaitingHead = !state.headSeen && tickNow < ctx.registeredAtMs + CI_DISCOVERY_MS;
  const remoteHead = lifecycle.headSha.toLowerCase();
  if (remoteHead === state.headSha) {
    state.headSeen = true;
    return { awaitingHead };
  }
  if (awaitingHead) return { awaitingHead };
  const adopted = await canAdoptRemoteHead({
    repository: options.wait.repository, prNumber: options.wait.prNumber, remoteHeadSha: remoteHead,
    isCrossRepository: lifecycle.isCrossRepository, worktreeDir: options.worktreeDir, now: tickNow, signal: ctx.signal,
    ...(options.isAncestor ? { isAncestor: options.isAncestor } : {}),
  });
  ctx.signal.throwIfAborted();
  if (adopted) {
    resetHeadState(ctx, remoteHead, lifecycle.baseRefName, tickNow, observedAt, makeSummary);
    return { awaitingHead: false };
  }
  // A head this watch cannot adopt always wakes the agent, armed or not: staying on the old head
  // would skip every head-bound check, and the agent would wait on a watch that can never fire.
  // The successor watches the new head, so the wake happens once per head.
  state.blockerFingerprint = undefined;
  state.blockerFirstSeenAt = undefined;
  const diagnostic = `Pull request head changed from ${state.headSha.slice(0, 7)} to ${remoteHead.slice(0, 7)}. The watch could not adopt it silently: the PR is from a fork, or the head was not proven an ancestor of this task's worktree HEAD. The watch now follows ${remoteHead.slice(0, 7)}.`;
  return { awaitingHead: false, outcome: fireHeadChanged(input, diagnostic, remoteHead) };
}

function resetBaseCheckState(ctx: WatchCtx, baseRefName: string, tickNow: number): void {
  const { state } = ctx;
  state.required = new RequiredChecks();
  state.queued = new QueuedCheckClock();
  state.discoveryDeadlineMs = Math.min(ctx.watchExpiresMs, tickNow + CI_DISCOVERY_MS);
  const { conflictHeadSha: _cf, ...rest } = stripCheckCursorState(state.cursor ?? { reviews: [], threads: [], commentIds: [] });
  state.cursor = { ...rest, baseRefName };
}

async function handleHeadAndBaseChanges(input: HeadBaseStepInput): Promise<HeadBaseStepResult> {
  const { ctx, lifecycle, tickNow } = input;
  // Capture `prevBase` before `checkRemoteHead` so simultaneous adoptable head advance + base retarget is still detected.
  const prevBase = ctx.state.cursor?.baseRefName;
  const head = await checkRemoteHead(input);
  if (head.outcome) return head;
  const baseChanged = prevBase !== undefined && prevBase !== lifecycle.baseRefName;
  if (baseChanged) {
    resetBaseCheckState(ctx, lifecycle.baseRefName, tickNow);
    if (ctx.wantsHeadChanged) {
      return {
        awaitingHead: head.awaitingHead,
        outcome: fireHeadChanged(input, `Pull request base branch changed from ${prevBase} to ${lifecycle.baseRefName}.`),
      };
    }
    return head;
  }
  ctx.state.cursor = { ...(ctx.state.cursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName };
  return head;
}

/** Reset per-head check, conflict, and trigger state on an adopted head advance. */
function resetHeadState(ctx: WatchCtx, remoteHead: string, baseRefName: string, tickNow: number, observedAt: string, makeSummary: () => PrWatchSummary): void {
  const { state } = ctx;
  state.headSha = remoteHead;
  state.headSeen = true;
  state.queued = new QueuedCheckClock();
  state.required = new RequiredChecks();
  state.discoveryDeadlineMs = Math.min(ctx.watchExpiresMs, tickNow + CI_DISCOVERY_MS);
  state.blockerFingerprint = undefined;
  state.blockerFirstSeenAt = undefined;
  const { conflictHeadSha: _cf, ...rest } = stripCheckCursorState(state.cursor ?? { reviews: [], threads: [], commentIds: [] });
  state.cursor = { ...rest, baseRefName, firedTriggersHeadSha: remoteHead, firedTriggers: [] };
  const summary = makeSummary();
  state.lastSummary = summary;
  state.lastPersistedKey = idleProgressKey(state, summary);
  state.lastPersistedAtMs = tickNow;
  ctx.options.progress.publishSummary(ctx.watchId, summary, { clearChecks: true });
  ctx.options.onPersistProgress?.({
    headSha: remoteHead, seenCursor: state.cursor, blockerFingerprint: null, blockerFirstSeenAt: null,
    lastObservedAt: observedAt, lastObservationSummary: summary,
  });
}

function updateFeedbackCoalesce(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  fingerprint: ForgePrFeedbackFingerprint | undefined,
  feedbackDiff: FeedbackDiffResult | undefined,
  tickNow: number,
): void {
  if (!ctx.wantsFeedback || !feedbackDiff) return;
  const { state } = ctx;
  if (feedbackDiff.hasUnseen) {
    if (state.pendingFeedbackFirstAt === undefined) {
      state.pendingFeedbackFirstAt = tickNow;
      state.pendingFeedbackLatestAt = tickNow;
      state.pendingFeedbackDigest = fingerprint?.digest;
    } else if (fingerprint?.digest !== state.pendingFeedbackDigest) {
      state.pendingFeedbackLatestAt = tickNow;
      state.pendingFeedbackDigest = fingerprint?.digest;
    }
    state.latestFeedbackDiff = feedbackDiff;
    return;
  }
  state.pendingFeedbackFirstAt = undefined;
  state.pendingFeedbackLatestAt = undefined;
  state.pendingFeedbackDigest = undefined;
  state.pendingFeedbackDelta = undefined;
  state.latestFeedbackDiff = undefined;
  if (feedbackDiff.advancedCursor.digest !== state.cursor?.digest) {
    state.cursor = mergeFeedbackIntoCursor(state.cursor, feedbackDiff.advancedCursor, lifecycle.baseRefName);
  }
}

function mergeBlockedChecks(ctx: WatchCtx, checksEval: ChecksEval | undefined): MergeBlockedChecks | undefined {
  if (!checksEval) return undefined;
  return {
    pending: checksEval.running ?? false,
    failing: checksEval.failing ?? [],
    failingFp: checksEval.failingFp,
    startupFailure: checksEval.startupFailure,
    checkFailedArmed: ctx.wakeOn.includes('check_failed'),
  };
}

function evaluateMergeBlockedStep(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  rows: ForgeCheck[],
  feedbackDiff: FeedbackDiffResult | undefined,
  counts: { unresolvedThreads: number; outdatedThreads: number },
  tickNow: number,
  checks: MergeBlockedChecks | undefined,
): { outcome?: StandingWatchOutcome; debouncingBlocked: boolean } {
  if (!ctx.wantsMergeBlocked || !ctx.state.headSeen) return { debouncingBlocked: false };
  const { state } = ctx;
  const blockedEval = evaluateMergeBlocked({
    lifecycle, headSha: state.headSha, unresolvedThreads: counts.unresolvedThreads, outdatedThreads: counts.outdatedThreads,
    previousFingerprint: state.blockerFingerprint, lastDeliveredMergeEvent: state.cursor?.lastDeliveredMergeEvent,
    blockerFirstSeenAt: state.blockerFirstSeenAt,
    watchStartedAtMs: ctx.watchStartedAtMs, observedPendingMerge: state.observedPendingMerge,
    checks, nowMs: tickNow,
  });
  if (lifecycle.mergeRequest.isInMergeQueue || lifecycle.mergeRequest.autoMergeEnabled) state.observedPendingMerge = true;
  state.blockerFirstSeenAt = blockedEval.nextBlockerFirstSeenAt;
  if (blockedEval.clearedFingerprint) state.blockerFingerprint = undefined;
  if (!blockedEval.fired) return { debouncingBlocked: blockedEval.debouncing };
  state.blockerFingerprint = blockedEval.fired.fingerprint;
  const mergedCursor = feedbackDiff?.hasUnseen
    ? mergeFeedbackIntoCursor(state.cursor, feedbackDiff.advancedCursor, lifecycle.baseRefName)
    : state.cursor;
  let nextCursor: PrWatchCursor | undefined = mergedCursor;
  if (blockedEval.fired.mergeBlock.reason === 'conflict') {
    nextCursor = { ...(nextCursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName, conflictHeadSha: state.headSha };
  }
  if (blockedEval.fired.deliveredMergeEvent) {
    nextCursor = { ...(nextCursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName, lastDeliveredMergeEvent: blockedEval.fired.deliveredMergeEvent };
  }
  return {
    debouncingBlocked: false,
    outcome: finalizeTrigger(ctx, 'merge_blocked', 'blocked', rows, summary, nextCursor, {
      ...mergeabilityExtra(lifecycle), mergeBlock: blockedEval.fired.mergeBlock, diagnostic: blockedEval.fired.diagnostic,
    }, feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined),
  };
}

function evaluateConflictStep(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  rows: ForgeCheck[],
  feedbackDiff: FeedbackDiffResult | undefined,
): StandingWatchOutcome | undefined {
  if (!ctx.wantsConflict || !ctx.state.headSeen) return undefined;
  const { state } = ctx;
  if (lifecycle.mergeable === 'CONFLICTING') {
    if (state.cursor?.conflictHeadSha === state.headSha) return undefined;
    const mergedCursor = feedbackDiff?.hasUnseen
      ? mergeFeedbackIntoCursor(state.cursor, feedbackDiff.advancedCursor, lifecycle.baseRefName)
      : state.cursor;
    const nextCursor: PrWatchCursor = { ...(mergedCursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName, conflictHeadSha: state.headSha };
    return finalizeTrigger(ctx, 'conflict', 'conflicting', rows, summary, nextCursor, {
      mergeable: 'CONFLICTING', ...(lifecycle.mergeStateStatus !== undefined ? { mergeStateStatus: lifecycle.mergeStateStatus } : {}),
      diagnostic: 'The pull request conflicts with its base and cannot merge until resolved.',
    }, feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined);
  }
  if (state.cursor?.conflictHeadSha === state.headSha) {
    const { conflictHeadSha: _cleared, ...rest } = state.cursor;
    state.cursor = rest;
  }
  return undefined;
}

function evaluateFeedbackDeliveryStep(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  rows: ForgeCheck[],
  tickNow: number,
): { outcome?: StandingWatchOutcome; coalesceRemainingMs?: number } {
  const { state } = ctx;
  if (!ctx.wantsFeedback || state.pendingFeedbackFirstAt === undefined || state.pendingFeedbackLatestAt === undefined || !state.latestFeedbackDiff) {
    return {};
  }
  const dueAt = Math.min(state.pendingFeedbackLatestAt + FEEDBACK_COALESCE_QUIET_MS, state.pendingFeedbackFirstAt + FEEDBACK_COALESCE_MAX_MS);
  if (tickNow < dueAt) return { coalesceRemainingMs: dueAt - tickNow };
  const nextCursor = mergeFeedbackIntoCursor(state.cursor, state.latestFeedbackDiff.advancedCursor, lifecycle.baseRefName);
  return {
    outcome: finalizeTrigger(ctx, 'feedback', 'feedback', rows, summary, nextCursor, mergeabilityExtra(lifecycle), state.latestFeedbackDiff.newFeedback),
  };
}

function evaluateNonCheckTriggers(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  checksEval: ChecksEval | undefined,
  feedbackDiff: FeedbackDiffResult | undefined,
  counts: { unresolvedThreads: number; outdatedThreads: number },
  tickNow: number,
): { outcome?: StandingWatchOutcome; debouncingBlocked: boolean; coalesceRemainingMs?: number } {
  const rows = checksEval?.rows ?? [];
  const blocked = evaluateMergeBlockedStep(ctx, lifecycle, summary, rows, feedbackDiff, counts, tickNow, mergeBlockedChecks(ctx, checksEval));
  if (blocked.outcome) return blocked;
  const conflict = evaluateConflictStep(ctx, lifecycle, summary, rows, feedbackDiff);
  if (conflict) return { outcome: conflict, debouncingBlocked: blocked.debouncingBlocked };
  const feedback = evaluateFeedbackDeliveryStep(ctx, lifecycle, summary, rows, tickNow);
  return { ...feedback, debouncingBlocked: blocked.debouncingBlocked };
}

function applyCheckClears(
  cursor: PrWatchCursor,
  clears: Pick<ChecksEval, 'clearSettled' | 'clearFailed' | 'clearCancelled' | 'clearStuck' | 'clearStuckFp' | 'nextStuckKeys' | 'clearWorkflowFailure'>,
): PrWatchCursor {
  const next = { ...cursor };
  if (clears.clearSettled) delete next.checksSettledOutcome;
  if (clears.clearFailed) delete next.failedChecksFingerprint;
  if (clears.clearCancelled) delete next.cancelledChecksFingerprint;
  if (clears.clearStuck) {
    delete next.stuckChecksFingerprint;
    delete next.stuckCheckKeys;
  } else {
    if (clears.nextStuckKeys !== undefined) next.stuckCheckKeys = clears.nextStuckKeys;
    if (clears.clearStuckFp) delete next.stuckChecksFingerprint;
  }
  if (clears.clearWorkflowFailure) delete next.workflowFailureFingerprint;
  return next;
}

function mergeCheckFingerprints(cleaned: PrWatchCursor, fired: NonNullable<ChecksEval['fired']>): Partial<PrWatchCursor> {
  const clearAllOnGreen = fired.settledOutcome === 'passed' || fired.settledOutcome === 'skipped';
  const pick = (fresh: string | undefined, prev: string | undefined) => fresh ?? (clearAllOnGreen ? undefined : prev);
  const failedChecksFingerprint = pick(fired.failedFp, cleaned.failedChecksFingerprint);
  const cancelledChecksFingerprint = pick(fired.cancelledFp, cleaned.cancelledChecksFingerprint);
  const stuckCheckKeys = fired.stuckKeys ?? (clearAllOnGreen ? undefined : cleaned.stuckCheckKeys);
  const stuckChecksFingerprint = fired.stuckKeys !== undefined
    ? fired.stuckFp
    : (clearAllOnGreen ? undefined : cleaned.stuckChecksFingerprint);
  const workflowFailureFingerprint = pick(fired.workflowFailureFp, cleaned.workflowFailureFingerprint);
  return {
    ...(fired.settledOutcome !== undefined ? { checksSettledOutcome: fired.settledOutcome } : {}),
    ...(failedChecksFingerprint !== undefined ? { failedChecksFingerprint } : {}),
    ...(cancelledChecksFingerprint !== undefined ? { cancelledChecksFingerprint } : {}),
    ...(stuckCheckKeys !== undefined ? { stuckCheckKeys } : {}),
    ...(stuckChecksFingerprint !== undefined ? { stuckChecksFingerprint } : {}),
    ...(workflowFailureFingerprint !== undefined ? { workflowFailureFingerprint } : {}),
  };
}

function finalizeFiredChecks(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  checksEval: ChecksEval,
  feedbackDiff: FeedbackDiffResult | undefined,
): StandingWatchOutcome {
  const fired = checksEval.fired!;
  const mergedCursor = feedbackDiff?.hasUnseen
    ? mergeFeedbackIntoCursor(ctx.state.cursor, feedbackDiff.advancedCursor, lifecycle.baseRefName)
    : ctx.state.cursor;
  const baseCleaned = applyCheckClears(mergedCursor ?? { reviews: [], threads: [], commentIds: [] }, checksEval);
  const cleaned = baseCleaned.checksHeadSha === ctx.state.headSha ? baseCleaned : stripCheckCursorState(baseCleaned);
  const { failedChecksFingerprint: _f, cancelledChecksFingerprint: _c, stuckChecksFingerprint: _s, stuckCheckKeys: _sk, workflowFailureFingerprint: _w, ...baseCursor } = cleaned;
  const nextCursor: PrWatchCursor = {
    ...baseCursor,
    baseRefName: lifecycle.baseRefName, checksHeadSha: ctx.state.headSha,
    ...mergeCheckFingerprints(cleaned, fired),
  };
  return finalizeTrigger(ctx, fired.trigger, fired.outcome, checksEval.rows, summary, nextCursor, {
    ...mergeabilityExtra(lifecycle), ...(fired.diagnostic ? { diagnostic: fired.diagnostic } : {}),
  }, feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined);
}

/** GitHub reports running required checks as BLOCKED: `merge_blocked` reads checks only to explain such a read. */
function mergeBlockedNeedsChecks(ctx: WatchCtx, lifecycle: ForgePrLifecycle): boolean {
  return ctx.wantsMergeBlocked && lifecycle.mergeStateStatus === 'BLOCKED' && !lifecycle.mergeRequest.isInMergeQueue
    && lifecycle.mergeable !== 'CONFLICTING' && !lifecycle.isDraft;
}

async function runChecksStep(
  ctx: WatchCtx,
  identity: CiPrIdentity,
  lifecycle: ForgePrLifecycle,
  tickNow: number,
): Promise<ChecksEval | undefined> {
  if (!(ctx.wantsChecks || mergeBlockedNeedsChecks(ctx, lifecycle)) || !ctx.state.headSeen) return undefined;
  const checksEval = await evaluateChecksTick({
    identity: { ...identity, headSha: ctx.state.headSha }, checksMode: ctx.checksMode, wakeOn: ctx.wakeOn,
    inMergeQueue: lifecycle.mergeRequest.isInMergeQueue, cursor: ctx.state.cursor, port: ctx.options.port,
    queued: ctx.state.queued, required: ctx.state.required, progress: ctx.options.progress,
    progressKey: ctx.watchId, discoveryDeadlineMs: ctx.state.discoveryDeadlineMs, nowMs: tickNow, signal: ctx.signal,
  });
  if (checksEval && ctx.state.cursor && (checksEval.clearSettled || checksEval.clearFailed || checksEval.clearCancelled || checksEval.clearStuck || checksEval.clearStuckFp || checksEval.nextStuckKeys !== undefined || checksEval.clearWorkflowFailure)) {
    ctx.state.cursor = applyCheckClears(ctx.state.cursor, checksEval);
  }
  return checksEval;
}

function idleProgressKey(state: WatchState, summary: PrWatchSummary): string {
  const { observedAt: _ignoredTime, ...stableSummary } = summary;
  return JSON.stringify({
    headSha: state.headSha,
    cursor: state.cursor,
    blockerFingerprint: state.blockerFingerprint,
    blockerFirstSeenAt: state.blockerFirstSeenAt,
    summary: stableSummary,
  });
}

function persistIdleProgress(ctx: WatchCtx, tickNow: number, observedAt: string, summary: PrWatchSummary): void {
  const { state } = ctx;
  const key = idleProgressKey(state, summary);
  if (key === state.lastPersistedKey && tickNow - state.lastPersistedAtMs < IDLE_PROGRESS_HEARTBEAT_MS) return;
  state.lastPersistedKey = key;
  state.lastPersistedAtMs = tickNow;
  ctx.options.onPersistProgress?.({
    headSha: state.headSha,
    ...(state.cursor ? { seenCursor: state.cursor } : {}),
    blockerFingerprint: state.blockerFingerprint ?? null,
    blockerFirstSeenAt: state.blockerFirstSeenAt ?? null,
    lastObservedAt: observedAt,
    lastObservationSummary: summary,
  });
}

function syncBlockerStateOnCheckWake(state: WatchState, lifecycle: ForgePrLifecycle): void {
  const queueMerged = isQueueMergedEvent(lifecycle.mergeRequest);
  const notPersistentBlocked = queueMerged || lifecycle.mergeable === 'CONFLICTING' || lifecycle.isDraft || lifecycle.mergeStateStatus !== 'BLOCKED';
  if (notPersistentBlocked) state.blockerFirstSeenAt = undefined;
  if (!queueMerged && lifecycle.mergeable !== 'CONFLICTING' && !lifecycle.isDraft && lifecycle.mergeStateStatus !== 'BLOCKED') {
    state.blockerFingerprint = undefined;
  }
}

async function runSingleTick(ctx: WatchCtx): Promise<{ outcome?: StandingWatchOutcome; nextDelayMs?: number }> {
  const { state, options } = ctx;
  const identity: CiPrIdentity = { prUrl: options.wait.prUrl, repository: options.wait.repository, prNumber: options.wait.prNumber, headSha: state.headSha };
  const { lifecycle, fingerprint, feedbackDiff } = await readLifecycleOrFeedback(ctx, identity);
  // Measure persistent BLOCKED debounce from when the forge observation actually completed, not when the tick started.
  const readCompletedAtMs = ctx.now();
  const readObservedAt = new Date(readCompletedAtMs).toISOString();

  const counts = {
    unresolvedThreads: fingerprint?.unresolvedThreads ?? 0,
    outdatedThreads: fingerprint?.outdatedThreads ?? 0,
    answeredThreads: feedbackDiff?.answeredThreads ?? 0,
  };
  const makeSummary = (checksSummary?: PrWatchChecksSummary) => buildWatchSummary({ lifecycle, headSha: state.headSha, ...counts, checksSummary, observedAt: readObservedAt });

  const terminal = checkTerminalPrState(ctx, lifecycle, makeSummary(), feedbackDiff);
  if (terminal) return { outcome: terminal };

  const headStep = await handleHeadAndBaseChanges({ ctx, lifecycle, feedbackDiff, makeSummary, tickNow: readCompletedAtMs, observedAt: readObservedAt });
  if (headStep.outcome) return { outcome: headStep.outcome };

  updateFeedbackCoalesce(ctx, lifecycle, fingerprint, feedbackDiff, readCompletedAtMs);
  const checksEval = await runChecksStep(ctx, identity, lifecycle, readCompletedAtMs);
  const summary = makeSummary(checksEval?.summary);
  state.lastSummary = summary;
  ctx.options.progress.publishSummary(ctx.watchId, summary);

  if (checksEval?.fired) {
    syncBlockerStateOnCheckWake(state, lifecycle);
    return { outcome: finalizeFiredChecks(ctx, lifecycle, summary, checksEval, feedbackDiff) };
  }

  const other = evaluateNonCheckTriggers(ctx, lifecycle, summary, checksEval, feedbackDiff, counts, readCompletedAtMs);
  if (other.outcome) return { outcome: other.outcome };

  persistIdleProgress(ctx, readCompletedAtMs, readObservedAt, summary);
  const settlingQueueMerge = isQueueMergedEvent(lifecycle.mergeRequest);
  const nextMs = standingWatchNextPollMs({
    wakeOn: ctx.wakeOn, lifecycle, checksPending: checksEval?.pending ?? false, awaitingHead: headStep.awaitingHead,
    debouncingBlocked: other.debouncingBlocked, coalesceRemainingMs: other.coalesceRemainingMs,
    settlingQueueMerge, settleAttempt: settlingQueueMerge ? state.settleAttempt++ : (state.settleAttempt = 0),
    retryScheduleMs: CI_RETRY_MS, pausedUntilMs: ctx.pausedUntil(), nowMs: readCompletedAtMs,
  });
  return { nextDelayMs: Math.max(0, Math.min(nextMs, Math.max(0, ctx.watchExpiresMs - readCompletedAtMs))) };
}

async function sleepOrCancel(ms: number, signal: AbortSignal): Promise<boolean> {
  try { await delay(ms, undefined, { signal }); return true; }
  catch { return false; }
}

function initContext(options: StandingWatchOptions, expirySignal: AbortSignal): WatchCtx {
  const { wait, callerSignal, lifetimeSignal } = options;
  const now = options.now ?? (() => Date.now());
  const wakeOn = wait.wakeOn ?? [];
  const registeredAtMs = Date.parse(wait.registeredAt);
  const watchExpiresMs = wait.watchExpiresAt ? Date.parse(wait.watchExpiresAt) : Date.parse(wait.deadline);
  const watchStartedAtMs = wait.watchExpiresAt ? watchExpiresMs - STANDING_WATCH_MAX_LIFETIME_MS : registeredAtMs;
  return {
    options,
    signal: AbortSignal.any([callerSignal, lifetimeSignal, expirySignal]),
    now,
    pausedUntil: options.pausedUntil ?? (() => githubRequestGate.pausedUntil()),
    watchId: wait.watchId!,
    wakeOn,
    checksMode: wait.checks ?? 'required',
    wakeCount: wait.watchWakeCount ?? 0,
    registeredAtMs,
    watchStartedAtMs,
    watchExpiresMs,
    wantsFeedback: wakeOn.includes('feedback'),
    wantsMergeBlocked: wakeOn.includes('merge_blocked'),
    wantsChecks: wakeOn.includes('checks_settled') || wakeOn.includes('check_failed'),
    wantsConflict: wakeOn.includes('conflict'),
    wantsHeadChanged: wakeOn.includes('head_changed'),
    state: {
      headSha: wait.headSha.toLowerCase(),
      headSeen: !wait.callerHead,
      needsFeedbackBaseline: !isCursorBaselineInitialized(wait.seenCursor),
      entryDeadlineMs: Date.parse(wait.deadline),
      discoveryDeadlineMs: Math.min(watchExpiresMs, now() + CI_DISCOVERY_MS),
      cursor: wait.seenCursor ? { ...wait.seenCursor } : undefined,
      lastFingerprint: fingerprintFromCursor(wait.seenCursor),
      blockerFingerprint: wait.blockerFingerprint,
      blockerFirstSeenAt: wait.blockerFirstSeenAt,
      observedPendingMerge: Boolean(wait.lastObservationSummary?.isInMergeQueue || wait.lastObservationSummary?.autoMergeEnabled),
      pendingFeedbackFirstAt: undefined,
      pendingFeedbackLatestAt: undefined,
      pendingFeedbackDigest: undefined,
      pendingFeedbackDelta: undefined,
      latestFeedbackDiff: undefined,
      retry: 0,
      settleAttempt: 0,
      lastQueryError: undefined,
      lastSummary: wait.lastObservationSummary,
      lastPersistedKey: undefined,
      lastPersistedAtMs: 0,
      queued: new QueuedCheckClock(),
      required: new RequiredChecks(),
    },
  };
}

function rateLimitWaitMs(error: unknown, nowMs: number): number | undefined {
  if (error instanceof ForgeRateLimitedError) return Math.max(STANDING_POLL_FAST_MS, (error.until ?? nowMs + STANDING_POLL_FAST_MS) - nowMs);
  if (error instanceof PrWaitError && error.retryAfterMs !== undefined) return Math.max(STANDING_POLL_FAST_MS, error.retryAfterMs - nowMs);
  return undefined;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function buildWatchEndedOutcome(
  ctx: WatchCtx,
  expirySignal: AbortSignal,
): StandingWatchOutcome {
  const { state, now, options } = ctx;
  const observedAt = new Date(now()).toISOString();
  const expired = (expirySignal.aborted || now() >= ctx.watchExpiresMs)
    && !options.callerSignal.aborted
    && !options.lifetimeSignal.aborted;
  if (expired) {
    const diag = state.lastQueryError
      ? `${state.lastQueryError.code}: ${state.lastQueryError.message}`
      : `Standing PR watch ${ctx.watchId} reached its 7-day lifetime limit.`;
    return makeOutcome(state.headSha, 'deadline', [], { diagnostic: diag }, terminalState(state, observedAt));
  }
  return makeOutcome(state.headSha, 'cancelled', [], {}, terminalState(state, observedAt));
}

function advanceRollingEntryDeadline(ctx: WatchCtx, tickNow: number, observedAt: string): void {
  const { state, options } = ctx;
  if (tickNow < state.entryDeadlineMs) return;
  state.entryDeadlineMs = Math.min(tickNow + options.wait.timeoutSeconds * 1000, ctx.watchExpiresMs);
  if (state.lastSummary) {
    options.onPersistProgress?.({ deadline: new Date(state.entryDeadlineMs).toISOString(), lastObservedAt: observedAt, lastObservationSummary: state.lastSummary });
  }
}

/** Run one poll-only Standing PR Watch entry until a trigger, terminal state, cap, expiry, or abort ends it. */
export async function runStandingWatch(options: StandingWatchOptions): Promise<StandingWatchOutcome> {
  const expiryAbort = new AbortController();
  const ctx = initContext(options, expiryAbort.signal);
  const { state, signal, now } = ctx;

  if (ctx.wakeCount >= STANDING_WATCH_MAX_WAKES) {
    return makeOutcome(state.headSha, 'wake_cap', [], {
      diagnostic: `Standing PR watch ${ctx.watchId} reached the ${STANDING_WATCH_MAX_WAKES}-delivery safety cap. Inspect the PR and register a new watch if supervision is still needed.`,
    }, terminalState(state, new Date(now()).toISOString()));
  }

  const remainingToExpiry = Math.max(0, ctx.watchExpiresMs - now());
  const expiryTimer = setTimeout(() => expiryAbort.abort(), Math.min(MAX_TIMEOUT_MS, remainingToExpiry));
  expiryTimer.unref?.();

  try {
    while (!signal.aborted) {
      const tickNow = now();
      if (tickNow >= ctx.watchExpiresMs) return buildWatchEndedOutcome(ctx, expiryAbort.signal);
      const observedAt = new Date(tickNow).toISOString();
      advanceRollingEntryDeadline(ctx, tickNow, observedAt);
      try {
        const step = await runSingleTick(ctx);
        // Reset backoff only after the entire tick (lifecycle + feedback + checks) succeeded.
        state.retry = 0;
        state.lastQueryError = undefined;
        // Never publish a late observation if watch lifetime expired while the tick was in flight.
        if (expiryAbort.signal.aborted || now() >= ctx.watchExpiresMs) return buildWatchEndedOutcome(ctx, expiryAbort.signal);
        if (step.outcome) return step.outcome;
        if (!await sleepOrCancel(step.nextDelayMs ?? STANDING_POLL_FAST_MS, signal)) return buildWatchEndedOutcome(ctx, expiryAbort.signal);
      } catch (error) {
        if (signal.aborted) return buildWatchEndedOutcome(ctx, expiryAbort.signal);
        const waitMs = rateLimitWaitMs(error, now());
        if (waitMs !== undefined) {
          if (!await sleepOrCancel(Math.min(waitMs, Math.max(0, ctx.watchExpiresMs - now())), signal)) return buildWatchEndedOutcome(ctx, expiryAbort.signal);
          continue;
        }
        if (transientQuery(error)) {
          state.lastQueryError = error;
          const retryMs = CI_RETRY_MS[state.retry] ?? STANDING_POLL_FAST_MS;
          state.retry = Math.min(state.retry + 1, CI_RETRY_MS.length);
          if (!await sleepOrCancel(Math.min(retryMs, Math.max(0, ctx.watchExpiresMs - now())), signal)) return buildWatchEndedOutcome(ctx, expiryAbort.signal);
          continue;
        }
        return makeOutcome(state.headSha, 'error', [], { diagnostic: failureDiagnostic(error) }, terminalState(state, new Date(now()).toISOString()));
      }
    }
    return buildWatchEndedOutcome(ctx, expiryAbort.signal);
  } finally {
    clearTimeout(expiryTimer);
  }
}

import { setTimeout as delay } from 'node:timers/promises';
import { ciWaitResultSchema } from '@open-mercato/cezar-contract/ci-wait';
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
  type ForgePrFeedbackFingerprint,
  type ForgePrLifecycle,
  type ForgeRunFailure,
  type ForgeWorkflowRuns,
} from '../core/forge-pr-wait.ts';
import { githubRequestGate } from '../core/github-request-gate.ts';
import { canAdoptRemoteHead } from './head-adoption.ts';
import type { PrWaitPort } from './pr-wait-port.ts';
import type { CiProgressRegistry } from './progress.ts';
import { QueuedCheckClock } from './queued-checks.ts';
import { RequiredChecks } from './required-checks.ts';
import { diffFeedbackAgainstCursor, fingerprintFromCursor, type FeedbackDiffResult } from './standing-cursor.ts';
import {
  buildWatchSnapshot,
  buildWatchSummary,
  evaluateMergeBlocked,
  failedChecksFingerprint,
  FEEDBACK_COALESCE_MAX_MS,
  FEEDBACK_COALESCE_QUIET_MS,
  isQueueMergedEvent,
  STANDING_POLL_FAST_MS,
  STANDING_WATCH_MAX_WAKES,
  standingWatchNextPollMs,
  summarizeChecks,
  type StandingWatchNextState,
} from './standing-triggers.ts';
import { stripTerminal } from './text.ts';

/**
 * Poll-only Standing PR Watch runner (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §1–§5).
 * Never acquires a `CI_WATCHER_LIMIT = 4` permit and never calls `port.watchChecks` (`gh --watch`).
 * Zero hardcoded review-bot names (SC1).
 */

const CI_DISCOVERY_MS = 60_000;
const CI_RETRY_MS = [1_000, 5_000, 15_000] as const;
const CI_RESULT_LIMIT = 32 * 1024;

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
  runBranch?: string | undefined;
  isAncestor?: (worktreeDir: string, sha: string, signal?: AbortSignal) => Promise<boolean>;
  onPersistProgress?: (update: StandingWatchProgressUpdate) => void;
  now?: () => number;
}

export interface StandingWatchOutcome {
  result: CiWaitResult;
  nextState: StandingWatchNextState;
}

type ResultExtra = Partial<Omit<CiWaitResult, 'outcome' | 'headSha' | 'observedAt' | 'checks' | 'totalChecks' | 'truncated'>>;

function clean(value: string, max: number): string {
  return stripTerminal(value).slice(0, max);
}

function safeLink(value: string): string {
  if (value.length > 2048 || /[\x00-\x20\x7f]/.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
    return url.href.length <= 2048 ? url.href : '';
  } catch { return ''; }
}

function transientQuery(error: unknown): error is PrWaitError {
  return error instanceof PrWaitError && (error.code === 'command_failed' || error.code === 'query_timeout');
}

function failureDiagnostic(error: unknown): string {
  return error instanceof PrWaitError ? `${error.code}: ${error.message}` : 'unavailable: Standing PR watcher failed; register a new watch.';
}

function mergeabilityExtra(lifecycle: ForgePrLifecycle): ResultExtra {
  return {
    ...(lifecycle.mergeable ? { mergeable: lifecycle.mergeable } : {}),
    ...(lifecycle.mergeStateStatus !== undefined ? { mergeStateStatus: lifecycle.mergeStateStatus } : {}),
  };
}

function deciding(checks: ForgeCheck[]): ForgeCheck[] {
  const required = checks.filter(c => c.required);
  return required.length ? required : checks;
}

function settledOutcome(checks: ForgeCheck[]): 'failed' | 'cancelled' | 'passed' | 'skipped' {
  if (checks.some(c => c.bucket === 'fail')) return 'failed';
  if (deciding(checks).some(c => c.bucket === 'cancel')) return 'cancelled';
  if (checks.some(c => c.bucket === 'pass')) return 'passed';
  return 'skipped';
}

function startupCause(url: string | undefined): string {
  const page = url ? `No GitHub API returns the cause: read the Annotations on ${clean(url, 512)}. ` : 'No GitHub API returns the cause: read the Annotations on the run page. ';
  return `${page}A message about an Actions policy needs a repository or organization admin to change Actions settings; a re-run or a close and reopen does not help. Otherwise inspect the workflow file and its trigger.`;
}

function runsFailure(runs: ForgeWorkflowRuns): { outcome: 'startup_failure' | 'failed'; diagnostic: string; failure: ForgeRunFailure } | undefined {
  const failure = runs.failures.find(run => run.conclusion === 'startup_failure') ?? runs.failures[0];
  if (!failure) return undefined;
  const workflow = `Workflow "${clean(failure.workflow, 256)}" run ${failure.id}`;
  return failure.conclusion === 'startup_failure'
    ? { outcome: 'startup_failure', failure, diagnostic: `${workflow} ended in startup_failure and created no job, so its checks never appeared. ${startupCause(failure.url)}` }
    : { outcome: 'failed', failure, diagnostic: `${workflow} concluded failure on this head.` };
}

function buildResult(headSha: string, outcome: CiWaitResult['outcome'], rows: ForgeCheck[], observedAt: string, extra: ResultExtra = {}): CiWaitResult {
  const checks = rows.slice(0, 100).map(row => ({ name: clean(row.name, 256), state: clean(row.state, 256), link: safeLink(row.link) }));
  const value: CiWaitResult = {
    outcome, headSha, observedAt, checks, totalChecks: rows.length,
    truncated: rows.length > checks.length || rows.some((row, i) => i < checks.length && (row.name !== checks[i]!.name || row.state !== checks[i]!.state || row.link !== checks[i]!.link)),
    ...extra,
  };
  while (Buffer.byteLength(JSON.stringify(value)) > CI_RESULT_LIMIT && checks.length) {
    checks.pop();
    value.truncated = true;
  }
  return ciWaitResultSchema.parse(value);
}

interface FiredCheck {
  trigger: 'check_failed' | 'checks_settled';
  outcome: CiWaitResult['outcome'];
  diagnostic?: string;
  failedFp?: string;
  settledOutcome?: string;
}

interface ChecksEval {
  rows: ForgeCheck[];
  summary: PrWatchChecksSummary;
  pending: boolean;
  fired?: FiredCheck;
  clearSettled?: boolean;
}

function pickFailureTrigger(
  outcome: CiWaitResult['outcome'],
  fp: string,
  diagnostic: string | undefined,
  flags: { wantsFailed: boolean; wantsSettled: boolean; alreadySettled: boolean; prevFailedFp?: string | undefined },
): FiredCheck | undefined {
  if (flags.wantsFailed && fp !== flags.prevFailedFp) {
    return { trigger: 'check_failed', outcome, ...(diagnostic ? { diagnostic } : {}), failedFp: fp };
  }
  if (flags.wantsSettled && !flags.alreadySettled) {
    return { trigger: 'checks_settled', outcome, ...(diagnostic ? { diagnostic } : {}), settledOutcome: outcome };
  }
  return undefined;
}

function evaluateEarlyFailures(
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  queued: QueuedCheckClock,
  flags: { wantsFailed: boolean; wantsSettled: boolean; alreadySettled: boolean; prevFailedFp?: string | undefined },
): { handled: boolean; fired?: FiredCheck } {
  const stuckDiag = queued.diagnostic();
  if (stuckDiag && (flags.wantsFailed || flags.wantsSettled)) {
    const fp = failedChecksFingerprint(['stuck', ...scoped.filter(c => c.bucket === 'pending').map(c => c.name)]);
    const fired = pickFailureTrigger('stuck', fp, stuckDiag, flags);
    return { handled: true, ...(fired ? { fired } : {}) };
  }
  const failedRows = deciding(rows).filter(c => c.bucket === 'fail');
  if (failedRows.length > 0 && (flags.wantsFailed || flags.wantsSettled)) {
    const fp = failedChecksFingerprint(failedRows.map(c => c.name));
    const fired = pickFailureTrigger('failed', fp, undefined, flags);
    return { handled: true, ...(fired ? { fired } : {}) };
  }
  return { handled: false };
}

function evaluateSettledRows(
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  required: RequiredChecks,
  discoveryDeadlineMs: number,
  nowMs: number,
  flags: { wantsFailed: boolean; wantsSettled: boolean; alreadySettled: boolean; prevFailedFp?: string | undefined },
): { pending: boolean; fired?: FiredCheck } {
  if (!rows.length) {
    if (required.holds() || nowMs < discoveryDeadlineMs) return { pending: true };
    if (flags.wantsSettled && !flags.alreadySettled) {
      return { pending: false, fired: { trigger: 'checks_settled', outcome: 'no_checks', settledOutcome: 'no_checks' } };
    }
    return { pending: false };
  }
  const outcome = settledOutcome(scoped);
  if (required.holds() && (outcome === 'passed' || outcome === 'skipped')) return { pending: true };
  if (outcome === 'cancelled' && flags.wantsFailed) {
    const fp = failedChecksFingerprint(deciding(scoped).filter(c => c.bucket === 'cancel').map(c => c.name));
    if (fp !== flags.prevFailedFp) return { pending: false, fired: { trigger: 'check_failed', outcome: 'cancelled', failedFp: fp } };
  }
  if (flags.wantsSettled && !flags.alreadySettled) {
    return { pending: false, fired: { trigger: 'checks_settled', outcome, settledOutcome: outcome } };
  }
  return { pending: false };
}

async function evaluateChecksTick(input: {
  identity: CiPrIdentity;
  checksMode: 'required' | 'all';
  wakeOn: readonly PrWatchTrigger[];
  inMergeQueue: boolean;
  cursor: PrWatchCursor | undefined;
  port: PrWaitPort;
  queued: QueuedCheckClock;
  required: RequiredChecks;
  progress: CiProgressRegistry;
  waitId: string;
  discoveryDeadlineMs: number;
  nowMs: number;
  signal: AbortSignal;
}): Promise<ChecksEval | undefined> {
  const { identity, checksMode, wakeOn, inMergeQueue, cursor, port, queued, required, progress, waitId, discoveryDeadlineMs, nowMs, signal } = input;
  if (!port.readChecks) return undefined;
  const seen = await port.readChecks(identity, signal);
  signal.throwIfAborted();
  if (seen.headSha.toLowerCase() !== identity.headSha.toLowerCase()) return undefined;
  const rows = seen.checks;
  await required.observe(rows, port.requiredContexts ? read => port.requiredContexts!(identity, read) : async () => [], signal);
  signal.throwIfAborted();
  progress.publish(waitId, [...rows, ...required.pendingRows()]);

  const summary = summarizeChecks(rows);
  const narrowed = checksMode === 'required' && (required.missing.length > 0 || rows.some(c => c.required));
  const scoped = narrowed ? rows.filter(c => c.required) : rows;
  queued.observe(scoped);

  const flags = {
    wantsFailed: wakeOn.includes('check_failed') && !inMergeQueue,
    wantsSettled: wakeOn.includes('checks_settled'),
    alreadySettled: cursor?.checksHeadSha === identity.headSha && cursor.checksSettledOutcome !== undefined,
    prevFailedFp: cursor?.checksHeadSha === identity.headSha ? cursor.failedChecksFingerprint : undefined,
  };

  const early = evaluateEarlyFailures(rows, scoped, queued, flags);
  if (early.handled) return { rows, summary, pending: false, ...(early.fired ? { fired: early.fired } : {}) };
  if (scoped.some(c => c.bucket === 'pending')) return { rows, summary, pending: true, ...(flags.alreadySettled ? { clearSettled: true } : {}) };

  const runs = port.workflowRuns ? await port.workflowRuns(identity, signal) : { active: false, failures: [] };
  signal.throwIfAborted();
  if (runs.active && !narrowed) return { rows, summary, pending: true, ...(flags.alreadySettled ? { clearSettled: true } : {}) };

  const forced = runsFailure(runs);
  if (forced && (forced.outcome === 'startup_failure' || (rows.length > 0 && !narrowed))) {
    const fp = failedChecksFingerprint([`${forced.outcome}:${forced.failure.workflow}:${forced.failure.id}`]);
    const fired = pickFailureTrigger(forced.outcome, fp, forced.diagnostic, flags);
    return { rows, summary, pending: false, ...(fired ? { fired } : {}) };
  }
  const settled = evaluateSettledRows(rows, scoped, required, discoveryDeadlineMs, nowMs, flags);
  return { rows, summary, pending: settled.pending, ...(settled.fired ? { fired: settled.fired } : {}) };
}

interface WatchState {
  headSha: string;
  headSeen: boolean;
  entryDeadlineMs: number;
  discoveryDeadlineMs: number;
  cursor: PrWatchCursor | undefined;
  lastFingerprint: ForgePrFeedbackFingerprint | undefined;
  blockerFingerprint: string | undefined;
  blockerFirstSeenAt: string | undefined;
  pendingFeedbackFirstAt: number | undefined;
  pendingFeedbackLatestAt: number | undefined;
  pendingFeedbackDigest: string | undefined;
  latestFeedbackDiff: FeedbackDiffResult | undefined;
  retry: number;
  settleAttempt: number;
  lastQueryError: PrWaitError | undefined;
  lastSummary: PrWatchSummary | undefined;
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
    return makeOutcome(ctx.state.headSha, 'wake_cap', rows, {
      ...rest,
      watchSnapshot: snapshot,
      diagnostic: `Standing PR watch ${ctx.watchId} reached the ${STANDING_WATCH_MAX_WAKES}-delivery safety cap. Inspect the PR and register a new watch if supervision is still needed.`,
    }, terminalState(ctx.state, summary.observedAt, nextHeadSha, nextCursor, summary));
  }
  return makeOutcome(ctx.state.headSha, outcome, rows, { ...extra, watchTrigger: trigger, watchSnapshot: snapshot }, {
    headSha: nextHeadSha,
    seenCursor: nextCursor,
    blockerFingerprint: ctx.state.blockerFingerprint,
    blockerFirstSeenAt: ctx.state.blockerFirstSeenAt,
    lastObservedAt: summary.observedAt,
    lastObservationSummary: summary,
    terminal: false,
  });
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
    const feedbackDiff = diffFeedbackAgainstCursor(ctx.state.cursor, obs.fingerprint, obs.delta);
    return { lifecycle: obs.lifecycle, fingerprint: obs.fingerprint, feedbackDiff };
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

async function checkRemoteHead(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  feedbackDiff: FeedbackDiffResult | undefined,
  makeSummary: () => PrWatchSummary,
  tickNow: number,
  observedAt: string,
): Promise<{ awaitingHead: boolean; outcome?: StandingWatchOutcome }> {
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
    prHeadRefName: lifecycle.headRefName, isCrossRepository: lifecycle.isCrossRepository,
    runBranch: options.runBranch, worktreeDir: options.worktreeDir, now: tickNow, signal: ctx.signal,
    ...(options.isAncestor ? { isAncestor: options.isAncestor } : {}),
  });
  ctx.signal.throwIfAborted();
  if (adopted) {
    adoptRemoteHead(ctx, remoteHead, tickNow, observedAt, makeSummary);
    return { awaitingHead: false };
  }
  if (ctx.wantsHeadChanged) {
    const nextCursor: PrWatchCursor = { ...(feedbackDiff?.advancedCursor ?? state.cursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName };
    return {
      awaitingHead: false,
      outcome: finalizeTrigger(ctx, 'head_changed', 'head_changed', [], makeSummary(), nextCursor, {
        observedHeadSha: remoteHead, ...mergeabilityExtra(lifecycle),
        diagnostic: `Pull request head changed from ${state.headSha.slice(0, 7)} to ${remoteHead.slice(0, 7)}.`,
      }, feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined, remoteHead),
    };
  }
  state.headSha = remoteHead;
  state.headSeen = true;
  return { awaitingHead: false };
}

async function handleHeadAndBaseChanges(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  feedbackDiff: FeedbackDiffResult | undefined,
  makeSummary: () => PrWatchSummary,
  tickNow: number,
  observedAt: string,
): Promise<{ awaitingHead: boolean; outcome?: StandingWatchOutcome }> {
  const head = await checkRemoteHead(ctx, lifecycle, feedbackDiff, makeSummary, tickNow, observedAt);
  if (head.outcome) return head;
  const prevBase = ctx.state.cursor?.baseRefName;
  if (prevBase !== undefined && prevBase !== lifecycle.baseRefName && ctx.wantsHeadChanged) {
    const nextCursor: PrWatchCursor = { ...(feedbackDiff?.advancedCursor ?? ctx.state.cursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName };
    return {
      awaitingHead: head.awaitingHead,
      outcome: finalizeTrigger(ctx, 'head_changed', 'head_changed', [], makeSummary(), nextCursor, {
        ...mergeabilityExtra(lifecycle),
        diagnostic: `Pull request base branch changed from ${prevBase} to ${lifecycle.baseRefName}.`,
      }, feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined),
    };
  }
  ctx.state.cursor = { ...(ctx.state.cursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName };
  return head;
}

function adoptRemoteHead(ctx: WatchCtx, remoteHead: string, tickNow: number, observedAt: string, makeSummary: () => PrWatchSummary): void {
  const { state } = ctx;
  state.headSha = remoteHead;
  state.headSeen = true;
  state.queued = new QueuedCheckClock();
  state.required = new RequiredChecks();
  state.discoveryDeadlineMs = Math.min(ctx.watchExpiresMs, tickNow + CI_DISCOVERY_MS);
  if (state.cursor) {
    const { checksHeadSha: _ch, checksSettledOutcome: _cs, failedChecksFingerprint: _ff, conflictHeadSha: _cf, ...rest } = state.cursor;
    state.cursor = { ...rest, firedTriggersHeadSha: remoteHead, firedTriggers: [] };
  }
  const summary = makeSummary();
  state.lastSummary = summary;
  ctx.options.onPersistProgress?.({ headSha: remoteHead, ...(state.cursor ? { seenCursor: state.cursor } : {}), lastObservedAt: observedAt, lastObservationSummary: summary });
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
  state.latestFeedbackDiff = undefined;
  if (feedbackDiff.advancedCursor.digest !== state.cursor?.digest) {
    state.cursor = { ...feedbackDiff.advancedCursor, baseRefName: lifecycle.baseRefName };
  }
}

function evaluateMergeBlockedStep(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  rows: ForgeCheck[],
  feedbackDiff: FeedbackDiffResult | undefined,
  counts: { unresolvedThreads: number; outdatedThreads: number },
  tickNow: number,
): { outcome?: StandingWatchOutcome; debouncingBlocked: boolean } {
  if (!ctx.wantsMergeBlocked) return { debouncingBlocked: false };
  const { state } = ctx;
  const blockedEval = evaluateMergeBlocked({
    lifecycle, headSha: state.headSha, unresolvedThreads: counts.unresolvedThreads, outdatedThreads: counts.outdatedThreads,
    previousFingerprint: state.blockerFingerprint, blockerFirstSeenAt: state.blockerFirstSeenAt, nowMs: tickNow,
  });
  state.blockerFirstSeenAt = blockedEval.nextBlockerFirstSeenAt;
  if (blockedEval.clearedFingerprint) state.blockerFingerprint = undefined;
  if (!blockedEval.fired) return { debouncingBlocked: blockedEval.debouncing };
  state.blockerFingerprint = blockedEval.fired.fingerprint;
  const nextCursor = feedbackDiff?.hasUnseen ? { ...feedbackDiff.advancedCursor, baseRefName: lifecycle.baseRefName } : state.cursor;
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
  if (!ctx.wantsConflict) return undefined;
  const { state } = ctx;
  if (lifecycle.mergeable === 'CONFLICTING') {
    if (state.cursor?.conflictHeadSha === state.headSha) return undefined;
    const baseCursor = feedbackDiff?.hasUnseen ? feedbackDiff.advancedCursor : state.cursor;
    const nextCursor: PrWatchCursor = { ...(baseCursor ?? { reviews: [], threads: [], commentIds: [] }), baseRefName: lifecycle.baseRefName, conflictHeadSha: state.headSha };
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
  const nextCursor: PrWatchCursor = { ...state.latestFeedbackDiff.advancedCursor, baseRefName: lifecycle.baseRefName };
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
  const blocked = evaluateMergeBlockedStep(ctx, lifecycle, summary, rows, feedbackDiff, counts, tickNow);
  if (blocked.outcome) return blocked;
  const conflict = evaluateConflictStep(ctx, lifecycle, summary, rows, feedbackDiff);
  if (conflict) return { outcome: conflict, debouncingBlocked: blocked.debouncingBlocked };
  const feedback = evaluateFeedbackDeliveryStep(ctx, lifecycle, summary, rows, tickNow);
  return { ...feedback, debouncingBlocked: blocked.debouncingBlocked };
}

function finalizeFiredChecks(
  ctx: WatchCtx,
  lifecycle: ForgePrLifecycle,
  summary: PrWatchSummary,
  checksEval: ChecksEval,
  feedbackDiff: FeedbackDiffResult | undefined,
): StandingWatchOutcome {
  const fired = checksEval.fired!;
  const baseCursor = feedbackDiff?.hasUnseen ? feedbackDiff.advancedCursor : ctx.state.cursor;
  const nextCursor: PrWatchCursor = {
    ...(baseCursor ?? { reviews: [], threads: [], commentIds: [] }),
    baseRefName: lifecycle.baseRefName, checksHeadSha: ctx.state.headSha,
    ...(fired.settledOutcome !== undefined ? { checksSettledOutcome: fired.settledOutcome } : {}),
    ...(fired.failedFp !== undefined ? { failedChecksFingerprint: fired.failedFp } : {}),
  };
  return finalizeTrigger(ctx, fired.trigger, fired.outcome, checksEval.rows, summary, nextCursor, {
    ...mergeabilityExtra(lifecycle), ...(fired.diagnostic ? { diagnostic: fired.diagnostic } : {}),
  }, feedbackDiff?.hasUnseen ? feedbackDiff.newFeedback : undefined);
}

async function runChecksStep(ctx: WatchCtx, identity: CiPrIdentity, lifecycle: ForgePrLifecycle, tickNow: number): Promise<ChecksEval | undefined> {
  if (!ctx.wantsChecks || !ctx.state.headSeen) return undefined;
  const checksEval = await evaluateChecksTick({
    identity: { ...identity, headSha: ctx.state.headSha }, checksMode: ctx.checksMode, wakeOn: ctx.wakeOn,
    inMergeQueue: lifecycle.mergeRequest.isInMergeQueue, cursor: ctx.state.cursor, port: ctx.options.port,
    queued: ctx.state.queued, required: ctx.state.required, progress: ctx.options.progress,
    waitId: ctx.options.wait.id, discoveryDeadlineMs: ctx.state.discoveryDeadlineMs, nowMs: tickNow, signal: ctx.signal,
  });
  if (checksEval?.clearSettled && ctx.state.cursor) {
    const { checksSettledOutcome: _cleared, ...rest } = ctx.state.cursor;
    ctx.state.cursor = rest;
  }
  return checksEval;
}

function persistIdleProgress(ctx: WatchCtx, observedAt: string, summary: PrWatchSummary): void {
  const { state } = ctx;
  ctx.options.onPersistProgress?.({
    ...(state.cursor ? { seenCursor: state.cursor } : {}),
    blockerFingerprint: state.blockerFingerprint ?? null,
    blockerFirstSeenAt: state.blockerFirstSeenAt ?? null,
    lastObservedAt: observedAt,
    lastObservationSummary: summary,
  });
}

async function runSingleTick(ctx: WatchCtx, tickNow: number, observedAt: string): Promise<{ outcome?: StandingWatchOutcome; nextDelayMs?: number }> {
  const { state, options } = ctx;
  const identity: CiPrIdentity = { prUrl: options.wait.prUrl, repository: options.wait.repository, prNumber: options.wait.prNumber, headSha: state.headSha };
  const { lifecycle, fingerprint, feedbackDiff } = await readLifecycleOrFeedback(ctx, identity);
  state.retry = 0;
  state.lastQueryError = undefined;

  const counts = {
    unresolvedThreads: fingerprint?.unresolvedThreads ?? 0,
    outdatedThreads: fingerprint?.outdatedThreads ?? 0,
    answeredThreads: feedbackDiff?.answeredThreads ?? 0,
  };
  const makeSummary = (checksSummary?: PrWatchChecksSummary) => buildWatchSummary({ lifecycle, headSha: state.headSha, ...counts, checksSummary, observedAt });

  const terminal = checkTerminalPrState(ctx, lifecycle, makeSummary(), feedbackDiff);
  if (terminal) return { outcome: terminal };

  const headStep = await handleHeadAndBaseChanges(ctx, lifecycle, feedbackDiff, makeSummary, tickNow, observedAt);
  if (headStep.outcome) return { outcome: headStep.outcome };

  updateFeedbackCoalesce(ctx, lifecycle, fingerprint, feedbackDiff, tickNow);
  const checksEval = await runChecksStep(ctx, identity, lifecycle, tickNow);
  const summary = makeSummary(checksEval?.summary);
  state.lastSummary = summary;

  if (checksEval?.fired) return { outcome: finalizeFiredChecks(ctx, lifecycle, summary, checksEval, feedbackDiff) };

  const other = evaluateNonCheckTriggers(ctx, lifecycle, summary, checksEval, feedbackDiff, counts, tickNow);
  if (other.outcome) return { outcome: other.outcome };

  persistIdleProgress(ctx, observedAt, summary);
  const settlingQueueMerge = isQueueMergedEvent(lifecycle.mergeRequest);
  const nextMs = standingWatchNextPollMs({
    wakeOn: ctx.wakeOn, lifecycle, checksPending: checksEval?.pending ?? false, awaitingHead: headStep.awaitingHead,
    debouncingBlocked: other.debouncingBlocked, coalesceRemainingMs: other.coalesceRemainingMs,
    settlingQueueMerge, settleAttempt: settlingQueueMerge ? state.settleAttempt++ : (state.settleAttempt = 0),
    retryScheduleMs: CI_RETRY_MS, pausedUntilMs: ctx.pausedUntil(), nowMs: tickNow,
  });
  return { nextDelayMs: Math.max(0, Math.min(nextMs, Math.max(0, ctx.watchExpiresMs - tickNow))) };
}

async function sleepOrCancel(ms: number, signal: AbortSignal): Promise<boolean> {
  try { await delay(ms, undefined, { signal }); return true; }
  catch { return false; }
}

function initContext(options: StandingWatchOptions): WatchCtx {
  const { wait, callerSignal, lifetimeSignal } = options;
  const now = options.now ?? (() => Date.now());
  const wakeOn = wait.wakeOn ?? [];
  const watchExpiresMs = wait.watchExpiresAt ? Date.parse(wait.watchExpiresAt) : Date.parse(wait.deadline);
  return {
    options,
    signal: AbortSignal.any([callerSignal, lifetimeSignal]),
    now,
    pausedUntil: options.pausedUntil ?? (() => githubRequestGate.pausedUntil()),
    watchId: wait.watchId!,
    wakeOn,
    checksMode: wait.checks ?? 'required',
    wakeCount: wait.watchWakeCount ?? 0,
    registeredAtMs: Date.parse(wait.registeredAt),
    watchExpiresMs,
    wantsFeedback: wakeOn.includes('feedback'),
    wantsMergeBlocked: wakeOn.includes('merge_blocked'),
    wantsChecks: wakeOn.includes('checks_settled') || wakeOn.includes('check_failed'),
    wantsConflict: wakeOn.includes('conflict'),
    wantsHeadChanged: wakeOn.includes('head_changed'),
    state: {
      headSha: wait.headSha.toLowerCase(),
      headSeen: !wait.callerHead,
      entryDeadlineMs: Date.parse(wait.deadline),
      discoveryDeadlineMs: Math.min(watchExpiresMs, now() + CI_DISCOVERY_MS),
      cursor: wait.seenCursor ? { ...wait.seenCursor } : undefined,
      lastFingerprint: fingerprintFromCursor(wait.seenCursor),
      blockerFingerprint: wait.blockerFingerprint,
      blockerFirstSeenAt: wait.blockerFirstSeenAt,
      pendingFeedbackFirstAt: undefined,
      pendingFeedbackLatestAt: undefined,
      pendingFeedbackDigest: undefined,
      latestFeedbackDiff: undefined,
      retry: 0,
      settleAttempt: 0,
      lastQueryError: undefined,
      lastSummary: wait.lastObservationSummary,
      queued: new QueuedCheckClock(),
      required: new RequiredChecks(),
    },
  };
}

/** Run one poll-only Standing PR Watch entry until a trigger, terminal state, cap, or abort ends it. */
export async function runStandingWatch(options: StandingWatchOptions): Promise<StandingWatchOutcome> {
  const ctx = initContext(options);
  const { state, signal, now } = ctx;
  const cancelledOutcome = () => makeOutcome(state.headSha, 'cancelled', [], {}, terminalState(state, new Date(now()).toISOString()));

  if (ctx.wakeCount >= STANDING_WATCH_MAX_WAKES) {
    return makeOutcome(state.headSha, 'wake_cap', [], {
      diagnostic: `Standing PR watch ${ctx.watchId} reached the ${STANDING_WATCH_MAX_WAKES}-delivery safety cap. Inspect the PR and register a new watch if supervision is still needed.`,
    }, terminalState(state, new Date(now()).toISOString()));
  }

  while (!signal.aborted) {
    const tickNow = now();
    const observedAt = new Date(tickNow).toISOString();
    if (tickNow >= ctx.watchExpiresMs) {
      const diag = state.lastQueryError
        ? `${state.lastQueryError.code}: ${state.lastQueryError.message}`
        : `Standing PR watch ${ctx.watchId} reached its 7-day lifetime limit.`;
      return makeOutcome(state.headSha, 'deadline', [], { diagnostic: diag }, terminalState(state, observedAt));
    }
    if (tickNow >= state.entryDeadlineMs) {
      state.entryDeadlineMs = Math.min(tickNow + options.wait.timeoutSeconds * 1000, ctx.watchExpiresMs);
      if (state.lastSummary) {
        options.onPersistProgress?.({ deadline: new Date(state.entryDeadlineMs).toISOString(), lastObservedAt: observedAt, lastObservationSummary: state.lastSummary });
      }
    }
    try {
      const step = await runSingleTick(ctx, tickNow, observedAt);
      if (step.outcome) return step.outcome;
      if (!await sleepOrCancel(step.nextDelayMs ?? STANDING_POLL_FAST_MS, signal)) return cancelledOutcome();
    } catch (error) {
      if (signal.aborted) return cancelledOutcome();
      if (error instanceof ForgeRateLimitedError) {
        const waitMs = Math.max(STANDING_POLL_FAST_MS, (error.until ?? now() + STANDING_POLL_FAST_MS) - now());
        if (!await sleepOrCancel(Math.min(waitMs, Math.max(0, ctx.watchExpiresMs - now())), signal)) return cancelledOutcome();
        continue;
      }
      if (transientQuery(error)) {
        state.lastQueryError = error;
        const retryMs = CI_RETRY_MS[state.retry] ?? STANDING_POLL_FAST_MS;
        state.retry = Math.min(state.retry + 1, CI_RETRY_MS.length);
        if (!await sleepOrCancel(Math.min(retryMs, Math.max(0, ctx.watchExpiresMs - now())), signal)) return cancelledOutcome();
        continue;
      }
      return makeOutcome(state.headSha, 'error', [], { diagnostic: failureDiagnostic(error) }, terminalState(state, new Date(now()).toISOString()));
    }
  }
  return cancelledOutcome();
}

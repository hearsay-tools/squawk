import type {
  CiPrIdentity,
  CiWaitResult,
  PrWatchChecksSummary,
  PrWatchCursor,
  PrWatchTrigger,
} from '@hearsay-tools/squawk/plugin/contract';
import type { ForgeCheck, ForgeWorkflowRuns } from '../../core/forge-pr-wait.ts';
import type { PrWaitPort } from './pr-wait-port.ts';
import type { CiProgressRegistry } from '../../ci-wait/progress.ts';
import type { QueuedCheckClock } from './queued-checks.ts';
import type { RequiredChecks } from './required-checks.ts';
import { failedChecksFingerprint, summarizeChecks } from './standing-triggers.ts';
import {
  decidingCancellations as decidingCancels,
  decidingChecks as deciding,
  settledChecksOutcome as settledOutcome,
  workflowRunsOutcome as runsFailure,
} from './watch-helpers.ts';

/** Per-tick check evaluation for Standing PR Watch (`checks_settled` / `check_failed`). */

const MAX_STUCK_CHECK_KEYS = 200;

export interface FiredCheck {
  trigger: 'check_failed' | 'checks_settled';
  outcome: CiWaitResult['outcome'];
  diagnostic?: string;
  failedFp?: string;
  cancelledFp?: string;
  stuckFp?: string;
  stuckKeys?: string[];
  workflowFailureFp?: string;
  settledOutcome?: string;
}

export interface CheckClears {
  clearSettled?: boolean;
  clearFailed?: boolean;
  clearCancelled?: boolean;
  clearStuck?: boolean;
  clearStuckFp?: boolean;
  nextStuckKeys?: string[];
  clearWorkflowFailure?: boolean;
}

export interface ChecksEval extends CheckClears {
  rows: ForgeCheck[];
  summary: PrWatchChecksSummary;
  pending: boolean;
  fired?: FiredCheck;
  /** Failed or cancelled deciding checks (the required ones when the head has any); absent when none. */
  failing?: ForgeCheck[];
  /** Attempt fingerprint of `failing`, so a rerun that fails again reads as a new failure. */
  failingFp?: string;
  /** `merge_blocked` only: a check in scope runs, or a required check has not appeared while CI can still report it. */
  running?: boolean;
  /** `merge_blocked` only: a workflow run ended in `startup_failure`, so its required checks never appear. */
  startupFailure?: { diagnostic: string; fp: string };
}

interface CheckFlags {
  wantsFailed: boolean;
  wantsSettled: boolean;
  alreadySettled: boolean;
  prevSettledOutcome?: string | undefined;
  prevFailedFp?: string | undefined;
  prevCancelledFp?: string | undefined;
  prevStuckFp?: string | undefined;
  prevStuckKeys?: readonly string[] | undefined;
  prevWorkflowFailureFp?: string | undefined;
  /** The base branch's required check names, once read and not empty: they decide a cancellation. */
  requiredNames?: readonly string[] | undefined;
}

function checkAttemptKey(check: ForgeCheck): string {
  const attempt = check.link || check.startedAt ? `${check.link}\0${check.startedAt ?? ''}` : check.state;
  return `${check.name}\0${check.bucket}\0${attempt}`;
}

function stuckAttemptId(rawKey: string): string {
  return failedChecksFingerprint([rawKey]);
}

function workflowFailureFp(outcome: 'startup_failure' | 'failed', workflow: string, id: number): string {
  return failedChecksFingerprint([`${outcome}:${workflow}:${id}`]);
}

function earlyStartupFailure(forced: ReturnType<typeof runsFailure>, flags: CheckFlags): FiredCheck | undefined {
  if (forced?.outcome !== 'startup_failure' || !flags.wantsFailed) return undefined;
  const fp = workflowFailureFp(forced.outcome, forced.failure.workflow, forced.failure.id);
  if (fp === flags.prevWorkflowFailureFp) return undefined;
  return { trigger: 'check_failed', outcome: forced.outcome, diagnostic: forced.diagnostic, workflowFailureFp: fp };
}

function computeStuckClear(
  queued: QueuedCheckClock,
  flags: CheckFlags,
): { clearStuck?: boolean; clearStuckFp?: boolean; nextStuckKeys?: string[]; hasRetainedStuck: boolean } {
  const queuedIds = new Set(queued.queuedKeys().map(stuckAttemptId));
  if (flags.prevStuckKeys !== undefined) {
    const retained = flags.prevStuckKeys.filter(id => queuedIds.has(id));
    if (retained.length === 0) return { clearStuck: true, hasRetainedStuck: false };
    const clearStuckFp = flags.prevStuckFp !== undefined && queuedIds.size <= MAX_STUCK_CHECK_KEYS;
    return {
      ...(retained.length < flags.prevStuckKeys.length ? { nextStuckKeys: retained } : {}),
      ...(clearStuckFp ? { clearStuckFp: true } : {}),
      hasRetainedStuck: true,
    };
  }
  if (flags.prevStuckFp !== undefined) {
    return queuedIds.size > 0 ? { hasRetainedStuck: true } : { clearStuck: true, hasRetainedStuck: false };
  }
  return { hasRetainedStuck: false };
}

function evaluateStuckCheck(queued: QueuedCheckClock, flags: CheckFlags): FiredCheck | undefined {
  const stuckDiag = queued.diagnostic();
  if (!stuckDiag || (!flags.wantsFailed && !flags.wantsSettled)) return undefined;
  const rawStuck = queued.stuckKeys();
  const stuckIds = rawStuck.map(stuckAttemptId);
  const stuckFp = failedChecksFingerprint(['stuck', ...rawStuck]);
  if (flags.prevStuckFp !== undefined && stuckFp === flags.prevStuckFp) return undefined;
  if (flags.prevStuckKeys !== undefined) {
    const prevSet = new Set(flags.prevStuckKeys);
    if (stuckIds.every(id => prevSet.has(id))) return undefined;
  }
  const queuedIds = new Set(queued.queuedKeys().map(stuckAttemptId));
  const retainedPrev = (flags.prevStuckKeys ?? []).filter(id => queuedIds.has(id));
  const combined = [...new Set([...retainedPrev, ...stuckIds])];
  const overflowed = combined.length > MAX_STUCK_CHECK_KEYS;
  const nextStuckKeys = overflowed ? combined.slice(-MAX_STUCK_CHECK_KEYS) : combined;
  const trigger = flags.wantsFailed ? 'check_failed' : 'checks_settled';
  return {
    trigger, outcome: 'stuck', diagnostic: stuckDiag,
    stuckKeys: nextStuckKeys, ...(overflowed ? { stuckFp } : {}), settledOutcome: 'stuck',
  };
}

function evaluateFailOrCancel(
  checksMode: 'required' | 'all',
  scoped: ForgeCheck[],
  flags: CheckFlags,
  hasUnfinished: boolean,
): FiredCheck | undefined {
  if (!flags.wantsFailed) return undefined;
  const settled = hasUnfinished ? undefined : settledOutcome(scoped, flags.requiredNames);
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  const cancelRows = decidingCancels(scoped, flags.requiredNames).filter(c => c.bucket === 'cancel');
  const cancelFp = cancelRows.length > 0 ? failedChecksFingerprint(cancelRows.map(checkAttemptKey)) : undefined;
  if (failRows.length > 0) {
    const fp = failedChecksFingerprint(failRows.map(checkAttemptKey));
    if (fp !== flags.prevFailedFp) {
      return {
        trigger: 'check_failed', outcome: 'failed', failedFp: fp,
        ...(cancelFp !== undefined ? { cancelledFp: cancelFp } : {}),
        ...(settled ? { settledOutcome: settled } : {}),
      };
    }
  }
  if (cancelFp !== undefined && cancelFp !== flags.prevCancelledFp) {
    return { trigger: 'check_failed', outcome: 'cancelled', cancelledFp: cancelFp, ...(settled ? { settledOutcome: settled } : {}) };
  }
  return undefined;
}

function computePendingClears(checksMode: 'required' | 'all', scoped: ForgeCheck[], queued: QueuedCheckClock, flags: CheckFlags): CheckClears {
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  const cancelRows = decidingCancels(scoped, flags.requiredNames).filter(c => c.bucket === 'cancel');
  const { hasRetainedStuck, ...stuckClears } = computeStuckClear(queued, flags);
  const keepSettledStuck = flags.prevSettledOutcome === 'stuck' && hasRetainedStuck;
  return {
    ...(flags.alreadySettled && !keepSettledStuck ? { clearSettled: true } : {}),
    ...(failRows.length === 0 && flags.prevFailedFp !== undefined ? { clearFailed: true } : {}),
    ...(cancelRows.length === 0 && flags.prevCancelledFp !== undefined ? { clearCancelled: true } : {}),
    ...stuckClears,
  };
}

function computeSettledClears(checksMode: 'required' | 'all', scoped: ForgeCheck[], flags: CheckFlags): CheckClears {
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  const cancelRows = decidingCancels(scoped, flags.requiredNames).filter(c => c.bucket === 'cancel');
  const hasPrevStuck = (flags.prevStuckKeys?.length ?? 0) > 0 || flags.prevStuckFp !== undefined;
  return {
    ...(failRows.length === 0 && flags.prevFailedFp !== undefined ? { clearFailed: true } : {}),
    ...(cancelRows.length === 0 && flags.prevCancelledFp !== undefined ? { clearCancelled: true } : {}),
    ...(hasPrevStuck ? { clearStuck: true } : {}),
  };
}

function evaluateSettledRows(
  checksMode: 'required' | 'all',
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  required: RequiredChecks,
  discoveryDeadlineMs: number,
  nowMs: number,
  flags: CheckFlags,
): CheckClears & { pending: boolean; fired?: FiredCheck } {
  if (!rows.length) {
    if (required.holds() || nowMs < discoveryDeadlineMs) return { pending: true };
    const clears = computeSettledClears(checksMode, scoped, flags);
    return flags.wantsSettled && (!flags.alreadySettled || flags.prevSettledOutcome !== 'no_checks')
      ? { pending: false, fired: { trigger: 'checks_settled', outcome: 'no_checks', settledOutcome: 'no_checks' }, ...clears }
      : { pending: false, ...clears };
  }
  if (required.holds()) {
    return {
      pending: true,
      ...(flags.alreadySettled ? { clearSettled: true } : {}),
      ...computeSettledClears(checksMode, scoped, flags),
    };
  }
  const outcome = settledOutcome(scoped, flags.requiredNames);
  if (flags.wantsSettled && (!flags.alreadySettled || flags.prevSettledOutcome !== outcome)) {
    return { pending: false, fired: { trigger: 'checks_settled', outcome, settledOutcome: outcome }, ...computeSettledClears(checksMode, scoped, flags) };
  }
  return { pending: false, ...computeSettledClears(checksMode, scoped, flags) };
}

function buildCheckFlags(
  wakeOn: readonly PrWatchTrigger[],
  inMergeQueue: boolean,
  cursor: PrWatchCursor | undefined,
  headSha: string,
  requiredNames: readonly string[] | undefined,
): CheckFlags {
  const sameHead = cursor?.checksHeadSha === headSha;
  return {
    requiredNames,
    wantsFailed: wakeOn.includes('check_failed') && !inMergeQueue,
    wantsSettled: wakeOn.includes('checks_settled'),
    alreadySettled: sameHead && cursor.checksSettledOutcome !== undefined,
    prevSettledOutcome: sameHead ? cursor.checksSettledOutcome : undefined,
    prevFailedFp: sameHead ? cursor.failedChecksFingerprint : undefined,
    prevCancelledFp: sameHead ? cursor.cancelledChecksFingerprint : undefined,
    prevStuckFp: sameHead ? cursor.stuckChecksFingerprint : undefined,
    prevStuckKeys: sameHead ? cursor.stuckCheckKeys : undefined,
    prevWorkflowFailureFp: sameHead ? cursor.workflowFailureFingerprint : undefined,
  };
}

async function evaluatePendingStartupFailure(
  identity: CiPrIdentity,
  checksMode: 'required' | 'all',
  port: PrWaitPort,
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  summary: PrWatchChecksSummary,
  queued: QueuedCheckClock,
  flags: CheckFlags,
  signal: AbortSignal,
): Promise<ChecksEval> {
  const clears = computePendingClears(checksMode, scoped, queued, flags);
  if (!flags.wantsFailed || !port.workflowRuns) return { rows, summary, pending: true, ...clears };
  const runs = await port.workflowRuns(identity, signal);
  signal.throwIfAborted();
  const forced = runsFailure(runs);
  const fired = earlyStartupFailure(forced, flags);
  return {
    rows, summary, pending: true,
    ...(fired ? { fired } : {}),
    ...clears,
    ...(!forced && flags.prevWorkflowFailureFp !== undefined ? { clearWorkflowFailure: true } : {}),
  };
}

function firedWorkflowRun(
  forced: NonNullable<ReturnType<typeof runsFailure>>,
  canSettle: boolean,
  flags: CheckFlags,
): FiredCheck | undefined {
  const fp = workflowFailureFp(forced.outcome, forced.failure.workflow, forced.failure.id);
  if (flags.wantsFailed && fp !== flags.prevWorkflowFailureFp) {
    return {
      trigger: 'check_failed', outcome: forced.outcome, diagnostic: forced.diagnostic,
      workflowFailureFp: fp, ...(canSettle ? { settledOutcome: forced.outcome } : {}),
    };
  }
  if (canSettle && flags.wantsSettled && (!flags.alreadySettled || flags.prevSettledOutcome !== forced.outcome)) {
    return {
      trigger: 'checks_settled', outcome: forced.outcome, diagnostic: forced.diagnostic,
      workflowFailureFp: fp, settledOutcome: forced.outcome,
    };
  }
  return undefined;
}

async function evaluateWorkflowRunsStep(
  identity: CiPrIdentity,
  checksMode: 'required' | 'all',
  port: PrWaitPort,
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  summary: PrWatchChecksSummary,
  narrowed: boolean,
  required: RequiredChecks,
  queued: QueuedCheckClock,
  flags: CheckFlags,
  signal: AbortSignal,
): Promise<{ eval?: ChecksEval; clearWorkflowFailure?: boolean }> {
  // Only the check triggers use the workflow runs here; `merge_blocked` reads them itself when it needs them.
  if (!flags.wantsFailed && !flags.wantsSettled) return {};
  const runs = port.workflowRuns ? await port.workflowRuns(identity, signal) : { active: false, failures: [] };
  signal.throwIfAborted();
  const forced = runsFailure(runs);
  if (runs.active && !narrowed) {
    const fired = earlyStartupFailure(forced, flags);
    return {
      eval: {
        rows, summary, pending: true,
        ...(fired ? { fired } : {}),
        ...computePendingClears(checksMode, scoped, queued, flags),
        ...(!forced && flags.prevWorkflowFailureFp !== undefined ? { clearWorkflowFailure: true } : {}),
      },
    };
  }
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  // A workflow-level `failed` run is redundant when check-row failures already report the failure; `startup_failure` always applies.
  const applies = forced !== undefined
    && (forced.outcome === 'startup_failure' || (rows.length > 0 && !narrowed && failRows.length === 0));
  if (!applies) {
    return { clearWorkflowFailure: flags.prevWorkflowFailureFp !== undefined };
  }
  const canSettle = forced.outcome === 'startup_failure' || !required.holds();
  const fired = firedWorkflowRun(forced, canSettle, flags);
  return { eval: { rows, summary, pending: !canSettle, ...(fired ? { fired } : {}), ...computeSettledClears(checksMode, scoped, flags) } };
}

/** Failed and cancelled deciding rows: the checks that can block the merge. */
function failingInScope(scoped: ForgeCheck[], requiredNames: readonly string[] | undefined): Pick<ChecksEval, 'failing' | 'failingFp'> {
  const failers = new Set(deciding(scoped));
  const cancellers = new Set(decidingCancels(scoped, requiredNames));
  const failing = scoped.filter(c => (c.bucket === 'fail' && failers.has(c)) || (c.bucket === 'cancel' && cancellers.has(c)));
  return failing.length > 0 ? { failing, failingFp: failedChecksFingerprint(failing.map(checkAttemptKey)) } : {};
}

export async function evaluateChecksTick(input: {
  identity: CiPrIdentity;
  checksMode: 'required' | 'all';
  wakeOn: readonly PrWatchTrigger[];
  inMergeQueue: boolean;
  cursor: PrWatchCursor | undefined;
  port: PrWaitPort;
  queued: QueuedCheckClock;
  required: RequiredChecks;
  progress: CiProgressRegistry;
  progressKey: string;
  discoveryDeadlineMs: number;
  nowMs: number;
  signal: AbortSignal;
}): Promise<ChecksEval | undefined> {
  const { identity, checksMode, wakeOn, inMergeQueue, cursor, port, queued, required, progress, progressKey, discoveryDeadlineMs, nowMs, signal } = input;
  if (!port.readChecks) return undefined;
  const seen = await port.readChecks(identity, signal);
  signal.throwIfAborted();
  if (seen.headSha.toLowerCase() !== identity.headSha.toLowerCase()) return undefined;
  const rows = seen.checks;
  const readRequired = port.requiredContexts ? (read: AbortSignal) => port.requiredContexts!(identity, read) : async () => [];
  await required.observe(rows, readRequired, signal);
  signal.throwIfAborted();
  const narrowed = checksMode === 'required' && (required.missing.length > 0 || rows.some(c => c.required));
  const scoped = narrowed ? rows.filter(c => c.required) : rows;
  // The live progress and the stored summary count the same watched checks, a missing required one
  // as pending: the task's label and the merge hint read them (hearsay-tools/squawk#5288).
  const missing = required.pendingRows();
  const watched = [...scoped, ...missing];
  progress.publish(progressKey, watched, { at: nowMs, headSha: seen.headSha, allRows: narrowed ? [...rows, ...missing] : watched });
  const summary = summarizeChecks(watched);
  queued.observe(scoped);

  const failing = failingInScope(scoped, required.knownNames());
  const evaluated = await evaluateScopedChecks({ identity, checksMode, wakeOn, inMergeQueue, cursor, port, queued, required, discoveryDeadlineMs, nowMs, signal }, rows, scoped, summary, narrowed);
  // A fired check trigger is delivered as it is: no extra read may delay or fail it.
  if (evaluated.fired) return { ...evaluated, ...failing };
  return { ...evaluated, ...failing, ...await mergeBlockerChecks(input, scoped, required, queued) };
}

/**
 * Check state for the `merge_blocked` rule. Only deciding checks hold it, and a deciding check queued
 * past the stuck bound holds nothing. A missing required check counts as running only while a workflow
 * run is active on the head or within the discovery window. Workflow runs are read only for a missing
 * required check with no deciding failure, and a failed read never ends the watch.
 */
async function mergeBlockerChecks(
  input: { identity: CiPrIdentity; wakeOn: readonly PrWatchTrigger[]; port: PrWaitPort; discoveryDeadlineMs: number; nowMs: number; signal: AbortSignal },
  scoped: ForgeCheck[],
  required: RequiredChecks,
  queued: QueuedCheckClock,
): Promise<Pick<ChecksEval, 'running' | 'startupFailure'>> {
  if (!input.wakeOn.includes('merge_blocked')) return {};
  const decidingRows = deciding(scoped);
  // A deciding failure already explains the BLOCKED read: nothing more to read.
  if (decidingRows.some(c => c.bucket === 'fail') || decidingCancels(scoped, required.knownNames()).some(c => c.bucket === 'cancel')) return { running: false };
  const decidingPending = decidingRows.some(c => c.bucket === 'pending' && !queued.isStuck(c));
  if (!required.holds()) return { running: decidingPending };
  const discovering = input.nowMs < input.discoveryDeadlineMs;
  const runs = await readRunsForBlocker(input);
  if (!runs) return { running: decidingPending || discovering };
  // Read the runs before the pending hold: a startup_failure blocks the merge while sibling checks still run.
  const forced = runsFailure(runs);
  if (forced?.outcome === 'startup_failure') {
    return { running: false, startupFailure: { diagnostic: forced.diagnostic, fp: workflowFailureFp(forced.outcome, forced.failure.workflow, forced.failure.id) } };
  }
  return { running: decidingPending || runs.active || discovering };
}

/** Workflow runs for the `merge_blocked` rule, or undefined when the forge has none or the read fails. */
async function readRunsForBlocker(input: { identity: CiPrIdentity; port: PrWaitPort; signal: AbortSignal }): Promise<ForgeWorkflowRuns | undefined> {
  if (!input.port.workflowRuns) return undefined;
  try {
    return await input.port.workflowRuns(input.identity, input.signal);
  } catch (error) {
    if (input.signal.aborted) throw error;
    return undefined;
  }
}

async function evaluateScopedChecks(
  input: {
    identity: CiPrIdentity; checksMode: 'required' | 'all'; wakeOn: readonly PrWatchTrigger[]; inMergeQueue: boolean;
    cursor: PrWatchCursor | undefined; port: PrWaitPort; queued: QueuedCheckClock; required: RequiredChecks;
    discoveryDeadlineMs: number; nowMs: number; signal: AbortSignal;
  },
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  summary: PrWatchChecksSummary,
  narrowed: boolean,
): Promise<ChecksEval> {
  const { identity, checksMode, wakeOn, inMergeQueue, cursor, port, queued, required, discoveryDeadlineMs, nowMs, signal } = input;
  const flags = buildCheckFlags(wakeOn, inMergeQueue, cursor, identity.headSha, required.knownNames());
  const hasPending = scoped.some(c => c.bucket === 'pending');
  const hasUnfinished = hasPending || required.holds();
  const stuckFired = evaluateStuckCheck(queued, flags);
  if (stuckFired) return { rows, summary, pending: false, fired: stuckFired, ...computePendingClears(checksMode, scoped, queued, flags) };
  const earlyFired = evaluateFailOrCancel(checksMode, scoped, flags, hasUnfinished);
  if (earlyFired) {
    return {
      rows, summary, pending: false, fired: earlyFired,
      ...(hasUnfinished ? computePendingClears(checksMode, scoped, queued, flags) : computeSettledClears(checksMode, scoped, flags)),
    };
  }
  if (hasPending) return evaluatePendingStartupFailure(identity, checksMode, port, rows, scoped, summary, queued, flags, signal);

  const runsStep = await evaluateWorkflowRunsStep(identity, checksMode, port, rows, scoped, summary, narrowed, required, queued, flags, signal);
  if (runsStep.eval) return runsStep.eval;
  const settled = evaluateSettledRows(checksMode, rows, scoped, required, discoveryDeadlineMs, nowMs, flags);
  return { rows, summary, ...settled, ...(runsStep.clearWorkflowFailure ? { clearWorkflowFailure: true } : {}) };
}

import type {
  CiPrIdentity,
  CiWaitResult,
  PrWatchChecksSummary,
  PrWatchCursor,
  PrWatchTrigger,
} from '@open-mercato/cezar-contract';
import type { ForgeCheck } from '../core/forge-pr-wait.ts';
import type { PrWaitPort } from './pr-wait-port.ts';
import type { CiProgressRegistry } from './progress.ts';
import type { QueuedCheckClock } from './queued-checks.ts';
import type { RequiredChecks } from './required-checks.ts';
import { failedChecksFingerprint, summarizeChecks } from './standing-triggers.ts';
import {
  decidingChecks as deciding,
  settledChecksOutcome as settledOutcome,
  workflowRunsOutcome as runsFailure,
} from './watch-helpers.ts';

/** Per-tick check evaluation for Standing PR Watch (`checks_settled` / `check_failed`). */

export interface FiredCheck {
  trigger: 'check_failed' | 'checks_settled';
  outcome: CiWaitResult['outcome'];
  diagnostic?: string;
  failedFp?: string;
  settledOutcome?: string;
}

export interface ChecksEval {
  rows: ForgeCheck[];
  summary: PrWatchChecksSummary;
  pending: boolean;
  fired?: FiredCheck;
  clearSettled?: boolean;
  clearFailed?: boolean;
}

interface CheckFlags {
  wantsFailed: boolean;
  wantsSettled: boolean;
  alreadySettled: boolean;
  prevSettledOutcome?: string | undefined;
  prevFailedFp?: string | undefined;
}

function checkAttemptKey(check: ForgeCheck): string {
  const attempt = check.link || check.startedAt ? `${check.link}\0${check.startedAt ?? ''}` : check.state;
  return `${check.name}\0${check.bucket}\0${attempt}`;
}

function pickFailureTrigger(
  outcome: CiWaitResult['outcome'],
  fp: string,
  diagnostic: string | undefined,
  flags: CheckFlags,
  hasPending = false,
): FiredCheck | undefined {
  if (flags.wantsFailed && fp !== flags.prevFailedFp) {
    // Record `settledOutcome` only when all checks finished so `checks_settled` does not double-wake on the next poll.
    return {
      trigger: 'check_failed',
      outcome,
      ...(diagnostic ? { diagnostic } : {}),
      failedFp: fp,
      ...(hasPending ? {} : { settledOutcome: outcome }),
    };
  }
  if (!hasPending && flags.wantsSettled && !flags.alreadySettled) {
    return { trigger: 'checks_settled', outcome, ...(diagnostic ? { diagnostic } : {}), settledOutcome: outcome };
  }
  return undefined;
}

function evaluateEarlyFailures(
  checksMode: 'required' | 'all',
  scoped: ForgeCheck[],
  queued: QueuedCheckClock,
  flags: CheckFlags,
  hasPending: boolean,
): { handled: boolean; pending?: boolean; fired?: FiredCheck } {
  const stuckDiag = queued.diagnostic();
  if (stuckDiag && (flags.wantsFailed || flags.wantsSettled)) {
    const fp = failedChecksFingerprint(['stuck', ...scoped.filter(c => c.bucket === 'pending').map(checkAttemptKey)]);
    const fired = pickFailureTrigger('stuck', fp, stuckDiag, flags, false);
    return { handled: true, ...(fired ? { fired } : {}) };
  }
  if (!flags.wantsFailed) return { handled: false };
  const failPool = checksMode === 'all' ? scoped : deciding(scoped);
  const failedRows = failPool.filter(c => c.bucket === 'fail');
  if (failedRows.length > 0) {
    const fp = failedChecksFingerprint(failedRows.map(checkAttemptKey));
    if (fp !== flags.prevFailedFp) {
      const fired = pickFailureTrigger('failed', fp, undefined, flags, hasPending);
      return { handled: true, ...(fired ? { fired } : {}) };
    }
    return hasPending ? { handled: true, pending: true } : { handled: false };
  }
  const cancelledRows = deciding(scoped).filter(c => c.bucket === 'cancel');
  if (cancelledRows.length > 0) {
    const fp = failedChecksFingerprint(cancelledRows.map(checkAttemptKey));
    if (fp !== flags.prevFailedFp) {
      const fired = pickFailureTrigger('cancelled', fp, undefined, flags, hasPending);
      return { handled: true, ...(fired ? { fired } : {}) };
    }
    return hasPending ? { handled: true, pending: true } : { handled: false };
  }
  return { handled: false };
}

function hasCheckStateToClear(flags: CheckFlags): boolean {
  return flags.alreadySettled || flags.prevFailedFp !== undefined;
}

function settledFailureTrigger(outcome: CiWaitResult['outcome'], scoped: ForgeCheck[], flags: CheckFlags): FiredCheck | undefined {
  if (!flags.wantsFailed || (outcome !== 'failed' && outcome !== 'cancelled')) return undefined;
  const bucket = outcome === 'failed' ? 'fail' : 'cancel';
  const pool = outcome === 'cancelled' ? deciding(scoped) : scoped;
  const fp = failedChecksFingerprint(pool.filter(c => c.bucket === bucket).map(checkAttemptKey));
  return fp !== flags.prevFailedFp ? { trigger: 'check_failed', outcome, failedFp: fp, settledOutcome: outcome } : undefined;
}

function evaluateSettledRows(
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  required: RequiredChecks,
  discoveryDeadlineMs: number,
  nowMs: number,
  flags: CheckFlags,
): { pending: boolean; fired?: FiredCheck; clearSettled?: boolean; clearFailed?: boolean } {
  if (!rows.length) {
    if (required.holds() || nowMs < discoveryDeadlineMs) return { pending: true };
    return flags.wantsSettled && !flags.alreadySettled
      ? { pending: false, fired: { trigger: 'checks_settled', outcome: 'no_checks', settledOutcome: 'no_checks' } }
      : { pending: false };
  }
  const outcome = settledOutcome(scoped);
  const green = outcome === 'passed' || outcome === 'skipped';
  if (required.holds() && green) return { pending: true, ...(hasCheckStateToClear(flags) ? { clearSettled: true } : {}) };
  const failed = settledFailureTrigger(outcome, scoped, flags);
  if (failed) return { pending: false, fired: failed };
  if (flags.wantsSettled && (!flags.alreadySettled || (green && flags.prevSettledOutcome !== outcome))) {
    return { pending: false, fired: { trigger: 'checks_settled', outcome, settledOutcome: outcome } };
  }
  return { pending: false, ...(green && flags.prevFailedFp !== undefined ? { clearFailed: true } : {}) };
}

function buildCheckFlags(wakeOn: readonly PrWatchTrigger[], inMergeQueue: boolean, cursor: PrWatchCursor | undefined, headSha: string): CheckFlags {
  const sameHead = cursor?.checksHeadSha === headSha;
  return {
    wantsFailed: wakeOn.includes('check_failed') && !inMergeQueue,
    wantsSettled: wakeOn.includes('checks_settled'),
    alreadySettled: sameHead && cursor.checksSettledOutcome !== undefined,
    prevSettledOutcome: sameHead ? cursor.checksSettledOutcome : undefined,
    prevFailedFp: sameHead ? cursor.failedChecksFingerprint : undefined,
  };
}

async function evaluateWorkflowRunsStep(
  identity: CiPrIdentity,
  port: PrWaitPort,
  rows: ForgeCheck[],
  summary: PrWatchChecksSummary,
  narrowed: boolean,
  flags: CheckFlags,
  signal: AbortSignal,
): Promise<ChecksEval | undefined> {
  const runs = port.workflowRuns ? await port.workflowRuns(identity, signal) : { active: false, failures: [] };
  signal.throwIfAborted();
  const clearCheckState = flags.alreadySettled || flags.prevFailedFp !== undefined;
  if (runs.active && !narrowed) return { rows, summary, pending: true, ...(clearCheckState ? { clearSettled: true } : {}) };
  const forced = runsFailure(runs);
  if (!forced) return undefined;
  const applies = forced.outcome === 'startup_failure' || (rows.length > 0 && !narrowed);
  if (!applies) return undefined;
  const fp = failedChecksFingerprint([`${forced.outcome}:${forced.failure.workflow}:${forced.failure.id}`]);
  const fired = pickFailureTrigger(forced.outcome, fp, forced.diagnostic, flags);
  return { rows, summary, pending: false, ...(fired ? { fired } : {}) };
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
  const readRequired = port.requiredContexts ? (read: AbortSignal) => port.requiredContexts!(identity, read) : async () => [];
  await required.observe(rows, readRequired, signal);
  signal.throwIfAborted();
  progress.publish(waitId, [...rows, ...required.pendingRows()]);

  const summary = summarizeChecks(rows);
  const narrowed = checksMode === 'required' && (required.missing.length > 0 || rows.some(c => c.required));
  const scoped = narrowed ? rows.filter(c => c.required) : rows;
  queued.observe(scoped);

  const flags = buildCheckFlags(wakeOn, inMergeQueue, cursor, identity.headSha);
  const hasPending = scoped.some(c => c.bucket === 'pending');
  const early = evaluateEarlyFailures(checksMode, scoped, queued, flags, hasPending);
  if (early.handled) return { rows, summary, pending: early.pending ?? false, ...(early.fired ? { fired: early.fired } : {}) };
  if (hasPending) {
    return { rows, summary, pending: true, ...(hasCheckStateToClear(flags) ? { clearSettled: true } : {}) };
  }

  const runsEval = await evaluateWorkflowRunsStep(identity, port, rows, summary, narrowed, flags, signal);
  if (runsEval) return runsEval;
  const settled = evaluateSettledRows(rows, scoped, required, discoveryDeadlineMs, nowMs, flags);
  return {
    rows, summary, pending: settled.pending,
    ...(settled.fired ? { fired: settled.fired } : {}),
    ...(settled.clearSettled ? { clearSettled: true } : {}),
    ...(settled.clearFailed ? { clearFailed: true } : {}),
  };
}

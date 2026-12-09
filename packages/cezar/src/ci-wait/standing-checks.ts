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
  cancelledFp?: string;
  stuckFp?: string;
  workflowFailureFp?: string;
  settledOutcome?: string;
}

export interface CheckClears {
  clearSettled?: boolean;
  clearFailed?: boolean;
  clearCancelled?: boolean;
  clearStuck?: boolean;
  clearWorkflowFailure?: boolean;
}

export interface ChecksEval extends CheckClears {
  rows: ForgeCheck[];
  summary: PrWatchChecksSummary;
  pending: boolean;
  fired?: FiredCheck;
}

interface CheckFlags {
  wantsFailed: boolean;
  wantsSettled: boolean;
  alreadySettled: boolean;
  prevSettledOutcome?: string | undefined;
  prevFailedFp?: string | undefined;
  prevCancelledFp?: string | undefined;
  prevStuckFp?: string | undefined;
  prevWorkflowFailureFp?: string | undefined;
}

function checkAttemptKey(check: ForgeCheck): string {
  const attempt = check.link || check.startedAt ? `${check.link}\0${check.startedAt ?? ''}` : check.state;
  return `${check.name}\0${check.bucket}\0${attempt}`;
}

function evaluateStuckCheck(queued: QueuedCheckClock, flags: CheckFlags): FiredCheck | undefined {
  const stuckDiag = queued.diagnostic();
  if (!stuckDiag || (!flags.wantsFailed && !flags.wantsSettled)) return undefined;
  const stuckFp = failedChecksFingerprint(['stuck', ...queued.stuckKeys()]);
  if (stuckFp === flags.prevStuckFp) return undefined;
  if (flags.wantsFailed) {
    return { trigger: 'check_failed', outcome: 'stuck', diagnostic: stuckDiag, stuckFp, settledOutcome: 'stuck' };
  }
  if (flags.wantsSettled) {
    return { trigger: 'checks_settled', outcome: 'stuck', diagnostic: stuckDiag, stuckFp, settledOutcome: 'stuck' };
  }
  return undefined;
}

function evaluateFailOrCancel(
  checksMode: 'required' | 'all',
  scoped: ForgeCheck[],
  flags: CheckFlags,
  hasPending: boolean,
): FiredCheck | undefined {
  if (!flags.wantsFailed) return undefined;
  const settled = hasPending ? undefined : settledOutcome(scoped);
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  const cancelRows = deciding(scoped).filter(c => c.bucket === 'cancel');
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

function computePendingClears(checksMode: 'required' | 'all', scoped: ForgeCheck[], flags: CheckFlags): CheckClears {
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  const cancelRows = deciding(scoped).filter(c => c.bucket === 'cancel');
  const hasQueued = scoped.some(c => c.bucket === 'pending' && c.state === 'QUEUED');
  const keepStuck = flags.prevStuckFp !== undefined && hasQueued;
  const keepSettledStuck = flags.prevSettledOutcome === 'stuck' && keepStuck;
  return {
    ...(flags.alreadySettled && !keepSettledStuck ? { clearSettled: true } : {}),
    ...(failRows.length === 0 && flags.prevFailedFp !== undefined ? { clearFailed: true } : {}),
    ...(cancelRows.length === 0 && flags.prevCancelledFp !== undefined ? { clearCancelled: true } : {}),
    ...(flags.prevStuckFp !== undefined && !hasQueued ? { clearStuck: true } : {}),
  };
}

function computeSettledClears(checksMode: 'required' | 'all', scoped: ForgeCheck[], flags: CheckFlags): CheckClears {
  const failRows = (checksMode === 'all' ? scoped : deciding(scoped)).filter(c => c.bucket === 'fail');
  const cancelRows = deciding(scoped).filter(c => c.bucket === 'cancel');
  return {
    ...(failRows.length === 0 && flags.prevFailedFp !== undefined ? { clearFailed: true } : {}),
    ...(cancelRows.length === 0 && flags.prevCancelledFp !== undefined ? { clearCancelled: true } : {}),
    ...(flags.prevStuckFp !== undefined ? { clearStuck: true } : {}),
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
  const outcome = settledOutcome(scoped);
  const green = outcome === 'passed' || outcome === 'skipped';
  if (required.holds() && green) {
    return {
      pending: true,
      ...(flags.alreadySettled ? { clearSettled: true } : {}),
      ...computeSettledClears(checksMode, scoped, flags),
    };
  }
  if (flags.wantsSettled && (!flags.alreadySettled || flags.prevSettledOutcome !== outcome)) {
    return { pending: false, fired: { trigger: 'checks_settled', outcome, settledOutcome: outcome }, ...computeSettledClears(checksMode, scoped, flags) };
  }
  return { pending: false, ...computeSettledClears(checksMode, scoped, flags) };
}

function buildCheckFlags(wakeOn: readonly PrWatchTrigger[], inMergeQueue: boolean, cursor: PrWatchCursor | undefined, headSha: string): CheckFlags {
  const sameHead = cursor?.checksHeadSha === headSha;
  return {
    wantsFailed: wakeOn.includes('check_failed') && !inMergeQueue,
    wantsSettled: wakeOn.includes('checks_settled'),
    alreadySettled: sameHead && cursor.checksSettledOutcome !== undefined,
    prevSettledOutcome: sameHead ? cursor.checksSettledOutcome : undefined,
    prevFailedFp: sameHead ? cursor.failedChecksFingerprint : undefined,
    prevCancelledFp: sameHead ? cursor.cancelledChecksFingerprint : undefined,
    prevStuckFp: sameHead ? cursor.stuckChecksFingerprint : undefined,
    prevWorkflowFailureFp: sameHead ? cursor.workflowFailureFingerprint : undefined,
  };
}

async function evaluateWorkflowRunsStep(
  identity: CiPrIdentity,
  checksMode: 'required' | 'all',
  port: PrWaitPort,
  rows: ForgeCheck[],
  scoped: ForgeCheck[],
  summary: PrWatchChecksSummary,
  narrowed: boolean,
  flags: CheckFlags,
  signal: AbortSignal,
): Promise<{ eval?: ChecksEval; clearWorkflowFailure?: boolean }> {
  const runs = port.workflowRuns ? await port.workflowRuns(identity, signal) : { active: false, failures: [] };
  signal.throwIfAborted();
  const forced = runsFailure(runs);
  if (runs.active && !narrowed) {
    return {
      eval: {
        rows, summary, pending: true,
        ...computePendingClears(checksMode, scoped, flags),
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
  const fp = failedChecksFingerprint([`${forced.outcome}:${forced.failure.workflow}:${forced.failure.id}`]);
  const fired: FiredCheck | undefined = flags.wantsFailed && fp !== flags.prevWorkflowFailureFp
    ? { trigger: 'check_failed', outcome: forced.outcome, diagnostic: forced.diagnostic, workflowFailureFp: fp, settledOutcome: forced.outcome }
    : (flags.wantsSettled && (!flags.alreadySettled || flags.prevSettledOutcome !== forced.outcome)
        ? { trigger: 'checks_settled', outcome: forced.outcome, diagnostic: forced.diagnostic, workflowFailureFp: fp, settledOutcome: forced.outcome }
        : undefined);
  return { eval: { rows, summary, pending: false, ...(fired ? { fired } : {}), ...computeSettledClears(checksMode, scoped, flags) } };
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
  const stuckFired = evaluateStuckCheck(queued, flags);
  if (stuckFired) return { rows, summary, pending: false, fired: stuckFired, ...computePendingClears(checksMode, scoped, flags) };
  const earlyFired = evaluateFailOrCancel(checksMode, scoped, flags, hasPending);
  if (earlyFired) {
    return {
      rows, summary, pending: false, fired: earlyFired,
      ...(hasPending ? computePendingClears(checksMode, scoped, flags) : computeSettledClears(checksMode, scoped, flags)),
    };
  }
  if (hasPending) return { rows, summary, pending: true, ...computePendingClears(checksMode, scoped, flags) };

  const runsStep = await evaluateWorkflowRunsStep(identity, checksMode, port, rows, scoped, summary, narrowed, flags, signal);
  if (runsStep.eval) return runsStep.eval;
  const settled = evaluateSettledRows(checksMode, rows, scoped, required, discoveryDeadlineMs, nowMs, flags);
  return { rows, summary, ...settled, ...(runsStep.clearWorkflowFailure ? { clearWorkflowFailure: true } : {}) };
}

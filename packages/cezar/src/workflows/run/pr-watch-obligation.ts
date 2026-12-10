import type { PrWatchTrigger } from '@open-mercato/cezar-contract/ci-wait';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import { doneErrorMessage } from '../../ci-wait/errors.ts';
import type { CompletionObligationDefinition } from '../../core/completion-obligation-registry.ts';
import { parsePullRequestUrl, pullRequestKey } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';
import { isPrWait } from '../../runs/wait-helpers.ts';

/**
 * Standing PR Watch Pending Finish helpers and core `pr_watch_active` completion obligation
 * (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §6, hearsay-tools/squawk#5190).
 *
 * 100% synchronous — never makes a network call.
 */

/** Canonical PR key (`owner/repo#N` on github.com, `host/owner/repo#N` elsewhere) for a PR wait. */
export function prKeyOfWait(wait: Pick<PrWaitEntry, 'prUrl' | 'repository' | 'prNumber'>): string {
  const parsed = parsePullRequestUrl(wait.prUrl);
  if (parsed) return pullRequestKey(parsed);
  return `${wait.repository.toLowerCase()}#${wait.prNumber}`;
}

/** True when a standing PR watch has observed an OPEN PR with merge already in flight
 *  (in the merge queue or with GitHub auto-merge enabled). False before the first poll
 *  (`lastObservationSummary` absent) so `squawk_done` refuses until merge-in-flight is observed. */
export function isStandingWatchMergeInFlight(wait: Pick<PrWaitEntry, 'watchId' | 'lastObservationSummary'>): boolean {
  if (!wait.watchId) return false;
  const summary = wait.lastObservationSummary;
  return Boolean(summary && summary.state === 'OPEN' && (summary.isInMergeQueue || summary.autoMergeEnabled));
}

function unmergedOpenStandingWatches(run: Pick<RunRecord, 'waits'>): PrWaitEntry[] {
  return (run.waits ?? []).filter(
    (wait): wait is PrWaitEntry =>
      wait.phase === 'open'
      && isPrWait(wait)
      && wait.watchId !== undefined
      && wait.lastObservationSummary?.state !== 'MERGED',
  );
}

/** Triggers required while parked in Pending Finish so eviction, check failure, feedback,
 *  conflict, or head/base changes always clear Pending Finish and wake the agent. */
export const PENDING_FINISH_REQUIRED_TRIGGERS: readonly PrWatchTrigger[] = [
  'merge_blocked',
  'check_failed',
  'feedback',
  'conflict',
  'head_changed',
];

/** Return an upgraded `wakeOn` list containing every supported trigger required during Pending Finish
 *  while stripping `checks_settled` whenever supported failure triggers exist (so passing checks
 *  while auto-merge is armed never clear Pending Finish or wake an extra agent turn), or `undefined`
 *  when `wakeOn` is already identical. */
export function upgradedPendingFinishWakeOn(
  wakeOn: readonly PrWatchTrigger[] | undefined,
  requiredTriggers: readonly PrWatchTrigger[] = PENDING_FINISH_REQUIRED_TRIGGERS,
): PrWatchTrigger[] | undefined {
  const existing = wakeOn ?? [];
  const base = requiredTriggers.length > 0
    ? existing.filter((trigger) => trigger !== 'checks_settled')
    : [...existing];
  const next = [...base, ...requiredTriggers.filter((trigger) => !base.includes(trigger))];
  if (next.length === existing.length && next.every((trigger, i) => trigger === existing[i])) return undefined;
  return next;
}

/** Returns the single open standing PR watch eligible for Pending Finish on merge, or undefined. */
export function findMergeInFlightStandingWatch(run: Pick<RunRecord, 'waits'>): PrWaitEntry | undefined {
  const unmerged = unmergedOpenStandingWatches(run);
  if (unmerged.length !== 1) return undefined;
  const watch = unmerged[0]!;
  return isStandingWatchMergeInFlight(watch) ? watch : undefined;
}

/** Core synchronous completion obligation refusing `squawk_done` (`pr_watch_active`) while an open
 *  standing PR watch has no observed merge in flight (including before its first poll) or while
 *  multiple unmerged standing PR watches remain open. Bypassed on human Finish (`bypassOnHumanFinish: true`)
 *  and skipped on non-final workflow steps (`stepScoped: true`). */
export const prWatchActiveCompletionObligation: CompletionObligationDefinition = {
  id: 'core:pr-watch-active',
  bypassOnHumanFinish: true,
  requiresSessionCredential: false,
  evaluate({ run, stepScoped }) {
    if (stepScoped) return undefined;
    const unmerged = unmergedOpenStandingWatches(run);
    if (unmerged.length === 0) return undefined;
    if (unmerged.length === 1 && isStandingWatchMergeInFlight(unmerged[0]!)) return undefined;
    return {
      code: 'pr_watch_active',
      message: doneErrorMessage('pr_watch_active'),
    };
  },
};

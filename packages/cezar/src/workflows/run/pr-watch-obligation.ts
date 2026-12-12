import { prLifecycle } from './wait-kind-registry.ts';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import { parsePullRequestUrl, pullRequestKey } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';

/**
 * Standing PR Watch Pending Finish helpers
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

export function findMergeInFlightStandingWatch(run: Pick<RunRecord, 'waits'>): PrWaitEntry | undefined {
  return prLifecycle()?.mergeInFlight(run);
}

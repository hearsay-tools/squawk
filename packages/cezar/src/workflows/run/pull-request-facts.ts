import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import { REPORT_FACT_UNKNOWN as UNKNOWN, type TaskReportFingerprint } from '@open-mercato/cezar-contract/task-report';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import type { ForgeProjectClient, ForgeRemote } from '../../core/forge-registry.ts';
import { parsePullRequestUrl, sameRepository } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';
import { isPrWait } from '../../runs/wait-helpers.ts';

/** What Squawk knows of a task's pull requests without asking the forge. */
export type PullRequestFact = TaskReportFingerprint['pullRequests'][number];
export type PullRequestState = Exclude<PullRequestFact['state'], typeof UNKNOWN>;
/** One source's view of a pull request. `at` is absent when the source keeps no time. */
export interface PullRequestObservation { at?: number; headSha?: string; state?: PullRequestState }
type Identity = NonNullable<ReturnType<typeof parsePullRequestUrl>>;
/** The states a forge cache holds for pull requests of `repository`, by number: none when the project now has another
 *  repository. It starts no request to the forge. */
export type HeldPullRequestReader = (repository: ForgeRemote, numbers: readonly number[]) => Promise<Map<number, PullRequestObservation[]>>;
type HeldClient = Pick<ForgeProjectClient, 'cachedRefStatuses' | 'cachedPullRequestReads'>;

const OBSERVED_STATES = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const;

/** Which pull request an entry names. A number alone names one of the project's repository, so it
 *  names none while `project` is unknown. */
export function pullRequestIdentity(entry: Pick<RunPullRequest, 'number' | 'url'>, project: ForgeRemote | undefined): Identity | undefined {
  if (entry.url !== undefined) return parsePullRequestUrl(entry.url);
  return project && { ...project, number: entry.number };
}

export function isProjectPullRequest(entry: RunPullRequest, project: ForgeRemote): boolean {
  const identity = pullRequestIdentity(entry, project);
  return identity !== undefined && sameRepository(identity, { ...project, number: entry.number });
}

/** Registration read the head, a standing watch keeps its last summary, and a result names the head
 *  it settled on. Of the results only a merge and a close say the state; an error and a deadline
 *  repeat the registered head. The head of a `callerHead` wait counts once checks were read for it:
 *  until then GitHub may never have shown it. A merge wait ends on a read of the pull request and names
 *  another head it saw, so its merge or close also shows the head; a standing watch does not name one. */
function observationsOf(wait: PrWaitEntry): PullRequestObservation[] {
  const { lastObservationSummary: summary, result } = wait;
  const settled = result && !['error', 'deadline'].includes(result.outcome) ? result : undefined;
  const shown = wait.until === 'merge' && wait.watchId === undefined && (settled?.outcome === 'merged' || settled?.outcome === 'closed');
  const head = (headSha: string, checked: boolean) => !wait.callerHead || checked || headSha !== wait.headSha ? { headSha } : {};
  return [
    { at: Date.parse(wait.registeredAt), ...head(wait.headSha, false) },
    ...(summary ? [{ at: Date.parse(summary.observedAt), ...head(summary.headSha, summary.checks !== undefined), state: OBSERVED_STATES[summary.state] }] : []),
    ...(settled ? [{
      at: Date.parse(settled.observedAt), ...head(settled.observedHeadSha ?? settled.headSha, shown || settled.totalChecks > 0),
      ...(settled.outcome === 'merged' || settled.outcome === 'closed' ? { state: settled.outcome } : {}),
    }] : []),
  ];
}

/** The run's own PR waits on `entry`. */
export function pullRequestWaits(run: RunRecord, entry: RunPullRequest, project: ForgeRemote | undefined): PrWaitEntry[] {
  const own = pullRequestIdentity(entry, project);
  if (!own) return [];
  return [...run.waits ?? [], ...run.lastWaits ?? []].filter(isPrWait).filter(wait => {
    const identity = parsePullRequestUrl(wait.prUrl);
    return identity !== undefined && wait.prNumber === entry.number && sameRepository(own, identity);
  });
}

export function waitObservations(waits: readonly PrWaitEntry[]): PullRequestObservation[] {
  return waits.flatMap(observationsOf);
}

/** The states `client` already holds for each of `numbers`, which are the project's own. */
export function heldObservations(client: HeldClient, numbers: readonly number[]): Map<number, PullRequestObservation[]> {
  const prs = client.cachedRefStatuses?.(numbers).prs ?? {};
  const reads = client.cachedPullRequestReads?.(numbers) ?? {};
  return new Map(numbers.map(number => {
    const status = prs[number];
    const { statusAt: at, merge } = reads[number] ?? {};
    return [number, [
      ...(status === undefined ? [] : [{ ...(at === undefined ? {} : { at }), state: status === 'merged' || status === 'closed' ? status : 'open' } as const]),
      ...(merge ? [merge] : []),
    ]];
  }));
}

/** The newest state. A merge is final. A state without a time cannot be ordered, so a close it says
 *  or is set against stands. */
function newestState(seen: readonly PullRequestObservation[]): PullRequestState | undefined {
  const stated = seen.filter(one => one.state !== undefined);
  if (stated.some(one => one.state === 'merged')) return 'merged';
  const dated = stated.filter(one => one.at !== undefined).sort((a, b) => b.at! - a.at!);
  const candidates = [...dated.slice(0, 1), ...stated.filter(one => one.at === undefined)];
  return candidates.some(one => one.state === 'closed') ? 'closed' : candidates[0]?.state;
}

export function pullRequestFact(entry: RunPullRequest, seen: readonly PullRequestObservation[]): PullRequestFact {
  const heads = seen.filter(one => one.headSha !== undefined).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return {
    number: entry.number, ...(entry.url === undefined ? {} : { url: entry.url }),
    headSha: heads[0]?.headSha ?? UNKNOWN, state: newestState(seen) ?? UNKNOWN,
  };
}

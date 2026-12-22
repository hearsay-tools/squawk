import type { GithubPrMergeState } from '@open-mercato/cezar-contract/github';
import type { PrWatchSummary } from '@open-mercato/cezar-contract/ci-wait';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import type { ForgeProjectClient, ForgeRemote } from '../../core/forge-registry.ts';
import { parsePullRequestUrl } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';
import {
  heldObservations, isProjectPullRequest, pullRequestFact, pullRequestWaits, waitObservations, type PullRequestFact, type PullRequestObservation,
} from './pull-request-facts.ts';
import { readFact } from './task-facts.ts';

/** A part no source could give is absent. */
export interface BriefPullRequest {
  number: number;
  url?: string;
  state: PullRequestFact['state'];
  draft?: boolean;
  checks?: string;
  reviews?: string;
  merge?: string;
  threads?: string;
}
export interface BriefPullRequests {
  /** Newest first. */
  shown: BriefPullRequest[];
  more: number;
  /** Everything seen of each of the run's `pullRequests`, for the comparison with the report. `answered`: the forge answered this read. */
  seen: Array<{ entry: RunPullRequest; seen: PullRequestObservation[]; answered: boolean }>;
  /** The project's repository, when it is known: an entry without a URL names a pull request there. */
  repository?: ForgeRemote;
}
type ProjectForge = { remote: ForgeRemote; client: ForgeProjectClient };
type Details = Pick<BriefPullRequest, 'draft' | 'checks' | 'reviews' | 'merge' | 'threads'>;
interface DetailSource { at: number; headSha: string; details: Details }

const REVIEWS = {
  approved: 'approved', 'changes-requested': 'changes requested', 'review-required': 'review required', 'not-required': 'no review required',
  APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'review required', NONE: 'no review decision',
} as const;
const NAMED_CHECKS = 5;

function counts(entries: ReadonlyArray<readonly [number, string]>): string {
  return entries.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`).join(', ') || 'none';
}

function checksOf(checks: GithubPrMergeState['checks']): string {
  const failing = checks.filter(check => check.state === 'failing').map(check => check.name);
  const names = failing.slice(0, NAMED_CHECKS).join(', ') + (failing.length > NAMED_CHECKS ? `, +${failing.length - NAMED_CHECKS} more` : '');
  const count = (state: GithubPrMergeState['checks'][number]['state']) => checks.filter(check => check.state === state).length;
  return counts([[count('passing'), 'passed'], [failing.length, `failing (${names})`], [count('pending'), 'pending'], [count('unknown'), 'unknown']]);
}

function mergeStateDetails(state: GithubPrMergeState): Details {
  const flags = [state.isInMergeQueue ? 'in the merge queue' : '', state.autoMergeEnabled ? 'auto-merge on' : ''];
  return {
    draft: state.isDraft,
    checks: checksOf(state.checks),
    ...(state.reviewDecision === 'unknown' ? {} : { reviews: REVIEWS[state.reviewDecision] }),
    ...(state.eligibility === 'unknown' ? {} : { merge: [state.eligibility, ...state.blockers.map(blocker => blocker.message), ...flags].filter(Boolean).join('; ') }),
    ...(state.blockers.some(blocker => blocker.code === 'review-threads') ? { threads: 'unresolved threads block the merge' } : {}),
  };
}

function summaryDetails(summary: PrWatchSummary): Details {
  const { checks } = summary;
  const merge = [
    summary.mergeable === undefined || summary.mergeable === 'UNKNOWN' ? '' : summary.mergeable.toLowerCase(),
    summary.mergeStateStatus && summary.mergeStateStatus !== 'UNKNOWN' ? summary.mergeStateStatus.toLowerCase() : '',
    summary.isInMergeQueue ? 'in the merge queue' : '', summary.autoMergeEnabled ? 'auto-merge on' : '',
  ].filter(Boolean).join('; ');
  return {
    draft: summary.isDraft,
    ...(checks ? { checks: counts([
      [checks.passed, 'passed'], [checks.failed, 'failing'], [checks.pending, 'pending'], [checks.skipped, 'skipped'], [checks.cancelled, 'cancelled'],
    ]) } : {}),
    reviews: REVIEWS[summary.reviewDecision],
    ...(merge ? { merge } : {}),
    threads: `${summary.unresolvedThreads} unresolved (seen ${summary.observedAt})`,
  };
}

/** Each part from the newest source that has it. Checks belong to one head, so only a source of `head` gives them. */
function mergeDetails(sources: readonly DetailSource[], head: string): Details {
  const oldestFirst = [...sources].sort((a, b) => a.at - b.at);
  return Object.assign({}, ...oldestFirst.map(({ headSha, details: { checks, ...rest } }) =>
    ({ ...rest, ...(checks !== undefined && headSha === head ? { checks } : {}) })));
}

/** The merge state, with the time the client read it: a cache can answer with an old one. */
async function readMergeState(client: ForgeProjectClient, number: number, ms: number) {
  const heldAt = client.cachedPullRequestReads?.([number])[number]?.merge?.at;
  const answer = await readFact(async () => client.prMergeState?.(number), ms);
  return answer?.available ? { at: heldAt ?? Date.now(), state: answer.mergeState } : undefined;
}

function listedPullRequests(run: RunRecord): RunPullRequest[] {
  if (run.pullRequests) return run.pullRequests;
  const number = run.pullRequestUrl === undefined ? undefined : parsePullRequestUrl(run.pullRequestUrl)?.number;
  return number === undefined ? [] : [{ number, url: run.pullRequestUrl!, source: 'created' }];
}

export async function readBriefPullRequests(
  run: RunRecord, resolveForge: () => Promise<ProjectForge | null>, limits: { shown: number; ms: number },
): Promise<BriefPullRequests> {
  const entries = listedPullRequests(run);
  if (!entries.length) return { shown: [], more: 0, seen: [] };
  const project = await readFact(resolveForge, limits.ms) ?? undefined;
  const isOwn = (entry: RunPullRequest) => project !== undefined && isProjectPullRequest(entry, project.remote);
  const held = project && await readFact(async () => heldObservations(project.client, entries.filter(isOwn).map(entry => entry.number)), limits.ms);

  const read = async (entry: RunPullRequest, detailed: boolean) => {
    const waits = pullRequestWaits(run, entry, project?.remote);
    const cached = isOwn(entry) ? held?.get(entry.number) ?? [] : [];
    const live = detailed && project && isOwn(entry) ? await readMergeState(project.client, entry.number, limits.ms) : undefined;
    const seen: PullRequestObservation[] = [
      ...waitObservations(waits), ...cached,
      ...(live ? [{ at: live.at, headSha: live.state.headSha, state: live.state.state }] : []),
    ];
    const fact = pullRequestFact(entry, seen);
    const sources: DetailSource[] = [
      ...waits.flatMap(({ lastObservationSummary: summary }) => summary
        ? [{ at: Date.parse(summary.observedAt), headSha: summary.headSha, details: summaryDetails(summary) }] : []),
      ...(live ? [{ at: live.at, headSha: live.state.headSha, details: mergeStateDetails(live.state) }] : []),
    ];
    const brief: BriefPullRequest = {
      number: entry.number, ...(entry.url === undefined ? {} : { url: entry.url }), state: fact.state, ...mergeDetails(sources, fact.headSha),
    };
    return { entry, seen, answered: live !== undefined, brief };
  };
  const firstShown = Math.max(0, entries.length - limits.shown);
  const all = await Promise.all(entries.map((entry, index) => read(entry, index >= firstShown)));
  return {
    shown: all.slice(firstShown).reverse().map(one => one.brief), more: firstShown,
    seen: run.pullRequests ? all.map(({ entry, seen, answered }) => ({ entry, seen, answered })) : [],
    ...(project ? { repository: project.remote } : {}),
  };
}

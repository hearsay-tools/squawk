import type {
  ForgeProjectClient,
  ForgeProjectClientOptional,
  ForgeRemote,
  ForgeWebRefKind,
} from '@hearsay-tools/squawk/plugin';
import { githubBranchForge } from './github-branch-forge.ts';
import { githubCacheContextKey, readLocalGitRemote } from './github-cache-context.ts';
import { fetchGithubChecks } from './github-checks.ts';
import { fetchGithubCommentCounts, fetchGithubComments, fetchGithubItem, forgetGithubItem } from './github-comments.ts';
import { createGithubPullRequest } from './github-create-pr.ts';
import { fetchGithub, searchGithubItems, viewGithubItem } from './github-list.ts';
import {
  enablePullRequestAutoMerge,
  enqueuePullRequest,
  fetchPrMergeState,
  mergePullRequest,
  readyPullRequest,
} from './github-mutations.ts';
import { fetchGithubPrDiff } from './github-pr-diff.ts';
import { fetchGithubPrOverview } from './github-pr-overview.ts';
import { fetchGithubReviewThreads } from './github-review-threads.ts';
import { fetchGithubRefStatus, forgetRefStatus } from './github-ref-status.ts';
import {
  canonicalRepoRef,
  canonicalRepoRefGated,
  discoverRepoHandle,
  forgetRepoHandle,
  resolveRepoHandle,
} from './github-repo-handle.ts';
import {
  detectGithub,
  detectGithubCached,
  runInteractiveGate,
  type GithubRepoRef,
} from './github-shared.ts';
import { recordGithubSpawn } from './github-telemetry.ts';
import { setProjectRemote } from './project-remote.ts';

export type { RepoHandleDiscovery } from '@hearsay-tools/squawk/plugin';
export { parseOwnerName } from './github-cli.ts';
export { __clearRepoHandleCacheForTests, discoverRepoHandle, forgetRepoHandle, resolveRepoHandle } from './github-repo-handle.ts';
export { normalizeMergeState } from './github-merge-state.ts';
export {
  fetchTimelinePages,
  ghTimelineEventSchema,
  normalizeEvents,
  TIMELINE_BUDGET_MS,
  TIMELINE_EVENT_CAP,
  TIMELINE_EVENT_KINDS,
  TIMELINE_MAX_PAGES,
  TIMELINE_MIN_PAGE_MS,
} from './github-timeline.ts';
export { refNumberFromUrl } from '@hearsay-tools/squawk/plugin/contract/run-search';
export {
  detectGithubCached,
  ghCheckRunSchema,
  ghFailureReason,
  ghGraphqlArgs,
  HEALTH_AVAILABILITY_TTL_MS,
  rollupToChecks,
  type GithubData,
  type GithubItem,
  type GithubRepoRef,
  type GraphqlRunner,
} from './github-shared.ts';
export {
  __clearPrDiffCacheForTests,
  fetchGithubPrDiff,
  fetchPrFilePages,
  GH_PR_DIFF_FILE_CAP,
  GH_PR_DIFF_JSON_CAP,
  GH_PR_PATCH_CAP,
  type PrFilesPageRunner,
} from './github-pr-diff.ts';
export {
  __clearGithubListCacheForTests,
  fetchGithub,
  fetchListConnection,
  GH_GRAPHQL_PAGE_MAX,
  GH_MAX_LIMIT,
  GH_SEARCH_MAX,
  searchGithubItems,
  viewGithubItem,
  type GithubPageRequest,
  type ListNode,
  type ListSide,
} from './github-list.ts';
export {
  __clearChecksCacheForTests,
  COMMIT_CHECKS_CHUNK,
  fetchCommitChecks,
  fetchGithubChecks,
  fetchPrChecks,
  GH_CHECKS_MAX,
  type ChecksGlyph,
  type GithubChecksData,
} from './github-checks.ts';
export {
  __clearCommentsCacheForTests,
  __clearGithubItemCacheForTests,
  fetchGithubCommentCounts,
  fetchGithubComments,
  fetchGithubItem,
  forgetGithubItem,
  mergeThread,
  normalizeComments,
  normalizeReviews,
  THREAD_ENTRY_CAP,
} from './github-comments.ts';
export {
  deriveIssueReferenceStatus,
  derivePrReferenceStatus,
  fetchRefStatuses,
  GH_REF_STATUS_MAX,
  mergeabilityOf,
  type GithubRefStatusData,
  type Mergeability,
  type ReferenceStatus,
  type RefStatusBatch,
  type ResolvedReference,
} from './github-ref-status-derive.ts';
export {
  __clearRefStatusCacheForTests,
  fetchGithubRefStatus,
  forgetRefStatus,
} from './github-ref-status.ts';
export {
  __clearMergeStateCacheForTests,
  evictGithubProjectCaches,
  fetchMergedPullRequests,
  fetchPrMergeState,
  lookupMergedPullRequests,
  mergePreflightAllowed,
} from './github-mutations.ts';
export {
  githubCacheContext,
  githubCacheContextKey,
  readLocalGitRemote,
  resolveGithubAuthFingerprint,
  type GithubAuthFingerprint,
  type GithubCacheContextKey,
  type GithubContext,
} from './github-cache-context.ts';
export {
  getGithubTelemetrySnapshot,
  resetGithubTelemetryForTests,
  type GithubTelemetryCounts,
  type GithubTelemetrySnapshot,
  type GithubTelemetrySurface,
} from './github-telemetry.ts';

export interface GithubProjectClientInput {
  repoRoot: string;
  remote?: ForgeRemote | null | undefined;
}

type GithubProjectClientImplemented =
  | 'cacheContextKey'
  | 'detectCached'
  | 'discoverRepository'
  | 'resolveRepository'
  | 'canonicalRepository'
  | 'forgetRepository'
  | 'list'
  | 'item'
  | 'issueComments'
  | 'commentCounts'
  | 'checks'
  | 'searchItems'
  | 'viewItem'
  | 'refStatus'
  | 'branchPushed'
  | 'branchPullRequests'
  | 'commitPullRequests'
  | 'openPullRequests'
  | 'prDiff'
  | 'prMergeState'
  | 'prOverview'
  | 'prReviewThreads'
  | 'readyPR'
  | 'mergePR'
  | 'enqueuePR'
  | 'enableAutoMerge';

export type GithubProjectClient = ForgeProjectClient &
  Required<Pick<ForgeProjectClientOptional, GithubProjectClientImplemented>>;

/**
 * The GitHub forge project client — coordinates the sibling transport, list, comment, check,
 * ref-status, branch-lookup, and mutation modules directly behind `ForgeProjectClient`.
 */
export function createGithubProjectClient({ repoRoot, remote = null }: GithubProjectClientInput): GithubProjectClient {
  setProjectRemote(repoRoot, remote, readLocalGitRemote(repoRoot));
  const repoRef: GithubRepoRef | null = remote ? { owner: remote.owner, repo: remote.repo } : null;
  return {
    cacheContextKey: () => githubCacheContextKey(repoRoot, remote),
    detect: () => detectGithub(repoRoot),
    detectCached: () => detectGithubCached(repoRoot),
    webUrl: (kind: ForgeWebRefKind, ref: string | number): string | null => {
      if (!repoRef) return null;
      const base = `https://github.com/${repoRef.owner}/${repoRef.repo}`;
      const path = String(ref).split('/').map(encodeURIComponent).join('/');
      switch (kind) {
        case 'repo':
          return base;
        case 'issue':
          return `${base}/issues/${path}`;
        case 'pr':
          return `${base}/pull/${path}`;
        case 'branch':
          return `${base}/tree/${path}`;
        case 'commit':
          return `${base}/commit/${path}`;
      }
    },
    createPullRequest: (input) => createGithubPullRequest(repoRoot, repoRef, input),
    pullRequestComments: (number, opts) => fetchGithubComments(repoRoot, 'pr', number, opts?.refresh),
    issueComments: (number, opts) => fetchGithubComments(repoRoot, 'issue', number, opts?.refresh),

    discoverRepository: (signal) => discoverRepoHandle(repoRoot, signal),
    resolveRepository: (signal) => resolveRepoHandle(repoRoot, signal),
    canonicalRepository: (signal) => canonicalRepoRefGated(repoRoot, repoRef, signal),
    forgetRepository: () => forgetRepoHandle(repoRoot),

    list: (opts) => fetchGithub(repoRoot, opts?.refresh, opts?.limit, opts),
    item: (kind, number, opts) => fetchGithubItem(repoRoot, kind, number, opts?.refresh),
    commentCounts: (kind, numbers, opts) => fetchGithubCommentCounts(repoRoot, kind, numbers, opts?.refresh),
    checks: (numbers, opts) => fetchGithubChecks(repoRoot, numbers, opts),
    searchItems: (kind, query, opts) => searchGithubItems(repoRoot, kind, query, opts?.limit),
    viewItem: (kind, number) => viewGithubItem(repoRoot, kind, number),
    refStatus: (input, opts) => fetchGithubRefStatus(repoRoot, input, opts),
    branchPushed: (numbers) => {
      for (const number of numbers) forgetRefStatus(repoRoot, number);
    },
    branchPullRequests: (heads) => githubBranchForge.prsForHeads(repoRoot, heads),
    commitPullRequests: (commits) => githubBranchForge.prsForCommits(repoRoot, commits),
    openPullRequests: () => githubBranchForge.openPrs(repoRoot),
    prDiff: (number, opts) => fetchGithubPrDiff(repoRoot, number, opts?.refresh),

    prMergeState: async (number, opts) => {
      const ref = await canonicalRepoRef(repoRoot, repoRef, (request) =>
        runInteractiveGate(request, () => recordGithubSpawn('prMergeState')),
      );
      return fetchPrMergeState(repoRoot, ref, number, opts?.refresh);
    },
    prOverview: (number) => fetchGithubPrOverview(repoRoot, repoRef, number),
    prReviewThreads: (number, threadIds) => fetchGithubReviewThreads(repoRoot, repoRef, number, threadIds),
    readyPR: (number, input) => readyPullRequest(repoRoot, repoRef, number, input),

    mergePR: async (number, input) => {
      const result = await mergePullRequest(repoRoot, repoRef, number, input);
      if (result.merged) {
        forgetRefStatus(repoRoot, number);
        forgetGithubItem(repoRoot, 'pr', number);
      }
      return result;
    },

    enqueuePR: async (number, input) => {
      const result = await enqueuePullRequest(repoRoot, repoRef, number, input);
      if (result.queued) {
        forgetRefStatus(repoRoot, number);
        forgetGithubItem(repoRoot, 'pr', number);
      }
      return result;
    },

    enableAutoMerge: async (number, input) => {
      const result = await enablePullRequestAutoMerge(repoRoot, repoRef, number, input);
      if (result.enabled) {
        forgetRefStatus(repoRoot, number);
        forgetGithubItem(repoRoot, 'pr', number);
      }
      return result;
    },
  };
}

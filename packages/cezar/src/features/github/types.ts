import type { GithubData, GithubItemResponse, GithubCommentCountsData } from '@open-mercato/cezar-contract/github';
import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract/runs';
import type { GithubChecksData, GithubRefStatusData, ReferenceStatus, RepoHandleDiscovery } from './github.ts';
import type {
  ForgeEnableAutoMergeInput,
  ForgeEnableAutoMergeResult,
  ForgeEnqueueInput,
  ForgeEnqueueResult,
  ForgeListOptions,
  ForgeMergeInput,
  ForgeMergeResult,
  ForgePrDiffResult,
  ForgePrMergeStateResult,
} from '../../core/forge-registry.ts';

/**
 * The GitHub driver's interface. The GitHub forge (`github-forge.ts`) builds its project client
 * from it; other forges implement `ForgeDefinition` in `core/forge-registry.ts` instead
 * (spec 2026-11-28-forge-plugin-seam).
 */

/** A forge id (`github`). An open string: a plugin can add a forge. */
export type ForgeKind = string;

/** Availability probe result — mirrors the tab's quiet degradation contract:
 *  no CLI, no remote, offline all land on `available:false` + a human hint. */
export interface ForgeAvailability {
  available: boolean;
  /** Human-readable hint when unavailable (`gh` missing, no remote, offline…). */
  reason?: string;
}

/** One issue or pull request, flattened for the cockpit. `/api/github` serves
 *  exactly this shape. */
export type ForgeItem = import('@open-mercato/cezar-contract').GithubItem;

/** One comment (or PR review summary) in an issue/PR conversation thread (#499). Served by the
 *  new `GET /api/github/comments/:kind/:number` endpoint; additive, no impact on `ForgeItem`. */
export interface ForgeComment {
  id: number;
  /** Author login, `'?'` fallback when gh omits the user. */
  author: string;
  /** https://avatars.githubusercontent.com/…, when known. */
  avatarUrl?: string;
  /** ISO timestamp. */
  createdAt: string;
  /** Markdown body, sliced to the same 8 000-char cap as item bodies. */
  body: string;
  /** `review` = a submitted PR review summary; `comment` = a conversation comment. */
  kind: 'comment' | 'review';
  /** For reviews only — drives the state chip. */
  reviewState?: 'approved' | 'changes_requested' | 'commented' | 'dismissed';
  /** html_url deep link back to the comment/review on GitHub. */
  url: string;
}

/** The timeline event kinds the thread renders (#525). An allowlist, not a denylist: a new
 *  GitHub event type is dropped rather than rendered, so it can never crash or clutter the
 *  thread. `reviewed` is deliberately absent — reviews stay sourced from `/pulls/{n}/reviews`,
 *  which is already normalized and chipped; sourcing both would render each review twice. */
export type ForgeTimelineEventKind =
  | 'committed'
  | 'labeled'
  | 'unlabeled'
  | 'assigned'
  | 'unassigned'
  | 'merged'
  | 'closed'
  | 'reopened'
  | 'head_ref_force_pushed'
  | 'cross-referenced'
  | 'renamed';

/** One non-comment row in an issue/PR timeline (#525) — a commit, label change, assignment,
 *  merge, force-push, cross-reference or rename. Additive: `ForgeComment` is untouched and its
 *  `kind` deliberately does NOT widen to cover these (widening breaks client narrowing). */
export interface ForgeTimelineEvent {
  /** `evt-${id ?? sha ?? node_id ?? index}`. Prefixed so it cannot collide with the thread's
   *  `${kind}-${id}` comment keys. `sha` sits ahead of `node_id` because `committed` rows carry
   *  both and the SHA is the natural, debuggable identifier — it is also the rollup key. */
  id: string;
  kind: ForgeTimelineEventKind;
  /** Login — or the git author name for `committed`, which carries no GitHub actor. */
  actor: string;
  /** Absent for `committed` (a git author has no avatar). */
  avatarUrl?: string;
  /** ISO-8601. Resolved per kind: `committed` reads `author.date`, everything else
   *  `created_at` — `committed` rows return `created_at: null`, and mapping it naively
   *  string-sorts every commit to the top of the thread. */
  createdAt: string;
  url?: string;
  /** `committed` — full 40-char SHA (the rollup query rejects abbreviated ones). */
  sha?: string;
  /** `committed` — first line of the message, capped at 120 chars. */
  message?: string;
  /** `committed` — rolled-up CI state. **Absent** (query failed or skipped) and **`null`** (no CI
   *  configured) both render no glyph but stay distinct values for diagnosis. */
  checks?: 'passing' | 'failing' | 'pending' | null;
  /** `labeled` / `unlabeled`. */
  label?: { name: string; color?: string };
  /** `assigned`/`unassigned` login, or the new title for `renamed`. */
  subject?: string;
  /** `cross-referenced`. */
  refNumber?: number;
  refTitle?: string;
  refIsPr?: boolean;
}

/** The `GET /api/github/comments/:kind/:number` payload — mirrors the tab's quiet-degrade
 *  contract (`available: false` + a hint, never a 5xx). */
export interface ForgeCommentsData {
  available: boolean;
  /** Human-readable hint when unavailable. */
  reason?: string;
  /** Chronological, oldest first. */
  comments: ForgeComment[];
  /** True when either stream hit its cap, or the timeline fetch stopped short. Means "not
   *  showing you everything" — not specifically "comments were cut". */
  truncated?: boolean;
  /** Timeline events (#525) — additive and optional; absent when the timeline fetch degraded to
   *  the legacy comments-only call. Capped independently of `comments`, which keeps its exact
   *  pre-#525 shape, contents and cap. */
  events?: ForgeTimelineEvent[];
  /** The item's own body (and a PR's diffstat), fetched with the thread
   *  (hearsay-tools/cezarion#1183). Absent when that lookup failed. */
  detail?: { body: string; additions?: number; deletions?: number };
}


/** The `GET /api/github/search` payload (#730). The list tier (`listIssues`/`listPRs`) only ever
 *  returns OPEN items, so the tab's in-memory filter structurally cannot find a closed or merged
 *  item — this is the seam that asks the forge instead of re-filtering what we already have.
 *  Mirrors the tab's quiet-degrade contract (`available: false` + a hint, never a throw/5xx). */
export type ForgeSearchData = import('@open-mercato/cezar-contract').GithubSearchData;

/** Where an existing branch's PR stands — feeds the Create PR → View PR flip. */
export interface ForgePrStatus {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  checks: 'passing' | 'failing' | 'pending' | null;
}


export interface ForgePrCheck {
  name: string;
  state: 'passing' | 'failing' | 'pending' | 'unknown';
  required: boolean | null;
  url?: string;
}



export type ForgeRefKind = 'repo' | 'issue' | 'pr' | 'branch' | 'commit';

export interface ForgeDriver {
  discoverRepository(signal?: AbortSignal): Promise<RepoHandleDiscovery>;
  resolveRepository(signal?: AbortSignal): Promise<{ owner: string; name: string } | null>;
  mergedPullRequests(identities: ArchivePullRequestIdentity[], signal: AbortSignal): Promise<MergedPullRequest[]>;
  /** Combined list envelope preserves pagination, totals and quiet degradation. */
  list(opts?: ForgeListOptions): Promise<GithubData>;
  item(kind: 'issue' | 'pr', number: number, opts?: { refresh?: boolean }): Promise<GithubItemResponse>;
  comments(kind: 'issue' | 'pr', number: number, opts?: { refresh?: boolean }): Promise<ForgeCommentsData>;
  commentCounts(kind: 'issue' | 'pr', numbers: number[], opts?: { refresh?: boolean }): Promise<GithubCommentCountsData>;
  checks(numbers: number[]): Promise<GithubChecksData>;
  refStatus(input: { prs?: number[]; issues?: number[] }): Promise<GithubRefStatusData>;
  cachedRefStatuses(numbers: Iterable<number>): { prs: Record<number, ReferenceStatus>; issues: Record<number, ReferenceStatus> };
  /** Invalidate only the task's own pull requests after a successful push. */
  branchPushed(numbers: readonly number[]): void;
  readonly kind: ForgeKind;
  /** Cheap, cached availability probe. May shell out (used by the GitHub tab). */
  detect(): Promise<ForgeAvailability>;
  /** Non-blocking availability for the health path: cached result, or null while warming — never
   *  shells out on the read (keeps /api/health fast). */
  detectCached(): ForgeAvailability | null;
  listIssues(opts?: ForgeListOptions): Promise<ForgeItem[]>;
  listPRs(opts?: ForgeListOptions): Promise<ForgeItem[]>;
  /** Search the forge for issues/PRs in ANY state (#730) — the escape hatch from the open-only
   *  list tier. Optional so the seam stays additive: a driver without it simply has no search
   *  fallback, and the route degrades to `available: false`. Never throws. */
  searchItems?(
    kind: 'issue' | 'pr',
    query: string,
    opts?: { limit?: number },
  ): Promise<ForgeSearchData>;
  /** One issue/PR by number, in any state (#692). `null` when the forge has no such item;
   *  throws on transport failure. Optional like `searchItems`. */
  viewItem?(kind: 'issue' | 'pr', number: number): Promise<ForgeItem | null>;
  /** The branch's open/merged PR, or null when none (or the forge is down). */
  prStatus(branch: string): Promise<ForgePrStatus | null>;
  prMergeState?(number: number, opts?: { refresh?: boolean }): Promise<ForgePrMergeStateResult>;
  readyPR?(number: number, input: { expectedHeadSha: string; expectedHeadRef: string; canProceed?: () => boolean }): Promise<ForgePrMergeStateResult>;
  mergePR?(number: number, input: ForgeMergeInput): Promise<ForgeMergeResult>;
  enqueuePR?(number: number, input: ForgeEnqueueInput): Promise<ForgeEnqueueResult>;
  enableAutoMerge?(number: number, input: ForgeEnableAutoMergeInput): Promise<ForgeEnableAutoMergeResult>;
  /** Bounded, read-only file changes for a pull request. */
  prDiff?(number: number, opts?: { refresh?: boolean }): Promise<ForgePrDiffResult>;
  /** Web URL for a ref on the forge, or null when the remote isn't parseable. */
  viewUrl(kind: ForgeRefKind, ref: string | number): string | null;
}

export type { GithubData } from '@open-mercato/cezar-contract/github';
export type {
  ForgeEnableAutoMergeInput,
  ForgeEnableAutoMergeResult,
  ForgeEnqueueInput,
  ForgeEnqueueResult,
  ForgeListOptions,
  ForgeMergeInput,
  ForgeMergeMethod,
  ForgeMergeResult,
  ForgePrChange,
  ForgePrDiffResult,
  ForgePrMergeState,
  ForgePrMergeStateResult,
} from '../../core/forge-registry.ts';
export type { GithubChecksData, GithubRefStatusData, ReferenceStatus, RepoHandleDiscovery } from './github.ts';

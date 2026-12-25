/**
 * The PR wait part of a forge definition (spec 2026-11-28-forge-plugin-seam § The forge definition,
 * hearsay-tools/squawk#4474). `squawk_wait` with `kind: "pr"` reads a pull request through these
 * optional members. A forge without one of them gets the default that `features/pull-requests/pr-wait-port.ts`
 * names, or a refusal for the wait mode that needs it.
 */
import type { CiPrIdentity, CiWaitErrorCode } from '@open-mercato/cezar-contract/ci-wait';
import type { ForgeProjectLogin } from './forge-registry.ts';

export type ForgeCheckBucket = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';

/**
 * One check of the watched commit: the newest run of its name. `bucket` follows the conclusion
 * when there is one; `stale` marks a record that concluded while its status still reads as running.
 * `required` is the forge's required flag for this PR.
 */
export interface ForgeCheck {
  name: string;
  state: string;
  link: string;
  bucket: ForgeCheckBucket;
  workflow?: string;
  startedAt?: string;
  required?: boolean;
  stale?: boolean;
}

export type ForgeMergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';

/** The PR as a merge wait reads it. */
export interface ForgeMergeState {
  /** Lower-case 40-character commit id of the PR head. */
  headSha: string;
  mergeable?: ForgeMergeable;
  mergeStateStatus?: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  mergedAt?: string;
  mergeCommitSha?: string;
}

/** The PR head and the checks of the watched commit, in one read. */
export interface ForgeChecksObservation {
  headSha: string;
  mergeable?: ForgeMergeable;
  mergeStateStatus?: string;
  checks: ForgeCheck[];
}

/** A workflow whose newest run on the head ended without success. */
export interface ForgeRunFailure {
  id: number;
  workflow: string;
  conclusion: 'startup_failure' | 'failure';
  /** The run's web page. A startup_failure's cause is only in its Annotations there: no forge API returns it. */
  url?: string;
}

/** The workflow runs of one head: whether any still runs, and each workflow whose newest run failed. */
export interface ForgeWorkflowRuns {
  active: boolean;
  failures: ForgeRunFailure[];
}

/** The merge the PR waits for: queue membership, auto-merge, and the last event of either. */
export interface ForgeMergeRequest {
  isInMergeQueue: boolean;
  autoMergeEnabled: boolean;
  event?: { kind: 'queue_removal' | 'auto_merge_disabled'; createdAt: string; reason?: string; reasonCode?: string };
}

export type ForgeMergeProgress = ForgeMergeState & { mergeRequest: ForgeMergeRequest };

export type ForgeReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE';

/** Full PR lifecycle state in one bounded read: merge state, draft/base, review decision, and queue/auto-merge progress. */
export interface ForgePrLifecycle extends ForgeMergeProgress {
  isDraft: boolean;
  baseRefName: string;
  /** PR head branch name (for own-branch ancestor head adoption; absent on forges that omit it). */
  headRefName?: string;
  /** True when the PR head comes from a fork repository (never silently adopted). */
  isCrossRepository?: boolean;
  reviewDecision: ForgeReviewDecision;
}

/** Level 1 fingerprint of one review thread (no bodies, no author logins). */
export interface ForgeReviewThreadFingerprint {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  commentCount: number;
  /** Node ID of the newest comment in the thread (catches delete-plus-add replacement when totalCount is unchanged). */
  latestCommentId?: string;
}

/** Level 1 fingerprint of one submitted review (no bodies, no author logins). */
export interface ForgeReviewFingerprint {
  id: string;
  state: string;
  submittedAt?: string;
}

/** Deterministic Level 1 feedback fingerprint for cheap change detection. */
export interface ForgePrFeedbackFingerprint {
  digest: string;
  reviewDecision: ForgeReviewDecision;
  reviewThreadsTotal: number;
  unresolvedThreads: number;
  outdatedThreads: number;
  reviewThreads: ForgeReviewThreadFingerprint[];
  reviews: ForgeReviewFingerprint[];
  commentsTotal: number;
  commentIds: string[];
}

/** Level 2 detail item carrying only node ID and author login (never bodies). */
export interface ForgeFeedbackActorItem {
  id: string;
  author: string;
}

export interface ForgeFeedbackReviewDelta extends ForgeFeedbackActorItem {
  state: string;
  submittedAt?: string;
}

export interface ForgeFeedbackThreadDelta {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  commentCount: number;
  latestCommentId?: string;
  latestCommentAuthor?: string;
}

/** Level 2 detail delta fetched only when the Level 1 fingerprint changes (IDs and author logins only, never bodies). */
export interface ForgePrFeedbackDelta {
  reviews: ForgeFeedbackReviewDelta[];
  reviewThreads: ForgeFeedbackThreadDelta[];
  comments: ForgeFeedbackActorItem[];
}

export interface ForgeFeedbackReadOptions {
  /** Previous Level 1 fingerprint; when the new digest matches, the Level 2 delta query is skipped. */
  previous?: ForgePrFeedbackFingerprint;
}

/** Result of a two-level PR feedback read (Level 1 lifecycle + fingerprint, plus Level 2 delta only on change). */
export interface ForgePrFeedbackObservation {
  lifecycle: ForgePrLifecycle;
  fingerprint: ForgePrFeedbackFingerprint;
  changed: boolean;
  delta?: ForgePrFeedbackDelta;
}

/**
 * The optional PR wait members of a forge definition. Each takes the wait's PR identity: its
 * canonical URL, `owner/repo`, number and the watched head. `login` is the login of the project that
 * waits; absent for the host login.
 */
export interface ForgePrWaitMethods {
  /** The canonical identity and head of a PR URL, at registration. Default: `parsePullRequestUrl` and `readPullRequest`. */
  resolvePullRequest?(url: string, signal: AbortSignal, login?: ForgeProjectLogin): Promise<CiPrIdentity>;
  /** What a merge wait reads, with mergeability and the merge commit. Default: `readPullRequest`. */
  readMergeState?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<ForgeMergeState>;
  /** The PR head and the checks of `pr.headSha`. `until: "checks"` needs it. */
  readChecks?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<ForgeChecksObservation>;
  /** Resolves when the checks of the PR may have changed; the wait reads them again. Default: a read every 30 s. */
  watchChecks?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<void>;
  /** The workflow runs of `pr.headSha`. Default: none runs and none failed. */
  workflowRuns?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<ForgeWorkflowRuns>;
  /** The merge state with the pending merge (legacy merge-progress read). */
  mergeProgress?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<ForgeMergeProgress>;
  /**
   * The check names the PR's base branch requires, whether or not they ran on the head yet
   * (hearsay-tools/squawk#4736). A checks wait keeps waiting while one is missing. Default: none.
   */
  requiredContexts?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<string[]>;
  /** Full PR lifecycle state (merge state, draft/base, review decision, queue/auto-merge progress). */
  readLifecycle?(pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin): Promise<ForgePrLifecycle>;
  /** Two-level PR feedback read: cheap fingerprint tick plus ID/author delta read only when the fingerprint changes. */
  readFeedback?(pr: CiPrIdentity, signal: AbortSignal, options?: ForgeFeedbackReadOptions, login?: ForgeProjectLogin): Promise<ForgePrFeedbackObservation>;
}

export const PR_WAIT_METHODS = [
  'resolvePullRequest',
  'readMergeState',
  'readChecks',
  'watchChecks',
  'workflowRuns',
  'mergeProgress',
  'requiredContexts',
  'readLifecycle',
  'readFeedback',
] as const satisfies readonly (keyof ForgePrWaitMethods)[];

/**
 * A PR wait failure with its wait error code. A forge throws it to choose the code. The code alone
 * decides a retry: the watcher retries `command_failed` and `query_timeout` inside the deadline,
 * whatever `transient` says, and ends the wait on any other code. Any other error a forge method
 * throws counts as a transient `command_failed`.
 */
export class PrWaitError extends Error {
  readonly code: CiWaitErrorCode;
  readonly transient: boolean;
  /** Optional epoch-ms backoff deadline preserved from a forge rate-limit error. */
  readonly retryAfterMs?: number;
  constructor(code: CiWaitErrorCode, message: string, transient = false, retryAfterMs?: number) {
    super(message);
    this.code = code;
    this.transient = transient;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** A failure whose message Squawk wrote for the agent, such as one that names the forge: the registration answer quotes it. */
export class PrWaitRefusal extends PrWaitError {}

/** A read of one PR with the login already chosen. */
type PortRead<K extends 'readMergeState' | 'readChecks' | 'watchChecks' | 'workflowRuns' | 'mergeProgress' | 'requiredContexts' | 'readLifecycle'> =
  (pr: CiPrIdentity, signal: AbortSignal) => ReturnType<NonNullable<ForgePrWaitMethods[K]>>;

/** The optional reads a port passes on from its forge unchanged. */
type PassedReads = { [K in 'readChecks' | 'watchChecks' | 'workflowRuns' | 'mergeProgress' | 'requiredContexts' | 'readLifecycle']?: PortRead<K> } & {
  readFeedback?: (pr: CiPrIdentity, signal: AbortSignal, options?: ForgeFeedbackReadOptions) => Promise<ForgePrFeedbackObservation>;
};

/** The reads of one forge's PR wait, with the login of the project that waits. `resolve` and `readPullRequest` work on every forge. */
export interface PrWaitPort extends PassedReads {
  /** Forge id, for refusals. */
  readonly forge: string;
  /** Forge display name, for diagnostics. */
  readonly label: string;
  resolve(url: string, signal: AbortSignal): Promise<CiPrIdentity>;
  /** The merge wait read. */
  readPullRequest: PortRead<'readMergeState'>;
  /** The login the reads use; absent for the host login. */
  readonly login?: ForgeProjectLogin;
}

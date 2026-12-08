/**
 * The PR wait part of a forge definition (spec 2026-11-28-forge-plugin-seam § The forge definition,
 * hearsay-tools/squawk#4474). `squawk_wait` with `kind: "pr"` reads a pull request through these
 * optional members. A forge without one of them gets the default that `ci-wait/pr-wait-port.ts`
 * names, or a refusal for the wait mode that needs it.
 */
import type { CiPrIdentity, CiWaitErrorCode } from '@open-mercato/cezar-contract/ci-wait';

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

/**
 * The optional PR wait members of a forge definition. Each takes the wait's PR identity: its
 * canonical URL, `owner/repo`, number and the watched head.
 */
export interface ForgePrWaitMethods {
  /** The canonical identity and head of a PR URL, at registration. Default: `parsePullRequestUrl` and `readPullRequest`. */
  resolvePullRequest?(url: string, signal: AbortSignal): Promise<CiPrIdentity>;
  /** What a merge wait reads, with mergeability and the merge commit. Default: `readPullRequest`. */
  readMergeState?(pr: CiPrIdentity, signal: AbortSignal): Promise<ForgeMergeState>;
  /** The PR head and the checks of `pr.headSha`. `until: "checks"` needs it. */
  readChecks?(pr: CiPrIdentity, signal: AbortSignal): Promise<ForgeChecksObservation>;
  /** Resolves when the checks of the PR may have changed; the wait reads them again. Default: a read every 30 s. */
  watchChecks?(pr: CiPrIdentity, signal: AbortSignal): Promise<void>;
  /** The workflow runs of `pr.headSha`. Default: none runs and none failed. */
  workflowRuns?(pr: CiPrIdentity, signal: AbortSignal): Promise<ForgeWorkflowRuns>;
  /** The merge state with the pending merge. `until: "merge_or_blocked"` needs it. */
  mergeProgress?(pr: CiPrIdentity, signal: AbortSignal): Promise<ForgeMergeProgress>;
  /**
   * The check names the PR's base branch requires, whether or not they ran on the head yet
   * (hearsay-tools/squawk#4736). A checks wait keeps waiting while one is missing. Default: none.
   */
  requiredContexts?(pr: CiPrIdentity, signal: AbortSignal): Promise<string[]>;
}

export const PR_WAIT_METHODS = ['resolvePullRequest', 'readMergeState', 'readChecks', 'watchChecks', 'workflowRuns', 'mergeProgress', 'requiredContexts'] as const satisfies readonly (keyof ForgePrWaitMethods)[];

/**
 * A PR wait failure with its wait error code. A forge throws it to choose the code. The code alone
 * decides a retry: the watcher retries `command_failed` and `query_timeout` inside the deadline,
 * whatever `transient` says, and ends the wait on any other code. Any other error a forge method
 * throws counts as a transient `command_failed`.
 */
export class PrWaitError extends Error {
  readonly code: CiWaitErrorCode;
  readonly transient: boolean;
  constructor(code: CiWaitErrorCode, message: string, transient = false) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

/** A failure whose message Squawk wrote for the agent, such as one that names the forge: the registration answer quotes it. */
export class PrWaitRefusal extends PrWaitError {}

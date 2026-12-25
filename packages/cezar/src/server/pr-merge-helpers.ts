import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import {
  ForgeRateLimitedError,
  type ForgeEnableAutoMergeResult,
  type ForgeEnqueueResult,
  type ForgeMergeMethod,
  type ForgeMergeResult,
  type ForgePrMergeState,
  type ForgePrMergeStateResult,
  type ForgeProjectClient,
} from '../core/forge-registry.ts';
import type { CardProjectForge } from '../core/card-kind-registry.ts';
import { archivePullRequests, parsePullRequestUrl, pullRequestKey, sameRepository } from '../runs/pull-requests.ts';
import { NO_FORGE_REASON, projectForgeWebRoot } from './project-forge.ts';

/**
 * The one sequence that merges a pull request (`mergeExpectedPullRequest`), and the checks it shares
 * with its callers: `CompletionActionCoordinator` (`completion-actions.ts`) and the operator card.
 */

export type MergeDriver = ForgeProjectClient & {
  prMergeState: NonNullable<ForgeProjectClient['prMergeState']>;
};

export type MergeStrategy = 'enqueue' | 'auto-merge' | 'merge';

export interface ResolvedMergeDriver {
  readonly driver: MergeDriver;
  readonly forgeId: string;
  readonly repository: string;
}

export type MergeDriverResolution =
  | ({ readonly ok: true } & ResolvedMergeDriver)
  | { readonly ok: false; readonly code: 'unsupported_forge'; readonly reason: string };

/** Decision 5 of spec 2026-11-28-forge-plugin-seam: the blocker of a forge without merge methods. */
export function cannotMergeReason(forgeId: string): string {
  return `forge \`${forgeId}\` cannot merge pull requests`;
}

/** Verify that a resolved project forge supports `prMergeState` and at least one merge/queue mutation. */
export function resolveMergeDriverFromForge(
  projectForge: CardProjectForge | null,
  missingForgeReason = NO_FORGE_REASON,
): MergeDriverResolution {
  if (!projectForge) {
    return { ok: false, code: 'unsupported_forge', reason: missingForgeReason };
  }
  const { client, forge } = projectForge;
  if (!client.prMergeState || (!client.mergePR && !client.enqueuePR && !client.enableAutoMerge)) {
    return { ok: false, code: 'unsupported_forge', reason: cannotMergeReason(forge.id) };
  }
  return {
    ok: true,
    driver: client as MergeDriver,
    forgeId: forge.id,
    repository: projectForgeWebRoot(projectForge),
  };
}

/** True when a PR already has a merge in flight via the merge queue or armed auto-merge. */
export function isMergeInFlight(state: ForgePrMergeState): boolean {
  return state.isInMergeQueue === true || state.autoMergeEnabled === true;
}

/** Human-readable waiting status when a PR is already queued or auto-merge is armed. */
export function mergeInFlightMessage(state: ForgePrMergeState): string {
  return state.isInMergeQueue
    ? 'PR is in the merge queue; waiting for merge to complete.'
    : 'Auto-merge is enabled on the PR; waiting for merge to complete.';
}

/** Choose enqueuePR / enableAutoMerge on merge-queue branches, or direct mergePR fallback otherwise. */
export function selectMergeStrategy(
  driver: MergeDriver,
  state: ForgePrMergeState,
  opts: { readonly requirePassingChecks?: boolean | undefined } = {},
): { readonly ok: true; readonly strategy: MergeStrategy } | { readonly ok: false; readonly code: 'unsupported_forge'; readonly reason: string } {
  if (state.requiresMergeQueue) {
    const allowAutoMergeForPending =
      opts.requirePassingChecks === false &&
      state.eligibility === 'pending' &&
      state.autoMergeAllowed === true &&
      Boolean(driver.enableAutoMerge);
    if (allowAutoMergeForPending) return { ok: true, strategy: 'auto-merge' };
    if (driver.enqueuePR) return { ok: true, strategy: 'enqueue' };
    if (driver.enableAutoMerge) return { ok: true, strategy: 'auto-merge' };
    return {
      ok: false,
      code: 'unsupported_forge',
      reason: 'This forge cannot enqueue or enable auto-merge for merge-queue pull requests.',
    };
  }
  if (driver.mergePR) return { ok: true, strategy: 'merge' };
  return {
    ok: false,
    code: 'unsupported_forge',
    reason: 'This forge cannot merge pull requests directly.',
  };
}

/** True when `identity` targets the same repository as `repository` (`https://<host>/<owner>/<repo>`). */
export function isPullRequestInRepository(
  identity: ArchivePullRequestIdentity,
  repository: string,
): boolean {
  const own = parsePullRequestUrl(`${repository.replace(/\/+$/, '')}/pull/1`);
  return Boolean(own && sameRepository(identity, own));
}

/** True when the live PR state's URL resolves to `identity` inside `repository`. */
export function prBelongsToRepository(
  state: ForgePrMergeState,
  identity: ArchivePullRequestIdentity,
  repository: string,
): boolean {
  return Boolean(
    archivePullRequests([{ pullRequestUrl: state.url }], repository)
      ?.some((pr) => pullRequestKey(pr) === pullRequestKey(identity)),
  );
}

/** Verify live PR state against expected repository identity and optional head ref/SHA constraints. */
export function prMatchesExpectedTarget(
  state: ForgePrMergeState,
  identity: ArchivePullRequestIdentity,
  repository: string,
  expected: { readonly expectedHeadRef?: string | undefined; readonly expectedHeadSha?: string | undefined } = {},
): boolean {
  if (!prBelongsToRepository(state, identity, repository)) return false;
  if (expected.expectedHeadRef !== undefined && state.headRef !== expected.expectedHeadRef) return false;
  if (expected.expectedHeadSha !== undefined && state.headSha.toLowerCase() !== expected.expectedHeadSha.toLowerCase()) return false;
  return true;
}

/** Strict ownership check for task-owned PRs (`CompletionActionCoordinator`). */
export function prOwnedByTask(
  state: ForgePrMergeState,
  branch: string,
  head: string,
  identity: ArchivePullRequestIdentity,
  repository: string,
): boolean {
  return prMatchesExpectedTarget(state, identity, repository, {
    expectedHeadRef: branch,
    expectedHeadSha: head,
  });
}

export interface MergeBlockerOptions {
  readonly requirePassingChecks?: boolean | undefined;
  readonly preferredMethod?: ForgeMergeMethod | undefined;
  readonly strategy?: MergeStrategy | undefined;
}

/** Resolve the effective merge method for `state`, validating against repository-permitted methods. */
export function resolveMergeMethod(
  state: ForgePrMergeState,
  preferred?: ForgeMergeMethod,
): ForgeMergeMethod | undefined {
  if (preferred) {
    return state.methods.includes(preferred) ? preferred : undefined;
  }
  return state.defaultMethod && state.methods.includes(state.defaultMethod)
    ? state.defaultMethod
    : undefined;
}

function autoMergePendingEligible(state: ForgePrMergeState, requirePassingChecks: boolean): boolean {
  if (requirePassingChecks || state.eligibility !== 'pending') return false;
  if (state.mergeable === 'conflicting') return false;
  if (state.reviewDecision === 'changes-requested' || state.reviewDecision === 'review-required') return false;
  return !state.checks.some((check) => check.required !== false && check.state === 'failing');
}

function mergeMethodBlocker(state: ForgePrMergeState, opts: MergeBlockerOptions): string | undefined {
  if (opts.strategy === 'enqueue') return undefined;
  if (opts.preferredMethod) {
    if (!state.methods.includes(opts.preferredMethod)) {
      return `Merge method "${opts.preferredMethod}" is not permitted by this repository.`;
    }
    return undefined;
  }
  if (opts.strategy === 'auto-merge') return undefined;
  if (!state.defaultMethod || !state.methods.includes(state.defaultMethod)) {
    return 'The repository has no permitted merge method. Merge manually.';
  }
  return undefined;
}

/** Why the merge is refused. A pass that ignores optional checks must not name the full pass's failing check. */
function refusalMessage(state: ForgePrMergeState, requirePassingChecks: boolean): string {
  const blockers = !requirePassingChecks && state.blockersWithoutOptionalChecks
    ? state.blockersWithoutOptionalChecks
    : state.blockers;
  return blockers.map((blocker) => blocker.message).join(' ')
    || 'Waiting for GitHub review and branch requirements.';
}

/** Evaluate draft, CI checks, mergeability blockers, and permitted merge methods. */
export function mergeBlocker(
  state: ForgePrMergeState,
  opts: MergeBlockerOptions = {},
): string | undefined {
  const requirePassingChecks = opts.requirePassingChecks ?? true;
  if (state.isDraft) return 'The PR is still a draft. Mark it ready or merge manually.';
  if (requirePassingChecks) {
    if (!state.checks.length) return 'Waiting for CI checks on the current PR head.';
    if (state.checks.some((check) => check.state !== 'passing')) {
      return 'Waiting for all CI checks on the current PR head to pass.';
    }
  }
  const useQueueEligibility =
    opts.strategy === 'enqueue' || (opts.strategy === 'auto-merge' && state.requiresMergeQueue === true);
  const baseEligible = useQueueEligibility ? (state.canEnqueue ?? state.canMerge) : state.canMerge;
  const optionalEligible = !requirePassingChecks && (
    useQueueEligibility
      ? (state.canEnqueueWithoutOptionalChecks ?? state.canMergeWithoutOptionalChecks) === true
      : state.canMergeWithoutOptionalChecks === true
  );
  const eligible =
    baseEligible ||
    optionalEligible ||
    (opts.strategy === 'auto-merge' && autoMergePendingEligible(state, requirePassingChecks));
  if (!eligible) {
    return refusalMessage(state, requirePassingChecks);
  }
  return mergeMethodBlocker(state, opts);
}

/** Promote a draft PR to ready-for-review via `driver.readyPR` with head guards. */
export async function promoteDraftPullRequest(
  driver: MergeDriver,
  forgeId: string,
  number: number,
  input: {
    readonly expectedHeadSha: string;
    readonly expectedHeadRef: string;
    readonly canProceed?: (() => boolean) | undefined;
  },
): Promise<Extract<ForgePrMergeStateResult, { available: true }> | string | undefined> {
  if (!driver.readyPR) return cannotMergeReason(forgeId);
  const result = await driver.readyPR(number, {
    expectedHeadSha: input.expectedHeadSha,
    expectedHeadRef: input.expectedHeadRef,
    ...(input.canProceed ? { canProceed: input.canProceed } : {}),
  });
  if (input.canProceed && !input.canProceed()) return undefined;
  if (!result.available) return result.reason;
  return result;
}

export interface PullRequestMergeTarget {
  /** The repository and the number. */
  readonly pr: ArchivePullRequestIdentity;
  /** Without one, the branch of the live state is not compared; the forge still pins it. */
  readonly expectedHeadRef?: string | undefined;
  /** Without one, the head of the live state is not compared; the forge still pins it. */
  readonly expectedHeadSha?: string | undefined;
}

/** `live-state`: a state passed the target check, before a promotion and before the strategy. `before-merge`: last. */
export type MergeCheckPoint = 'live-state' | 'before-merge';

export interface PullRequestMergeOptions {
  readonly requirePassingChecks: boolean;
  readonly preferredMethod?: ForgeMergeMethod | undefined;
  readonly promoteDraft: boolean;
  /** False once the caller's intent is gone. The forge checks it again before it mutates. */
  readonly canProceed?: (() => boolean) | undefined;
  /** The caller's own rule: a reason refuses the merge. It runs before each mutation. */
  readonly callerCheck?: ((point: MergeCheckPoint, state: ForgePrMergeState) => string | undefined | Promise<string | undefined>) | undefined;
}

export type MergeCancelPoint = 'before-read' | 'during-read' | 'before-ready' | 'during-ready' | 'before-merge';

export type MergeRefusal =
  | {
      readonly kind: 'refused';
      readonly code: 'rate_limited' | 'unavailable' | 'ready_failed' | 'caller_check' | 'unsupported_forge' | 'blocked';
      readonly reason: string;
    }
  /** The caller words these: the code is the whole reason. */
  | { readonly kind: 'refused'; readonly code: 'target_mismatch' | 'closed' | 'draft' | 'target_changed' };

export type PullRequestMergeOutcome =
  | { readonly kind: 'merged'; readonly result: Extract<ForgeMergeResult, { merged: true }> }
  | { readonly kind: 'queued'; readonly result: Extract<ForgeEnqueueResult, { queued: true }> }
  | { readonly kind: 'armed'; readonly result: Extract<ForgeEnableAutoMergeResult, { enabled: true }> }
  | { readonly kind: 'already-merged' | 'already-in-flight'; readonly state: ForgePrMergeState }
  | MergeRefusal
  | { readonly kind: 'cancelled'; readonly at: MergeCancelPoint }
  /** The merge mutation was sent and the forge answered no. The merge may still have landed. */
  | { readonly kind: 'failed'; readonly error: string };

type LiveStateStep = { readonly state: ForgePrMergeState } | { readonly stop: PullRequestMergeOutcome };

function cancelledAt(options: PullRequestMergeOptions, at: MergeCancelPoint): PullRequestMergeOutcome | undefined {
  return options.canProceed && !options.canProceed() ? { kind: 'cancelled', at } : undefined;
}

async function refusedByCaller(
  options: PullRequestMergeOptions, point: MergeCheckPoint, state: ForgePrMergeState,
): Promise<PullRequestMergeOutcome | undefined> {
  const reason = await options.callerCheck?.(point, state);
  return reason ? { kind: 'refused', code: 'caller_check', reason } : undefined;
}

/** Read the live state, never a cached one (ADR 0086). */
async function readLiveState(
  { driver }: ResolvedMergeDriver, target: PullRequestMergeTarget, options: PullRequestMergeOptions,
): Promise<LiveStateStep> {
  const early = cancelledAt(options, 'before-read');
  if (early) return { stop: early };
  let read: ForgePrMergeStateResult;
  try {
    read = await driver.prMergeState(target.pr.number, { refresh: true });
  } catch (error) {
    if (error instanceof ForgeRateLimitedError) return { stop: { kind: 'refused', code: 'rate_limited', reason: error.message } };
    throw error;
  }
  const cancelled = cancelledAt(options, 'during-read');
  if (cancelled) return { stop: cancelled };
  if (!read.available) return { stop: { kind: 'refused', code: 'unavailable', reason: read.reason } };
  return { state: read.mergeState };
}

/** The stop for a pull request that is not the target, or that needs no merge any more. */
function settledOutcome(
  { repository }: ResolvedMergeDriver, target: PullRequestMergeTarget, state: ForgePrMergeState,
): PullRequestMergeOutcome | undefined {
  if (!prMatchesExpectedTarget(state, target.pr, repository, target)) return { kind: 'refused', code: 'target_mismatch' };
  if (state.state === 'merged') return { kind: 'already-merged', state };
  if (state.state !== 'open') return { kind: 'refused', code: 'closed' };
  if (isMergeInFlight(state)) return { kind: 'already-in-flight', state };
  return undefined;
}

async function promoteDraftTarget(
  { driver, forgeId, repository }: ResolvedMergeDriver,
  target: PullRequestMergeTarget,
  draft: ForgePrMergeState,
  options: PullRequestMergeOptions,
): Promise<LiveStateStep> {
  const early = cancelledAt(options, 'before-ready');
  if (early) return { stop: early };
  if (!options.promoteDraft) return { stop: { kind: 'refused', code: 'draft' } };
  if (!driver.readyPR) return { stop: { kind: 'refused', code: 'ready_failed', reason: cannotMergeReason(forgeId) } };
  const ready = await driver.readyPR(target.pr.number, headGuards(target, draft, options));
  const cancelled = cancelledAt(options, 'during-ready');
  if (cancelled) return { stop: cancelled };
  if (!ready.available) return { stop: { kind: 'refused', code: 'ready_failed', reason: ready.reason } };
  if (!prMatchesExpectedTarget(ready.mergeState, target.pr, repository, target)) {
    return { stop: { kind: 'refused', code: 'target_changed' } };
  }
  const refused = await refusedByCaller(options, 'live-state', ready.mergeState);
  return refused ? { stop: refused } : { state: ready.mergeState };
}

/** What the forge compares with its own fresh read before it mutates. */
function headGuards(target: PullRequestMergeTarget, state: ForgePrMergeState, { canProceed }: PullRequestMergeOptions) {
  return {
    expectedHeadSha: target.expectedHeadSha ?? state.headSha,
    expectedHeadRef: target.expectedHeadRef ?? state.headRef,
    ...(canProceed ? { canProceed } : {}),
  };
}

async function sendMerge(
  { driver }: ResolvedMergeDriver,
  target: PullRequestMergeTarget,
  state: ForgePrMergeState,
  strategy: MergeStrategy,
  options: PullRequestMergeOptions,
): Promise<PullRequestMergeOutcome> {
  const number = target.pr.number;
  const input = { ...headGuards(target, state, options), requirePassingChecks: options.requirePassingChecks };
  if (strategy === 'enqueue') {
    const result = await driver.enqueuePR!(number, input);
    return result.queued ? { kind: 'queued', result } : { kind: 'failed', error: result.error };
  }
  const method = resolveMergeMethod(state, options.preferredMethod);
  if (strategy === 'auto-merge') {
    const result = await driver.enableAutoMerge!(number, { ...(method ? { method } : {}), ...input });
    return result.enabled ? { kind: 'armed', result } : { kind: 'failed', error: result.error };
  }
  if (!method) return { kind: 'refused', code: 'blocked', reason: 'The repository has no permitted merge method.' };
  const result = await driver.mergePR!(number, { method, ...input });
  return result.merged ? { kind: 'merged', result } : { kind: 'failed', error: result.error };
}

/** The strategy for `state`, or why it cannot merge now. Reads and changes nothing. */
export function mergeStrategyOrBlocker(
  driver: MergeDriver,
  state: ForgePrMergeState,
  opts: Pick<PullRequestMergeOptions, 'requirePassingChecks' | 'preferredMethod'>,
): { readonly ok: true; readonly strategy: MergeStrategy } | { readonly ok: false; readonly code: 'unsupported_forge' | 'blocked'; readonly reason: string } {
  const selection = selectMergeStrategy(driver, state, opts);
  if (!selection.ok) return selection;
  const reason = mergeBlocker(state, { ...opts, strategy: selection.strategy });
  return reason ? { ok: false, code: 'blocked', reason } : selection;
}

/**
 * Merge, enqueue or arm one pull request, only while it is the expected target. Every refusal is an
 * outcome. An error that the forge or `callerCheck` throws passes through: whether the merge landed
 * is then unknown.
 */
export async function mergeExpectedPullRequest(
  resolved: ResolvedMergeDriver,
  target: PullRequestMergeTarget,
  options: PullRequestMergeOptions,
): Promise<PullRequestMergeOutcome> {
  const live = await readLiveState(resolved, target, options);
  if ('stop' in live) return live.stop;
  const settled = settledOutcome(resolved, target, live.state) ?? await refusedByCaller(options, 'live-state', live.state);
  if (settled) return settled;
  const ready = live.state.isDraft ? await promoteDraftTarget(resolved, target, live.state, options) : live;
  if ('stop' in ready) return ready.stop;
  const selection = mergeStrategyOrBlocker(resolved.driver, ready.state, options);
  if (!selection.ok) return { kind: 'refused', code: selection.code, reason: selection.reason };
  const refused = await refusedByCaller(options, 'before-merge', ready.state);
  return cancelledAt(options, 'before-merge') ?? refused ?? await sendMerge(resolved, target, ready.state, selection.strategy, options);
}

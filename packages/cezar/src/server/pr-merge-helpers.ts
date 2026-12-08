import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import type {
  ForgeMergeMethod,
  ForgePrMergeState,
  ForgePrMergeStateResult,
  ForgeProjectClient,
} from '../core/forge-registry.ts';
import type { CardProjectForge } from '../core/card-kind-registry.ts';
import { archivePullRequests, parsePullRequestUrl, pullRequestKey, sameRepository } from '../runs/pull-requests.ts';
import { NO_FORGE_REASON, projectForgeWebRoot } from './project-forge.ts';

/**
 * Shared PR merge safety helpers reused by both `CompletionActionCoordinator` (`completion-actions.ts`)
 * and the `merge_pr` operator card kind (`merge-pr-card.ts`).
 */

export type MergeDriver = ForgeProjectClient & {
  prMergeState: NonNullable<ForgeProjectClient['prMergeState']>;
  mergePR: NonNullable<ForgeProjectClient['mergePR']>;
};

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

/** Verify that a resolved project forge supports both `prMergeState` and `mergePR`. */
export function resolveMergeDriverFromForge(
  projectForge: CardProjectForge | null,
  missingForgeReason = NO_FORGE_REASON,
): MergeDriverResolution {
  if (!projectForge) {
    return { ok: false, code: 'unsupported_forge', reason: missingForgeReason };
  }
  const { client, forge } = projectForge;
  if (!client.prMergeState || !client.mergePR) {
    return { ok: false, code: 'unsupported_forge', reason: cannotMergeReason(forge.id) };
  }
  return {
    ok: true,
    driver: client as MergeDriver,
    forgeId: forge.id,
    repository: projectForgeWebRoot(projectForge),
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
  const eligible = state.canMerge || (!requirePassingChecks && state.canMergeWithoutOptionalChecks === true);
  if (!eligible) {
    return state.blockers.map((blocker) => blocker.message).join(' ')
      || 'Waiting for GitHub review and branch requirements.';
  }
  if (opts.preferredMethod) {
    if (!state.methods.includes(opts.preferredMethod)) {
      return `Merge method "${opts.preferredMethod}" is not permitted by this repository.`;
    }
  } else if (!state.defaultMethod || !state.methods.includes(state.defaultMethod)) {
    return 'The repository has no permitted merge method. Merge manually.';
  }
  return undefined;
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

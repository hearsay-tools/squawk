/**
 * What branch classification asks the project's forge: the states of the PRs runs created, and
 * every PR whose head is one of the branches still in question. A head the forge did not answer
 * in full is reported, never read as "no PR".
 */
import type { BranchPrState } from '@open-mercato/cezar-contract';
import { CHECKS_MAX, REFERENCE_STATUS_MAX } from '@open-mercato/cezar-contract/github';
import type { ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import { readQueue } from './bounded-read-cache.ts';
import { ForgeRateLimitedError, type ForgeBranchPullRequest, type ForgeCommitPullRequests, type ForgeHeadPullRequests, type ForgeOpenPullRequests, type ForgeProjectClient } from '../core/forge-registry.ts';
import { githubCallLogin, HOST_LOGIN } from '../core/github-request-gate.ts';
import type { ProjectForgeResolver } from './project-forge.ts';

export type ForgePr = ForgeBranchPullRequest;

/** The PRs of some heads. `incomplete` names each head whose PRs the forge did not return in
 *  full. `available` is false once the forge did not answer, which a classification must report
 *  as unknown PR state. */
export type HeadPrs = ForgeHeadPullRequests;

/** The PRs that contain some commits, by commit. */
export type CommitPrs = ForgeCommitPullRequests;

/** The CI status a branch row shows for an open or draft PR. */
export type BranchPrChecks = 'passing' | 'failing' | 'pending';

/**
 * What the classifier asks the forge. Both calls degrade to `available: false` instead of throwing;
 * the classifier then falls back to ancestry and reports `prStateKnown: false`.
 */
export interface BranchForge {
  /** Tells the answers of one login of the project apart from those of another; undefined for the host login. */
  loginKey?(repoRoot: string): Promise<string | undefined>;
  /** States of the PRs runs CREATED (`pullRequestUrl`), by number — the ref-status cache. */
  prStates(repoRoot: string, numbers: number[]): Promise<{ available: boolean; states: Record<number, BranchPrState> }>;
  /** Every PR whose head is one of `heads`, with the base and head a `merged` verdict is checked
   *  against. */
  prsForHeads(repoRoot: string, heads: readonly string[]): Promise<HeadPrs>;
  /** Every PR that contains one of `commits`, under any head name: a task's work pushed under
   *  another branch name, or carried by a later PR. Absent, a branch has only its head's PRs. */
  prsForCommits?(repoRoot: string, commits: readonly string[]): Promise<CommitPrs>;
  /** The repository's open PRs from its own branches, in one listing: the PRs of branches outside
   *  `cez/*`. Display only. Absent, those rows show no PR. */
  openPrs?(repoRoot: string): Promise<ForgeOpenPullRequests>;
  /** The CI status of each PR in `numbers` that has one. A PR without checks, and every PR of a
   *  failed or unavailable query, is left out: no status, never "failing". Display only. */
  prChecks?(repoRoot: string, numbers: readonly number[]): Promise<Record<number, BranchPrChecks>>;
}

function prStateOf(status: ReferenceStatus): BranchPrState {
  if (status === 'merged') return 'merged';
  if (status === 'closed') return 'closed';
  if (status === 'draft') return 'draft';
  return 'open';
}

/** At most four forge reads of branch classification run at once. */
export const branchReadQueue = readQueue(4);

/** States of created PRs through a client's ref-status cache, in bounded batches. */
export async function clientPrStates(
  client: Pick<ForgeProjectClient, 'refStatus'>, numbers: number[],
): Promise<{ available: boolean; states: Record<number, BranchPrState> }> {
  const states: Record<number, BranchPrState> = {};
  if (!client.refStatus) return { available: false, states };
  // Called on the client, so a client that keeps its state on `this` works.
  const reader = client as Required<Pick<ForgeProjectClient, 'refStatus'>>;
  const batches = await Promise.all(Array.from({ length: Math.ceil(numbers.length / REFERENCE_STATUS_MAX) }, (_, i) =>
    branchReadQueue(() =>
      reader.refStatus({ prs: numbers.slice(i * REFERENCE_STATUS_MAX, (i + 1) * REFERENCE_STATUS_MAX) })
        .catch((err) => {
          if (err instanceof ForgeRateLimitedError) return { available: false as const, reason: err.message, recheckAfterMs: null };
          throw err;
        }))));
  for (const data of batches) {
    if (!data.available) return { available: false, states };
    for (const [n, status] of Object.entries(data.prs)) states[Number(n)] = prStateOf(status);
  }
  return { available: true, states };
}

/** The glyphs a checks answer holds; nothing when the query did not answer. */
function knownChecks(data: Awaited<ReturnType<Required<ForgeProjectClient>['checks']>>): Record<number, BranchPrChecks> {
  const out: Record<number, BranchPrChecks> = {};
  if (!data.available) return out;
  for (const [n, glyph] of Object.entries(data.checks)) if (glyph) out[Number(n)] = glyph;
  return out;
}

/**
 * The branch forge of a project's matched forge: created-PR states from its `refStatus`, head PRs
 * from its `branchPullRequests`, commit PRs from its `commitPullRequests`, open PRs from its `openPullRequests`, CI status from its `checks`. A project without a forge, or a forge without the method,
 * answers unavailable, and the classifier falls back to ancestry.
 */
export function projectBranchForge(resolve: ProjectForgeResolver): BranchForge {
  return {
    async loginKey(repoRoot) {
      return githubCallLogin((await resolve(repoRoot))?.login ?? HOST_LOGIN).key;
    },
    async prStates(repoRoot, numbers) {
      if (numbers.length === 0) return { available: true, states: {} };
      const projectForge = await resolve(repoRoot);
      return projectForge ? clientPrStates(projectForge.client, numbers) : { available: false, states: {} };
    },
    async prsForHeads(repoRoot, heads) {
      if (heads.length === 0) return { available: true, prs: [], incomplete: new Set() };
      const client = (await resolve(repoRoot))?.client;
      return client?.branchPullRequests ? client.branchPullRequests(heads) : { available: false, prs: [], incomplete: new Set(heads) };
    },
    async prsForCommits(repoRoot, commits) {
      const client = commits.length > 0 ? (await resolve(repoRoot))?.client : undefined;
      // Extra evidence only: a forge without the lookup leaves each branch its head's PRs.
      return client?.commitPullRequests ? client.commitPullRequests(commits) : { available: true, prs: new Map(), incomplete: new Set() };
    },
    async openPrs(repoRoot) {
      const client = (await resolve(repoRoot))?.client;
      const none = { available: false, prs: [] };
      return client?.openPullRequests ? client.openPullRequests().catch(() => none) : none;
    },
    async prChecks(repoRoot, numbers) {
      const client = (await resolve(repoRoot))?.client;
      if (numbers.length === 0 || !client?.checks) return {};
      // One call per CHECKS_MAX numbers: a driver keeps only that many of one call.
      const batches = await Promise.all(Array.from({ length: Math.ceil(numbers.length / CHECKS_MAX) }, (_, i) =>
        client.checks!(numbers.slice(i * CHECKS_MAX, (i + 1) * CHECKS_MAX)).then(knownChecks, () => ({}))));
      return Object.assign({}, ...batches) as Record<number, BranchPrChecks>;
    },
  };
}

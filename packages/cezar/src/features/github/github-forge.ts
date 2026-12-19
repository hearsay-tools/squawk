/**
 * The GitHub driver as a forge definition (spec 2026-11-28-forge-plugin-seam, hearsay-tools/squawk#4471).
 * `index.ts` registers it through the plugin API. It matches `github.com` only.
 */
import { z } from '@hearsay-tools/squawk/plugin';
import type { ForgeDefinition, ForgeProjectClient, ForgePullRequest, ForgePullRequestIdentity, ForgeRemote } from '../../core/forge-registry.ts';
import { gh } from '../../server/github-cli.ts';
import { githubRequestGate } from '../../core/github-request-gate.ts';
import { createGithubDriver, type GithubRepoRef } from './github.ts';
import type { ForgeDriver } from './types.ts';
import { githubBranchForge } from './github-branch-forge.ts';
import { githubCacheContextKey } from './github-cache-context.ts';
import { lookupMergedPullRequests } from './github-mutations.ts';
import { createGithubPullRequest } from './github-create-pr.ts';
import { GithubCiClient, githubPrWaitMethods } from './ci-wait/github.ts';

const GITHUB_HOST = 'github.com';
const NAME = '[A-Za-z0-9_.-]+';
const PULL_PATH = new RegExp(`^/(${NAME})/(${NAME})/pull/([1-9][0-9]*)/?$`);
const READ_TIMEOUT_MS = 15_000;

const pullRequestViewSchema = z.object({
  state: z.string(),
  headRefOid: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  mergedAt: z.string().nullish(),
});

/** `https://github.com/<owner>/<repo>/pull/<n>` to its identity, or null. */
export function parseGithubPullRequestUrl(value: string): ForgePullRequestIdentity | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== GITHUB_HOST || url.port || url.username || url.password) return null;
  const match = PULL_PATH.exec(url.pathname);
  return match ? { host: GITHUB_HOST, owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null;
}

function pullRequestUrl({ owner, repo, number }: ForgePullRequestIdentity): string {
  return `https://${GITHUB_HOST}/${owner}/${repo}/pull/${number}`;
}

const PR_STATES: Record<string, ForgePullRequest['state']> = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' };

async function readPullRequest(identity: ForgePullRequestIdentity, signal?: AbortSignal): Promise<ForgePullRequest> {
  const args = ['pr', 'view', pullRequestUrl(identity), '--json', 'state,headRefOid,headRefName,baseRefName,mergedAt'];
  // A PR URL names its repository, so gh needs no repository checkout as its working folder.
  const out = await githubRequestGate.run(() => gh(process.cwd(), args, READ_TIMEOUT_MS, signal), signal ? { signal } : {});
  const view = pullRequestViewSchema.parse(JSON.parse(out));
  return {
    state: PR_STATES[view.state.toUpperCase()] ?? 'open',
    headSha: view.headRefOid,
    headRef: view.headRefName,
    baseRef: view.baseRefName,
    ...(view.mergedAt ? { mergedAt: view.mergedAt } : {}),
  };
}

/** Builds the GitHub driver of one checkout; a test passes a fake. */
export type GithubDriverFactory = (repoRoot: string, repoRef: GithubRepoRef | null) => ForgeDriver;

function openProject(driverFactory: GithubDriverFactory, { repoRoot, remote }: { repoRoot: string; remote: ForgeRemote }): ForgeProjectClient {
  const driver = driverFactory(repoRoot, { owner: remote.owner, repo: remote.repo });
  return {
    cacheContextKey: () => githubCacheContextKey(repoRoot, remote),
    detect: () => driver.detect(),
    detectCached: () => driver.detectCached(),
    webUrl: (kind, ref) => driver.viewUrl(kind, ref),
    createPullRequest: input => createGithubPullRequest(repoRoot, input),
    pullRequestComments: (number, options) => driver.comments('pr', number, options),
    issueComments: (number, options) => driver.comments('issue', number, options),
    discoverRepository: signal => driver.discoverRepository(signal),
    resolveRepository: signal => driver.resolveRepository(signal),
    list: options => driver.list(options),
    item: (kind, number, options) => driver.item(kind, number, options),
    commentCounts: (kind, numbers, options) => driver.commentCounts(kind, numbers, options),
    checks: (numbers, options) => driver.checks(numbers, options),
    refStatus: (input, options) => driver.refStatus(input, options),
    cachedRefStatuses: numbers => driver.cachedRefStatuses(numbers),
    branchPushed: numbers => driver.branchPushed(numbers),
    branchPullRequests: heads => githubBranchForge.prsForHeads(repoRoot, heads),
    commitPullRequests: commits => githubBranchForge.prsForCommits(repoRoot, commits),
    openPullRequests: () => githubBranchForge.openPrs(repoRoot),
    ...optionalDriverMembers(driver),
  };
}

/** The driver's optional members, bound, so a fake driver without one leaves it out. */
function optionalDriverMembers(driver: ForgeDriver): Partial<ForgeProjectClient> {
  const { searchItems, viewItem, prDiff, prMergeState, readyPR, mergePR, enqueuePR, enableAutoMerge } = driver;
  return {
    ...(searchItems ? { searchItems: searchItems.bind(driver) } : {}),
    ...(viewItem ? { viewItem: viewItem.bind(driver) } : {}),
    ...(prDiff ? { prDiff: prDiff.bind(driver) } : {}),
    ...(prMergeState ? { prMergeState: prMergeState.bind(driver) } : {}),
    ...(readyPR ? { readyPR: readyPR.bind(driver) } : {}),
    ...(mergePR ? { mergePR: mergePR.bind(driver) } : {}),
    ...(enqueuePR ? { enqueuePR: enqueuePR.bind(driver) } : {}),
    ...(enableAutoMerge ? { enableAutoMerge: enableAutoMerge.bind(driver) } : {}),
  };
}

/** The GitHub forge definition. Production registers `githubForge`; a test may pass a fake driver. */
export function createGithubForge(driverFactory: GithubDriverFactory = createGithubDriver): ForgeDefinition {
  return {
    id: 'github',
    label: 'GitHub',
    matchRemote: ({ host }) => host === GITHUB_HOST,
    parsePullRequestUrl: parseGithubPullRequestUrl,
    pullRequestUrl,
    readPullRequest,
    // The lookup names each repository in its query; the working folder only keys gh's context.
    mergedPullRequests: (identities, signal) => lookupMergedPullRequests(process.cwd(), identities, signal),
    open: input => openProject(driverFactory, input),
    // PR waits keep the native `gh pr checks --watch`, the GraphQL checks query and the request gate.
    ...githubPrWaitMethods(() => new GithubCiClient({ gate: githubRequestGate })),
  };
}

export const githubForge: ForgeDefinition = createGithubForge();

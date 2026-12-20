/**
 * The GitHub driver as a forge definition (spec 2026-11-28-forge-plugin-seam, hearsay-tools/squawk#4471).
 * `index.ts` registers it through the plugin API. It matches `github.com` only.
 */
import {
  z,
  type ForgeDefinition,
  type ForgePullRequest,
  type ForgePullRequestIdentity,
} from '@hearsay-tools/squawk/plugin';
import { githubRequestGate } from '../../core/github-request-gate.ts';
import { gh } from './github-cli.ts';
import { createGithubProjectClient } from './github.ts';
import { lookupMergedPullRequests } from './github-mutations.ts';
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

/** Builds the GitHub project client of one checkout; a test passes a custom factory. */
export type GithubProjectClientFactory = ForgeDefinition['open'];

/** The GitHub forge definition. Production registers `githubForge`; a test may pass a custom client factory. */
export function createGithubForge(open: GithubProjectClientFactory = createGithubProjectClient): ForgeDefinition {
  return {
    id: 'github',
    label: 'GitHub',
    matchRemote: ({ host }) => host === GITHUB_HOST,
    parsePullRequestUrl: parseGithubPullRequestUrl,
    pullRequestUrl,
    readPullRequest,
    // The lookup names each repository in its query; the working folder only keys gh's context.
    mergedPullRequests: (identities, signal) => lookupMergedPullRequests(process.cwd(), identities, signal),
    open,
    // PR waits keep the native `gh pr checks --watch`, the GraphQL checks query and the request gate.
    ...githubPrWaitMethods(() => new GithubCiClient({ gate: githubRequestGate })),
  };
}

export const githubForge: ForgeDefinition = createGithubForge();

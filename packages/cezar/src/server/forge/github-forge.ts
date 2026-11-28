/**
 * The GitHub driver as a forge definition (spec 2026-11-28-forge-plugin-seam, hearsay-tools/squawk#4471).
 * `built-in-forges.ts` registers it until `features/github/` does (S5). It matches `github.com` only.
 */
import { z } from 'zod';
import type { ForgeDefinition, ForgeProjectClient, ForgePullRequest, ForgePullRequestIdentity, ForgeRemote } from '../../core/forge-registry.ts';
import { gh } from './github-cli.ts';
import { githubRequestGate } from './github-request-gate.ts';
import { createGithubDriver, refNumberFromUrl } from './github.ts';
import { lookupMergedPullRequests } from './github-mutations.ts';
import { createGithubPullRequest } from './draft-pr.ts';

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

function openProject({ repoRoot, remote }: { repoRoot: string; remote: ForgeRemote }): ForgeProjectClient {
  const driver = createGithubDriver(repoRoot, { owner: remote.owner, repo: remote.repo });
  return {
    detect: () => driver.detect(),
    webUrl: (kind, ref) => driver.viewUrl(kind, ref),
    createPullRequest: async input => {
      const outcome = await createGithubPullRequest(repoRoot, input);
      const number = outcome.ok ? refNumberFromUrl(outcome.url) : null;
      // A new PR changes the branch's cached status, as `ForgeDriver.createPR` does.
      if (number !== null) driver.branchPushed([number]);
      return outcome;
    },
    pullRequestComments: (number, options) => driver.comments('pr', number, options),
  };
}

export const githubForge: ForgeDefinition = {
  id: 'github',
  label: 'GitHub',
  matchRemote: ({ host }) => host === GITHUB_HOST,
  parsePullRequestUrl: parseGithubPullRequestUrl,
  pullRequestUrl,
  readPullRequest,
  // The lookup names each repository in its query; the working folder only keys gh's context.
  mergedPullRequests: (identities, signal) => lookupMergedPullRequests(process.cwd(), identities, signal),
  open: openProject,
};

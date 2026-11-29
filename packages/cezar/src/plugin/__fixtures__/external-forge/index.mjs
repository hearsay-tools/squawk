// A host forge plugin as an operator would drop it into `<config>/plugins/`: plain JS, no build
// step and no import from Squawk. It serves one custom host, its pull request URLs use the
// `/pulls/N` path, and it keeps its pull requests in memory, so it needs no network. It has only
// the required members of a forge definition: no checks, no merge progress, no merge.
import { execFileSync } from 'node:child_process';

export const FORGE_ID = 'ext-forge';
export const FORGE_HOST = 'forge.example.org';

/** Pull requests by `owner/repo#number`. */
const pulls = new Map();
const keyOf = ({ owner, repo, number }) => `${owner}/${repo}#${number}`.toLowerCase();
const pullRequestUrl = ({ owner, repo, number }) => `https://${FORGE_HOST}/${owner}/${repo}/pulls/${number}`;
const PR_URL = /^https:\/\/forge\.example\.org\/([^/]+)\/([^/]+)\/pulls\/([1-9][0-9]*)$/;

function pullRequest(identity) {
  const pr = pulls.get(keyOf(identity));
  if (!pr) throw new Error(`${FORGE_ID}: no pull request ${keyOf(identity)}`);
  return pr;
}

function open({ repoRoot, remote }) {
  return {
    detect: async () => ({ available: true }),
    webUrl: (kind, ref) => {
      const root = `https://${FORGE_HOST}/${remote.owner}/${remote.repo}`;
      if (kind === 'repo') return root;
      if (kind === 'pr') return `${root}/pulls/${ref}`;
      if (kind === 'issue') return `${root}/issues/${ref}`;
      if (kind === 'branch') return `${root}/src/branch/${ref}`;
      return `${root}/commit/${ref}`;
    },
    // Squawk pushed `branch` before this call; the forge records the PR on that head.
    createPullRequest: async ({ branch, base, title, body, draft }) => {
      const number = pulls.size + 1;
      const headSha = execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: repoRoot, encoding: 'utf8' }).trim();
      const identity = { owner: remote.owner, repo: remote.repo, number };
      pulls.set(keyOf(identity), {
        ...identity, title, body, draft, state: 'open', headSha, headRef: branch, baseRef: base ?? 'main',
        comments: [{ id: number * 100 + 1, author: 'reviewer', createdAt: '2026-11-29T09:00:00.000Z', body: 'Looks good once CI passes.', kind: 'review', url: `${pullRequestUrl(identity)}#review-1` }],
      });
      return { ok: true, url: pullRequestUrl(identity) };
    },
    pullRequestComments: async (number) => ({
      available: true,
      comments: pullRequest({ owner: remote.owner, repo: remote.repo, number }).comments,
    }),
  };
}

export const forge = {
  id: FORGE_ID,
  label: 'External Forge',
  matchRemote: ({ host }) => host === FORGE_HOST,
  parsePullRequestUrl: (url) => {
    const match = PR_URL.exec(url);
    return match ? { host: FORGE_HOST, owner: match[1], repo: match[2], number: Number(match[3]) } : null;
  },
  pullRequestUrl,
  readPullRequest: async (identity) => {
    const { state, headSha, headRef, baseRef, mergedAt } = pullRequest(identity);
    return { state, headSha, headRef, baseRef, ...(mergedAt ? { mergedAt } : {}) };
  },
  mergedPullRequests: async (identities) => identities.flatMap((identity) => {
    const pr = pulls.get(keyOf(identity));
    return pr?.state === 'merged' ? [{ ...identity, mergedAt: pr.mergedAt }] : [];
  }),
  open,
  // The test's hands on the forge's side; Squawk reads no member it does not know.
  pullRequests: () => [...pulls.values()],
  merge: (identity, mergedAt) => { Object.assign(pullRequest(identity), { state: 'merged', mergedAt }); },
};

export default function setup(api) {
  api.registerForge(forge);
}

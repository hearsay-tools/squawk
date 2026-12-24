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
import type { ForgeLogin, ForgeLoginEnvironment, ForgeLoginIdentity } from '@hearsay-tools/squawk/plugin';
import { gh } from './github-cli.ts';
import { createGithubProjectClient } from './github.ts';
import { lookupMergedPullRequests } from './github-mutations.ts';
import { GithubCiClient, githubPrWaitMethods } from './ci-wait/github.ts';

const GITHUB_HOST = 'github.com';
const NAME = '[A-Za-z0-9_.-]+';
const PULL_PATH = new RegExp(`^/(${NAME})/(${NAME})/pull/([1-9][0-9]*)/?$`);
const READ_TIMEOUT_MS = 15_000;

function loginEnvironment(configDir: string, gitDir: string, route: 'host' | 'direct'): ForgeLoginEnvironment {
  const entries: Array<[string, string]> = [
    ['credential.helper', ''],
    ['credential.helper', '!gh auth git-credential'],
    ['credential.https://github.com.username', ''],
    ['http.https://github.com/.extraheader', ''],
    ['url.https://github.com/.insteadOf', 'git@github.com:'],
    ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
    ['url.https://github.com/.insteadOf', 'ssh://git@github.com:22/'],
    ['commit.gpgsign', 'false'],
  ];
  const env: Record<string, string | undefined> = {
    GH_CONFIG_DIR: configDir,
    GH_HOST: undefined,
    GH_TOKEN: '',
    GITHUB_TOKEN: '',
    GIT_AUTHOR_NAME: undefined,
    GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_NAME: undefined,
    GIT_COMMITTER_EMAIL: undefined,
  };
  if (route === 'direct') {
    const noProxy = [process.env.NO_PROXY, process.env.no_proxy, 'github.com', 'api.github.com', 'raw.githubusercontent.com']
      .filter(Boolean).join(',');
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
  }
  // Preserve the host's config entries. Git applies later entries last, so the
  // login must append its overrides instead of replacing the host configuration.
  const hostEnv = globalThis.process.env;
  const hostCount = Number(hostEnv.GIT_CONFIG_COUNT ?? 0);
  if (Number.isInteger(hostCount) && hostCount > 0) {
    env.GIT_CONFIG_COUNT = String(hostCount);
    for (let index = 0; index < hostCount; index += 1) {
      const key = Reflect.get(hostEnv, `GIT_CONFIG_KEY_${index}`) as string | undefined;
      const value = Reflect.get(hostEnv, `GIT_CONFIG_VALUE_${index}`) as string | undefined;
      if (key !== undefined) env[`GIT_CONFIG_KEY_${index}`] = key;
      if (value !== undefined) env[`GIT_CONFIG_VALUE_${index}`] = value;
    }
  }
  for (const [key, value] of entries) {
    const index = Number(env.GIT_CONFIG_COUNT ?? 0);
    env.GIT_CONFIG_COUNT = String(index + 1);
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return { env };
}

const githubLogin: ForgeLogin = {
  environment: loginEnvironment,
  async whoAmI(environment): Promise<ForgeLoginIdentity> {
    const raw = await gh(process.cwd(), ['api', 'graphql', '-f', 'query=query { viewer { login databaseId } }'], READ_TIMEOUT_MS, undefined, environment);
    const payload = JSON.parse(raw) as { data?: { viewer?: { login?: unknown; databaseId?: unknown } } };
    const login = payload.data?.viewer?.login;
    const id = payload.data?.viewer?.databaseId;
    if (typeof login !== 'string' || typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
      throw new Error('GitHub login verification returned no account identity');
    }
    return { login, id };
  },
};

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
    login: githubLogin,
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

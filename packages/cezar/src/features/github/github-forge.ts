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
import { githubCallLogin, HOST_LOGIN, overlaidEnv, runGh, runGithubRequest } from '../../core/github-request-gate.ts';
import type { ForgeLogin, ForgeLoginApp, ForgeProjectLogin, ForgeLoginEnvironment, ForgeLoginIdentity } from '@hearsay-tools/squawk/plugin';
import { gh, githubContext, type GithubProject } from './github-cli.ts';
import { createGithubAppClient } from './github-app.ts';
import { createGithubProjectClient } from './github.ts';
import { lookupMergedPullRequests } from './github-mutations.ts';
import { GithubCiClient, githubPrWaitMethods } from './ci-wait/github.ts';

const GITHUB_HOST = 'github.com';
const NAME = '[A-Za-z0-9_.-]+';
const PULL_PATH = new RegExp(`^/(${NAME})/(${NAME})/pull/([1-9][0-9]*)/?$`);
const READ_TIMEOUT_MS = 15_000;

function loginEnvironment(configDir: string, route: 'host' | 'direct', base: Readonly<NodeJS.ProcessEnv>): ForgeLoginEnvironment {
  const hosts = [GITHUB_HOST, `.${GITHUB_HOST}`].join(',');
  const noProxy = [base.NO_PROXY ?? base.no_proxy, hosts].filter(Boolean).join(',');
  return {
    env: {
      GH_CONFIG_DIR: configDir,
      // gh reads an empty token or host as not set.
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
      GH_HOST: '',
      ...(route === 'direct' ? { NO_PROXY: noProxy, no_proxy: noProxy } : {}),
    },
    gitConfig: [
      ['credential.helper', ''],
      ['credential.helper', '!gh auth git-credential'],
      ['credential.https://github.com.username', ''],
      ['http.https://github.com/.extraheader', ''],
      ['url.https://github.com/.insteadOf', 'git@github.com:'],
      ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
      ['url.https://github.com/.insteadOf', 'ssh://git@github.com:22/'],
    ],
  };
}

const githubLogin: Omit<ForgeLogin, 'app'> = {
  environment: loginEnvironment,
  async whoAmI(environment): Promise<ForgeLoginIdentity> {
    const raw = await runGh(githubCallLogin(HOST_LOGIN), ['api', 'graphql', '-f', 'query=query { viewer { login databaseId } }'], {
      cwd: process.cwd(), timeout: READ_TIMEOUT_MS, env: overlaidEnv(process.env, environment.env),
    });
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

/** A project for a read that names its repository in the request: the working folder only keys gh's context. */
const anyRepository = (login: ForgeProjectLogin = HOST_LOGIN): GithubProject => ({ repoRoot: process.cwd(), login });

async function readPullRequest(identity: ForgePullRequestIdentity, signal?: AbortSignal, projectLogin?: ForgeProjectLogin): Promise<ForgePullRequest> {
  const args = ['pr', 'view', pullRequestUrl(identity), '--json', 'state,headRefOid,headRefName,baseRefName,mergedAt'];
  const project = anyRepository(projectLogin);
  const context = githubContext(project);
  const out = await runGithubRequest(context.login, login => gh(project.repoRoot, args, READ_TIMEOUT_MS, signal, { ...context, login }), signal ? { signal } : {});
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

/** The GitHub forge definition. Production registers `githubForge`; a test may pass a custom client factory, and a client for a GitHub App server of its own. */
export function createGithubForge(open: GithubProjectClientFactory = createGithubProjectClient, app: ForgeLoginApp = createGithubAppClient()): ForgeDefinition {
  return {
    id: 'github',
    label: 'GitHub',
    login: { ...githubLogin, app },
    matchRemote: ({ host }) => host === GITHUB_HOST,
    parsePullRequestUrl: parseGithubPullRequestUrl,
    pullRequestUrl,
    readPullRequest,
    mergedPullRequests: (identities, signal, login) => lookupMergedPullRequests(anyRepository(login), identities, signal),
    open,
    // PR waits keep the native `gh pr checks --watch`, the GraphQL checks query and the request gate.
    ...githubPrWaitMethods(login => new GithubCiClient({ login })),
  };
}

export const githubForge: ForgeDefinition = createGithubForge();

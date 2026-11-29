import type {
  ForgeCreatePullRequestInput,
  ForgeCreatePullRequestOutcome,
  ForgeDefinition,
  ForgeProjectClient,
  ForgePullRequest,
  ForgePullRequestIdentity,
  ForgeRemote,
} from '../core/forge-registry.ts';
import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract/runs';
import { createGithubForge, type GithubDriverFactory } from '../features/github/github-forge.ts';
import { createGithubDriver } from '../features/github/github.ts';
import type { ProjectForge, ProjectForgeResolver } from './project-forge.ts';

/** The remote a test project's GitHub forge answers for. */
export const TEST_GITHUB_REMOTE: ForgeRemote = { host: 'github.com', owner: 'open-mercato', repo: 'demo' };
/** The host of the fake forge. */
export const FAKE_FORGE_HOST = 'git.example.com';
export const FAKE_FORGE_REMOTE: ForgeRemote = { host: FAKE_FORGE_HOST, owner: 'o', repo: 'r' };

/** A resolver that answers every root with `forge`, opened on `remote`. */
export function projectForgeOf(forge: ForgeDefinition, remote: ForgeRemote = TEST_GITHUB_REMOTE): ProjectForgeResolver {
  return async (repoRoot) => openedForge(forge, repoRoot, remote);
}

export function openedForge(forge: ForgeDefinition, repoRoot: string, remote: ForgeRemote): ProjectForge {
  return { forge, remote, client: forge.open({ repoRoot, remote }) };
}

/**
 * The GitHub forge for every root, whatever its remote: the server tests' replacement for the
 * GitHub driver injection. A test passes a fake driver factory; the default is the real driver.
 */
export function githubProjectForge(driverFactory: GithubDriverFactory = createGithubDriver, remote: ForgeRemote = TEST_GITHUB_REMOTE): ProjectForgeResolver {
  return projectForgeOf(createGithubForge(driverFactory), remote);
}

/** A PR the fake forge holds. */
export interface FakePullRequest extends ForgePullRequest { number: number }

export interface FakeForge extends ForgeDefinition {
  /** PRs by number, on `FAKE_FORGE_REMOTE`. */
  readonly pulls: Map<number, FakePullRequest>;
  /** Every `createPullRequest` input, in order. */
  readonly created: ForgeCreatePullRequestInput[];
  /** Every `mergedPullRequests` batch, in order. */
  readonly mergedBatches: ArchivePullRequestIdentity[][];
}

export interface FakeForgeOptions {
  id?: string;
  host?: string;
  /** What `createPullRequest` answers; default a new `/pulls/N` URL. */
  createPullRequest?: (input: ForgeCreatePullRequestInput) => ForgeCreatePullRequestOutcome;
  /** Members to add to every project client (optional methods). */
  client?: Partial<ForgeProjectClient>;
}

/**
 * A forge with only the required members, for a custom host, holding its PRs in memory. Its PR
 * URLs use the `/pulls/N` path.
 */
export function fakeForge(options: FakeForgeOptions = {}): FakeForge {
  const host = options.host ?? FAKE_FORGE_HOST;
  const pulls = new Map<number, FakePullRequest>();
  const created: ForgeCreatePullRequestInput[] = [];
  const mergedBatches: ArchivePullRequestIdentity[][] = [];
  const url = ({ owner, repo, number }: Pick<ForgePullRequestIdentity, 'owner' | 'repo' | 'number'>) => `https://${host}/${owner}/${repo}/pulls/${number}`;
  const parse = (value: string): ForgePullRequestIdentity | null => {
    const match = new RegExp(`^https://${host.replace(/[.:]/g, '\\$&')}/([^/]+)/([^/]+)/pulls/([1-9][0-9]*)$`).exec(value);
    return match ? { host, owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null;
  };
  const open = ({ remote }: { repoRoot: string; remote: ForgeRemote }): ForgeProjectClient => ({
    detect: async () => ({ available: true }),
    webUrl: (_kind, ref) => `https://${host}/${remote.owner}/${remote.repo}/${String(ref)}`,
    createPullRequest: async (input) => {
      created.push(input);
      if (options.createPullRequest) return options.createPullRequest(input);
      const number = pulls.size + 1;
      pulls.set(number, { number, state: 'open', headSha: 'a'.repeat(40), headRef: input.branch, baseRef: input.base ?? 'main' });
      return { ok: true, url: url({ owner: remote.owner, repo: remote.repo, number }) };
    },
    pullRequestComments: async (number) => ({
      available: true,
      comments: [{ id: number, author: 'reviewer', createdAt: '2026-11-28T00:00:00.000Z', body: `comment on ${number}`, kind: 'comment', url: url({ ...remote, number }) }],
    }),
    ...options.client,
  });
  return {
    id: options.id ?? 'fake',
    label: 'Fake forge',
    pulls,
    created,
    mergedBatches,
    matchRemote: (remote) => remote.host === host,
    parsePullRequestUrl: parse,
    pullRequestUrl: url,
    readPullRequest: async ({ number }) => {
      const pr = pulls.get(number);
      if (!pr) throw new Error(`no PR ${number}`);
      return pr;
    },
    mergedPullRequests: async (identities) => {
      mergedBatches.push([...identities]);
      return identities.flatMap((identity): MergedPullRequest[] => {
        const pr = pulls.get(identity.number);
        return pr?.state === 'merged' ? [{ ...identity, mergedAt: pr.mergedAt ?? '2026-11-28T00:00:00.000Z' }] : [];
      });
    },
    open,
  };
}

/**
 * The GitHub branch ref status: every PR whose head is one of the branches still in question. It is
 * asked per head, never as one newest-first list, so a branch merged long ago keeps its evidence
 * however many PRs came after it (hearsay-tools/cezarion#2268). A head GitHub did not answer in
 * full is reported, never read as "no PR".
 */
import { z } from '@hearsay-tools/squawk/plugin';
import { productEnv } from '../../core/product-env.ts';
import type { ForgeCommitPullRequests, ForgeOpenPullRequests, ForgeProjectLogin } from '../../core/forge-registry.ts';
import { branchReadQueue, clientPrStates, type BranchForge, type ForgePr } from '../../server/repo-branch-forge.ts';
import { fetchGithubRefStatus } from './github-ref-status.ts';
import { gh, githubContext, runUngated, type GithubContext } from './github-cli.ts';
import { resolveContextRepoHandle } from './github-repo-handle.ts';
import { ghGraphqlArgs, type GraphqlRunner } from './github-shared.ts';

const prNodeSchema = z.object({
  number: z.number(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullable().optional(),
  state: z.string(),
  isDraft: z.boolean().optional(),
});
const headConnectionSchema = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z.array(prNodeSchema),
});
const headReplySchema = z.object({
  data: z.object({ repository: z.record(z.string(), headConnectionSchema.nullable()).nullable() }),
});
// `object` is null for a commit GitHub does not have; a non-commit object has no field at all.
const commitReplySchema = z.object({
  data: z.object({ repository: z.record(z.string(), z.object({ associatedPullRequests: headConnectionSchema.optional() }).nullable()).nullable() }),
});

const openNodeSchema = prNodeSchema.extend({ isCrossRepository: z.boolean() });
const openReplySchema = z.object({
  data: z.object({ repository: z.object({ pullRequests: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(openNodeSchema),
  }) }).nullable() }),
});

/** Open PRs per listing page (GitHub's connection cap), most recently updated first. */
export const OPEN_PRS_PER_LISTING = 100;
/** Pages one listing reads at most: a repository's open PRs, forks included, up to 1,000. */
export const OPEN_PRS_PAGES_MAX = 10;
const OPEN_PRS_QUERY = `query ($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: ${OPEN_PRS_PER_LISTING}, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number url headRefName baseRefName headRefOid mergeCommit { oid } state isDraft isCrossRepository }
    }
  }
}`;

/** The open PRs whose head branch is in the repository itself; a fork's PR can carry any branch
 *  name, so it never stands for a local branch. Every page is read (up to `OPEN_PRS_PAGES_MAX`), so
 *  newer fork PRs never push a local branch's PR out of the listing. A failed or unreadable first
 *  page answers unavailable; a later one ends the listing with what it read. */
export async function fetchOpenPrs(run: GraphqlRunner, owner: string, name: string): Promise<ForgeOpenPullRequests> {
  const prs: ForgePr[] = [];
  let after: string | undefined;
  for (let page = 0; page < OPEN_PRS_PAGES_MAX; page++) {
    const connection = await openPage(run, owner, name, after);
    if (!connection) return page === 0 ? { available: false, prs: [] } : { available: true, prs };
    prs.push(...connection.nodes.filter((node) => !node.isCrossRepository).map(toForgePr));
    if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) break;
    after = connection.pageInfo.endCursor;
  }
  return { available: true, prs };
}

async function openPage(run: GraphqlRunner, owner: string, name: string, after: string | undefined) {
  try {
    const variables: Record<string, string> = { owner, name, ...(after ? { after } : {}) };
    return openReplySchema.parse(JSON.parse(await run(OPEN_PRS_QUERY, variables))).data.repository?.pullRequests ?? null;
  } catch {
    return null;
  }
}

/** Heads per GraphQL query, and PRs per head: GitHub caps a connection page at 100. */
export const HEADS_PER_QUERY = 50;
const PRS_PER_HEAD = 100;
const HEAD_TTL_MS = 60_000;
const HEAD_CACHE_MAX = 20_000;

function headQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `$h${i}: String!`).join(', ');
  const fields = Array.from({ length: count }, (_, i) =>
    `h${i}: pullRequests(headRefName: $h${i}, first: ${PRS_PER_HEAD}, states: [OPEN, CLOSED, MERGED]) { pageInfo { hasNextPage } nodes { number url headRefName baseRefName headRefOid mergeCommit { oid } state isDraft } }`,
  ).join('\n    ');
  return `query ($owner: String!, $name: String!, ${vars}) {\n  repository(owner: $owner, name: $name) {\n    ${fields}\n  }\n}`;
}

function toForgePr(row: z.infer<typeof prNodeSchema>): ForgePr {
  return {
    number: row.number,
    url: row.url,
    headRefName: row.headRefName,
    baseRefName: row.baseRefName,
    headRefOid: row.headRefOid,
    mergeCommitOid: row.mergeCommit?.oid ?? null,
    state: row.state === 'MERGED' ? 'merged' : row.state === 'CLOSED' ? 'closed' : row.isDraft ? 'draft' : 'open',
  };
}

/** One batch of a keyed PR lookup: the keys answered in full, the keys answered in part, and
 *  whether the query failed. */
type LookupBatch = { complete: Map<string, ForgePr[]>; incomplete: string[]; failed: boolean };

/** One query for up to `HEADS_PER_QUERY` heads. A head comes back complete with its PRs, or is
 *  named incomplete; a failed or unreadable reply makes every head of the batch incomplete and
 *  the batch `failed`. */
export async function fetchHeadBatch(
  run: GraphqlRunner,
  owner: string,
  name: string,
  heads: readonly string[],
): Promise<LookupBatch> {
  const variables: Record<string, string> = { owner, name };
  heads.forEach((head, i) => { variables[`h${i}`] = head; });
  const complete = new Map<string, ForgePr[]>();
  let repository: Record<string, z.infer<typeof headConnectionSchema> | null> | null = null;
  try {
    repository = headReplySchema.parse(JSON.parse(await run(headQuery(heads.length), variables))).data.repository;
  } catch {
    // An unreadable reply answers nothing, like no reply.
  }
  // `repository: null` says the handle did not resolve: GitHub answered none of these heads.
  if (!repository) return { complete, incomplete: [...heads], failed: true };
  const found = repository;
  const incomplete: string[] = [];
  heads.forEach((head, i) => {
    const connection = found[`h${i}`];
    if (!connection || connection.pageInfo.hasNextPage) incomplete.push(head);
    else complete.set(head, connection.nodes.map(toForgePr).filter((pr) => pr.headRefName === head));
  });
  return { complete, incomplete, failed: false };
}

/** Commits per GraphQL query, and PRs per commit: a commit sits in a handful of PRs at most. */
export const COMMITS_PER_QUERY = 50;
const PRS_PER_COMMIT = 20;

function commitQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `$c${i}: GitObjectID!`).join(', ');
  const fields = Array.from({ length: count }, (_, i) =>
    `c${i}: object(oid: $c${i}) { ... on Commit { associatedPullRequests(first: ${PRS_PER_COMMIT}) { pageInfo { hasNextPage } nodes { number url headRefName baseRefName headRefOid mergeCommit { oid } state isDraft } } } }`,
  ).join('\n    ');
  return `query ($owner: String!, $name: String!, ${vars}) {\n  repository(owner: $owner, name: $name) {\n    ${fields}\n  }\n}`;
}

/** One query for up to `COMMITS_PER_QUERY` commits: every PR that contains each one, under any
 *  head name. A commit GitHub does not have comes back complete with no PRs. A failed or unreadable
 *  reply makes every commit of the batch incomplete and the batch `failed`. */
export async function fetchCommitBatch(run: GraphqlRunner, owner: string, name: string, commits: readonly string[]): Promise<LookupBatch> {
  const variables: Record<string, string> = { owner, name };
  commits.forEach((commit, i) => { variables[`c${i}`] = commit; });
  const complete = new Map<string, ForgePr[]>();
  let repository: z.infer<typeof commitReplySchema>['data']['repository'] = null;
  try {
    repository = commitReplySchema.parse(JSON.parse(await run(commitQuery(commits.length), variables))).data.repository;
  } catch {
    // An unreadable reply answers nothing, like no reply.
  }
  if (!repository) return { complete, incomplete: [...commits], failed: true };
  const found = repository;
  const incomplete: string[] = [];
  commits.forEach((commit, i) => {
    const connection = found[`c${i}`]?.associatedPullRequests;
    if (connection?.pageInfo.hasNextPage) incomplete.push(commit);
    else complete.set(commit, (connection?.nodes ?? []).map(toForgePr));
  });
  return { complete, incomplete, failed: false };
}

export interface GithubBranchForgeDeps {
  graphql?: (repoRoot: string, context: GithubContext) => GraphqlRunner;
  handle?: (repoRoot: string, context: GithubContext) => Promise<{ owner: string; name: string } | null>;
}

function defaultGraphql(repoRoot: string, context: GithubContext): GraphqlRunner {
  return (query, variables) => runUngated(context, checked => gh(repoRoot, ghGraphqlArgs(query, variables), 30_000, undefined, checked));
}

const openListings = new Map<string, { at: number; answer: Promise<ForgeOpenPullRequests> }>();
const OPEN_LISTING_MAX = 100;

/** A keyed PR lookup's one-minute answers, and the batches in flight, by context (repository and login) and key. */
interface LookupTables { cache: Map<string, { at: number; prs: ForgePr[] }>; flights: Map<string, Promise<LookupBatch>> }

const headTables: LookupTables = { cache: new Map(), flights: new Map() };
const commitTables: LookupTables = { cache: new Map(), flights: new Map() };

/**
 * The PRs of each key: a one-minute cached answer, a batch already in flight for it, or a new
 * batch of at most `perQuery` keys. `open` is called only when some key needs a query; null from it
 * answers null (no repository to ask). `failed` is true when any batch read here failed.
 */
async function lookupKeys(
  tables: LookupTables, context: GithubContext, keys: readonly string[], perQuery: number,
  open: () => Promise<((chunk: string[]) => Promise<LookupBatch>) | null>,
): Promise<{ failed: boolean; found: Map<string, ForgePr[]>; incomplete: Set<string> } | null> {
  const id = (key: string) => `${context.key}\0${key}`;
  const found = new Map<string, ForgePr[]>();
  const misses: string[] = [];
  const now = Date.now();
  for (const key of keys) {
    const hit = tables.cache.get(id(key));
    if (hit && now - hit.at < HEAD_TTL_MS) found.set(key, hit.prs);
    else misses.push(key);
  }
  if (misses.length === 0) return { failed: false, found, incomplete: new Set() };
  const fetchBatch = await open();
  if (!fetchBatch) return null;
  const batches = new Set<Promise<LookupBatch>>();
  const fresh = misses.filter((key) => {
    const flight = tables.flights.get(id(key));
    if (flight) batches.add(flight);
    return !flight;
  });
  for (let i = 0; i < fresh.length; i += perQuery) {
    const chunk = fresh.slice(i, i + perQuery);
    const flight = branchReadQueue(() => fetchBatch(chunk)).then((batch) => {
      for (const [key, prs] of batch.complete) {
        tables.cache.delete(id(key));
        tables.cache.set(id(key), { at: Date.now(), prs });
      }
      while (tables.cache.size > HEAD_CACHE_MAX) tables.cache.delete(tables.cache.keys().next().value as string);
      return batch;
    });
    for (const key of chunk) tables.flights.set(id(key), flight);
    batches.add(flight);
    void flight.finally(() => {
      for (const key of chunk) if (tables.flights.get(id(key)) === flight) tables.flights.delete(id(key));
    });
  }
  const wanted = new Set(keys);
  const incomplete = new Set<string>();
  let failed = false;
  for (const batch of await Promise.all(batches)) {
    failed ||= batch.failed;
    for (const key of batch.incomplete) if (wanted.has(key)) incomplete.add(key);
    for (const [key, prs] of batch.complete) if (wanted.has(key)) found.set(key, prs);
  }
  return { failed, found, incomplete };
}

/** The GitHub branch forge: every listing a branch row reads. */
export type GithubBranchForge = BranchForge & Required<Pick<BranchForge, 'openPrs' | 'prsForCommits'>>;

/** The default forge: the ref-status cache for created PRs, and per-head GraphQL lookups with a
 *  one-minute cache per head. `HSQ_DRY_RUN=1` never shells out. */
export function createGithubBranchForge(login: ForgeProjectLogin, deps: GithubBranchForgeDeps = {}): GithubBranchForge {
  const graphql = deps.graphql ?? defaultGraphql;
  const handleOf = deps.handle ?? ((root: string, context: GithubContext) => resolveContextRepoHandle(root, context));
  return {
    prStates: (repoRoot, numbers) => clientPrStates({ refStatus: (input, opts) => fetchGithubRefStatus({ repoRoot, login }, input, opts) }, numbers),
    openPrs(repoRoot) {
      if (productEnv('DRY_RUN') === '1') return Promise.resolve({ available: true, prs: [] });
      const context = githubContext({ repoRoot, login });
      const { key } = context;
      const hit = openListings.get(key);
      if (hit && Date.now() - hit.at < HEAD_TTL_MS) return hit.answer;
      const answer = branchReadQueue(async () => {
        const handle = await handleOf(repoRoot, context).catch(() => null);
        return handle ? fetchOpenPrs(graphql(repoRoot, context), handle.owner, handle.name) : { available: false, prs: [] };
      });
      openListings.delete(key);
      openListings.set(key, { at: Date.now(), answer });
      // A failed listing is asked again on the next refresh.
      void answer.then((result) => { if (!result.available && openListings.get(key)?.answer === answer) openListings.delete(key); });
      while (openListings.size > OPEN_LISTING_MAX) openListings.delete(openListings.keys().next().value as string);
      return answer;
    },
    async prsForHeads(repoRoot, heads) {
      const wanted = [...new Set(heads)];
      if (productEnv('DRY_RUN') === '1' || wanted.length === 0) return { available: true, prs: [], incomplete: new Set() };
      const context = githubContext({ repoRoot, login });
      const answer = await lookupKeys(headTables, context, wanted, HEADS_PER_QUERY, () => batchFetcher(repoRoot, context, fetchHeadBatch));
      if (!answer) return { available: false, prs: [], incomplete: new Set(wanted) };
      return { available: !answer.failed, prs: [...answer.found.values()].flat(), incomplete: answer.incomplete };
    },
    async prsForCommits(repoRoot, commits): Promise<ForgeCommitPullRequests> {
      const wanted = [...new Set(commits)];
      if (productEnv('DRY_RUN') === '1' || wanted.length === 0) return { available: true, prs: new Map(), incomplete: new Set() };
      const context = githubContext({ repoRoot, login });
      const answer = await lookupKeys(commitTables, context, wanted, COMMITS_PER_QUERY, () => batchFetcher(repoRoot, context, fetchCommitBatch));
      if (!answer) return { available: false, prs: new Map(), incomplete: new Set(wanted) };
      return { available: !answer.failed, prs: answer.found, incomplete: answer.incomplete };
    },
  };

  /** A batch query bound to the repository's handle, or null when the handle does not resolve. */
  async function batchFetcher(repoRoot: string, context: GithubContext, fetch: typeof fetchHeadBatch) {
    const handle = await handleOf(repoRoot, context).catch(() => null);
    if (!handle) return null;
    const run = graphql(repoRoot, context);
    return (chunk: string[]) => fetch(run, handle.owner, handle.name, chunk);
  }
}

/** Test-only: forget cached per-head answers. */
export function __clearPrListCacheForTests(): void {
  for (const tables of [headTables, commitTables]) {
    tables.cache.clear();
    tables.flights.clear();
  }
  openListings.clear();
}

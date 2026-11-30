/**
 * The GitHub branch ref status: every PR whose head is one of the branches still in question. It is
 * asked per head, never as one newest-first list, so a branch merged long ago keeps its evidence
 * however many PRs came after it (hearsay-tools/cezarion#2268). A head GitHub did not answer in
 * full is reported, never read as "no PR".
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { productEnv } from '../../core/product-env.ts';
import type { ForgeOpenPullRequests } from '../../core/forge-registry.ts';
import { branchReadQueue, clientPrStates, type BranchForge, type ForgePr } from '../../server/repo-branch-forge.ts';
import { ghGraphqlArgs, resolveRepoHandle, type GraphqlRunner, createGithubDriver } from './github.ts';

const exec = promisify(execFile);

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

/** One query for up to `HEADS_PER_QUERY` heads. A head comes back complete with its PRs, or is
 *  named incomplete; a failed or unreadable reply makes every head of the batch incomplete and
 *  the batch `failed`. */
export async function fetchHeadBatch(
  run: GraphqlRunner,
  owner: string,
  name: string,
  heads: readonly string[],
): Promise<{ complete: Map<string, ForgePr[]>; incomplete: string[]; failed: boolean }> {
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

export interface GithubBranchForgeDeps {
  graphql?: (repoRoot: string) => GraphqlRunner;
  handle?: (repoRoot: string) => Promise<{ owner: string; name: string } | null>;
}

function defaultGraphql(repoRoot: string): GraphqlRunner {
  return async (query, variables) => {
    const { stdout } = await exec('gh', ghGraphqlArgs(query, variables), { cwd: repoRoot, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  };
}

const openListings = new Map<string, { at: number; answer: Promise<ForgeOpenPullRequests> }>();
const OPEN_LISTING_MAX = 100;

const headFlights = new Map<string, Promise<Awaited<ReturnType<typeof fetchHeadBatch>>>>();
const headCache = new Map<string, { at: number; prs: ForgePr[] }>();

/** The default forge: the ref-status cache for created PRs, and per-head GraphQL lookups with a
 *  one-minute cache per head. `CEZ_DRY_RUN=1` never shells out. */
/** The GitHub branch forge: every listing a branch row reads. */
export type GithubBranchForge = BranchForge & Required<Pick<BranchForge, 'openPrs'>>;

export function createGithubBranchForge(deps: GithubBranchForgeDeps = {}): GithubBranchForge {
  const graphql = deps.graphql ?? defaultGraphql;
  const handleOf = deps.handle ?? ((root: string) => resolveRepoHandle(root));
  return {
    prStates: (repoRoot, numbers) => clientPrStates(createGithubDriver(repoRoot, null), numbers),
    openPrs(repoRoot) {
      if (productEnv('DRY_RUN') === '1') return Promise.resolve({ available: true, prs: [] });
      const hit = openListings.get(repoRoot);
      if (hit && Date.now() - hit.at < HEAD_TTL_MS) return hit.answer;
      const answer = branchReadQueue(async () => {
        const handle = await handleOf(repoRoot).catch(() => null);
        return handle ? fetchOpenPrs(graphql(repoRoot), handle.owner, handle.name) : { available: false, prs: [] };
      });
      openListings.delete(repoRoot);
      openListings.set(repoRoot, { at: Date.now(), answer });
      // A failed listing is asked again on the next refresh.
      void answer.then((result) => { if (!result.available && openListings.get(repoRoot)?.answer === answer) openListings.delete(repoRoot); });
      while (openListings.size > OPEN_LISTING_MAX) openListings.delete(openListings.keys().next().value as string);
      return answer;
    },
    async prsForHeads(repoRoot, heads) {
      const wanted = [...new Set(heads)];
      if (productEnv('DRY_RUN') === '1' || wanted.length === 0) return { available: true, prs: [], incomplete: new Set() };
      const prs: ForgePr[] = [];
      const misses: string[] = [];
      const now = Date.now();
      for (const head of wanted) {
        const hit = headCache.get(`${repoRoot}\0${head}`);
        if (hit && now - hit.at < HEAD_TTL_MS) prs.push(...hit.prs);
        else misses.push(head);
      }
      if (misses.length === 0) return { available: true, prs, incomplete: new Set() };
      const handle = await handleOf(repoRoot).catch(() => null);
      if (!handle) return { available: false, prs: [], incomplete: new Set(wanted) };
      const run = graphql(repoRoot);
      const incomplete = new Set<string>();
      let failed = false;
      const batches = new Set<Promise<Awaited<ReturnType<typeof fetchHeadBatch>>>>();
      const fresh = misses.filter((head) => {
        const flight = headFlights.get(`${repoRoot}\0${head}`);
        if (flight) batches.add(flight);
        return !flight;
      });
      for (let i = 0; i < fresh.length; i += HEADS_PER_QUERY) {
        const chunk = fresh.slice(i, i + HEADS_PER_QUERY);
        const flight = branchReadQueue(() => fetchHeadBatch(run, handle.owner, handle.name, chunk)).then((batch) => {
          for (const [head, found] of batch.complete) {
            headCache.delete(`${repoRoot}\0${head}`);
            headCache.set(`${repoRoot}\0${head}`, { at: Date.now(), prs: found });
          }
          while (headCache.size > HEAD_CACHE_MAX) headCache.delete(headCache.keys().next().value as string);
          return batch;
        });
        for (const head of chunk) headFlights.set(`${repoRoot}\0${head}`, flight);
        batches.add(flight);
        void flight.finally(() => {
          for (const head of chunk) if (headFlights.get(`${repoRoot}\0${head}`) === flight) headFlights.delete(`${repoRoot}\0${head}`);
        });
      }
      for (const batch of await Promise.all(batches)) {
        failed ||= batch.failed;
        for (const head of batch.incomplete) if (wanted.includes(head)) incomplete.add(head);
        for (const [head, found] of batch.complete) {
          if (wanted.includes(head)) prs.push(...found);
        }
      }
      return { available: !failed, prs, incomplete };
    },
  };
}

export const githubBranchForge: GithubBranchForge = createGithubBranchForge();

/** Test-only: forget cached per-head answers. */
export function __clearPrListCacheForTests(): void {
  headCache.clear();
  openListings.clear();
  headFlights.clear();
}

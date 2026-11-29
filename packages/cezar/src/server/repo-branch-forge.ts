import { readQueue } from './bounded-read-cache.ts';
import { productEnv } from '../core/product-env.ts';
/**
 * What branch classification asks GitHub: the states of the PRs runs created, and every PR whose
 * head is one of the branches still in question. The second is asked per head, never as one
 * newest-first list, so a branch merged long ago keeps its evidence however many PRs came after it
 * (hearsay-tools/cezarion#2268). A head GitHub did not answer in full is reported, never read as
 * "no PR".
 */
import { z } from 'zod';
import type { BranchPrState } from '@open-mercato/cezar-contract';
import { ghGraphqlArgs, resolveRepoHandle, type GraphqlRunner } from './forge/github.ts';
import { createGithubDriver, GH_REF_STATUS_MAX, type ReferenceStatus } from './forge/index.ts';
import type { ForgeBranchPullRequest, ForgeHeadPullRequests, ForgeProjectClient } from '../core/forge-registry.ts';
import { resolveProjectForge, type ProjectForgeResolver } from './project-forge.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export type ForgePr = ForgeBranchPullRequest;

/** The PRs of some heads. `incomplete` names each head whose PRs GitHub did not return in full:
 *  its batch failed, or it has more PRs than one page holds. `available` is false once any batch
 *  failed: GitHub did not answer, which a classification must report as unknown PR state. */
export type HeadPrs = ForgeHeadPullRequests;

/**
 * What the classifier asks GitHub. Both calls degrade to `available: false` instead of throwing;
 * the classifier then falls back to ancestry and reports `prStateKnown: false`.
 */
export interface BranchForge {
  /** States of the PRs runs CREATED (`pullRequestUrl`), by number — the ref-status cache. */
  prStates(repoRoot: string, numbers: number[]): Promise<{ available: boolean; states: Record<number, BranchPrState> }>;
  /** Every PR whose head is one of `heads`, with the base and head a `merged` verdict is checked
   *  against. */
  prsForHeads(repoRoot: string, heads: readonly string[]): Promise<HeadPrs>;
}

function prStateOf(status: ReferenceStatus): BranchPrState {
  if (status === 'merged') return 'merged';
  if (status === 'closed') return 'closed';
  if (status === 'draft') return 'draft';
  return 'open';
}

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

const headQueue = readQueue(4);
const headFlights = new Map<string, Promise<Awaited<ReturnType<typeof fetchHeadBatch>>>>();
const headCache = new Map<string, { at: number; prs: ForgePr[] }>();

/** The default forge: the ref-status cache for created PRs, and per-head GraphQL lookups with a
 *  one-minute cache per head. `CEZ_DRY_RUN=1` never shells out. */
export function createGithubBranchForge(deps: GithubBranchForgeDeps = {}): BranchForge {
  const graphql = deps.graphql ?? defaultGraphql;
  const handleOf = deps.handle ?? ((root: string) => resolveRepoHandle(root));
  return {
    prStates: (repoRoot, numbers) => clientPrStates(createGithubDriver(repoRoot, null), numbers),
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
        const flight = headQueue(() => fetchHeadBatch(run, handle.owner, handle.name, chunk)).then((batch) => {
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

export const githubBranchForge: BranchForge = createGithubBranchForge();

/** States of created PRs through a client's ref-status cache, in bounded batches. */
async function clientPrStates(
  client: Pick<ForgeProjectClient, 'refStatus'>, numbers: number[],
): Promise<{ available: boolean; states: Record<number, BranchPrState> }> {
  const states: Record<number, BranchPrState> = {};
  if (!client.refStatus) return { available: false, states };
  // Called on the client, so a client that keeps its state on `this` works.
  const reader = client as Required<Pick<ForgeProjectClient, 'refStatus'>>;
  const batches = await Promise.all(Array.from({ length: Math.ceil(numbers.length / GH_REF_STATUS_MAX) }, (_, i) =>
    headQueue(() => reader.refStatus({ prs: numbers.slice(i * GH_REF_STATUS_MAX, (i + 1) * GH_REF_STATUS_MAX) }))));
  for (const data of batches) {
    if (!data.available) return { available: false, states };
    for (const [n, status] of Object.entries(data.prs)) states[Number(n)] = prStateOf(status);
  }
  return { available: true, states };
}

/**
 * The branch forge of a project's matched forge: created-PR states from its `refStatus`, head PRs
 * from its `branchPullRequests`. A project without a forge, or a forge without the method,
 * answers unavailable, and the classifier falls back to ancestry.
 */
export function projectBranchForge(resolve: ProjectForgeResolver = resolveProjectForge): BranchForge {
  return {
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
  };
}

/** Test-only: forget cached per-head answers. */
export function __clearPrListCacheForTests(): void {
  headCache.clear();
  headFlights.clear();
}

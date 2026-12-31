import { ForgeRateLimitedError, z, type ForgeListOptions } from '@hearsay-tools/squawk/plugin';
import { GITHUB_SEARCH_MAX, type GithubSearchData } from '@hearsay-tools/squawk/plugin/contract/github';
import { productEnv } from '../../core/product-env.ts';
import { mergedPullRequestObservations } from './merge-observations.ts';
import { ghRepository, githubContext, parseOwnerName, projectRepository, type GithubContext, type GithubProject } from './github-cli.ts';
import { forgettingNameOnMiss, repoHandleAfterRead, resolveContextRepoHandle } from './github-repo-handle.ts';
import { fetchViewerLogin } from './github-filters.ts';
import {
  assertInteractiveGithubGateReady,
  firstLine,
  ghAuthor,
  ghFailureReason,
  ghGraphqlArgs,
  ghIssueSchema,
  ghLabel,
  mockGithub,
  resolveRepoHandleStrict,
  runInteractiveGh,
  type GithubData,
  type GithubItem,
  type GraphqlRunner,
} from './github-shared.ts';
import type { GithubTelemetrySurface } from './github-telemetry.ts';
import { SingleflightGroup } from './singleflight.ts';

/** GitHub GraphQL rejects `first` above 100 (EXCESSIVE_PAGINATION); larger limits walk pages. */
export const GH_GRAPHQL_PAGE_MAX = 100;

export type ListSide = 'issues' | 'pullRequests';

// Labels up to 100, which is what `gh issue list --json labels` read before the GraphQL page.
const LIST_NODE_FIELDS = 'number title author { __typename login } createdAt url body labels(first: 100) { nodes { name color } }';
const listQuery = (side: ListSide): string => `
query ($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    ${side}(first: $first, after: $after, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${LIST_NODE_FIELDS} ${side === 'issues' ? 'assignees(first: 20) { nodes { login } }' : 'isDraft additions deletions'} }
    }
  }
}`;

/** A GraphQL connection (`{ nodes }`) read as the flat array `gh … --json` used to return. */
const connectionOf = <T extends z.ZodType>(item: T) =>
  z.object({ nodes: z.array(item.nullable()).default([]) }).nullish()
    .transform((connection) => (connection?.nodes ?? []).filter((node): node is NonNullable<typeof node> => node != null));

const ghListNodeSchema = z.object({
  number: z.number(),
  title: z.string(),
  author: ghAuthor,
  createdAt: z.string(),
  url: z.string(),
  body: z.string().nullish(),
  labels: connectionOf(ghLabel),
  assignees: connectionOf(z.object({ login: z.string() })),
  isDraft: z.boolean().nullish(),
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
});
export type ListNode = z.infer<typeof ghListNodeSchema>;

const ghListConnectionSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
  nodes: z.array(ghListNodeSchema.nullable()),
});

function parseListConnection(out: string, side: ListSide) {
  const parsed = JSON.parse(out) as { data?: { repository?: Record<string, unknown> | null }; errors?: Array<{ message?: string }> };
  const message = parsed.errors?.map((e) => e.message).filter(Boolean).join(' ');
  if (message) throw new Error(message);
  if (!parsed.data?.repository) throw new Error('GitHub did not resolve this repository');
  const { nameWithOwner } = parsed.data.repository;
  return {
    ...ghListConnectionSchema.parse(parsed.data.repository[side]),
    name: typeof nameWithOwner === 'string' ? parseOwnerName(nameWithOwner) : null,
  };
}

/**
 * One side of the open list: up to `limit` rows from `cursor`, in requests of at most
 * `GH_GRAPHQL_PAGE_MAX`. `nextCursor` is where the rows stop, or `null` once the side is
 * exhausted. `done` asks for `first: 0`, which still answers `totalCount`, so an exhausted side
 * keeps a fresh total without ever restarting from its first page. `names` has the repository's name
 * from each response.
 */
export async function fetchListConnection(
  run: GraphqlRunner,
  owner: string,
  name: string,
  side: ListSide,
  limit: number,
  cursor?: string,
  done = false,
): Promise<{ totalCount: number; nodes: ListNode[]; nextCursor: string | null; names: ReturnType<typeof parseOwnerName>[] }> {
  const query = listQuery(side);
  if (done) {
    const page = parseListConnection(await run(query, { owner, name, first: 0 }), side);
    return { totalCount: page.totalCount, nodes: [], nextCursor: null, names: [page.name] };
  }
  const nodes: ListNode[] = [];
  const names: ReturnType<typeof parseOwnerName>[] = [];
  let after = cursor;
  for (;;) {
    const first = Math.min(GH_GRAPHQL_PAGE_MAX, limit - nodes.length);
    const page = parseListConnection(await run(query, { owner, name, first, ...(after ? { after } : {}) }), side);
    const rows = page.nodes.filter((node): node is ListNode => node !== null);
    nodes.push(...rows);
    names.push(page.name);
    const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor ?? null : null;
    // An empty page that claims more would loop forever; read it as the end of the side.
    if (next === null || rows.length === 0) return { totalCount: page.totalCount, nodes, nextCursor: null, names };
    if (next === after) throw new Error('GitHub list cursor did not advance');
    // A short page with more behind it still ends this request: the cursor resumes it exactly.
    if (nodes.length >= limit || rows.length < first) return { totalCount: page.totalCount, nodes, nextCursor: next, names };
    after = next;
  }
}

const listFlights = new SingleflightGroup<GithubData>();

export function __clearGithubListCacheForTests(): void {
  listFlights.clear();
}

export function evictGithubListCaches(contextKey: string): void {
  listFlights.invalidateMatching((key) => key.startsWith(`${contextKey}\0`));
}

export const GH_MAX_LIMIT = 1000;

/** Where one list page starts on each side. A done side answered `nextCursor: null` already. */
export type GithubPageRequest = Pick<ForgeListOptions, 'issuesCursor' | 'prsCursor' | 'issuesDone' | 'prsDone'>;

function listPageKey(contextKey: string, page: GithubPageRequest): string {
  return `${contextKey}\0${JSON.stringify([page.issuesCursor ?? null, page.prsCursor ?? null, !!page.issuesDone, !!page.prsDone])}`;
}

function isFirstGithubPage(page: GithubPageRequest): boolean {
  return !page.issuesCursor && !page.prsCursor && !page.issuesDone && !page.prsDone;
}

function recordLabelColor(labelColors: Record<string, string>, label: { name: string; color: string }): void {
  if (label.color && !labelColors[label.name]) labelColors[label.name] = label.color;
}

/**
 * GitHub names an App `name` in GraphQL, `app/name` in `gh pr view` and `name[bot]` elsewhere, also
 * as the viewer. The login of a project can be an App, so the rows of such a project use the last form.
 */
function authorName(author: z.infer<typeof ghAuthor>, context: GithubContext): string {
  const login = author?.login ?? '?';
  if (context.login.key === undefined) return login;
  if (login.startsWith('app/')) return `${login.slice('app/'.length)}[bot]`;
  return author?.__typename === 'Bot' && !login.endsWith('[bot]') ? `${login}[bot]` : login;
}

function flattenGithubIssue(issue: ListNode, context: GithubContext, recordColor: (label: { name: string; color: string }) => void): GithubItem {
  issue.labels.forEach(recordColor);
  return {
    kind: 'issue',
    number: issue.number,
    title: issue.title,
    author: authorName(issue.author, context),
    createdAt: issue.createdAt,
    labels: issue.labels.map((label) => label.name),
    body: (issue.body ?? '').slice(0, 8_000),
    url: issue.url,
    comments: 0,
    assignees: issue.assignees.map((assignee) => assignee.login),
  };
}

function flattenGithubPr(pr: ListNode, context: GithubContext, recordColor: (label: { name: string; color: string }) => void): GithubItem {
  pr.labels.forEach(recordColor);
  const isDraft = pr.isDraft ?? false;
  return {
    kind: 'pr',
    number: pr.number,
    title: pr.title,
    author: authorName(pr.author, context),
    createdAt: pr.createdAt,
    labels: [...pr.labels.map((label) => label.name), ...(isDraft ? ['draft'] : [])],
    body: (pr.body ?? '').slice(0, 8_000),
    url: pr.url,
    comments: 0,
    isDraft,
    additions: pr.additions ?? 0,
    deletions: pr.deletions ?? 0,
    checks: null,
  };
}

function githubListData(input: {
  repo: string | undefined;
  issues: GithubItem[];
  prs: GithubItem[];
  labelColors: Record<string, string>;
  viewerLogin: string | undefined;
  issuesTotal: number;
  prsTotal: number;
  issuesNextCursor: string | null;
  prsNextCursor: string | null;
}): GithubData {
  return {
    available: true,
    ...(input.repo ? { repo: input.repo } : {}),
    syncedAt: new Date().toISOString(),
    issues: input.issues,
    prs: input.prs,
    labelColors: input.labelColors,
    ...(input.viewerLogin ? { viewerLogin: input.viewerLogin } : {}),
    issuesTotal: input.issuesTotal,
    prsTotal: input.prsTotal,
    issuesNextCursor: input.issuesNextCursor,
    prsNextCursor: input.prsNextCursor,
    commentsDeferred: true,
  };
}

async function loadGithubPage(
  repoRoot: string,
  context: GithubContext,
  capped: number,
  page: GithubPageRequest,
): Promise<GithubData> {
  const timeout = capped > 100 ? 30_000 : 15_000;
  assertInteractiveGithubGateReady(context);
  const ownerName = await resolveRepoHandleStrict(repoRoot, context, 'list');
  if (!ownerName) return { available: false, reason: 'Could not resolve this repository on GitHub.', issues: [], prs: [] };
  const runGraphql: GraphqlRunner = (query, variables) =>
    forgettingNameOnMiss(context, () => runInteractiveGh('list', repoRoot, ghGraphqlArgs(query, variables), timeout, undefined, context));
  const firstPage = isFirstGithubPage(page);
  const [issuesPage, prsPage, viewerLogin] = await Promise.all([
    fetchListConnection(runGraphql, ownerName.owner, ownerName.name, 'issues', capped, page.issuesCursor, page.issuesDone),
    fetchListConnection(runGraphql, ownerName.owner, ownerName.name, 'pullRequests', capped, page.prsCursor, page.prsDone),
    firstPage
      ? fetchViewerLogin((query) => runInteractiveGh('list', repoRoot, ghGraphqlArgs(query), 8_000, undefined, context))
      : Promise.resolve(undefined),
  ]);
  const labelColors: Record<string, string> = {};
  const recordColor = (label: { name: string; color: string }) => recordLabelColor(labelColors, label);
  const issues = issuesPage.nodes.map((issue) => flattenGithubIssue(issue, context, recordColor));
  const prs = prsPage.nodes.map((pr) => flattenGithubPr(pr, context, recordColor));
  const current = repoHandleAfterRead(context, ownerName, [...issuesPage.names, ...prsPage.names]);
  return githubListData({
    repo: current ? `${current.owner}/${current.name}` : undefined,
    issues,
    prs,
    labelColors,
    viewerLogin,
    issuesTotal: issuesPage.totalCount,
    prsTotal: prsPage.totalCount,
    issuesNextCursor: issuesPage.nextCursor,
    prsNextCursor: prsPage.nextCursor,
  });
}

export async function fetchGithub(project: GithubProject, refresh = false, limit = 30, page: GithubPageRequest = {}): Promise<GithubData> {
  if (productEnv('DRY_RUN') === '1') return mockGithubPage(limit, page);
  const { repoRoot } = project;
  const context = githubContext(project);
  const capped = Math.min(Math.max(limit, 1), GH_MAX_LIMIT);
  const flightKey = `${listPageKey(context.key, page)}\0${capped}`;
  return listFlights.run(flightKey, refresh, async () => {
    try {
      return await loadGithubPage(repoRoot, context, capped, page);
    } catch (err) {
      if (err instanceof ForgeRateLimitedError) throw err;
      return { available: false, reason: ghFailureReason(err), issues: [], prs: [] };
    }
  });
}

/** Hits per search. */
export const GH_SEARCH_MAX = GITHUB_SEARCH_MAX;

const SEARCH_FIELDS = 'number,title,author,createdAt,labels,body,url';

function searchJsonFields(kind: 'issue' | 'pr'): string {
  return kind === 'pr'
    ? `${SEARCH_FIELDS},isDraft,commentsCount`
    : `${SEARCH_FIELDS},assignees,commentsCount`;
}

const ghSearchHitSchema = ghIssueSchema.extend({
  assignees: z.array(z.object({ login: z.string() })).optional(),
  isDraft: z.boolean().default(false),
  commentsCount: z.number().default(0),
});

const ghViewHitSchema = ghIssueSchema.extend({
  state: z.string().optional(),
  mergedAt: z.unknown().optional(),
  assignees: z.array(z.object({ login: z.string() })).optional(),
  isDraft: z.boolean().default(false),
  additions: z.number().default(0),
  deletions: z.number().default(0),
});

function toSearchItem(
  kind: 'issue' | 'pr',
  hit: (z.infer<typeof ghSearchHitSchema> | z.infer<typeof ghViewHitSchema>) & { commentsCount: number },
  labelColors: Record<string, string>,
  context: GithubContext,
): GithubItem {
  for (const label of hit.labels) {
    if (label.color && !labelColors[label.name]) labelColors[label.name] = label.color;
  }
  const item: GithubItem = {
    kind,
    number: hit.number,
    title: hit.title,
    author: authorName(hit.author, context),
    createdAt: hit.createdAt,
    labels: hit.labels.map((l) => l.name),
    body: (hit.body ?? '').slice(0, 8_000),
    url: hit.url,
    comments: hit.commentsCount,
    ...(kind === 'issue' && hit.assignees ? { assignees: hit.assignees.map(a => a.login) } : {}),
  };
  if (kind === 'pr') {
    item.isDraft = hit.isDraft;
    if (hit.isDraft) item.labels = [...item.labels, 'draft'];
    if ('additions' in hit) item.additions = hit.additions;
    if ('deletions' in hit) item.deletions = hit.deletions;
    item.checks = null;
  }
  return item;
}

const MISSING_ITEM_RE =
  /could not resolve to an? (?:pullrequest|issue|issueorpullrequest|pull request|issue or pull request)\b|no (?:pull requests|issues) found/i;

async function viewGithubHit(
  repoRoot: string,
  kind: 'issue' | 'pr',
  number: number,
  context: GithubContext,
  surface: GithubTelemetrySurface,
): Promise<z.infer<typeof ghViewHitSchema> | null> {
  try {
    assertInteractiveGithubGateReady(context);
    const ref = projectRepository(context);
    const out = await runInteractiveGh(surface, repoRoot, [
      kind === 'pr' ? 'pr' : 'issue',
      'view',
      String(number),
      '--repo',
      ghRepository(ref),
      '--json',
      kind === 'pr' ? `${SEARCH_FIELDS},isDraft,additions,deletions,state,mergedAt` : `${SEARCH_FIELDS},assignees`,
    ], 15_000, undefined, context);
    const hit = ghViewHitSchema.parse(JSON.parse(out));
    if (kind === 'pr' && hit.state === 'MERGED') {
      const handle = await resolveContextRepoHandle(repoRoot, context);
      if (handle) mergedPullRequestObservations.observe(context.login.key, { owner: handle.owner, repo: handle.name, number }, hit);
    }
    return hit;
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) throw err;
    if (MISSING_ITEM_RE.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

async function finishViewHit(
  repoRoot: string,
  kind: 'issue' | 'pr',
  number: number,
  hit: z.infer<typeof ghViewHitSchema>,
  labelColors: Record<string, string>,
  context: GithubContext,
  surface: GithubTelemetrySurface,
): Promise<GithubItem> {
  const { owner, repo } = projectRepository(context);
  const commentsCount = z.number().int().nonnegative().parse(JSON.parse(await runInteractiveGh(
    surface,
    repoRoot,
    ['api', `repos/${owner}/${repo}/issues/${number}`, '--jq', '.comments'],
    8_000,
    undefined,
    context,
  )));
  return toSearchItem(kind, { ...hit, commentsCount }, labelColors, context);
}

/**
 * One issue or PR by number, in any state (#692). `null` when `gh` confirms the item is absent;
 * throws on every other failure. `labelColors` is an optional out-param.
 */
export async function viewGithubItem(
  project: GithubProject,
  kind: 'issue' | 'pr',
  number: number,
  labelColors: Record<string, string> = {},
  context = githubContext(project),
  surface: GithubTelemetrySurface = 'viewItem',
): Promise<GithubItem | null> {
  const { repoRoot } = project;
  const hit = await viewGithubHit(repoRoot, kind, number, context, surface);
  return hit ? finishViewHit(repoRoot, kind, number, hit, labelColors, context, surface) : null;
}

/**
 * Search any state: exact numbers try a direct lookup, then text fallback; text search omits
 * state restriction. Return availability and a reason on failure instead of throwing.
 */
export async function searchGithubItems(
  project: GithubProject,
  kind: 'issue' | 'pr',
  query: string,
  limit = GH_SEARCH_MAX,
): Promise<GithubSearchData> {
  const trimmed = query.trim();
  if (trimmed === '') return { available: true, items: [] };
  const capped = Math.min(Math.max(limit, 1), GH_SEARCH_MAX);
  if (productEnv('DRY_RUN') === '1') {
    const mock = mockGithub();
    const pool = kind === 'issue' ? mock.issues : mock.prs;
    const queryText = trimmed.toLowerCase();
    const numeric = queryText.replace(/^#/, '');
    const idOnly = /^\d+$/.test(numeric);
    const items = pool
      .filter((item) => idOnly
        ? String(item.number).includes(numeric)
        : `#${item.number} ${item.title} ${item.author} ${item.body}`.toLowerCase().includes(queryText))
      .slice(0, capped)
      .map(item => item.kind === 'pr' ? { ...item, checks: null } : item);
    return { available: true, items, truncated: items.length >= capped };
  }
  const { repoRoot } = project;
  const context = githubContext(project);
  const labelColors: Record<string, string> = {};
  const numeric = trimmed.replace(/^#/, '');
  try {
    assertInteractiveGithubGateReady(context);
    if (/^\d+$/.test(numeric)) {
      const number = Number(numeric);
      let hit: z.infer<typeof ghViewHitSchema> | null = null;
      try {
        hit = await viewGithubHit(repoRoot, kind, number, context, 'searchItems');
      } catch (err) {
        if (err instanceof ForgeRateLimitedError) throw err;
        // fall through
      }
      if (hit) {
        const item = await finishViewHit(repoRoot, kind, number, hit, labelColors, context, 'searchItems');
        return { available: true, items: [item], labelColors };
      }
    }
    const handle = await resolveRepoHandleStrict(repoRoot, context, 'searchItems');
    if (!handle) {
      return { available: false, reason: 'no GitHub remote to search', items: [] };
    }
    const out = await forgettingNameOnMiss(context, () => runInteractiveGh('searchItems', repoRoot, [
      'search',
      kind === 'pr' ? 'prs' : 'issues',
      '--repo',
      `${handle.owner}/${handle.name}`,
      '--limit',
      String(capped),
      '--json',
      searchJsonFields(kind),
      '--',
      trimmed,
    ], 15_000, undefined, context));
    const hits = z.array(ghSearchHitSchema).parse(JSON.parse(out));
    const prefix = `/${handle.owner}/${handle.name}/${kind === 'pr' ? 'pull' : 'issues'}/`.toLowerCase();
    if (hits.some(hit => {
      try { return new URL(hit.url).pathname.toLowerCase() !== `${prefix}${hit.number}`; }
      catch { return true; }
    })) return { available: false, reason: 'GitHub returned results outside this repository. Remove repository qualifiers and try again.', items: [] };
    return {
      available: true,
      items: hits.map((hit) => toSearchItem(kind, hit, labelColors, context)),
      truncated: hits.length >= capped,
      labelColors,
    };
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const reason = /ENOENT/.test(message)
      ? 'gh CLI not found — install it and run `gh auth login`'
      : firstLine(message);
    return { available: false, reason, items: [] };
  }
}

function mockGithubPage(limit: number, page: GithubPageRequest): GithubData {
  const full = mockGithub();
  const side = (rows: GithubItem[], cursor: string | undefined, done: boolean | undefined) => {
    const start = done ? rows.length : Number(cursor ?? 0);
    const slice = rows.slice(start, start + Math.max(limit, 1));
    const end = start + slice.length;
    return { rows: slice.map((row) => ({ ...row, comments: 0 })), next: end < rows.length ? String(end) : null };
  };
  const issues = side(full.issues, page.issuesCursor, page.issuesDone);
  const prs = side(full.prs, page.prsCursor, page.prsDone);
  const firstPage = !page.issuesCursor && !page.prsCursor && !page.issuesDone && !page.prsDone;
  const { viewerLogin, ...rest } = full;
  return {
    ...rest,
    ...(firstPage && viewerLogin ? { viewerLogin } : {}),
    issues: issues.rows,
    prs: prs.rows,
    issuesTotal: full.issues.length,
    prsTotal: full.prs.length,
    issuesNextCursor: issues.next,
    prsNextCursor: prs.next,
    commentsDeferred: true,
  };
}

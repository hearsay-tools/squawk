import { ForgeRateLimitedError, z, type ForgePrOverview } from '@hearsay-tools/squawk/plugin';
import type { GithubPrReviews, GithubPrSize, GithubPrThreads } from '@hearsay-tools/squawk/plugin/contract/github';
import { githubContext } from './github-cli.ts';
import { fetchPrFilePages, GH_PR_DIFF_FILE_CAP } from './github-pr-diff.ts';
import { ghGraphqlArgs, ghUnavailableReason, isGithubDryRun, resolveRepoHandleStrict, runInteractiveGh } from './github-shared.ts';

/** `gh` for one pull request overview; a test passes its own. */
export type PrOverviewRunner = (args: string[]) => Promise<string>;

export const PR_AREAS_SHOWN = 5;
export const PR_THREAD_PAGES = 3;
const ROOT_AREA = 'top-level files';

const prTotalsSchema = z.object({
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
});
const fileRowsSchema = z.array(z.tuple([z.string().min(1), z.number().int().nonnegative(), z.number().int().nonnegative()]));

/** The first two folder levels of a path: one top-level folder can hold a whole monorepo. */
function areaOf(path: string): string {
  return path.split('/').slice(0, -1).slice(0, 2).join('/') || ROOT_AREA;
}

/** The areas with the most changed lines, largest first. */
export function topAreas(files: readonly { path: string; lines: number }[]): GithubPrSize['areas'] {
  const lines = new Map<string, number>();
  for (const file of files) lines.set(areaOf(file.path), (lines.get(areaOf(file.path)) ?? 0) + file.lines);
  return [...lines].map(([path, total]) => ({ path, lines: total }))
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
    .slice(0, PR_AREAS_SHOWN);
}

async function readSize(run: PrOverviewRunner, number: number): Promise<GithubPrSize> {
  const [totals, rows] = await Promise.all([
    run(['pr', 'view', String(number), '--json', 'additions,deletions,changedFiles']).then((out) => prTotalsSchema.parse(JSON.parse(out))),
    // Only the three values are printed: a file's patch can be large.
    fetchPrFilePages((page) => run(['api', `repos/{owner}/{repo}/pulls/${number}/files?per_page=100&page=${page}`,
      '--jq', '[.[] | [.filename, .additions, .deletions]]'])).then((pages) => fileRowsSchema.parse(pages)),
  ]);
  return {
    files: totals.changedFiles,
    additions: totals.additions,
    deletions: totals.deletions,
    areas: topAreas(rows.map(([path, additions, deletions]) => ({ path, lines: additions + deletions }))),
    ...(totals.changedFiles > rows.length && rows.length >= GH_PR_DIFF_FILE_CAP ? { areasFromFirst: rows.length } : {}),
  };
}

const pullRequestOf = <T extends z.ZodType>(pullRequest: T) =>
  z.object({ data: z.object({ repository: z.object({ pullRequest }) }) });

// GitHub keeps the latest approval or change request of each reviewer here: a later comment does not replace it.
const REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
latestOpinionatedReviews(first:100){nodes{state author{login}}}}}}`;
const reviewsSchema = pullRequestOf(z.object({
  latestOpinionatedReviews: z.object({ nodes: z.array(z.object({ state: z.string(), author: z.object({ login: z.string() }).nullish() })) }),
}));

type Repository = { owner: string; name: string };

async function readReviews(run: PrOverviewRunner, repository: Repository, number: number): Promise<GithubPrReviews> {
  const { nodes } = reviewsSchema.parse(JSON.parse(await run(ghGraphqlArgs(REVIEWS_QUERY, { ...repository, number }))))
    .data.repository.pullRequest.latestOpinionatedReviews;
  const by = (state: string) => nodes.filter((review) => review.state === state).map((review) => review.author?.login ?? 'ghost');
  return { approvedBy: by('APPROVED'), changesRequestedBy: by('CHANGES_REQUESTED') };
}

const threadsQuery = (paged: boolean) => `query($owner:String!,$name:String!,$number:Int!${paged ? ',$after:String!' : ''}){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviewThreads(first:100${paged ? ',after:$after' : ''}){totalCount pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}`;
const threadsSchema = pullRequestOf(z.object({
  reviewThreads: z.object({
    totalCount: z.number().int().nonnegative(),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(z.object({ isResolved: z.boolean() })),
  }),
}));

async function readThreads(run: PrOverviewRunner, repository: Repository, number: number): Promise<GithubPrThreads> {
  const threads: GithubPrThreads = { total: 0, read: 0, unresolved: 0 };
  let after: string | null = null;
  for (let page = 0; page < PR_THREAD_PAGES; page++) {
    const out: string = await run(ghGraphqlArgs(threadsQuery(after !== null), { ...repository, number, ...(after !== null ? { after } : {}) }));
    const { totalCount, pageInfo, nodes } = threadsSchema.parse(JSON.parse(out)).data.repository.pullRequest.reviewThreads;
    threads.total = totalCount;
    threads.read += nodes.length;
    threads.unresolved += nodes.filter((thread) => !thread.isResolved).length;
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    if (after === null) break;
  }
  return threads;
}

/** A read that failed says so in its own place. A rate limit stops every read, so it is thrown. */
async function fact<T extends object>(read: Promise<T>): Promise<(T & { available: true }) | { available: false; reason: string }> {
  try {
    return { ...await read, available: true };
  } catch (error) {
    if (error instanceof ForgeRateLimitedError) throw error;
    return { available: false, reason: error instanceof z.ZodError || error instanceof SyntaxError ? 'GitHub returned data in an unknown form.' : ghUnavailableReason(error) };
  }
}

/** Size, reviews and review threads of a pull request, each read alone. */
export async function readGithubPrOverview(run: PrOverviewRunner, resolveRepository: () => Promise<Repository>, number: number): Promise<ForgePrOverview> {
  const repository = resolveRepository();
  const [size, reviews, threads] = await Promise.all([
    fact(readSize(run, number)),
    fact(repository.then((repo) => readReviews(run, repo, number))),
    fact(repository.then((repo) => readThreads(run, repo, number))),
  ]);
  return { size, reviews, threads };
}

export async function fetchGithubPrOverview(repoRoot: string, number: number): Promise<ForgePrOverview> {
  if (isGithubDryRun()) return mockGithubPrOverview();
  const context = githubContext(repoRoot);
  return readGithubPrOverview(
    (args) => runInteractiveGh('prOverview', repoRoot, args, 15_000, undefined, context),
    async () => {
      const handle = await resolveRepoHandleStrict(repoRoot, context, 'prOverview');
      if (!handle) throw new Error('GitHub did not name the repository of this checkout.');
      return handle;
    },
    number,
  );
}

function mockGithubPrOverview(): ForgePrOverview {
  return {
    size: { available: true, files: 4, additions: 15, deletions: 4, areas: [{ path: 'src', lines: 19 }] },
    reviews: { available: true, approvedBy: ['octocat'], changesRequestedBy: [] },
    threads: { available: true, total: 2, read: 2, unresolved: 0 },
  };
}

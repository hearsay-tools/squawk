import { ForgeRateLimitedError, z } from '@hearsay-tools/squawk/plugin';
import {
  REVIEW_THREAD_LIMITS,
  type PullRequestReviewThreads,
  type ReviewThreadComment,
  type ReviewThreadRead,
} from '@hearsay-tools/squawk/plugin/contract/review-threads';
import { githubContext, type GithubProject } from './github-cli.ts';
import { readableCommentText } from './github-comment-text.ts';
import { reviewThreadShape } from './github-review-thread-shape.ts';
import { ghFailureReason, isGithubDryRun, refStatusGraphql, type GraphqlRunner } from './github-shared.ts';

type Repository = { owner: string; repo: string };

const commentSchema = z.object({
  id: z.string().min(1),
  url: z.url({ protocol: /^https$/ }),
  createdAt: z.string(),
  lastEditedAt: z.string().nullish(),
  body: z.string(),
  author: z.object({ login: z.string(), __typename: z.string().optional() }).nullish(),
});
const threadSchema = reviewThreadShape(commentSchema).extend({
  viewerCanResolve: z.boolean().optional(),
  viewerCanReply: z.boolean().optional(),
  path: z.string(),
  line: z.number().int().positive().nullish(),
  originalLine: z.number().int().positive().nullish(),
  pullRequest: z.object({ id: z.string() }),
  opening: z.object({ nodes: z.array(commentSchema) }),
});
const pullRequestSchema = z.object({
  id: z.string(), url: z.url({ protocol: /^https$/ }), state: z.enum(['OPEN', 'CLOSED', 'MERGED']), headRefOid: z.string(),
});
const answerSchema = z.object({
  data: z.object({ viewer: z.object({ login: z.string().min(1) }).optional(), repository: z.object({ pullRequest: pullRequestSchema.nullable() }) }).catchall(z.unknown()),
  errors: z.array(z.object({
    type: z.string().optional(),
    message: z.string().optional(),
    path: z.array(z.union([z.string(), z.number()])).optional(),
  })).optional(),
});
type Answer = z.infer<typeof answerSchema>;

const COMMENT = 'id url createdAt lastEditedAt body author{login __typename}';

/** One request for every listed thread, by id: the number of threads in the pull request does not
 *  matter. Each thread is its own field, so an error of one leaves the others. */
function threadsQuery(count: number, window?: 'after-reply'): string {
  const recent = REVIEW_THREAD_LIMITS.lastComments + (window === 'after-reply' ? 1 : 0);
  const aliases = Array.from({ length: count }, (_, index) => `t${index}`);
  return `query($owner:String!,$name:String!,$number:Int!${aliases.map((alias) => `,$${alias}:ID!`).join('')}){
viewer{login} repository(owner:$owner,name:$name){pullRequest(number:$number){id url state headRefOid}}
${aliases.map((alias) => `${alias}:node(id:$${alias}){...Thread}`).join('\n')}}
fragment Thread on Node{__typename ...on PullRequestReviewThread{id viewerCanResolve viewerCanReply isResolved isOutdated path line originalLine pullRequest{id}
opening:comments(first:1){nodes{${COMMENT}}} comments(last:${recent}){totalCount nodes{${COMMENT}}}}}`;
}

function toComment({ id, url, createdAt, lastEditedAt, body, author }: z.infer<typeof commentSchema>): ReviewThreadComment {
  return { id, url, createdAt, ...(lastEditedAt ? { editedAt: lastEditedAt } : {}), author: author?.login || 'ghost',
    ...(author?.__typename ? { authorIsBot: author.__typename === 'Bot' } : {}), ...readableCommentText(body) };
}

const typeSchema = z.object({ __typename: z.string() });
const UNKNOWN_FORM = 'GitHub returned data in an unknown form.';

function readThread(threadId: string, alias: string, answer: Answer, pr: z.infer<typeof pullRequestSchema>): ReviewThreadRead {
  const unread = (reason: string): ReviewThreadRead => ({ state: 'unread', threadId, reason });
  const error = answer.errors?.find(({ path }) => path?.[0] === alias);
  if (error) {
    // Only an answer about the thread itself says that it is gone; any other error says nothing about it.
    return error.type === 'NOT_FOUND' && error.path?.length === 1
      ? { state: 'deleted', threadId }
      : unread(error.message ?? 'GitHub returned an error.');
  }
  const type = typeSchema.safeParse(answer.data[alias]);
  if (type.success && type.data.__typename !== 'PullRequestReviewThread') return { state: 'foreign', threadId };
  const parsed = threadSchema.safeParse(answer.data[alias]);
  if (!parsed.success) return unread(UNKNOWN_FORM);
  if (parsed.data.id !== threadId) return unread(UNKNOWN_FORM);
  const { viewerCanResolve, viewerCanReply, pullRequest, opening, comments: { totalCount, nodes: last }, isResolved, isOutdated, path, line, originalLine } = parsed.data;
  if (pullRequest.id !== pr.id) return { state: 'foreign', threadId };
  const nodes = [...opening.nodes.filter(({ id }) => !last.some((comment) => comment.id === id)), ...last];
  if (nodes.length === 0) return unread('GitHub returned no comment of this thread.');
  const { host } = new URL(pr.url);
  if (nodes.some(({ url }) => new URL(url).host !== host)) return unread('GitHub returned a comment address on another host.');
  const shownLine = line ?? originalLine;
  return {
    state: 'read', threadId, isResolved, isOutdated, path, ...(shownLine ? { line: shownLine } : {}),
    ...(viewerCanResolve !== undefined ? { viewerCanResolve } : {}),
    ...(viewerCanReply !== undefined ? { viewerCanReply } : {}),
    commentCount: Math.max(totalCount, nodes.length), comments: nodes.map(toComment),
  };
}

/** The listed threads of one pull request as GitHub has them now. Throws when the pull request cannot be read. */
export async function readGithubReviewThreads(
  run: GraphqlRunner,
  { owner, repo }: Repository,
  number: number,
  threadIds: readonly string[],
  window?: 'after-reply',
): Promise<PullRequestReviewThreads> {
  const ids = Object.fromEntries(threadIds.map((id, index) => [`t${index}`, id]));
  const out = await run(threadsQuery(threadIds.length, window), { owner, name: repo, number, ...ids }).catch((error: unknown) => {
    if (error instanceof ForgeRateLimitedError) throw error;
    throw new Error(ghFailureReason(error), { cause: error });
  });
  const answer = answerSchema.safeParse(JSON.parse(out));
  if (!answer.success) throw new Error(UNKNOWN_FORM);
  if (answer.data.errors?.some(({ path }) => !/^t\d+$/.test(String(path?.[0])))) throw new Error(UNKNOWN_FORM);
  const { pullRequest } = answer.data.data.repository;
  if (!pullRequest) throw new Error(`GitHub has no pull request ${owner}/${repo}#${number}.`);
  return {
    ...(answer.data.data.viewer ? { viewerLogin: answer.data.data.viewer.login } : {}),
    url: pullRequest.url,
    state: ({ OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const)[pullRequest.state],
    headSha: pullRequest.headRefOid.toLowerCase(),
    threads: threadIds.map((id, index) => readThread(id, `t${index}`, answer.data, pullRequest)),
  };
}

export async function fetchGithubReviewThreads(
  project: GithubProject,
  repository: Repository | null,
  number: number,
  threadIds: readonly string[],
  window?: 'after-reply',
): Promise<PullRequestReviewThreads> {
  if (isGithubDryRun()) return mockReviewThreads(number, threadIds);
  if (!repository) throw new Error('This project has no GitHub remote.');
  return readGithubReviewThreads(refStatusGraphql(project.repoRoot, githubContext(project), 'prReviewThreads'), repository, number, threadIds, window);
}

function mockReviewThreads(number: number, threadIds: readonly string[]): PullRequestReviewThreads {
  const url = `https://github.com/mock/repo/pull/${number}`;
  return {
    url, state: 'open', headSha: 'a'.repeat(40),
    threads: threadIds.map((threadId, index) => ({
      state: 'read', threadId, isResolved: false, isOutdated: false, path: 'src/index.ts', line: 10 + index, commentCount: 1,
      comments: [{
        id: `${threadId}-1`, url: `${url}#discussion_r${index + 1}`, author: 'octocat', createdAt: new Date(Date.now() - 3_600_000).toISOString(),
        text: 'Handle an empty list here.', cut: false,
      }],
    })),
  };
}

import { z, type ForgeProjectClient } from '@hearsay-tools/squawk/plugin';
import { githubContext, withGithubDispatchCheck, type GithubProject } from './github-cli.ts';
import { ghGraphqlArgs, isGithubDryRun, runInteractiveGh, type GithubRepoRef } from './github-shared.ts';

type Mutation = Parameters<NonNullable<ForgeProjectClient['mutateReviewThread']>>[1];

const REPLY = `mutation($id:ID!,$body:String!){
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id state}}
}`;
const RESOLVE = `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`;
const replySchema = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({ addPullRequestReviewThreadReply: z.object({ comment: z.object({ id: z.string().min(1), state: z.literal('SUBMITTED') }) }) }),
});
const resolutionSchema = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({ resolveReviewThread: z.object({ thread: z.object({ id: z.string(), isResolved: z.literal(true) }) }) }),
});

/** Never put reply text in the query, or use `-F` (which can turn `@...` into a file read). */
export async function mutateGithubReviewThread(project: GithubProject, repository: GithubRepoRef | null, input: Mutation): Promise<{ commentId?: string }> {
  if (isGithubDryRun() || !repository) throw new Error('Review thread writes are unavailable.');
  const context = githubContext(project);
  const check = () => {
    if (!input.canProceed() || githubContext(project).key !== context.key) throw new Error('Review thread submission changed.');
  };
  const id = input.threadId;
  const args = input.action === 'reply' ? ghGraphqlArgs(REPLY, { id, body: input.body }) : ghGraphqlArgs(RESOLVE, { id });
  const out = await withGithubDispatchCheck(check, () => runInteractiveGh('prReviewThreads', project.repoRoot, args, 15_000, undefined, context));
  const answer: unknown = JSON.parse(out);
  if (input.action === 'reply') return { commentId: replySchema.parse(answer).data.addPullRequestReviewThreadReply.comment.id };
  if (resolutionSchema.parse(answer).data.resolveReviewThread.thread.id !== id) throw new Error('GitHub resolved a different thread.');
  return {};
}

import { z } from 'zod';

/** `POST /runs/:id/git/commit` — `git add -A && git commit` in the run's worktree. */
export const gitCommitResponseSchema = z.object({
  committed: z.literal(true),
  sha: z.string(),
});
export type GitCommitResponse = z.infer<typeof gitCommitResponseSchema>;

/** `POST /runs/:id/git/push` — push the worktree's branch, setting upstream if it has none. */
export const gitPushResponseSchema = z.object({
  pushed: z.literal(true),
  branch: z.string(),
  remote: z.string(),
  upstreamSet: z.boolean(),
});
export type GitPushResponse = z.infer<typeof gitPushResponseSchema>;

/** A commit a run made on its worktree branch. */
export const runCommitSchema = z.object({
  sha: z.string(),
  subject: z.string(),
  author: z.string(),
  /** Relative time ("3 hours ago") — git's `%cr`. */
  when: z.string(),
});
export type RunCommit = z.infer<typeof runCommitSchema>;

/** `GET /runs/:id/commits` — `<base>..HEAD` on the worktree branch, newest first. */
export const runCommitsResponseSchema = z.object({ commits: z.array(runCommitSchema) });
export type RunCommitsResponse = z.infer<typeof runCommitsResponseSchema>;

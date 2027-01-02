import { z } from 'zod';
import { cardPullRequestIdentitySchema } from './cards.ts';
import { forgeSyncStateSchema } from './github.ts';

/**
 * The `review_threads` card (`.ai/specs/2026-12-22-decision-cards.md` §3): the review threads of one
 * pull request that need a person. The agent names the threads; every fact about a thread is read
 * from the forge when it is shown and again when the choices are submitted.
 */
export const REVIEW_THREADS_KIND = 'review_threads';

export const REVIEW_THREAD_LIMITS = {
  threads: 10,
  /** A thread id is a part of a card field id, which holds 64 characters. */
  threadId: 56,
  proposedReply: 600,
  note: 600,
  /** The first comment and this many of the last ones are read. */
  lastComments: 5,
  commentText: 4_000,
} as const;
const L = REVIEW_THREAD_LIMITS;

const fullSha = z.string().trim().regex(/^[0-9a-f]{40}$/i, 'must be a full 40-character git commit SHA').transform((value) => value.toLowerCase());

/** What the agent says about one thread. */
export const reviewThreadProposalSchema = z.object({
  threadId: z.string().trim().max(L.threadId).regex(/^[\w=+/-]+$/, 'must be the GraphQL node id of a review thread'),
  recommendation: z.enum(['resolve', 'return']),
  proposedReply: z.string().trim().min(1).max(L.proposedReply).optional(),
  fixCommit: fullSha.optional(),
  answeredAt: z.iso.datetime({ offset: true }).optional(),
  /** Squawk follow-ups only. A previous attempt may already have posted the reply. */
  retryResolution: z.boolean().optional(),
  retryReason: z.string().max(300).optional(),
}).strict();
export type ReviewThreadProposal = z.infer<typeof reviewThreadProposalSchema>;

/** The payload of a card, and the props of the cockpit's `review-threads` view. */
export const reviewThreadsCardInputSchema = z.object({
  pr: cardPullRequestIdentitySchema,
  expectedHeadSha: fullSha,
  threads: z.array(reviewThreadProposalSchema).min(1).max(L.threads)
    .refine((threads) => new Set(threads.map(({ threadId }) => threadId)).size === threads.length, 'names one thread twice'),
  /** Set by Squawk only: the submitted card whose threads changed before its submit. */
  follows: z.uuid().optional(),
}).strict();
export type ReviewThreadsCardInput = z.infer<typeof reviewThreadsCardInputSchema>;

export const reviewThreadChoiceSchema = z.enum(['resolve', 'return', 'leave']);
export type ReviewThreadChoice = z.infer<typeof reviewThreadChoiceSchema>;

/** Why a choice does not count: the thread is not what the person saw. */
export const reviewThreadChangeSchema = z.enum(['new_comment', 'edited', 'comment_deleted', 'resolved', 'reopened', 'deleted']);
export type ReviewThreadChange = z.infer<typeof reviewThreadChangeSchema>;

/** One thread in the saved outcome. Only returned threads go to the agent. A `changed` thread carries no choice and no note. A
 *  thread that the person already saw as deleted is `deleted`. */
export const reviewThreadOutcomeSchema = z.discriminatedUnion('outcome', [
  z.object({
    threadId: z.string(),
    /** The first comment of the thread; absent for a thread that is gone. */
    url: z.string().optional(),
    outcome: reviewThreadChoiceSchema,
    operatorNote: z.string().optional(),
    /** Version the operator chose to leave open. */
    seen: z.string().optional(),
    /** Old cards only, from before Squawk resolved the thread. */
    agentReply: z.string().optional(),
  }),
  z.object({ threadId: z.string(), url: z.string().optional(), outcome: z.literal('changed'), reason: reviewThreadChangeSchema }),
  z.object({ threadId: z.string(), outcome: z.literal('deleted') }),
  z.object({ threadId: z.string(), url: z.string().optional(), outcome: z.literal('failed'), message: z.string() }),
]);
export type ReviewThreadOutcome = z.infer<typeof reviewThreadOutcomeSchema>;

/** `outcomeData` of a submitted card. */
export const reviewThreadsOutcomeDataSchema = z.object({
  threads: z.array(reviewThreadOutcomeSchema),
  /** The open card that asks about the `changed` threads again. */
  followUpCardId: z.string().optional(),
});
export type ReviewThreadsOutcomeData = z.infer<typeof reviewThreadsOutcomeDataSchema>;

const httpsUrl = z.url({ protocol: /^https$/ });

export const reviewThreadCommentSchema = z.object({
  id: z.string().min(1),
  /** The forge's own address of this comment. */
  url: httpsUrl,
  author: z.string().min(1),
  authorIsBot: z.boolean().optional(),
  createdAt: z.string(),
  /** The last edit of the text; absent for a comment that was never edited. */
  editedAt: z.string().optional(),
  /** Text of another person. Show it as untrusted Markdown: no HTML, no image. */
  text: z.string(),
  /** The text goes on at `url`. */
  cut: z.boolean(),
});
export type ReviewThreadComment = z.infer<typeof reviewThreadCommentSchema>;

/** One listed thread as the forge has it now. `deleted` is the forge's answer, `foreign`
 *  is a thread of something else, and `unread` says nothing about the thread. */
export const reviewThreadReadSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('read'),
    threadId: z.string(),
    isResolved: z.boolean(),
    viewerCanResolve: z.boolean().optional(),
    viewerCanReply: z.boolean().optional(),
    isOutdated: z.boolean(),
    path: z.string(),
    /** For an outdated thread, the line it was written on. */
    line: z.number().int().positive().optional(),
    commentCount: z.number().int().positive(),
    /** Oldest first. The first and the latest comment are always here. */
    comments: z.array(reviewThreadCommentSchema).min(1),
  }),
  z.object({ state: z.literal('deleted'), threadId: z.string() }),
  z.object({ state: z.literal('foreign'), threadId: z.string() }),
  z.object({ state: z.literal('unread'), threadId: z.string(), reason: z.string() }),
]);
export type ReviewThreadRead = z.infer<typeof reviewThreadReadSchema>;

export const pullRequestReviewThreadsSchema = z.object({
  /** The forge's own address of the pull request. */
  url: httpsUrl,
  state: z.enum(['open', 'closed', 'merged']),
  headSha: z.string(),
  viewerLogin: z.string().min(1).optional(),
  /** One entry for each asked id, in the asked order. */
  threads: z.array(reviewThreadReadSchema),
});
export type PullRequestReviewThreads = z.infer<typeof pullRequestReviewThreadsSchema>;

/** `GET /api/v1/runs/:id/cards/:cardId/threads`. */
export const cardThreadsResponseSchema = z.discriminatedUnion('available', [
  pullRequestReviewThreadsSchema.extend({ available: z.literal(true), sync: forgeSyncStateSchema.optional() }),
  z.object({ available: z.literal(false), reason: z.string(), sync: forgeSyncStateSchema.optional() }),
]);
export type CardThreadsResponse = z.infer<typeof cardThreadsResponseSchema>;

const FIELD_PREFIXES = ['choice', 'note', 'seen', 'reply', 'actor'] as const;
export type ReviewThreadFieldName = (typeof FIELD_PREFIXES)[number];

/** The card field, and so the submit value, that holds one part of the answer about one thread. */
export function reviewThreadFieldId(name: ReviewThreadFieldName, threadId: string): string {
  return `${name}:${threadId}`;
}

/** A submit: for each listed thread `seen:<id>`, `choice:<id>` unless the thread was seen as deleted, and
 *  an optional private `note:<id>` on return, or `actor:<id>` and an optional public `reply:<id>` on resolve. */
export const reviewThreadsSubmitSchema = z.record(z.string(), z.string().max(L.note)).refine(
  (values) => Object.keys(values).length <= L.threads * FIELD_PREFIXES.length
    && Object.keys(values).every((key) => key.length <= 64 && FIELD_PREFIXES.some((prefix) => key.startsWith(`${prefix}:`))),
  'takes choice, seen, note, reply and actor fields for up to ten threads only',
);
export type ReviewThreadsSubmit = z.infer<typeof reviewThreadsSubmitSchema>;

/** The pull request has no such thread any more. */
export function isReviewThreadGone(thread: ReviewThreadRead): boolean {
  return thread.state === 'deleted' || thread.state === 'foreign';
}

/** What a person saw of a thread that the pull request no longer has. */
export const DELETED_THREAD_SEEN = 'deleted';

/** What a person saw: whether the thread was resolved, the latest comment, the latest edit of a shown
 *  comment, and the number of comments. A submit names it. */
export function reviewThreadSeen(thread: ReviewThreadRead): string | undefined {
  if (isReviewThreadGone(thread)) return DELETED_THREAD_SEEN;
  if (thread.state !== 'read') return undefined;
  const edits = thread.comments.flatMap(({ editedAt }) => editedAt ?? []).sort();
  return [thread.isResolved ? 'resolved' : 'open', thread.comments.at(-1)!.id, edits.at(-1) ?? 'unedited', thread.commentCount].join(' ');
}

/** Why `now` is not the thread that `seen` names; undefined when it is the same. */
export function reviewThreadChange(seen: string, now: Exclude<ReviewThreadRead, { state: 'unread' }>): ReviewThreadChange | undefined {
  if (seen === reviewThreadSeen(now)) return undefined;
  if (now.state !== 'read') return 'deleted';
  const [state, comment, , count] = seen.split(' ');
  if (now.isResolved && state !== 'resolved') return 'resolved';
  if (!now.isResolved && state !== 'open') return 'reopened';
  if (now.commentCount < Number(count)) return 'comment_deleted';
  return comment === now.comments.at(-1)!.id && now.commentCount === Number(count) ? 'edited' : 'new_comment';
}

/** A thread that needs no choice any more. */
export function isReviewThreadSettled(thread: ReviewThreadRead): boolean {
  return isReviewThreadGone(thread) || (thread.state === 'read' && thread.isResolved);
}

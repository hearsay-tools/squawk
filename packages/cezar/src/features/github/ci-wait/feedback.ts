import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CiPrIdentity } from '@open-mercato/cezar-contract/ci-wait';
import type {
  ForgeFeedbackActorItem,
  ForgeFeedbackReviewDelta,
  ForgeFeedbackThreadDelta,
  ForgePrFeedbackDelta,
  ForgePrFeedbackFingerprint,
  ForgePrLifecycle,
  ForgeReviewDecision,
  ForgeReviewFingerprint,
  ForgeReviewThreadFingerprint,
} from '../../../core/forge-pr-wait.ts';
import { mergeRequestObservation } from './merge-progress.ts';

const MAX_THREAD_PAGES = 10;
const DELTA_NODE_CHUNK = 100;

function sanitizeText(value: string, max: number): string {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .slice(0, max);
}

const cleanReason = z.string().transform(value => sanitizeText(value, 256));
const createdAt = z.iso.datetime({ offset: true });
const timelineEventSchema = z.discriminatedUnion('__typename', [
  z.object({ __typename: z.literal('RemovedFromMergeQueueEvent'), createdAt, reason: cleanReason.nullable() }),
  z.object({ __typename: z.literal('AutoMergeDisabledEvent'), createdAt, reason: cleanReason.nullable(), reasonCode: cleanReason.nullable() }),
  z.object({ __typename: z.enum(['AddedToMergeQueueEvent', 'AutoMergeEnabledEvent']), createdAt }),
]);

const reviewDecisionSchema = z.string().nullish().transform((value): ForgeReviewDecision => {
  if (value === 'APPROVED' || value === 'CHANGES_REQUESTED' || value === 'REVIEW_REQUIRED') return value;
  return 'NONE';
});

const lifecyclePrSchema = z.object({
  url: z.string(),
  number: z.number().int().positive(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  baseRefName: z.string().min(1).transform(value => sanitizeText(value, 256)),
  isDraft: z.boolean(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  mergeable: z.string().nullish().transform(value => value === 'MERGEABLE' || value === 'CONFLICTING' ? value : 'UNKNOWN' as const),
  mergeStateStatus: z.string().nullish().transform(value => sanitizeText(value ?? 'UNKNOWN', 64)),
  mergedAt: z.iso.datetime({ offset: true }).nullish(),
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/i) }).nullish(),
  reviewDecision: reviewDecisionSchema,
  isInMergeQueue: z.boolean(),
  autoMergeRequest: z.object({ enabledAt: createdAt.nullable() }).nullable(),
  timelineItems: z.object({ nodes: z.array(timelineEventSchema).max(1) }),
});

export const lifecycleResponseSchema = z.object({
  errors: z.never().optional(),
  data: z.object({ repository: z.object({ pullRequest: lifecyclePrSchema }) }),
});

const level1ThreadNodeSchema = z.object({
  id: z.string().min(1),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  comments: z.object({
    totalCount: z.number().int().nonnegative(),
    nodes: z.array(z.object({ id: z.string().min(1) })),
  }),
});

const level1ThreadsConnectionSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  nodes: z.array(level1ThreadNodeSchema),
});

const level1ThreadsPageSchema = z.object({
  errors: z.never().optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(level1ThreadNodeSchema),
        }),
      }),
    }),
  }),
});

const level1ReviewNodeSchema = z.object({
  id: z.string().min(1),
  state: z.string().min(1).transform(value => sanitizeText(value, 64)),
  submittedAt: z.iso.datetime({ offset: true }).nullish(),
});

const level1FeedbackPrSchema = lifecyclePrSchema.extend({
  reviewThreads: level1ThreadsConnectionSchema,
  reviews: z.object({ nodes: z.array(level1ReviewNodeSchema) }),
  comments: z.object({
    totalCount: z.number().int().nonnegative(),
    nodes: z.array(z.object({ id: z.string().min(1) })),
  }),
});

export const feedbackLevel1ResponseSchema = z.object({
  errors: z.never().optional(),
  data: z.object({ repository: z.object({ pullRequest: level1FeedbackPrSchema }) }),
});

const deltaAuthorSchema = z.object({ login: z.string() }).nullish();

const deltaNodeSchema = z.union([
  z.null(),
  z.object({
    __typename: z.literal('PullRequestReview'),
    id: z.string().min(1),
    state: z.string().min(1).transform(value => sanitizeText(value, 64)),
    submittedAt: z.iso.datetime({ offset: true }).nullish(),
    author: deltaAuthorSchema,
  }),
  z.object({
    __typename: z.literal('PullRequestReviewThread'),
    id: z.string().min(1),
    isResolved: z.boolean(),
    isOutdated: z.boolean(),
    comments: z.object({
      totalCount: z.number().int().nonnegative(),
      nodes: z.array(z.object({ id: z.string().min(1), author: deltaAuthorSchema })),
    }),
  }),
  z.object({
    __typename: z.literal('IssueComment'),
    id: z.string().min(1),
    author: deltaAuthorSchema,
  }),
]);

export const feedbackLevel2ResponseSchema = z.object({
  errors: z.never().optional(),
  data: z.object({ nodes: z.array(deltaNodeSchema) }),
});

export type ParsedLevel1Pr = z.infer<typeof level1FeedbackPrSchema>;
export type ParsedLifecyclePr = z.infer<typeof lifecyclePrSchema>;
export type ParsedLevel1ThreadNode = z.infer<typeof level1ThreadNodeSchema>;
export type ParsedLevel1ThreadsPage = z.infer<typeof level1ThreadsPageSchema>;
export type ParsedLevel2Response = z.infer<typeof feedbackLevel2ResponseSchema>;

const LIFECYCLE_FIELDS = `
  url number headRefOid baseRefName isDraft state mergeable mergeStateStatus mergedAt
  mergeCommit { oid }
  reviewDecision
  isInMergeQueue
  autoMergeRequest { enabledAt }
  timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, AUTO_MERGE_ENABLED_EVENT, AUTO_MERGE_DISABLED_EVENT]) {
    nodes {
      __typename
      ... on AddedToMergeQueueEvent { createdAt }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
      ... on AutoMergeEnabledEvent { createdAt }
      ... on AutoMergeDisabledEvent { createdAt reason reasonCode }
    }
  }
`;

export function lifecycleQueryArgs(pr: CiPrIdentity): string[] {
  const url = new URL(pr.prUrl);
  const [, owner, repo] = url.pathname.split('/');
  const query = `query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) { ${LIFECYCLE_FIELDS} }
    }
  }`;
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${pr.prNumber}`, '-f', `query=${query}`];
}

export function feedbackLevel1Args(pr: CiPrIdentity): string[] {
  const url = new URL(pr.prUrl);
  const [, owner, repo] = url.pathname.split('/');
  const query = `query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        ${LIFECYCLE_FIELDS}
        reviewThreads(first: 100) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes { id isResolved isOutdated comments(last: 1) { totalCount nodes { id } } }
        }
        reviews(last: 50) { nodes { id state submittedAt } }
        comments(last: 50) { totalCount nodes { id } }
      }
    }
  }`;
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${pr.prNumber}`, '-f', `query=${query}`];
}

export function feedbackThreadsPageArgs(pr: CiPrIdentity, cursor: string): string[] {
  const url = new URL(pr.prUrl);
  const [, owner, repo] = url.pathname.split('/');
  const query = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { id isResolved isOutdated comments(last: 1) { totalCount nodes { id } } }
        }
      }
    }
  }`;
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${pr.prNumber}`, '-f', `cursor=${cursor}`, '-f', `query=${query}`];
}

/** Level 2 detail delta query: fetches node IDs, states/flags, and author logins only — never bodies. */
export function feedbackLevel2Args(ids: readonly string[]): string[] {
  const query = `query($ids: [ID!]!) {
    nodes(ids: $ids) {
      __typename
      ... on PullRequestReview { id state submittedAt author { login } }
      ... on PullRequestReviewThread { id isResolved isOutdated comments(last: 1) { totalCount nodes { id author { login } } } }
      ... on IssueComment { id author { login } }
    }
  }`;
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`, ...ids.flatMap(id => ['-f', `ids[]=${id}`])];
}

export function lifecycleFromPr(pr: ParsedLifecyclePr): ForgePrLifecycle {
  return {
    headSha: pr.headRefOid.toLowerCase(),
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    state: pr.state,
    ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
    ...(pr.mergeCommit ? { mergeCommitSha: pr.mergeCommit.oid.toLowerCase() } : {}),
    mergeRequest: mergeRequestObservation(pr),
    isDraft: pr.isDraft,
    baseRefName: pr.baseRefName,
    reviewDecision: pr.reviewDecision,
  };
}

export function toThreadFingerprints(nodes: readonly ParsedLevel1ThreadNode[]): ForgeReviewThreadFingerprint[] {
  return nodes.map(node => {
    const latestCommentId = node.comments.nodes.at(-1)?.id;
    return {
      id: node.id,
      isResolved: node.isResolved,
      isOutdated: node.isOutdated,
      commentCount: node.comments.totalCount,
      ...(latestCommentId ? { latestCommentId } : {}),
    };
  });
}

export function buildFeedbackFingerprint(
  pr: ParsedLevel1Pr,
  allThreads: readonly ForgeReviewThreadFingerprint[],
): ForgePrFeedbackFingerprint {
  const reviewThreads = [...allThreads];
  const reviews: ForgeReviewFingerprint[] = pr.reviews.nodes.map(review => ({
    id: review.id,
    state: review.state,
    ...(review.submittedAt ? { submittedAt: review.submittedAt } : {}),
  }));
  const commentIds = pr.comments.nodes.map(comment => comment.id);
  const unresolvedThreads = reviewThreads.filter(thread => !thread.isResolved).length;
  const outdatedThreads = reviewThreads.filter(thread => thread.isOutdated).length;
  const canonical = JSON.stringify({
    reviewDecision: pr.reviewDecision,
    reviewThreadsTotal: pr.reviewThreads.totalCount,
    reviewThreads,
    reviews,
    commentsTotal: pr.comments.totalCount,
    commentIds,
  });
  const digest = createHash('sha256').update(canonical).digest('hex');
  return {
    digest,
    reviewDecision: pr.reviewDecision,
    reviewThreadsTotal: pr.reviewThreads.totalCount,
    unresolvedThreads,
    outdatedThreads,
    reviewThreads,
    reviews,
    commentsTotal: pr.comments.totalCount,
    commentIds,
  };
}

function threadChanged(curr: ForgeReviewThreadFingerprint, prev: ForgeReviewThreadFingerprint | undefined): boolean {
  if (!prev) return true;
  return (
    curr.isResolved !== prev.isResolved ||
    curr.isOutdated !== prev.isOutdated ||
    curr.commentCount !== prev.commentCount ||
    curr.latestCommentId !== prev.latestCommentId
  );
}

/** Collect node IDs that are new or changed relative to `previous` (deduplicated, deterministic order). */
export function deltaNodeIds(
  current: ForgePrFeedbackFingerprint,
  previous?: ForgePrFeedbackFingerprint,
): string[] {
  const prevReviews = new Map(previous?.reviews.map(review => [review.id, review]) ?? []);
  const prevThreads = new Map(previous?.reviewThreads.map(thread => [thread.id, thread]) ?? []);
  const prevComments = new Set(previous?.commentIds ?? []);

  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!seen.has(id)) { seen.add(id); ids.push(id); }
  };

  for (const review of current.reviews) {
    const prev = prevReviews.get(review.id);
    if (!prev || prev.state !== review.state) add(review.id);
  }
  for (const thread of current.reviewThreads) {
    if (threadChanged(thread, prevThreads.get(thread.id))) add(thread.id);
  }
  for (const commentId of current.commentIds) {
    if (!prevComments.has(commentId)) add(commentId);
  }
  return ids;
}

function cleanAuthor(author: { login: string } | null | undefined): string {
  const login = author?.login ? sanitizeText(author.login, 128).trim() : '';
  return login || '?';
}

export function buildFeedbackDelta(responses: readonly ParsedLevel2Response[]): ForgePrFeedbackDelta {
  const reviews: ForgeFeedbackReviewDelta[] = [];
  const reviewThreads: ForgeFeedbackThreadDelta[] = [];
  const comments: ForgeFeedbackActorItem[] = [];

  for (const response of responses) {
    for (const node of response.data.nodes) {
      if (!node) continue;
      if (node.__typename === 'PullRequestReview') {
        reviews.push({
          id: node.id,
          author: cleanAuthor(node.author),
          state: node.state,
          ...(node.submittedAt ? { submittedAt: node.submittedAt } : {}),
        });
      } else if (node.__typename === 'PullRequestReviewThread') {
        const latest = node.comments.nodes.at(-1);
        reviewThreads.push({
          id: node.id,
          isResolved: node.isResolved,
          isOutdated: node.isOutdated,
          commentCount: node.comments.totalCount,
          ...(latest ? { latestCommentId: latest.id, latestCommentAuthor: cleanAuthor(latest.author) } : {}),
        });
      } else {
        comments.push({ id: node.id, author: cleanAuthor(node.author) });
      }
    }
  }
  return { reviews, reviewThreads, comments };
}

export function chunkIds(ids: readonly string[], size = DELTA_NODE_CHUNK): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}

export { MAX_THREAD_PAGES };
export { level1ThreadsPageSchema };

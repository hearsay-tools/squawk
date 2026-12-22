import type { CardPullRequestIdentity, SupervisorCard } from '@open-mercato/cezar-contract/cards';
import {
  REVIEW_THREADS_KIND,
  reviewThreadsCardInputSchema,
  type CardThreadsResponse,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
} from '@open-mercato/cezar-contract/review-threads';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import { pullRequestKey } from '../runs/pull-requests.ts';
import { missingForgeAbility, type ProjectForge } from './project-forge.ts';

type WithoutSync<T> = T extends unknown ? Omit<T, 'sync'> : never;
export type CardThreadsRead = WithoutSync<CardThreadsResponse>;

export function isUnreadThread(thread: ReviewThreadRead): thread is Extract<ReviewThreadRead, { state: 'unread' }> {
  return thread.state === 'unread';
}

/** What a review-threads card asks about; undefined for any other card. */
export function cardThreadsInput(card: SupervisorCard | undefined): ReviewThreadsCardInput | undefined {
  if (card?.kind !== REVIEW_THREADS_KIND) return undefined;
  const input = reviewThreadsCardInputSchema.safeParse(card.payload);
  return input.success ? input.data : undefined;
}

/** The forge of the project is the one that the card's pull request is on. */
export function isForgeOfPullRequest({ remote }: ProjectForge, pr: CardPullRequestIdentity): boolean {
  return pullRequestKey({ ...remote, number: pr.number }) === pullRequestKey(pr);
}

/** Reads the threads live. Throws only a `ForgeRateLimitedError`. */
export async function readCardThreads(
  forge: ProjectForge,
  number: number,
  threadIds: readonly string[],
): Promise<CardThreadsRead> {
  if (!forge.client.prReviewThreads) return { available: false, reason: missingForgeAbility(forge, 'read review threads') };
  try {
    return { available: true, ...await forge.client.prReviewThreads(number, threadIds) };
  } catch (error) {
    if (error instanceof ForgeRateLimitedError) throw error;
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

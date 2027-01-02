import type { CardCreateCheck } from '@hearsay-tools/squawk/plugin';
import type { SupervisorCard } from '@hearsay-tools/squawk/plugin/contract/cards';
import { pullRequestKey } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import {
  isReviewThreadSettled,
  reviewThreadSeen,
  reviewThreadsCardInputSchema,
  reviewThreadsOutcomeDataSchema,
  type PullRequestReviewThreads,
  type ReviewThreadProposal,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
} from '@hearsay-tools/squawk/plugin/contract/review-threads';

const APP_GRACE_MS = 5 * 60_000;

/** Only an explicit, already posted answer to an app can wait. A new comment or edit ends the wait. */
function appDeadline(proposal: ReviewThreadProposal, thread: ReviewThreadRead): number | undefined {
  if (proposal.recommendation !== 'resolve' || !proposal.answeredAt || proposal.proposedReply || proposal.retryReason) return;
  if (thread.state !== 'read' || thread.commentCount < 2 || !thread.comments[0]?.authorIsBot) return;
  const latest = thread.comments.at(-1);
  const answered = Date.parse(proposal.answeredAt);
  if (!latest || latest.authorIsBot || latest.author === thread.comments[0].author || Date.parse(latest.createdAt) !== answered) return;
  if (thread.comments.some(comment => comment.editedAt && Date.parse(comment.editedAt) > answered)) return;
  return answered + APP_GRACE_MS;
}

/** The earliest deadline wins. One real decision makes the whole PR actionable now. */
export function reviewAttentionAfter(input: ReviewThreadsCardInput, pull: PullRequestReviewThreads): string | undefined {
  if (input.follows || pull.headSha !== input.expectedHeadSha) return;
  const now = Date.now();
  let first = Infinity;
  for (const proposal of input.threads) {
    const thread = pull.threads.find(item => item.threadId === proposal.threadId);
    if (!thread) return;
    if (isReviewThreadSettled(thread)) continue;
    const deadline = appDeadline(proposal, thread);
    if (!deadline || deadline <= now || deadline > now + APP_GRACE_MS) return;
    first = Math.min(first, deadline);
  }
  return Number.isFinite(first) ? new Date(first).toISOString() : undefined;
}

/** Leave is a decision, not an invitation to set another card for the same comments. */
export function reviewAttentionCheck(input: ReviewThreadsCardInput, pull: PullRequestReviewThreads, previous: readonly SupervisorCard[] = []): CardCreateCheck {
  const left = new Map<string, string>();
  for (const card of previous) {
    if (card.phase === 'open' && reviewThreadsCardInputSchema.safeParse(card.payload).data?.threads.some(entry => entry.retryResolution)) {
      return { ok: false, code: 'invalid_request', message: 'The operator has a pending resolution retry for this pull request. Do not replace it.' };
    }
    const result = reviewThreadsOutcomeDataSchema.safeParse(card.outcomeData);
    if (!result.success) continue;
    for (const entry of result.data.threads) {
      if (entry.outcome === 'leave' && entry.seen) left.set(entry.threadId, entry.seen);
      else left.delete(entry.threadId);
    }
  }
  const unchanged = pull.threads.filter(thread => left.has(thread.threadId) && left.get(thread.threadId) === reviewThreadSeen(thread));
  if (unchanged.length) {
    return { ok: false, code: 'invalid_request', message: `The operator left ${unchanged.map(thread => thread.threadId).join(', ')} open. Omit these threads until they change.` };
  }
  const attentionAfter = reviewAttentionAfter(input, pull);
  return attentionAfter ? { ok: true, attentionAfter } : { ok: true };
}

/** Never replay an old saved instruction to post or resolve, even after an interrupted delivery. */
export function returnedThreads(card: Pick<SupervisorCard, 'pr' | 'outcomeData'>) {
  const result = reviewThreadsOutcomeDataSchema.safeParse(card.outcomeData);
  const threads = result.data?.threads.filter(entry => entry.outcome === 'return');
  if (!threads?.length) return null;
  const subject = card.pr ? ` on ${pullRequestKey(card.pr)}` : '';
  return {
    outcomeSummary: `Rework only the ${threads.length} returned review thread${threads.length === 1 ? '' : 's'}${subject}. Follow each private operatorNote. Do not post or resolve anything.`,
    outcomeData: { threads },
  };
}

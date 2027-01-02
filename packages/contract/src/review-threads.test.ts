import { describe, expect, it } from 'vitest';
import { cardFieldSchema } from './cards.ts';
import {
  isReviewThreadSettled,
  REVIEW_THREAD_LIMITS,
  reviewThreadChange,
  reviewThreadFieldId,
  reviewThreadsCardInputSchema,
  reviewThreadSeen,
  reviewThreadsSubmitSchema,
  type ReviewThreadChange,
  type ReviewThreadRead,
} from './review-threads.ts';

// real-clock: fixed ISO fixture timestamps only.
const THREAD = 'PRRT_kwDOUKFzJM7HhHfW';
const comment = (id: string, editedAt?: string) => ({ ...(editedAt ? { editedAt } : {}), id, url: `https://github.com/o/r/pull/7#discussion_${id}`, author: 'ada', createdAt: '2026-12-22T10:00:00.000Z', text: 'x', cut: false });
const read = (last = 'c1', isResolved = false): Extract<ReviewThreadRead, { state: 'read' }> => ({
  state: 'read', threadId: THREAD, isResolved, isOutdated: false, path: 'src/a.ts', line: 1, commentCount: 2, comments: [comment('c0'), comment(last)],
});
type KnownThread = Exclude<ReviewThreadRead, { state: 'unread' }>;
const input = (patch: object = {}) => ({
  pr: { owner: 'o', repo: 'r', number: 7 }, expectedHeadSha: 'A'.repeat(40), threads: [{ threadId: THREAD, recommendation: 'resolve' }], ...patch,
});

describe('the review_threads card contract', () => {
  it('takes one to ten different threads and lowers the head', () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => ({ threadId: `PRRT_${index}`, recommendation: 'return' }));
    expect(reviewThreadsCardInputSchema.parse(input()).expectedHeadSha).toBe('a'.repeat(40));
    expect(reviewThreadsCardInputSchema.safeParse(input({ threads: many(10) })).success).toBe(true);
    for (const threads of [[], many(11), [...many(1), ...many(1)]]) {
      expect(reviewThreadsCardInputSchema.safeParse(input({ threads })).success).toBe(false);
    }
  });

  it('refuses a thread field that Squawk reads from the forge', () => {
    for (const extra of [{ path: 'src/a.ts' }, { url: 'https://evil.example' }, { fixCommit: 'abc123' }]) {
      expect(reviewThreadsCardInputSchema.safeParse(input({ threads: [{ threadId: THREAD, recommendation: 'resolve', ...extra }] })).success).toBe(false);
    }
  });

  it('makes a valid card field id of the longest thread id', () => {
    const id = reviewThreadFieldId('choice', 'x'.repeat(REVIEW_THREAD_LIMITS.threadId));
    expect(cardFieldSchema.safeParse({ id, type: 'text', label: 'Note' }).success).toBe(true);
  });

  it('takes a submit of its own fields only', () => {
    expect(reviewThreadsSubmitSchema.safeParse({ [`choice:${THREAD}`]: 'resolve', [`seen:${THREAD}`]: 'c1' }).success).toBe(true);
    expect(reviewThreadsSubmitSchema.safeParse({ 'actor:A': 'ada', 'reply:A': '  exact  ' }).data?.['reply:A']).toBe('  exact  ');
    expect(reviewThreadsSubmitSchema.safeParse({ 'reply:A': 'X'.repeat(601) }).success).toBe(false);
    expect(reviewThreadsSubmitSchema.safeParse({ ['actor:' + 'T'.repeat(59)]: 'ada' }).success).toBe(false);
    expect(reviewThreadsSubmitSchema.safeParse(Object.fromEntries(Array.from({ length: 51 }, (_, n) => [`choice:${n}`, 'leave']))).success).toBe(false);
    expect(reviewThreadsSubmitSchema.safeParse({ followUp: 'x' }).success).toBe(false);
  });

  it.each<[string, KnownThread, KnownThread, ReviewThreadChange | undefined]>([
    ['the same thread', read(), read(), undefined],
    ['a new comment', read(), read('c2'), 'new_comment'],
    ['a thread resolved since', read(), read('c1', true), 'resolved'],
    ['a new comment and a resolve', read(), read('c2', true), 'resolved'],
    ['a thread opened again', read('c1', true), read(), 'reopened'],
    ['a resolved thread that stays resolved', read('c1', true), read('c1', true), undefined],
    ['a new comment in a resolved thread', read('c1', true), read('c2', true), 'new_comment'],
    ['a deleted thread', read(), { state: 'deleted', threadId: THREAD }, 'deleted'],
    ['a deleted thread that was seen as deleted', { state: 'deleted', threadId: THREAD }, { state: 'deleted', threadId: THREAD }, undefined],
    ['a deleted comment between the first and the latest', { ...read(), commentCount: 3 }, read(), 'comment_deleted'],
    ['a deleted latest comment', { ...read('c2'), commentCount: 3 }, read(), 'comment_deleted'],
    ['a new comment that is not the latest', read(), { ...read(), commentCount: 3 }, 'new_comment'],
    ['an edit of the latest comment', read(), { ...read(), comments: [comment('c0'), comment('c1', '2026-12-22T11:00:00Z')] }, 'edited'],
    ['an edit of the first comment', read(), { ...read(), comments: [comment('c0', '2026-12-22T11:00:00Z'), comment('c1')] }, 'edited'],
  ])('compares what was seen with %s', (_, seen, now, change) => {
    expect(reviewThreadChange(reviewThreadSeen(seen)!, now)).toBe(change);
  });

  it('an unread thread is neither seen nor settled', () => {
    const unread: ReviewThreadRead = { state: 'unread', threadId: THREAD, reason: 'HTTP 502' };
    expect(reviewThreadSeen(unread)).toBeUndefined();
    expect(isReviewThreadSettled(unread)).toBe(false);
    expect([read(), read('c1', true), { state: 'deleted' as const, threadId: THREAD }].map(isReviewThreadSettled)).toEqual([false, true, true]);
  });
});

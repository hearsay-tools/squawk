// real-clock: fixed fixture dates only; the successor builder takes its time as an argument.
import { describe, expect, it } from 'vitest';
import type { CiWaitResult, PrWaitEntry, PrWatchSnapshot } from '@open-mercato/cezar-contract';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { PR_WAIT_ROW } from '../features/pull-requests/pr-wait-kind.ts';
import { buildStandingSuccessor } from '../features/pull-requests/standing-triggers.ts';

/** The "can merge now" hint in a standing watch's wake text (hearsay-tools/squawk#5288). */
const NOW = Date.parse('2026-12-09T10:00:00.000Z');
const AT = new Date(NOW).toISOString();
const HEAD_1 = 'a'.repeat(40);
const HEAD_2 = 'b'.repeat(40);
const HINT = 'This pull request can merge now and nobody is merging it. If a human must merge it, attach a merge_pr card with squawk_action, with a decision brief for this head. If you merge it, do that now.';
const resultText = PR_WAIT_ROW.resultText as (wait: PrWaitEntry) => string;

function snapshot(patch: Partial<PrWatchSnapshot> = {}): PrWatchSnapshot {
  return {
    state: 'OPEN', isDraft: false, headSha: HEAD_1, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    reviewDecision: 'NONE', unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: false, autoMergeEnabled: false,
    checks: { total: 3, passed: 2, failed: 0, pending: 0, skipped: 1, cancelled: 0 }, observedAt: AT,
    watchId: '33333333-3333-4333-8333-333333333333', wakeCount: 0, trigger: 'feedback', ...patch,
  };
}

function result(snap: PrWatchSnapshot): CiWaitResult {
  return { outcome: 'passed', headSha: snap.headSha, observedAt: AT, checks: [], totalChecks: 0, truncated: false, watchTrigger: snap.trigger, watchSnapshot: snap };
}

function resolvedWake(snap: PrWatchSnapshot, patch: Partial<PrWaitEntry> = {}): PrWaitEntry {
  return {
    id: '11111111-1111-4111-8111-111111111111', kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
    registeredAt: AT, deadline: new Date(NOW + 1_800_000).toISOString(), phase: WAIT_PHASE.resolved, resolvedAt: AT, turnId: 'turn-1',
    prUrl: 'https://github.com/o/r/pull/12', repository: 'o/r', prNumber: 12, headSha: snap.headSha, generation: 'gen-1',
    timeoutSeconds: 1800, until: 'merge', wakeOnConflict: true, checks: 'required',
    watchId: snap.watchId, wakeOn: ['check_failed', 'feedback', 'conflict'], watchWakeCount: 0,
    watchExpiresAt: new Date(NOW + 86_400_000).toISOString(), result: result(snap), ...patch,
  };
}

describe('the merge hint in a standing watch wake', () => {
  it('names the open, green, unqueued pull request', () => {
    expect(resultText(resolvedWake(snapshot()))).toContain(HINT);
  });

  it.each<[string, Partial<PrWatchSnapshot>]>([
    ['a draft', { isDraft: true }],
    ['a closed pull request', { state: 'CLOSED' }],
    ['a merged pull request', { state: 'MERGED' }],
    ['a check still running', { checks: { total: 3, passed: 2, failed: 0, pending: 1, skipped: 0, cancelled: 0 } }],
    ['a failed check', { checks: { total: 3, passed: 2, failed: 1, pending: 0, skipped: 0, cancelled: 0 } }],
    ['a cancelled check', { checks: { total: 3, passed: 2, failed: 0, pending: 0, skipped: 0, cancelled: 1 } }],
    ['no checks', { checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, cancelled: 0 } }],
    ['no check observation and no CLEAN state', { checks: undefined, mergeStateStatus: 'UNSTABLE' }],
    ['a BLOCKED pull request with green checks', { mergeStateStatus: 'BLOCKED' }],
    ['a DIRTY pull request', { mergeStateStatus: 'DIRTY' }],
    ['a change request', { reviewDecision: 'CHANGES_REQUESTED' }],
    ['a merge queue entry', { isInMergeQueue: true }],
    ['auto-merge on', { autoMergeEnabled: true }],
    ['a conflict', { mergeable: 'CONFLICTING' }],
  ])('leaves it out for %s', (_name, patch) => {
    expect(resultText(resolvedWake(snapshot(patch)))).not.toContain(HINT);
  });

  // A merge_blocked or feedback watch reads no checks: GitHub's CLEAN state stands for them.
  it('names a CLEAN pull request on a wake that read no checks', () => {
    expect(resultText(resolvedWake(snapshot({ checks: undefined, trigger: 'merge_blocked' }), { wakeOn: ['merge_blocked', 'feedback', 'conflict'] }))).toContain(HINT)
  })

  // A head change fires before the checks are read: a new head, or a retarget with no new head.
  it.each([['a new head', HEAD_2], ['a retarget', undefined]])('leaves it out of a head change wake on %s', (_name, observedHeadSha) => {
    const wake = resolvedWake(snapshot({ checks: undefined, trigger: 'head_changed' }))
    const headChanged = { ...wake, result: { ...wake.result!, outcome: 'head_changed' as const, ...(observedHeadSha ? { observedHeadSha } : {}) } }
    expect(resultText(headChanged)).not.toContain(HINT)
    const successor = buildStandingSuccessor(headChanged, headChanged.result, { headSha: HEAD_1, lastObservedAt: AT, terminal: false }, NOW)!
    expect(successor.seenCursor?.mergeHintHeadSha).toBeUndefined()
  })

  it('shows it once per head across the watch chain', () => {
    const first = resolvedWake(snapshot());
    expect(resultText(first)).toContain(HINT);
    const successor = buildStandingSuccessor(first, first.result!, { headSha: HEAD_1, lastObservedAt: AT, terminal: false, seenCursor: { reviews: [], threads: [], commentIds: [] } }, NOW)!;
    expect(successor.seenCursor?.mergeHintHeadSha).toBe(HEAD_1);

    const sameHead = { ...successor, phase: WAIT_PHASE.resolved, result: result(snapshot({ wakeCount: 1 })) };
    expect(resultText(sameHead)).not.toContain(HINT);
    const third = buildStandingSuccessor(sameHead, sameHead.result, { headSha: HEAD_1, lastObservedAt: AT, terminal: false, seenCursor: successor.seenCursor }, NOW)!;
    expect(third.seenCursor?.mergeHintHeadSha).toBe(HEAD_1);

    const newHead = { ...third, headSha: HEAD_2, phase: WAIT_PHASE.resolved, result: result(snapshot({ headSha: HEAD_2, wakeCount: 2 })) };
    expect(resultText(newHead)).toContain(HINT);
  });

  it('records no hinted head on a wake without the hint', () => {
    const wake = resolvedWake(snapshot({ isInMergeQueue: true }));
    const successor = buildStandingSuccessor(wake, wake.result!, { headSha: HEAD_1, lastObservedAt: AT, terminal: false }, NOW)!;
    expect(successor.seenCursor?.mergeHintHeadSha).toBeUndefined();
  });
});

// real-clock: fixed fixture timestamps are never compared against Date.now().
import { describe, expect, it } from 'vitest';
import {
  makeRunRecord,
  RUN_STATUS,
} from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  makeHumanWait,
  makeWorkerWait,
} from '@open-mercato/cezar-contract/wait-factories.testkit';
import { combineTaskWaitMode, isTaskWaitMatched, matchTaskWait } from './task-wait-match.ts';

const MSG_ID = '11111111-1111-4111-8111-111111111111';

describe('matchTaskWait', () => {
  it('matches settled only when status is terminal AND executionEnded is true', () => {
    const done = makeRunRecord({ status: RUN_STATUS.done });
    expect(matchTaskWait({ run: done, unreadable: false, executionEnded: true }, ['settled'])).toMatchObject({
      state: 'matched',
      reason: 'settled',
      status: RUN_STATUS.done,
    });
    // Terminal status without executionEnded stays pending (autosave/cleanup still in flight).
    expect(matchTaskWait({ run: done, unreadable: false, executionEnded: false }, ['settled'])).toMatchObject({
      state: 'pending',
      status: RUN_STATUS.done,
    });
    const running = makeRunRecord({ status: RUN_STATUS.running });
    expect(matchTaskWait({ run: running, unreadable: false, executionEnded: true }, ['settled'])).toMatchObject({
      state: 'pending',
      status: RUN_STATUS.running,
    });
  });

  it('matches attention on permission, failed, needs-you, and needs-review; stays pending on running, queued, workers, and usage-limit', () => {
    const needsPermission = makeRunRecord({ status: RUN_STATUS.running, hasPendingPermission: true });
    expect(matchTaskWait({ run: needsPermission, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'matched',
      reason: 'attention',
      attention: 'permission',
    });

    const needsYou = makeRunRecord({ status: RUN_STATUS.waiting, waits: [makeHumanWait()] });
    expect(matchTaskWait({ run: needsYou, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'matched',
      reason: 'attention',
      attention: 'waiting',
    });

    const review = makeRunRecord({ status: RUN_STATUS.review });
    expect(matchTaskWait({ run: review, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'matched',
      reason: 'attention',
      attention: 'waiting',
    });

    const failed = makeRunRecord({ status: RUN_STATUS.failed });
    expect(matchTaskWait({ run: failed, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'matched',
      reason: 'attention',
      attention: 'error',
    });

    const running = makeRunRecord({ status: RUN_STATUS.running });
    expect(matchTaskWait({ run: running, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'pending',
    });

    const queued = makeRunRecord({ status: RUN_STATUS.queued });
    expect(matchTaskWait({ run: queued, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'pending',
    });

    const parkedOnWorkers = makeRunRecord({ status: RUN_STATUS.waiting, waits: [makeWorkerWait()] });
    expect(matchTaskWait({ run: parkedOnWorkers, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'pending',
    });

    const usageLimit = makeRunRecord({ status: RUN_STATUS.waiting, autoResumeAt: '2026-12-03T12:00:00.000Z' });
    expect(matchTaskWait({ run: usageLimit, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'pending',
    });
  });

  it('treats settled as implying attention when for is attention only', () => {
    const done = makeRunRecord({ status: RUN_STATUS.done });
    expect(matchTaskWait({ run: done, unreadable: false, executionEnded: true }, ['attention'])).toMatchObject({
      state: 'matched',
      reason: 'settled',
      status: RUN_STATUS.done,
    });
    expect(matchTaskWait({ run: done, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({
      state: 'pending',
    });
    const cancelled = makeRunRecord({ status: RUN_STATUS.cancelled });
    expect(matchTaskWait({ run: cancelled, unreadable: false, executionEnded: true }, ['attention'])).toMatchObject({
      state: 'matched',
      reason: 'settled',
      status: RUN_STATUS.cancelled,
    });
  });

  it('prefers settled over attention when both are requested and task is settled', () => {
    const failed = makeRunRecord({ status: RUN_STATUS.failed });
    expect(matchTaskWait({ run: failed, unreadable: false, executionEnded: true }, ['attention', 'settled'])).toMatchObject({
      state: 'matched',
      reason: 'settled',
      status: RUN_STATUS.failed,
    });
    expect(matchTaskWait({ run: failed, unreadable: false, executionEnded: false }, ['attention', 'settled'])).toMatchObject({
      state: 'matched',
      reason: 'attention',
      status: RUN_STATUS.failed,
    });
  });

  it('checks message before settled, attention, missing, and unreadable', () => {
    const done = makeRunRecord({ status: RUN_STATUS.done });
    expect(matchTaskWait({ run: done, unreadable: false, executionEnded: true, peerMessageId: MSG_ID }, ['message', 'settled'])).toMatchObject({
      state: 'matched',
      reason: 'message',
      messageId: MSG_ID,
    });
    expect(matchTaskWait({ run: undefined, unreadable: false, executionEnded: false, peerMessageId: MSG_ID }, ['message', 'settled'])).toMatchObject({
      state: 'matched',
      reason: 'message',
      messageId: MSG_ID,
    });
    expect(matchTaskWait({ run: undefined, unreadable: true, executionEnded: false, peerMessageId: MSG_ID }, ['message'])).toMatchObject({
      state: 'matched',
      reason: 'message',
      messageId: MSG_ID,
    });
    // Message ignored when `for` does not include 'message'.
    expect(matchTaskWait({ run: makeRunRecord({ status: RUN_STATUS.running }), unreadable: false, executionEnded: false, peerMessageId: MSG_ID }, ['settled'])).toMatchObject({
      state: 'pending',
    });
  });

  it('distinguishes missing (deleted) from unreadable (stays pending)', () => {
    expect(matchTaskWait({ run: undefined, unreadable: false, executionEnded: false }, ['settled'])).toEqual({
      state: 'missing',
      reason: 'deleted',
    });
    expect(matchTaskWait({ run: undefined, unreadable: true, executionEnded: false }, ['settled'])).toEqual({
      state: 'unreadable',
    });
    expect(isTaskWaitMatched({ state: 'missing', reason: 'deleted' })).toBe(true);
    expect(isTaskWaitMatched({ state: 'unreadable' })).toBe(false);
  });
});

describe('combineTaskWaitMode', () => {
  const matched = { state: 'matched' as const, reason: 'settled' as const, status: RUN_STATUS.done, attention: 'none' as const, attentionLabel: 'done' };
  const missing = { state: 'missing' as const, reason: 'deleted' as const };
  const pending = { state: 'pending' as const, status: RUN_STATUS.running, attention: 'running' as const, attentionLabel: 'running' };
  const unreadable = { state: 'unreadable' as const };

  it('handles empty, one, any, and all modes accurately', () => {
    expect(combineTaskWaitMode([], 'any')).toBe(false);
    expect(combineTaskWaitMode([], 'all')).toBe(false);
    expect(combineTaskWaitMode([], 'one')).toBe(false);

    expect(combineTaskWaitMode([matched], 'one')).toBe(true);
    expect(combineTaskWaitMode([pending], 'one')).toBe(false);
    expect(combineTaskWaitMode([matched, matched], 'one')).toBe(false);

    expect(combineTaskWaitMode([pending, matched], 'any')).toBe(true);
    expect(combineTaskWaitMode([unreadable, missing], 'any')).toBe(true);
    expect(combineTaskWaitMode([pending, unreadable], 'any')).toBe(false);

    expect(combineTaskWaitMode([matched, missing], 'all')).toBe(true);
    expect(combineTaskWaitMode([matched, pending], 'all')).toBe(false);
    expect(combineTaskWaitMode([matched, unreadable], 'all')).toBe(false);
  });
});

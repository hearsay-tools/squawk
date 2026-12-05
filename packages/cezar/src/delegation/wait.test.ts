import { requestOutcomeSchema } from '@open-mercato/cezar-contract/conversations';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { workerWaitRequestSchema } from '@open-mercato/cezar-contract/delegation';
import type { DeadlinedRequestWaitEntry } from '@open-mercato/cezar-contract/waits';
import { reconcileRequestWaitEntry } from './request-wait-kind.ts';

const now = '2026-09-06T12:00:00.000Z';
const workerId = randomUUID();
const secondId = randomUUID();
const requestId = randomUUID();
const other = randomUUID();
const selected: DeadlinedRequestWaitEntry = {
  id: randomUUID(),
  kind: WAIT_KIND.request,
  source: WAIT_SOURCE.agent,
  via: WAIT_VIA.squawk_wait,
  registeredAt: now,
  deadline: '2026-09-06T12:10:00.000Z',
  timeoutSeconds: 600,
  turnId: 'turn',
  phase: WAIT_PHASE.open,
  mode: 'all',
  requestIds: [requestId, other],
  requestOutcomes: [],
};

describe('worker wait request schema modes', () => {
  it('validates explicit one/any/all modes while preserving omitted legacy mode', () => {
    expect(workerWaitRequestSchema.parse({ workerIds: [workerId, secondId] })).toEqual({ workerIds: [workerId, secondId], timeoutSeconds: 600 });
    for (const mode of ['one', 'any', 'all']) expect(workerWaitRequestSchema.safeParse({ workerIds: [workerId], mode }).success).toBe(true);
    expect(workerWaitRequestSchema.safeParse({ workerIds: [workerId, secondId], mode: 'one' }).success).toBe(false);
    expect(workerWaitRequestSchema.safeParse({ workerIds: [workerId], mode: 'unknown' }).success).toBe(false);
  });
});

describe('request wait reconciliation', () => {
  it('keeps an unexpired wait unchanged and expires at the exact deadline without changing phase', () => {
    expect(reconcileRequestWaitEntry(selected, [], now).entry).toBe(selected);
    expect(reconcileRequestWaitEntry(selected, [], selected.deadline)).toEqual({ entry: selected, reason: 'timeout' });
    expect(selected.phase).toBe(WAIT_PHASE.open);
  });

  it('never times out a completion request wait without a deadline and does not reconcile a settled entry again', () => {
    const { deadline: _d, timeoutSeconds: _t, ...base } = selected;
    const completion = { ...base, source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion };
    expect(reconcileRequestWaitEntry(completion, [], '2027-09-06T12:00:00.000Z').entry).toBe(completion);
    const resolved = { ...selected, phase: WAIT_PHASE.resolved, result: { reason: 'outcome' as const } };
    expect(reconcileRequestWaitEntry(resolved, [{ requestId, status: 'replied', observedAt: now }], now)).toEqual({ entry: resolved });
  });

  it('accumulates early replies and concurrent failures until every request settles', () => {
    const reply = { requestId, status: 'replied' as const, observedAt: now, replyId: randomUUID() };
    const partial = reconcileRequestWaitEntry(selected, [reply], now);
    expect(partial).toEqual({ entry: { ...selected, requestOutcomes: [reply] } });
    const failed = { requestId: other, status: requestOutcomeSchema.shape.status.enum.failed, observedAt: now };
    expect(reconcileRequestWaitEntry(partial.entry, [reply, failed], now))
      .toEqual({ entry: { ...selected, requestOutcomes: [reply, failed] }, reason: 'outcome' });
  });

  it('keeps the first request outcome and the same open entry on a repeated request', () => {
    const reply = { requestId, status: 'replied' as const, observedAt: now };
    const partial = { ...selected, requestOutcomes: [reply] };
    const result = reconcileRequestWaitEntry(partial, [{ requestId, status: requestOutcomeSchema.shape.status.enum.failed, observedAt: now }], now);
    expect(result).toEqual({ entry: partial });
    expect(result.entry).toBe(partial);
    expect(result.entry.requestOutcomes).toEqual([reply]);
  });

  it('request wait timeout keeps partial outcomes and ignores unrelated replies', () => {
    const partial = reconcileRequestWaitEntry(selected, [{ requestId, status: 'replied', observedAt: now }, { requestId: randomUUID(), status: requestOutcomeSchema.shape.status.enum.failed, observedAt: now }], selected.deadline);
    expect(partial.reason).toBe('timeout');
    expect(partial.entry.requestOutcomes).toEqual([{ requestId, status: 'replied', observedAt: now }]);
  });
});

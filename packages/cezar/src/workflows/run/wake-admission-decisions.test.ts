import '../../built-in-wait-kinds.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA, makeTimerWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { AgentSession } from '../../core/agent-runner.ts';
import { createActiveRun } from '../active-run.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { WakeAdmission, cleanCloseFailsDelivery, shouldReparkWithoutWaits } from './wake-admission.ts';

function stateAtBoundary(boundary: boolean) {
  const state = createActiveRun({ cwd: '.', autonomous: false, pendingHumanAsk: false });
  const session: AgentSession = { open: true, result: Promise.resolve({ text: '', toolCalls: [], tokensUsed: 0 }),
    sendMessage: () => true, sendAgentMessage: () => Promise.resolve(), discardQueuedMessages() {},
    holdsHumanInput: () => false, end() {}, interrupt() {} };
  state.liveSession.attachSession(session);
  if (boundary) transitionTurnBoundary(state, { kind: 'turn-end', phase: 'ui-completed', session });
  return state;
}

afterEach(() => vi.restoreAllMocks());

describe('shouldReparkWithoutWaits', () => {
  it.each([
    { name: 'missing record', run: undefined, parked: true, boundary: true },
    { name: 'running record', run: makeRunRecord({ status: RUN_STATUS.running }), parked: true, boundary: true },
    { name: 'not parked', run: makeRunRecord({ status: RUN_STATUS.waiting }), parked: false, boundary: true },
    { name: 'not at boundary', run: makeRunRecord({ status: RUN_STATUS.waiting }), parked: true, boundary: false },
  ])('does not repark: $name', ({ run, parked, boundary }) => {
    expect(shouldReparkWithoutWaits(run, () => parked, stateAtBoundary(boundary))).toBe(false);
  });

  it.each([{ waits: undefined }, { waits: [] }, { waits: [makeTimerWait()] }])('reparks at the boundary only with no waits: %j', ({ waits }) => {
    const run = makeRunRecord({ status: RUN_STATUS.waiting, waits });
    expect(shouldReparkWithoutWaits(run, () => true, stateAtBoundary(true))).toBe(!waits?.length);
  });

  it('preserves equality when both session references are absent', () => {
    const state = createActiveRun({ cwd: '.', autonomous: false, pendingHumanAsk: false });
    expect(shouldReparkWithoutWaits(makeRunRecord({ status: RUN_STATUS.waiting }), () => true, state)).toBe(true);
  });
});

// hearsay-tools/squawk#1289: a clean close charges a failed wake only after a delivery attempt.
describe('cleanCloseFailsDelivery', () => {
  const session = stateAtBoundary(false).liveSession.session!;
  const unread = vi.fn(() => { throw Error('receipt read without a named input'); });

  it('charges nothing without an attempt and reads no owed delivery', () => {
    const owes = vi.fn(() => true);
    expect(cleanCloseFailsDelivery(undefined, unread, owes)).toBe(false);
    expect(owes).not.toHaveBeenCalled();
  });

  it('charges nothing for an attempt that named no input', () => {
    const owes = vi.fn(() => true);
    expect(cleanCloseFailsDelivery({ session, inputIds: [] }, ids => { expect(ids).toEqual([]); return true; }, owes)).toBe(false);
    expect(owes).not.toHaveBeenCalled();
  });

  it('charges an attempt only when an input it carried is owed again', () => {
    const attempt = { session, inputIds: ['first', 'second'], outcome: 'acknowledged' as const };
    const owes = vi.fn(() => true);
    expect(cleanCloseFailsDelivery(attempt, ids => { expect(ids).toEqual(['first', 'second']); return true; }, owes)).toBe(false);
    expect(owes).not.toHaveBeenCalled();
    expect(cleanCloseFailsDelivery(attempt, () => false, owes)).toBe(true);
    expect(cleanCloseFailsDelivery({ session, inputIds: ['first'] }, () => false, () => false)).toBe(false);
  });
});

describe('WakeAdmission.deliverAdmittedWake with held card wait', () => {
  it('dispatches routed answer instead of flushAgentInputs when only a resolved card wait is held behind a pending ask', () => {
    const ts = makeTimerWait().registeredAt;
    const run = makeRunRecord({
      status: RUN_STATUS.waiting,
      waits: [
        { id: '00000000-0000-4000-8000-000000000201', kind: WAIT_KIND.human, phase: WAIT_PHASE.open, via: WAIT_VIA.squawk_ask, source: WAIT_SOURCE.agent, turnId: 't1', registeredAt: ts, askSeq: 1 },
        { id: '00000000-0000-4000-8000-000000000202', kind: WAIT_KIND.card, source: WAIT_SOURCE.agent, phase: WAIT_PHASE.resolved, via: WAIT_VIA.squawk_action, turnId: 't1', registeredAt: ts, resolvedAt: ts, cardIds: [] },
      ],
    });
    const state = stateAtBoundary(true);
    const answerRoutedQuestion = vi.fn();
    const flushAgentInputs = vi.fn();
    const admission = new WakeAdmission(
      { store: { getRun: () => run, transcriptFacts: { transcriptFacts: () => ({}) } } } as never,
      { active: new Map([[run.id, state]]) } as never,
      {
        workerQuestions: { pendingAnswer: () => ({ input: { id: 'reply-1' } }) },
        inputDelivery: { answerRoutedQuestion, flushAgentInputs },
      } as never,
      40,
      5,
    );
    admission.deliverAdmittedWake(run.id);
    expect(answerRoutedQuestion).toHaveBeenCalledWith(run.id, true);
    expect(flushAgentInputs).not.toHaveBeenCalled();
  });
});

describe('WakeAdmission.failedWakeDelivery', () => {
  function makeAdmission(run: ReturnType<typeof makeRunRecord>) {
    const commitOutcome = vi.fn();
    const admission = new WakeAdmission(
      { store: { getRun: () => run, commitOutcome, transcriptFacts: { transcriptFacts: () => ({}) } } } as never,
      { active: new Map() } as never,
      { workerQuestions: { pendingAnswer: () => undefined } } as never,
      40,
      3,
    );
    const backoff = vi.spyOn(admission, 'backoff');
    const stopRetry = vi.spyOn(admission, 'stopRetry');
    return { admission, commitOutcome, backoff, stopRetry };
  }

  it('settles usage-limit and provider errors even when only an open wait remains and nothing is owed', () => {
    const run = makeRunRecord({ status: RUN_STATUS.running, waits: [makeTimerWait({ phase: WAIT_PHASE.open })] });
    const { admission, commitOutcome, backoff } = makeAdmission(run);
    expect(admission.failedWakeDelivery(run.id, "You've hit your individual spend limit · your 5-hour limit resets 5:10pm (Europe/Warsaw)")).toBe('settle');
    expect(admission.failedWakeDelivery(run.id, 'API Error: 429 {"type":"rate_limit_error"}')).toBe('settle');
    expect(admission.failedWakeDelivery(run.id, 'API Error: 503 Service Unavailable')).toBe('settle');
    expect(commitOutcome).not.toHaveBeenCalled();
    expect(backoff).not.toHaveBeenCalled();
  });

  it('settles provider errors without charging waitDeliveryFailures when a resolved wait is owed', () => {
    const run = makeRunRecord({ status: RUN_STATUS.running, waits: [makeTimerWait({ phase: WAIT_PHASE.resolved })] });
    const { admission, commitOutcome, backoff } = makeAdmission(run);
    expect(admission.failedWakeDelivery(run.id, 'API Error: 429 {"type":"rate_limit_error"}')).toBe('settle');
    expect(commitOutcome).not.toHaveBeenCalled();
    expect(backoff).not.toHaveBeenCalled();
  });

  it('keeps parking non-retryable request errors when an open wait remains and nothing is owed', () => {
    const run = makeRunRecord({ status: RUN_STATUS.running, waits: [makeTimerWait({ phase: WAIT_PHASE.open })] });
    const { admission, commitOutcome, backoff } = makeAdmission(run);
    expect(admission.failedWakeDelivery(run.id, 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error"}}')).toBe('park');
    expect(commitOutcome).not.toHaveBeenCalled();
    expect(backoff).not.toHaveBeenCalled();
  });
});

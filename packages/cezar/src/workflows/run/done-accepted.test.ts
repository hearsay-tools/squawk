import '../../features/pull-requests/boot.testkit.ts';
import '../../features/conversations/boot.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInput, Wait } from '@open-mercato/cezar-contract';
import { workerOutcomeSchema } from '@open-mercato/cezar-contract/worker-outcome';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { makeRunEvent, makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait, makePeerWait, makePrWait, makeProcessWait, makeSubagentWait, makeTimerWait, makeWorkerRequestWait, makeWorkerWait, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { AgentSession } from '../../core/agent-runner.ts';
import { createActiveRun } from '../active-run.ts';
import { decodeRunRow } from '../../runs/run-decode.ts';
import { acceptedDoneDelivery, factsAtDone, owedAtDone, reconsideredBy, selectDeliverableAtDone } from './done-accepted.ts';
import { acceptedDoneHolds } from './turn-settler.ts';
import { InputFlight } from './input-delivery.ts';
import { boundaryInputFixture } from './boundary-input-order.testkit.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';

const resolved = <W extends Wait>(wait: W): W => ({ ...wait, phase: WAIT_PHASE.resolved, resolvedAt: wait.resolvedAt ?? new Date().toISOString() });
const input = (over: Partial<AgentInput> = {}): AgentInput => ({ id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId: randomUUID(), text: 'input', createdAt: new Date().toISOString(), ...over });
const BASE_AT = '2026-11-16T10:00:00.000Z', BASE_BEFORE = '2026-11-16T09:59:59.000Z', BASE_AFTER = '2026-11-16T10:00:01.000Z';
const timerAt = makeTimerWait({ registeredAt: BASE_AT });
const prAt = makePrWait({ registeredAt: BASE_AT });
const askedAt = makeHumanWait({ registeredAt: BASE_AT });
const conversation = (kind: 'request' | 'progress' | 'follow-up' | 'reply', relationship?: 'peer') =>
  ({ senderRunId: randomUUID(), recipientRunId: randomUUID(), kind, ...(relationship ? { relationship } : {}) });

describe('input after an accepted done (hearsay-tools/squawk#2587)', () => {
  it.each<[string, Wait, string | undefined]>([
    ['a passed check keeps it', makePrWait({ result: { outcome: 'passed', headSha: 'a'.repeat(40), observedAt: new Date().toISOString(), checks: [], totalChecks: 1, truncated: false } }), undefined],
    ['a merged PR keeps it', makePrWait({ until: 'merge', result: { outcome: 'merged', headSha: 'a'.repeat(40), observedAt: new Date().toISOString(), checks: [], totalChecks: 0, truncated: false } }), undefined],
    ['a failed check withdraws it', makePrWait({ result: { outcome: 'failed', headSha: 'a'.repeat(40), observedAt: new Date().toISOString(), checks: [], totalChecks: 1, truncated: false } }), 'a failed pr wait result'],
    ['a fired timer keeps it', makeTimerWait(), undefined],
    ['a process that exited 0 keeps it', makeProcessWait({ result: { outcome: 'exited', exitCode: 0, observedAt: new Date().toISOString() } }), undefined],
    ['a process that exited 1 withdraws it', makeProcessWait({ result: { outcome: 'exited', exitCode: 1, observedAt: new Date().toISOString() } }), 'a failed process wait result'],
    ['a worker outcome keeps it', makeWorkerWait({ result: { reason: 'outcome' } }), undefined],
    ['a request that timed out withdraws it', makeWorkerRequestWait({ result: { reason: 'timeout' } }), 'a failed request wait result'],
    ['a peer wait that timed out withdraws it', makePeerWait({ result: { reason: 'timeout' } }), 'a failed task wait result'],
    ['an interrupted subagent wait withdraws it', makeSubagentWait({ result: { reason: 'interrupted' } }), 'a failed subagent wait result'],
  ])('%s', (_name, wait, reason) => {
    const run = makeRunRecord({ waits: [resolved(wait)] });
    expect(reconsideredBy(run, [wait.id])).toBe(reason);
  });

  it('a worker outcome that failed withdraws it', () => {
    const wait = makeWorkerWait({ result: { reason: 'outcome' } });
    const failed = { ...wait, outcomes: [{ taskId: wait.ids[0]!, revision: 0, reason: 'settled' as const, relation: 'supervised' as const, status: workerOutcomeSchema.shape.status.enum.failed, observedAt: new Date().toISOString() }] };
    expect(reconsideredBy(makeRunRecord({ waits: [resolved(failed)] }), [wait.id])).toBe('a failed task wait result');
  });

  it.each<[string, AgentInput, string | undefined]>([
    ['a progress note keeps it', input({ conversation: conversation('progress', 'peer') }), undefined],
    ['a reply keeps it', input({ conversation: conversation('reply') }), undefined],
    ['a lifecycle observation keeps it', input({ source: agentInputSchema.shape.source.enum.lifecycle }), undefined],
    ['a peer request withdraws it', input({ conversation: conversation('request', 'peer') }), 'a new peer request'],
    ['a family follow-up withdraws it', input({ conversation: conversation('follow-up') }), 'a new agent request'],
    ['the parent\'s instruction withdraws it', input(), 'a new instruction from the parent'],
  ])('%s', (_name, entry, reason) => {
    expect(reconsideredBy(makeRunRecord({ agentInputs: [entry] }), [entry.id])).toBe(reason);
  });
});

describe('input owed at squawk_done (hearsay-tools/squawk#2587)', () => {
  const session = { open: true, holdsHumanInput: () => false } as unknown as AgentSession;
  const live = (consumption: 'observable' | 'unobservable') => {
    const state = createActiveRun({ cwd: '.', pendingHumanAsk: false, autonomous: false });
    state.liveSession.attachSession(session);
    state.inputState.declareDelivery({ mode: 'steer', consumption, acknowledgement: 'response', humanInputAtTurnEnd: 'never-held', via: 'steer' });
    state.inputState.resetEarlyConsumption();
    state.inputState.resetUnreadInputs();
    return state;
  };

  it('lists a resolved result, queued input and an unread submission, and leaves out what this turn already has', () => {
    const result = resolved(makePrWait());
    const resultInput = input({ id: result.id, source: agentInputSchema.shape.source.enum.lifecycle });
    const queued = input({ conversation: conversation('progress', 'peer') });
    const opening = input();
    const read = input({ deliveredAt: new Date().toISOString(), consumedAt: new Date().toISOString() });
    const steered = input(), openedTurn = input(), unread = input({ deliveredAt: new Date().toISOString() });
    const state = live('observable');
    state.inputState.attachFlight(new InputFlight(session, [steered.id, openedTurn.id]));
    state.inputState.recordEarlyConsumption(openedTurn.id);
    state.inputState.recordUnreadInput(unread.id);
    state.inputState.selectOpeningInput(opening.id);
    const run = makeRunRecord({ waits: [result], agentInputs: [resultInput, queued, opening, read, steered, openedTurn, unread] });
    expect(owedAtDone(run, state)).toEqual([
      { kind: 'wait_result', wait_id: result.id, wait_kind: 'pr' },
      { kind: 'in_flight', input_id: steered.id },
      { kind: 'unread', input_id: unread.id },
      { kind: 'queued', input_id: queued.id, source: 'peer' },
    ]);
  });

  // B1: an acknowledgement is not a read (runners/opencode/opencode-steering.test.ts): an instruction the
  // harness accepted and the model has not read is owed, in memory and on the saved row.
  it('owes delivered input the model has not read, also when only the saved row says so', () => {
    const unread = input({ deliveredAt: new Date().toISOString(), awaitingRead: true });
    expect(owedAtDone(makeRunRecord({ agentInputs: [unread] }), live('observable'))).toEqual([{ kind: 'unread', input_id: unread.id }]);
  });

  // The input submitted at the boundary that opened this turn is the turn's own, also on a harness
  // that reports its read only when the turn completes (Codex).
  it('owes no input that opened this turn, read or not', () => {
    const opener = input({ deliveredAt: new Date().toISOString(), awaitingRead: true });
    const state = live('observable');
    state.inputState.recordUnreadInput(opener.id);
    state.inputState.markTurnOpeners([opener.id], true);
    expect(owedAtDone(makeRunRecord({ agentInputs: [opener] }), state)).toEqual([]);
  });

  it('owes no message the agent already read through its inbox', () => {
    const claimed = input({ inboxClaim: { receiptId: randomUUID(), generation: randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString() } });
    expect(owedAtDone(makeRunRecord({ agentInputs: [claimed] }), live('observable'))).toEqual([]);
  });

  // D1: a result the harness reported read before its acknowledgement is not owed again.
  it('owes no wait result whose delivery the harness already reported read', () => {
    const result = resolved(makeTimerWait());
    const state = live('observable');
    state.inputState.attachFlight(new InputFlight(session, [result.id]));
    state.inputState.recordEarlyConsumption(result.id);
    expect(owedAtDone(makeRunRecord({ waits: [result], agentInputs: [input({ id: result.id, source: agentInputSchema.shape.source.enum.lifecycle })] }), state)).toEqual([]);
  });

  it('owes nothing for the flight that opened the turn on a harness that cannot report reads', () => {
    const opened = input();
    const state = live('unobservable');
    state.inputState.attachFlight(new InputFlight(session, [opened.id]));
    expect(owedAtDone(makeRunRecord({ agentInputs: [opened] }), state)).toEqual([]);
  });

  it('selectDeliverableAtDone formats ready wait results and queued inputs while excluding in-flight, unread, claimed, and opening inputs', () => {
    const pr = resolved(makePrWait({ resolvedAt: BASE_BEFORE }));
    const prInput = input({ id: pr.id, source: agentInputSchema.shape.source.enum.lifecycle });
    const carriedInput = input({ text: 'carried msg', conversation: conversation('progress') });
    const upgradedWait = resolved(makeWorkerWait({ resolvedAt: BASE_AT, wakeInputId: carriedInput.id, result: { reason: 'outcome' } }));
    const orphanWait = resolved(makeTimerWait({ via: WAIT_VIA.squawk_wait, resolvedAt: BASE_AFTER, note: 'no-row' }));
    const peerMsg = input({ text: 'peer update', conversation: conversation('progress', 'peer') });
    const steered = input({ text: 'in flight' });
    const unread = input({ text: 'unread', deliveredAt: BASE_AT, awaitingRead: true });
    const claimed = input({ text: 'claimed', inboxClaim: { receiptId: randomUUID(), generation: randomUUID(), expiresAt: BASE_AFTER } });
    const opening = input({ text: 'opening' });
    const state = live('observable');
    state.inputState.attachFlight(new InputFlight(session, [steered.id]));
    state.inputState.recordUnreadInput(unread.id);
    state.inputState.selectOpeningInput(opening.id);
    const run = makeRunRecord({ waits: [orphanWait, upgradedWait, pr], agentInputs: [prInput, carriedInput, peerMsg, steered, unread, claimed, opening] });
    const batch = selectDeliverableAtDone(run, state, entry => `[${entry.source}] ${entry.text}`, { workerStatus: () => 'done' });
    expect(batch.items.map(item => ({ kind: item.kind, id: item.kind === 'wait_result' ? item.wait_id : item.input_id }))).toEqual([
      { kind: 'wait_result', id: pr.id },
      { kind: 'wait_result', id: upgradedWait.id },
      { kind: 'wait_result', id: orphanWait.id },
      { kind: 'queued', id: peerMsg.id },
    ]);
    expect(batch.items[1]!.text).toContain('[agent] carried msg\n\n');
    expect(batch.items[2]!.text).toContain('no-row');
    expect(batch.items[3]).toEqual({ kind: 'queued', input_id: peerMsg.id, source: 'peer', text: '[agent] peer update' });
    expect(batch.inputIds).toEqual([pr.id, carriedInput.id, orphanWait.id, peerMsg.id]);
    expect(batch.resolvedIds).toEqual([pr.id, carriedInput.id, orphanWait.id]);
    expect(batch.chargingWaits.map(wait => wait.id)).toEqual([orphanWait.id]);
    expect(batch.hasCycleResetInput).toBe(true);
  });

  it('selectDeliverableAtDone enforces the 100,000-char and 32-queued-item caps without splitting one valid message', () => {
    const state = live('observable');
    const huge = input({ text: 'a'.repeat(100_000) });
    const second = input({ text: 'second' });
    const hugeBatch = selectDeliverableAtDone(makeRunRecord({ agentInputs: [huge, second] }), state, entry => `hdr:${entry.text}`, {});
    expect(hugeBatch.items).toHaveLength(1);
    expect(hugeBatch.inputIds).toEqual([huge.id]);

    const many = Array.from({ length: 35 }, (_, idx) => input({ text: `m-${idx}` }));
    const capped = selectDeliverableAtDone(makeRunRecord({ agentInputs: many }), state, entry => entry.text, {});
    expect(capped.items).toHaveLength(32);
    expect(capped.inputIds).toEqual(many.slice(0, 32).map(entry => entry.id));
  });
});

describe('whether an accepted done still holds at the turn end (hearsay-tools/squawk#2587)', () => {
  // Every fact is ordered by identity against what the run held at acceptance, never by clock
  // time: these cases put everything in the done's own millisecond.
  const at = BASE_AT;
  type Row = Partial<Parameters<typeof makeRunRecord>[0]>;
  /** The run at the turn end, after `then` was the run when the done was accepted. */
  const decide = (then: Row, now: Row, events = [makeRunEvent({ type: 'user-message', seq: 9 })], turn = {}) => {
    const done = { session: 'generation', at, seq: 10, ...factsAtDone(makeRunRecord(then)) };
    return acceptedDoneHolds(makeRunRecord({ ...then, ...now, doneAccepted: done }), events, turn);
  };
  const holds = (now: Row = {}, events?: ReturnType<typeof makeRunEvent>[], turn = {}) => decide({}, now, events, turn);
  const kept = { holds: true };
  const withdrawn = (reason: string) => ({ holds: false, reason, byInput: expect.any(Boolean) });
  const earlier = input({ createdAt: at, deliveredAt: at, consumedAt: at });
  const pr = (outcome: 'failed' | 'passed') => ({ outcome, headSha: 'a'.repeat(40), observedAt: at, checks: [], totalChecks: 1, truncated: false });

  it.each<[string, Row, Row, { holds: boolean; reason?: string }]>([
    ['nothing after the done keeps it', {}, {}, kept],
    ['a progress note after the done keeps it', { agentInputs: [earlier] }, { agentInputs: [earlier, input({ createdAt: at, conversation: conversation('progress', 'peer') })] }, kept],
    // B2: a peer follow-up the message inbox acknowledged.
    ['a peer follow-up read through the inbox withdraws it', { agentInputs: [earlier] }, { agentInputs: [earlier, input({ createdAt: at, deliveredAt: at, conversation: conversation('follow-up', 'peer') })] }, withdrawn('a new peer request')],
    // B3: the opening input of a continuation that resumes a stopped worker.
    ['an agent request that opens a continuation withdraws it', {}, { agentInputs: [input({ createdAt: at, conversation: conversation('request') })] }, withdrawn('a new agent request')],
    ['the parent\'s steer in the done\'s millisecond withdraws it', { agentInputs: [earlier] }, { agentInputs: [earlier, input({ createdAt: at })] }, withdrawn('a new instruction from the parent')],
    ['an instruction from before the done keeps it', { agentInputs: [{ ...earlier, conversation: conversation('request') }] }, {}, kept],
    // B4: a peer wait from `hsq message wait --peer`, outside the tool.
    ['a peer wait registered through the CLI withdraws it', {}, { waits: [makePeerWait({ registeredAt: at, via: WAIT_VIA['cez-message-wait'] })] }, withdrawn('the agent registered a wait')],
    // Round 2, B2: a wait registered in the done's own millisecond.
    ['a wait registered in the done\'s millisecond withdraws it', {}, { waits: [makeTimerWait({ registeredAt: at, via: WAIT_VIA.squawk_wait })] }, withdrawn('the agent registered a wait')],
    // D2: a replayed registration registers nothing new.
    ['a wait registered before the done keeps it, also in its millisecond', { waits: [timerAt] }, { waits: [timerAt] }, kept],
    ['the completion wait keeps it', {}, { waits: [makeWorkerWait({ registeredAt: at, source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion })] }, kept],
    ['a question asked after the done withdraws it', {}, { waits: [makeHumanWait({ registeredAt: at })] }, withdrawn('the agent asked the user')],
    ['a failed result of a wait open at the done withdraws it', { waits: [prAt] }, { waits: [{ ...resolved({ ...prAt, result: pr('failed') }), resolvedAt: at }] }, withdrawn('a failed pr wait result')],
    ['a passed result after the done keeps it', { waits: [prAt] }, { waits: [{ ...resolved({ ...prAt, result: pr('passed') }), resolvedAt: at }] }, kept],
    // The question this turn's opening answered is settled at its turn end, after the done.
    ['an answered question settled after the done keeps it', { waits: [askedAt] }, { waits: [], lastWaits: [{ ...askedAt, phase: WAIT_PHASE.delivered, deliveredAt: at }] }, kept],
    ['a failed result settled before the done keeps it', { lastWaits: [{ ...prAt, phase: WAIT_PHASE.delivered, resolvedAt: at, result: pr('failed') }] }, {}, kept],
  ])('%s', (_name, then, now, expected) => {
    expect(decide(then, now)).toEqual(expected);
  });

  it('a human message recorded after the done withdraws it; one before keeps it', () => {
    expect(holds({}, [makeRunEvent({ type: 'user-message', seq: 11 })])).toEqual(withdrawn('a new human message'));
    expect(holds({}, [makeRunEvent({ type: 'user-message', seq: 10 })])).toEqual(kept);
  });

  // A ScheduleWakeup in the turn that accepted the done loses to it (run-schedule-wakeup.test.ts);
  // one in a later turn is a wait the agent registers after it.
  it('a ScheduleWakeup in a later turn or a native question withdraws it', () => {
    expect(holds({}, [makeRunEvent({ type: 'turn.started', seq: 11 })], { scheduledWake: true })).toEqual(withdrawn('the agent scheduled a wake-up'));
    expect(holds({}, [makeRunEvent({ type: 'turn.started', seq: 8 })], { scheduledWake: true })).toEqual(kept);
    expect(holds({}, [], { nativeAsk: true })).toEqual(withdrawn('the agent asked the user'));
  });

  // B5: the done's free delivery turn is granted once; later deliveries charge as wakes do.
  it('grants one free delivery turn per accepted done', () => {
    const result = resolved(timerAt);
    const done = { session: 'generation', at, seq: 10, ...factsAtDone(makeRunRecord({ waits: [timerAt] })) };
    const run = makeRunRecord({ doneAccepted: done, waits: [result] });
    expect(acceptedDoneDelivery(run, [], [result.id])).toBe('free');
    expect(acceptedDoneDelivery({ ...run, doneAccepted: { ...done, freeTurn: true } }, [], [result.id])).toBe('kept');
    expect(acceptedDoneDelivery(makeRunRecord({ waits: [result] }), [], [result.id])).toBeUndefined();
  });
});

describe('the input that opened this turn (hearsay-tools/squawk#2587)', () => {
  // Round 2, B1: only a submission the transport accepted at a boundary opens the turn after it.
  // A refused one, and one retried after another turn started, is not this turn's own.
  it('owes an input refused at a boundary and retried mid-turn after a human turn started', async () => {
    const f = boundaryInputFixture();
    f.state.inputState.declareDelivery({ mode: 'steer', consumption: 'observable', acknowledgement: 'response', humanInputAtTurnEnd: 'never-held', via: 'steer' });
    f.state.inputState.resetUnreadInputs();
    f.state.inputState.resetEarlyConsumption();
    const retried = input({ parentRunId: f.run.id });
    f.store.commitAgentInputs(f.run.id, [retried]);
    transitionTurnBoundary(f.state, { kind: 'turn-end', phase: 'ui-completed', session: f.wire });
    vi.mocked(f.wire.sendAgentMessage).mockReturnValueOnce(false);
    expect(f.delivery.submitAgentInput(f.run.id, f.state, [{ type: 'text', text: 'retried' }], [retried.id])).toBe(false);
    expect(f.delivery.sendMessage(f.run.id, [{ type: 'text', text: 'A human turn' }])).toBe(true);
    transitionTurnBoundary(f.state, { kind: 'turn-started', phase: 'clear-boundary', session: f.wire });
    expect(f.delivery.submitAgentInput(f.run.id, f.state, [{ type: 'text', text: 'retried' }], [retried.id])).toBe(true);
    await f.state.inputState.agentInputFlight?.settled;
    expect(owedAtDone(f.store.getRun(f.run.id)!, f.state)).toEqual([{ kind: 'unread', input_id: retried.id }]);
  });
});

describe('a done saved before its identity facts (hearsay-tools/squawk#2587)', () => {
  // hearsay-tools/squawk#3708 saved `{ session, at, seq, summary? }`. The upgrade reads what the run
  // held at `at`, as that build decided, so the done survives and still holds.
  const at = BASE_AT, before = BASE_BEFORE, after = BASE_AFTER;
  const known = makePrWait({ registeredAt: before });
  const earlier = input({ createdAt: before, deliveredAt: before, consumedAt: before });
  const saved = (over: Partial<Parameters<typeof makeRunRecord>[0]> = {}) => decodeRunRow(JSON.stringify({
    ...makeRunRecord({ status: RUN_STATUS.waiting, waits: [known], agentInputs: [earlier], ...over }),
    doneAccepted: { session: 'generation', at, seq: 10, summary: 'shipped' },
  }))!.run;

  it('reads the waits and the last input it held at the done, and the done still holds', () => {
    const run = saved();
    expect(run.doneAccepted).toEqual({ session: 'generation', at, seq: 10, summary: 'shipped', openWaits: [known.id], settledWaits: [], lastInput: earlier.id });
    expect(acceptedDoneHolds(run, [])).toEqual({ holds: true });
  });

  it('reads a wait registered after the done as new to it', () => {
    const later = makePrWait({ registeredAt: after, via: WAIT_VIA.squawk_wait });
    const run = saved({ waits: [known, later] });
    expect(run.doneAccepted?.openWaits).toEqual([known.id]);
    expect(acceptedDoneHolds(run, [])).toEqual({ holds: false, reason: 'the agent registered a wait', byInput: false });
  });
});

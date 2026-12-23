import '../../features/pull-requests/boot.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentInput, Wait } from '@open-mercato/cezar-contract';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { makePrWait, makeTimerWait, WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { seedWaits } from '../../runs/run-store.testkit.ts';
import { unused } from '../unused.testkit.ts';
import { boundaryInputFixture } from './boundary-input-order.testkit.ts';
import { InputFlight } from './input-delivery.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { RunFinish, type RunFinishFacade, type RunFinishPeers } from './run-finish.ts';

const AGENT_SOURCE = agentInputSchema.shape.source.enum.agent;
const LIFECYCLE_SOURCE = agentInputSchema.shape.source.enum.lifecycle;

const resolved = <W extends Wait>(wait: W): W => ({ ...wait, phase: WAIT_PHASE.resolved, resolvedAt: new Date().toISOString() });
const makeInput = (parentRunId: string, over: Partial<AgentInput> = {}): AgentInput => (
  { id: randomUUID(), source: AGENT_SOURCE, parentRunId, text: 'queued message', createdAt: new Date().toISOString(), ...over }
);

function createFinishFixture(opts: { automaticWakes?: number; maxAutoContinues?: number } = {}) {
  const f = boundaryInputFixture();
  f.state.liveSession.beginCiGeneration('generation');
  f.state.inputState.declareDelivery({ mode: 'steer', consumption: 'observable', acknowledgement: 'response', humanInputAtTurnEnd: 'never-held', via: 'steer' });
  f.state.inputState.resetEarlyConsumption();
  f.state.inputState.resetUnreadInputs();
  if (opts.automaticWakes !== undefined) f.store.updateRun(f.run.id, { automaticWakes: opts.automaticWakes });
  const reconcileWorkerWaits = vi.fn(() => { f.log.push('reconcile'); });
  const retireEmptyWake = vi.fn(() => { f.log.push('retire-wake'); });
  const cancelAutomaticAtCap = vi.fn((runId: string, waits: readonly Wait[]) => {
    f.log.push('cancel-cap');
    f.waitEngine.cancel(runId, waits.map(wait => wait.id));
  });
  const finish = new RunFinish(
    f.context,
    unused<RunFinishFacade>('done facade', { active: f.active, reconcileWorkerWaits }),
    unused<RunFinishPeers>('done peers', {
      waitEngine: f.waitEngine,
      turnSettler: f.settler,
      line: f.line,
      wakeAdmission: unused<RunFinishPeers['wakeAdmission']>('wakeAdmission', {
        retireEmptyWake,
        cancelAutomaticAtCap,
        automaticWakes: () => (f.store.getRun(f.run.id)?.automaticWakes ?? 0) + (f.state.inputState.openingWake?.wakeReserved ? 1 : 0),
      }),
    }),
    opts.maxAutoContinues ?? 40,
  );
  vi.spyOn(finish, 'completionRefusal').mockReturnValue(undefined);
  return { ...f, finish, reconcileWorkerWaits, retireEmptyWake, cancelAutomaticAtCap };
}

/** A run whose timer opens a new session: the wake is reserved and not yet acknowledged. */
function openedByTimer(f: ReturnType<typeof createFinishFixture>, ...beside: AgentInput[]) {
  const openingTimer = resolved(makeTimerWait({ note: 'opening-wake-timer' }));
  seedWaits(f.store, f.run.id, { waits: [openingTimer] });
  f.store.commitAgentInputs(f.run.id, [makeInput(f.run.id, { id: openingTimer.id, source: LIFECYCLE_SOURCE }), ...beside]);
  Object.assign(f.inputPeers, {
    waitEngine: f.waitEngine,
    wakeAdmission: unused<typeof f.inputPeers.wakeAdmission>('wakeAdmission', {
      restoreWorkerWaitInputs: () => undefined,
      routedAnswer: () => undefined,
      pendingConversationWakes: () => f.store.getRun(f.run.id)?.agentInputs?.filter(i => !i.deliveredAt) ?? [],
      automaticWakes: () => f.store.getRun(f.run.id)?.automaticWakes ?? 0,
    }),
  });
  const prepared = f.delivery.prepareOpeningWake(f.run.id, f.state, { id: randomUUID(), origin: 'lifecycle', text: '', waitWake: true, createdAt: new Date().toISOString() }, '');
  expect(prepared.kind).toBe('wake');
  expect(f.state.inputState.openingWake?.wakeReserved).toBe(true);
  return openingTimer;
}

afterEach(() => vi.restoreAllMocks());

describe('RunFinish.acceptDone report reminder (hearsay-tools/squawk#5690)', () => {
  const reminder = expect.stringContaining('squawk_report');
  const report = { headline: 'Shipped', updatedAt: new Date(0).toISOString(), fingerprint: { pullRequests: [], workers: [] } };

  it('reminds a root task with no report, on a task and on a step, and accepts the done', () => {
    const f = createFinishFixture();
    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toEqual({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [], reminder });
    const session = f.state.liveSession.session!;
    transitionTurnBoundary(f.state, { kind: 'session-open', phase: 'scope-step', session, next: { session, label: 'Review' } });
    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toEqual({ ok: true, finishes: 'at_turn_end', completes: 'step', next_step: 'Review', open_waits: [], reminder });
  });

  it('sends no reminder to a task that reported', () => {
    const f = createFinishFixture();
    f.store.updateRun(f.run.id, { report });
    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toEqual({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [] });
  });

  it('sends no reminder to a worker', () => {
    const f = createFinishFixture();
    const run = f.store.getRun(f.run.id)!;
    const getRun = f.store.getRun.bind(f.store);
    const workspace = { ownerRunId: run.id, resourceId: randomUUID(), kind: 'shared' as const, path: '/tmp', hostRunId: randomUUID(), baselineSha: 'a'.repeat(40) };
    vi.spyOn(f.store, 'getRun').mockImplementation(id => {
      const found = getRun(id);
      return found && id === run.id ? { ...found, delegation: { role: 'worker', permissions: [], parentRunId: workspace.hostRunId, workspace } } : found;
    });
    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toEqual({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [] });
  });
});

describe('RunFinish.acceptDone input_pending direct delivery (hearsay-tools/squawk#4697)', () => {
  it('delivers resolved wait results and queued messages directly, commits receipts, and accepts the next same-turn squawk_done', () => {
    const f = createFinishFixture();
    const wait = resolved(makePrWait({
      result: { outcome: 'passed', headSha: 'a'.repeat(40), observedAt: new Date().toISOString(), checks: [], totalChecks: 1, truncated: false },
    }));
    const waitInput = makeInput(f.run.id, { id: wait.id, source: LIFECYCLE_SOURCE, text: 'wait result' });
    const peerMsg = makeInput(f.run.id, {
      text: 'Peer progress update',
      conversation: { senderRunId: randomUUID(), recipientRunId: f.run.id, kind: 'progress', relationship: 'peer' },
    });
    seedWaits(f.store, f.run.id, { waits: [wait] });
    f.store.commitAgentInputs(f.run.id, [waitInput, peerMsg]);
    f.store.commitOutcome(f.run.id, { kind: 'counted', waitDeliveryFailures: 2 });

    const refused = f.finish.acceptDone(f.run.id, 'generation', { summary: 'done' });
    expect(refused).toMatchObject({
      ok: false,
      code: 'input_pending',
      open_waits: [],
      delivered: [
        { kind: 'wait_result', wait_id: wait.id, wait_kind: WAIT_KIND.pr, text: expect.stringContaining('CI wait observation') },
        { kind: 'queued', input_id: peerMsg.id, source: 'peer', text: expect.stringContaining('Peer progress update') },
      ],
    });
    expect(refused.ok === false && refused.owed).toBeUndefined();
    expect(refused.ok === false && refused.message).toContain('delivered');

    const after = f.store.getRun(f.run.id)!;
    expect(after.waits ?? []).toEqual([]);
    expect(after.lastWaits).toEqual([expect.objectContaining({ id: wait.id, phase: WAIT_PHASE.delivered })]);
    expect(after.waitDeliveryFailures).toBeUndefined();
    expect(after.automaticWakes ?? 0).toBe(0);
    for (const id of [wait.id, peerMsg.id]) {
      const entry = after.agentInputs?.find(item => item.id === id);
      expect(entry?.deliveredAt).toBeTruthy();
      expect(entry?.consumedAt).toBeTruthy();
      expect(entry?.awaitingRead).toBeUndefined();
    }
    expect(f.reconcileWorkerWaits).toHaveBeenCalledTimes(1);
    expect(f.retireEmptyWake).toHaveBeenCalledWith(f.run.id);

    const accepted = f.finish.acceptDone(f.run.id, 'generation', { summary: 'done after reading' });
    expect(accepted).toMatchObject({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [] });
  });

  it('keeps in_flight and unread inputs guarded in owed without double-delivering, both alone and beside ready items', () => {
    const f = createFinishFixture();
    const inFlight = makeInput(f.run.id, { text: 'already on wire' });
    const unread = makeInput(f.run.id, { text: 'acknowledged unread' });
    f.store.commitAgentInputs(f.run.id, [inFlight, unread]);
    f.store.commitOutcome(f.run.id, { kind: 'delivered', inputIds: [unread.id], at: new Date().toISOString(), awaitingRead: true });
    f.state.inputState.attachFlight(new InputFlight(f.wire, [inFlight.id]));
    f.state.inputState.recordUnreadInput(unread.id);

    const guardedOnly = f.finish.acceptDone(f.run.id, 'generation', {});
    expect(guardedOnly).toMatchObject({
      ok: false,
      code: 'input_pending',
      owed: [{ kind: 'in_flight', input_id: inFlight.id }, { kind: 'unread', input_id: unread.id }],
    });
    expect(guardedOnly.ok === false && guardedOnly.delivered).toBeUndefined();
    expect(guardedOnly.ok === false && guardedOnly.message).toContain('End your turn');

    // Add a ready queued message beside the guarded harness items: only the ready item is delivered.
    const ready = makeInput(f.run.id, { text: 'ready queued note' });
    f.store.commitAgentInputs(f.run.id, [...f.store.getRun(f.run.id)!.agentInputs!, ready]);
    const mixed = f.finish.acceptDone(f.run.id, 'generation', {});
    expect(mixed).toMatchObject({
      ok: false,
      code: 'input_pending',
      delivered: [{ kind: 'queued', input_id: ready.id, source: AGENT_SOURCE, text: 'ready queued note' }],
      owed: [{ kind: 'in_flight', input_id: inFlight.id }, { kind: 'unread', input_id: unread.id }],
    });
    expect(mixed.ok === false && mixed.message).toContain('end your turn');
    const stored = f.store.getRun(f.run.id)!.agentInputs!;
    expect(stored.find(entry => entry.id === ready.id)?.consumedAt).toBeTruthy();
    expect(stored.find(entry => entry.id === inFlight.id)?.deliveredAt).toBeUndefined();
    expect(stored.find(entry => entry.id === unread.id)?.consumedAt).toBeUndefined();
  });

  it('charges one automatic wake for charging waits under budget', () => {
    const under = createFinishFixture({ automaticWakes: 3, maxAutoContinues: 5 });
    const timer = resolved(makeTimerWait({ note: 'check status' }));
    seedWaits(under.store, under.run.id, { waits: [timer] });
    under.store.commitAgentInputs(under.run.id, [makeInput(under.run.id, { id: timer.id, source: LIFECYCLE_SOURCE })]);
    const res = under.finish.acceptDone(under.run.id, 'generation', {});
    expect(res).toMatchObject({ ok: false, code: 'input_pending', delivered: [{ kind: 'wait_result', wait_id: timer.id, wait_kind: WAIT_KIND.timer }] });
    expect(under.store.getRun(under.run.id)?.automaticWakes).toBe(4);
    expect(under.store.eventLog.readEvents(under.run.id).some(event => event.type === 'note' && String(event.message).includes('wake-up (4/5)'))).toBe(true);
  });

  it('cancels charging waits at cap while delivering mid-turn peer messages at zero budget cost', () => {
    const atCap = createFinishFixture({ automaticWakes: 5, maxAutoContinues: 5 });
    const cappedTimer = resolved(makeTimerWait({ note: 'capped' }));
    const peerMsg = makeInput(atCap.run.id, {
      text: 'mid-turn peer note',
      conversation: { senderRunId: randomUUID(), recipientRunId: atCap.run.id, kind: 'progress', relationship: 'peer' },
    });
    seedWaits(atCap.store, atCap.run.id, { waits: [cappedTimer] });
    atCap.store.commitAgentInputs(atCap.run.id, [
      makeInput(atCap.run.id, { id: cappedTimer.id, source: LIFECYCLE_SOURCE }),
      peerMsg,
    ]);
    const capRes = atCap.finish.acceptDone(atCap.run.id, 'generation', {});
    expect(atCap.cancelAutomaticAtCap).toHaveBeenCalledTimes(1);
    expect(capRes).toMatchObject({
      ok: false,
      code: 'input_pending',
      delivered: [{ kind: 'queued', input_id: peerMsg.id, source: 'peer', text: expect.stringContaining('mid-turn peer note') }],
    });
    expect(capRes.ok === false && capRes.owed).toBeUndefined();
    expect(atCap.store.getRun(atCap.run.id)?.automaticWakes).toBe(5);
    expect(atCap.store.getRun(atCap.run.id)?.lastWaits).toEqual([expect.objectContaining({ id: cappedTimer.id, phase: WAIT_PHASE.cancelled })]);
  });

  it('accepts squawk_done immediately when a capped charging wait is the only pending item', () => {
    const onlyCapped = createFinishFixture({ automaticWakes: 5, maxAutoContinues: 5 });
    const loneTimer = resolved(makeTimerWait({ note: 'lone-capped' }));
    seedWaits(onlyCapped.store, onlyCapped.run.id, { waits: [loneTimer] });
    onlyCapped.store.commitAgentInputs(onlyCapped.run.id, [makeInput(onlyCapped.run.id, { id: loneTimer.id, source: LIFECYCLE_SOURCE })]);
    expect(onlyCapped.finish.acceptDone(onlyCapped.run.id, 'generation', {})).toMatchObject({ ok: true, finishes: 'at_turn_end' });
  });

  it('bounds direct delivery to 100,000 chars and leaves overflow items in owed for the next squawk_done call', () => {
    const f = createFinishFixture();
    const first = makeInput(f.run.id, { text: 'a'.repeat(60_000) });
    const second = makeInput(f.run.id, { text: 'b'.repeat(60_000) });
    f.store.commitAgentInputs(f.run.id, [first, second]);

    const batch1 = f.finish.acceptDone(f.run.id, 'generation', {});
    expect(batch1).toMatchObject({
      ok: false,
      code: 'input_pending',
      delivered: [{ kind: 'queued', input_id: first.id, source: AGENT_SOURCE, text: first.text }],
      owed: [{ kind: 'queued', input_id: second.id, source: AGENT_SOURCE }],
    });
    expect(batch1.ok === false && batch1.message).toContain('call squawk_done again');

    const batch2 = f.finish.acceptDone(f.run.id, 'generation', {});
    expect(batch2).toMatchObject({
      ok: false,
      code: 'input_pending',
      delivered: [{ kind: 'queued', input_id: second.id, source: AGENT_SOURCE, text: second.text }],
    });
    expect(batch2.ok === false && batch2.owed).toBeUndefined();

    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toMatchObject({ ok: true, finishes: 'at_turn_end' });
  });

  it('falls back to plain input_pending without claiming delivery when commitOutcome throws, and retires stale doneAccepted on refusal', () => {
    const f = createFinishFixture();
    // Accept done first, then queue new input before calling squawk_done again.
    expect(f.finish.acceptDone(f.run.id, 'generation', { summary: 'first' })).toMatchObject({ ok: true });
    expect(f.store.getRun(f.run.id)?.doneAccepted).toBeDefined();

    const msg = makeInput(f.run.id, { text: 'late note' });
    f.store.commitAgentInputs(f.run.id, [msg]);
    const commitSpy = vi.spyOn(f.store, 'commitOutcome').mockImplementationOnce(() => { throw new Error('disk full'); });
    const failedCommit = f.finish.acceptDone(f.run.id, 'generation', {});
    commitSpy.mockRestore();
    expect(failedCommit).toMatchObject({ ok: false, code: 'input_pending', owed: [{ kind: 'queued', input_id: msg.id, source: AGENT_SOURCE }] });
    expect(failedCommit.ok === false && failedCommit.delivered).toBeUndefined();
    expect(f.store.getRun(f.run.id)?.agentInputs?.[0]?.deliveredAt).toBeUndefined();
    expect(f.store.getRun(f.run.id)?.doneAccepted).toBeUndefined();
  });

  it('excludes openingWake inputs from direct delivery and cap cancellation on the last permitted opening wake', () => {
    const f = createFinishFixture({ automaticWakes: 4, maxAutoContinues: 5 });
    const openingMsg = makeInput(f.run.id, { text: 'already on turn 1', conversation: { senderRunId: randomUUID(), recipientRunId: f.run.id, kind: 'progress' } });
    const openingTimer = openedByTimer(f, openingMsg);
    // Calling squawk_done during the last permitted opening wake (4 + 1 reserved = 5) neither cancels the timer nor blocks.
    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toMatchObject({ ok: true, finishes: 'at_turn_end' });
    expect(f.cancelAutomaticAtCap).not.toHaveBeenCalled();
    // If a later message arrives while openingWake is still active, only the later message is delivered.
    const laterMsg = makeInput(f.run.id, { text: 'arrived later' });
    f.store.commitAgentInputs(f.run.id, [...f.store.getRun(f.run.id)!.agentInputs!, laterMsg]);
    const res = f.finish.acceptDone(f.run.id, 'generation', {});
    expect(f.cancelAutomaticAtCap).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: false, code: 'input_pending', delivered: [{ kind: 'queued', input_id: laterMsg.id, source: AGENT_SOURCE, text: 'arrived later' }] });
    expect(res.ok === false && res.owed).toBeUndefined();
    expect(f.store.getRun(f.run.id)?.waits).toEqual([expect.objectContaining({ id: openingTimer.id, phase: WAIT_PHASE.resolved })]);
  });

  it('counts the timer that opened the turn against the timer limit (hearsay-tools/squawk#188)', () => {
    const f = createFinishFixture();
    f.store.updateRun(f.run.id, { wakeLimit: 1 });
    const openingTimer = openedByTimer(f);
    const second = resolved(makeTimerWait({ note: 'due in the same turn' }));
    seedWaits(f.store, f.run.id, { waits: [openingTimer, second] });
    f.store.commitAgentInputs(f.run.id, [...f.store.getRun(f.run.id)!.agentInputs!, makeInput(f.run.id, { id: second.id, source: LIFECYCLE_SOURCE })]);
    expect(f.finish.acceptDone(f.run.id, 'generation', {})).toMatchObject({ ok: true, finishes: 'at_turn_end' });
    expect(f.store.getRun(f.run.id)?.timerWakes).toBeUndefined();
    expect(f.store.getRun(f.run.id)?.lastWaits).toEqual([expect.objectContaining({ id: second.id, phase: WAIT_PHASE.cancelled })]);
  });

  it('still returns the committed delivered payload if post-commit bookkeeping throws', () => {
    const f = createFinishFixture({ automaticWakes: 1, maxAutoContinues: 5 });
    const timer = resolved(makeTimerWait({ note: 'bookkeeping-fault' }));
    seedWaits(f.store, f.run.id, { waits: [timer] });
    f.store.commitAgentInputs(f.run.id, [makeInput(f.run.id, { id: timer.id, source: LIFECYCLE_SOURCE })]);
    vi.spyOn(f.store.eventLog, 'appendEvent').mockImplementation(() => { throw new Error('event log full'); });
    f.reconcileWorkerWaits.mockImplementation(() => { throw new Error('reconcile error'); });
    const res = f.finish.acceptDone(f.run.id, 'generation', {});
    expect(res).toMatchObject({ ok: false, code: 'input_pending', delivered: [{ kind: 'wait_result', wait_id: timer.id, wait_kind: WAIT_KIND.timer }] });
    expect(f.store.getRun(f.run.id)?.lastWaits).toEqual([expect.objectContaining({ id: timer.id, phase: WAIT_PHASE.delivered })]);
  });
});

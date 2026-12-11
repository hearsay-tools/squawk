import type { AgentSession } from '../../core/agent-runner.ts';
import type { ActiveRun } from '../active-run.ts';
import { clearHeldHumanInputTimer, clearUnreadInputTimer, harnessHoldsHumanInput, harnessOwesInput } from './input-timers.ts';
import * as inputReceipts from './input-receipts.ts';
import type { LivenessTimers } from './liveness-timers.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { RunModuleContext } from './types.ts';

export const HELD_HUMAN_INPUT_RECHECK_MS = 250;

export function unreadInputUnconfirmedNote(count: number): string {
  return `delivered ${count} message${count === 1 ? '' : 's'}; the agent did not confirm reading ${count === 1 ? 'it' : 'them'}`;
}

export interface InputLivenessTimerHost {
  active: ReadonlyMap<string, ActiveRun>;
  inputReceiptHost: inputReceipts.InputReceiptsHost;
  unreadInputGraceMs(): number;
  settleIdleBoundary(runId: string, state: ActiveRun, session: AgentSession): void;
}

export function createInputLivenessTimerHost(
  host: Pick<InputLivenessTimerHost, 'active' | 'inputReceiptHost' | 'unreadInputGraceMs'>,
  settleIdleBoundary: InputLivenessTimerHost['settleIdleBoundary'],
): InputLivenessTimerHost {
  return {
    get active() { return host.active; },
    get inputReceiptHost() { return host.inputReceiptHost; },
    unreadInputGraceMs: () => host.unreadInputGraceMs(),
    settleIdleBoundary,
  };
}

/** #505 liveness bound: a harness that accepted input and then neither read it nor ran
 * another turn must not hold the run and its slot forever. After a quiet grace window the
 * input is resubmitted once; after a second it is left delivered but unconfirmed. */
export function armUnreadInputTimer(
  context: RunModuleContext,
  host: InputLivenessTimerHost,
  timers: LivenessTimers,
  runId: string,
  state: ActiveRun,
): void {
  clearUnreadInputTimer(state);
  const session = state.liveSession.session;
  if (!session?.open || state.boundary.pendingHumanAsk || !harnessOwesInput(state) || state.inputState.agentInputFlight) return;
  const timer = timers.arm({ kind: 'unread-input', runId, delayMs: host.unreadInputGraceMs(),
    session: { armed: session, current: () => state.liveSession.session }, forget: () => state.inputState.unreadTimerFired() }, () => {
    if (context.disposed() || host.active.get(runId) !== state || !session.open || state.liveSession.cancelled ||
      state.boundary.pendingHumanAsk || state.inputState.agentInputFlight || !harnessOwesInput(state)) return;
    const ids = [...state.inputState.unreadInputIds!];
    const retried = ids.filter(id => state.inputState.unreadRetried?.has(id));
    const fresh = ids.filter(id => !state.inputState.unreadRetried?.has(id));
    if (retried.length) {
      for (const id of retried) state.inputState.forgetUnreadInput(id);
      try { context.store.commitAgentInputsUnconfirmed(runId, retried); } catch { /* receipt stays awaiting; a restart replays it */ }
      context.store.eventLog.appendEvent(runId, { type: 'note', message: unreadInputUnconfirmedNote(retried.length) });
    }
    if (fresh.length) {
      state.inputState.prepareUnreadRetry();
      for (const id of fresh) state.inputState.recordUnreadRetry(id);
      inputReceipts.retireUnreadInputs(context, host.inputReceiptHost, runId, state, fresh, true);
    }
    // No content since the last turn ended: the harness is idle, whatever turn it announced.
    if (!harnessOwesInput(state) && !state.inputState.agentInputFlight) {
      transitionTurnBoundary(state, { kind: 'unread-expired', phase: 'restore-boundary', session });
      if (state.boundary.parkAfterAck?.session !== session) transitionTurnBoundary(state, { kind: 'unread-expired', phase: 'restore-ack', session });
      host.settleIdleBoundary(runId, state, session);
    }
  });
  state.inputState.retainUnreadTimer(timer);
}

/** hearsay-tools/squawk#486: a turn-end deferred close/park only because the harness still held a human follow-up. */
export function armHeldHumanInputTimer(
  context: RunModuleContext,
  host: InputLivenessTimerHost,
  timers: LivenessTimers,
  runId: string,
  state: ActiveRun,
): void {
  clearHeldHumanInputTimer(state, false);
  const session = state.liveSession.session;
  if (!session?.open || !harnessHoldsHumanInput(state)) {
    state.inputState.clearHeldClock();
    return;
  }
  state.inputState.beginHeldClock();
  const timer = timers.arm({ kind: 'held-human-input', runId, delayMs: HELD_HUMAN_INPUT_RECHECK_MS,
    session: { armed: session, current: () => state.liveSession.session }, forget: () => state.inputState.heldTimerFired() }, () => {
    if (context.disposed() || host.active.get(runId) !== state || !session.open ||
      state.liveSession.cancelled || state.boundary.idleClosed || state.boundary.atTurnBoundary !== session) return;
    if (harnessHoldsHumanInput(state)) {
      // An in-flight ACK still owns this boundary; its .then re-settles.
      if (state.inputState.agentInputFlight) {
        armHeldHumanInputTimer(context, host, timers, runId, state);
        return;
      }
      if (Date.now() - (state.inputState.heldHumanInputSince ?? 0) >= host.unreadInputGraceMs()) {
        const held = session.heldHumanInputCount?.() ?? 0;
        context.store.eventLog.appendEvent(runId, {
          type: 'note',
          message: held > 0
            ? unreadInputUnconfirmedNote(held)
            : 'delivered held messages; the agent did not confirm reading them',
        });
        transitionTurnBoundary(runId, state, { kind: 'held-input-expired', phase: 'expire', session }, { expireHeldInput: () => state.inputState.expireHeldInput() });
        host.settleIdleBoundary(runId, state, session);
        return;
      }
      armHeldHumanInputTimer(context, host, timers, runId, state);
      return;
    }
    host.settleIdleBoundary(runId, state, session);
  });
  state.inputState.retainHeldTimer(timer);
}

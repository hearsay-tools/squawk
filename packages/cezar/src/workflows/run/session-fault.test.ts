import { describe, expect, it, vi } from 'vitest';
import type { AgentSession } from '../../core/agent-runner.ts';
import { UiEventSink } from '../../runs/ui-event-sink.ts';
import { createActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import { createSessionEventHandler, type SessionEventDeps } from './session-events.ts';
import type { ExecutionEmit, RunModuleContext, SessionTurn } from './types.ts';

describe('session fault precedence in the session event handler', () => {
  it('keeps the first of two provider faults in the same turn', () => {
    const interrupt = vi.fn();
    const state = createActiveRun({ cwd: '/work', pendingHumanAsk: false, autonomous: false });
    state.liveSession.attachSession(unused<AgentSession>('session', { interrupt }));
    const context = unused<RunModuleContext>('context', {
      store: unused<RunModuleContext['store']>('store', { getRun: () => undefined }),
      disposed: () => false,
    });
    const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
    const emitted: Parameters<ExecutionEmit>[0][] = [];
    const deps = unused<SessionEventDeps>('session event deps', {
      inputDelivery: unused<SessionEventDeps['inputDelivery']>('input delivery', { handleReceiptEvent: () => false }),
    });
    const onEvent = createSessionEventHandler(context, deps, {
      runId: 'run', state, turn, stepId: 'task', backend: 'claude', sink: unused<UiEventSink>('sink'),
      tokenBase: 0, emit: event => { emitted.push(event); }, acknowledge: () => true,
    });
    onEvent({ type: 'error', message: 'first provider fault' }, undefined);
    onEvent({ type: 'error', message: 'second provider fault' }, undefined);
    expect(interrupt).toHaveBeenCalledTimes(2);
    expect(turn.sessionError).toBe('first provider fault');
    expect(state.liveSession.agentSessionError).toBe('first provider fault');
    expect(emitted.filter(event => event.type === 'error').map(event => event.message))
      .toEqual(['first provider fault', 'second provider fault']);
  });
});

it('flushes buffered output before emitting the v1 turn boundary, even without acknowledgement', () => {
  const state = createActiveRun({ cwd: '/work', pendingHumanAsk: false, autonomous: false });
  const context = unused<RunModuleContext>('context', {
    store: unused<RunModuleContext['store']>('store', { getRun: () => undefined }),
    disposed: () => false,
  });
  const emitted: string[] = [];
  const sink = new UiEventSink({ persist: event => emitted.push(event.type), emitLive: event => emitted.push(event.type) });
  const onEvent = createSessionEventHandler(context, unused<SessionEventDeps>('deps', {
    inputDelivery: { handleReceiptEvent: () => false, retireUnreadInputs: () => {}, readBundledInputs: () => {} },
  }), {
    runId: 'run', state, stepId: 'task', backend: 'claude', sink, tokenBase: 0,
    turn: { text: '', scheduleWakeup: undefined, sessionError: undefined },
    emit: event => { emitted.push(event.type); }, acknowledge: () => false,
  });
  sink.handle({ type: 'item.delta', field: 'text', itemId: 'm', delta: 'end' });
  onEvent({ type: 'turn-end' }, undefined);
  expect(emitted).toEqual(['item.delta', 'turn-end']);
});

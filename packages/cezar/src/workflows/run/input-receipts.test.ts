import { testHome } from '../../home/test-home.testkit.ts';
import { TrackedWork } from './tracked-work.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { projectConversationEvents } from '../../features/conversations/conversations.ts';
import { RunStore } from '../../runs/store.ts';
import { readPersistedRuns } from '../../runs/run-store.testkit.ts';
import { WorkspaceSemaphore } from '../../workspace/semaphore.ts';
import { createActiveRun, type ActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import { InputDelivery, type InputDeliveryFacade, type InputDeliveryPeers } from './input-delivery.ts';
import * as inputTimers from './input-timers.ts';
import type { AgentSession, AgentEvent } from '../../core/agent-runner.ts';
import type { SessionTurn } from './types.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import * as processes from '../../core/process-usage.ts';
import { noRunners } from '../../core/runners-under-test.testkit.ts';

let root: string;
let store: RunStore;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cez-opening-receipt-')); store = RunStore.open(root); });
afterEach(() => { vi.restoreAllMocks(); store.close(); rmSync(root, { recursive: true, force: true }); });

function opening() {
  const parent = store.createRun({ title: 'parent', workflow: 'quick-task', task: 'parent', steps: [] });
  const recipient = store.createRun({ title: 'recipient', workflow: 'quick-task', task: 'recipient', steps: [] });
  // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
  const message = { id: randomUUID(), senderRunId: parent.id, recipientRunId: recipient.id, kind: 'request' as const,
    text: 'Resume the work', createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted' as const, resumed: true as const };
  store.commitDelegation([{ id: parent.id, delegation: { role: 'root', permissions: [], receipts: [] } }]);
  store.commitConversation(parent.id, { messages: [message], outcomes: [] }, { recipientRunId: recipient.id,
    input: { id: message.id, source: agentInputSchema.shape.source.enum.agent, parentRunId: parent.id, text: message.text, createdAt: message.createdAt,
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      conversation: { senderRunId: parent.id, recipientRunId: recipient.id, kind: 'request' } } });
  store.updateRun(recipient.id, { continuationMessage: { id: 'continue-1', agentInputId: message.id,
    text: message.text, createdAt: message.createdAt, origin: 'lifecycle' } });
  store.persistence.flush();
  projectConversationEvents(store, store.getRun(parent.id)!);
  const state = createActiveRun({ cwd: root, pendingHumanAsk: false, autonomous: false });
  state.inputState.selectOpeningInput(message.id);
  const active = new Map<string, ActiveRun>([[recipient.id, state]]);
  const reconcileWorkerWaits = vi.fn(() => projectConversationEvents(store, store.getRun(parent.id)!));
  const calls: string[] = [];
  const persistAttachment = vi.fn<InputDeliveryPeers['attachments']['persistAttachment']>(() => null);
  const noteNudgeActivity = vi.fn<InputDeliveryPeers['turnNudges']['noteNudgeActivity']>(() => { calls.push('activity'); });
  const noteNoWaitNudgeContent = vi.fn<InputDeliveryPeers['turnNudges']['noteNoWaitNudgeContent']>();
  const flushDeferred = vi.fn<InputDeliveryPeers['queuedInput']['flushDeferred']>(() => { calls.push('deferred'); });
  const recordWorkerProcess = vi.fn<InputDeliveryPeers['workerExecutions']['recordWorkerProcess']>(() => { calls.push('record'); });
  const context = { createRunner: noRunners, home: testHome(), store, repoRoot: root, dataDir: root, semaphore: new WorkspaceSemaphore({ home: testHome() }), work: new TrackedWork(), disposed: () => false };
  const delivery = new InputDelivery(
    context,
    unused<InputDeliveryFacade>('facade', { active, reconcileWorkerWaits }),
    unused<InputDeliveryPeers>('peers', {
      attachments: unused<InputDeliveryPeers['attachments']>('attachments', { persistAttachment }),
      turnNudges: unused<InputDeliveryPeers['turnNudges']>('turnNudges', { noteNudgeActivity, noteNoWaitNudgeContent }),
      queuedInput: unused<InputDeliveryPeers['queuedInput']>('queuedInput', { flushDeferred }),
      workerExecutions: unused<InputDeliveryPeers['workerExecutions']>('workerExecutions', { recordWorkerProcess }),
    }),
    40,
  );
  const openDeliveryScope = vi.spyOn(delivery, 'openDeliveryScope').mockImplementation(() => undefined);
  const flushAgentInputs = vi.spyOn(delivery, 'flushAgentInputs').mockImplementation(() => false);
  const saved = () => readPersistedRuns(root).find(run => run.id === recipient.id)!;
  const deliveries = (id: string) => store.eventLog.readEvents(id).filter(event => event.type === 'conversation-message' && event.delivery === 'delivered');
  return {
    parent, recipient, state, active, delivery, calls, context, saved, deliveries,
    reconcileWorkerWaits, openDeliveryScope, flushAgentInputs,
    persistAttachment, noteNudgeActivity, noteNoWaitNudgeContent, flushDeferred, recordWorkerProcess,
  };
}

it('publishes a committed opening receipt once without a live session and retains the replay checkpoint', () => {
  const f = opening();
  expect(f.state.liveSession.session).toBeUndefined();
  f.delivery.recordOpeningAccepted(f.recipient.id, f.state);
  f.delivery.recordOpeningAccepted(f.recipient.id, f.state);
  const saved = f.saved();
  expect(saved.agentInputs?.[0]?.deliveredAt).toBeDefined();
  expect(saved.agentInputs?.[0]?.consumedAt).toBeUndefined();
  expect(saved.continuationMessage?.agentInputId).toBe(f.state.inputState.openingAgentInputId);
  for (const id of [f.parent.id, f.recipient.id]) expect(f.deliveries(id))
    .toEqual([expect.objectContaining({ deliveredAt: saved.agentInputs![0]!.deliveredAt })]);
  expect(f.reconcileWorkerWaits).toHaveBeenCalledTimes(1);
  expect(store.getRun(f.parent.id)?.delegation).toMatchObject({ conversation: { outcomes: [] } });
});

it('does not publish a receipt when its durable commit fails', () => {
  const f = opening();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(store, 'commitOutcome').mockImplementation(() => { throw new Error('receipt commit refused'); });
  f.delivery.recordOpeningAccepted(f.recipient.id, f.state);
  expect(f.saved().agentInputs?.[0]?.deliveredAt).toBeUndefined();
  expect(f.saved().continuationMessage).toBeDefined();
  for (const id of [f.parent.id, f.recipient.id]) expect(f.deliveries(id)).toEqual([]);
  expect(f.reconcileWorkerWaits).not.toHaveBeenCalled();
});

it.each(['cancelled', 'stale'] as const)('does not accept an opening receipt from a %s state', mode => {
  const f = opening();
  if (mode === 'cancelled') f.state.liveSession.cancel();
  else f.active.delete(f.recipient.id);
  f.delivery.recordOpeningAccepted(f.recipient.id, f.state);
  expect(f.saved().agentInputs?.[0]?.deliveredAt).toBeUndefined();
  expect(f.reconcileWorkerWaits).not.toHaveBeenCalled();
});

function receiptFixture() {
  const f = opening();
  const session: AgentSession = { result: Promise.resolve({ exitCode: 0, text: '', toolCalls: [], tokensUsed: 0 }), open: true,
    sendMessage: () => true, sendAgentMessage: () => Promise.resolve(), discardQueuedMessages() {},
    holdsHumanInput: () => false, end() {}, interrupt: vi.fn() };
  f.state.liveSession.attachSession(session);
  f.state.inputState.resetUnreadInputs();
  f.state.inputState.recordUnreadInput(f.state.inputState.openingAgentInputId!);
  const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
  const id = f.state.inputState.openingAgentInputId!;
  const accept = () => store.commitOutcome(f.recipient.id, { kind: 'delivered', inputIds: [id], at: new Date().toISOString(), awaitingRead: true });
  return { ...f, id, session, turn, accept };
}

it.each(['absent', 'stale', 'different'] as const)('rejects consumption and close from a %s session after clearing close timers', mode => {
  const f = receiptFixture(); f.accept();
  const session = mode === 'absent' ? undefined : f.session;
  if (mode === 'stale') f.active.delete(f.recipient.id);
  if (mode === 'different') f.state.liveSession.attachSession({ ...f.session });
  // Fake time only checks that close cancels both timers; no real-time wait.
  vi.useFakeTimers();
  try {
    f.state.inputState.retainUnreadTimer(setTimeout(vi.fn(), 10_000));
    f.state.inputState.retainHeldTimer(setTimeout(vi.fn(), 10_000));
    f.delivery.handleAgentInputConsumed(f.recipient.id, f.state, session, [f.id]);
    f.delivery.requeueUnreadAtClose(f.recipient.id, f.state, session);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.saved().agentInputs?.[0]).toMatchObject({ deliveredAt: expect.any(String) });
    expect(f.saved().agentInputs?.[0]?.consumedAt).toBeUndefined();
    expect([...f.state.inputState.unreadInputIds!]).toEqual([f.id]);
    expect(f.reconcileWorkerWaits).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(['cancelled', 'stale', 'empty'] as const)('rejects unread retirement for %s state', mode => {
  const f = receiptFixture(); f.accept();
  if (mode === 'cancelled') f.state.liveSession.cancel();
  if (mode === 'stale') f.active.delete(f.recipient.id);
  f.delivery.retireUnreadInputs(f.recipient.id, f.state, mode === 'empty' ? [] : [f.id], true);
  expect(f.saved().agentInputs?.[0]?.deliveredAt).toBeDefined();
  expect([...f.state.inputState.unreadInputIds!]).toEqual([f.id]);
  expect(f.flushAgentInputs).not.toHaveBeenCalled();
  expect(store.eventLog.readEvents(f.recipient.id).filter(e => e.type === 'note')).toEqual([]);
});

it.each([true, false])('routes an image once with its step id when saving succeeds=%s', saved => {
  const f = receiptFixture();
  // An image is model work too: it stops an autonomous nudge's acknowledgement bound (hearsay-tools/squawk#2443).
  const emitting = f.state.liveSession.session;
  f.noteNudgeActivity.mockImplementation((_id, _state, from) => { expect(from).toBe(emitting); f.calls.push('activity'); });
  const attachment = { path: 'image.png', url: '/image.png', mediaType: 'image/png', name: 'image.png' };
  f.persistAttachment.mockImplementation(() => saved ? attachment : null);
  const emit = vi.fn();
  expect(f.delivery.handleReceiptEvent(f.recipient.id, f.state, f.turn,
    { type: 'image', mediaType: 'image/png', data: 'png' }, 'step-image', emit, emitting)).toBe(true);
  expect(f.persistAttachment).toHaveBeenCalledWith(f.recipient.id, 'image/png', 'png');
  expect(emit.mock.calls).toEqual(saved ? [[{ type: 'image', stepId: 'step-image', ...attachment }]] : []);
  expect(f.calls).toEqual(['activity']);
});

it.each([{ type: 'text', text: 'answer\nHSQ:PR=12' },
  { type: 'tool-call', id: 'call', tool: 'Read', input: {} }, { type: 'tool-result', toolCallId: 'call', result: 'ok', isError: false }] satisfies AgentEvent[])('orders timer and activity effects for $type', event => {
  const f = receiptFixture();
  vi.spyOn(inputTimers, 'clearUnreadInputTimer').mockImplementation(() => { f.calls.push('unread'); });
  vi.spyOn(inputTimers, 'clearHeldHumanInputTimer').mockImplementation(() => { f.calls.push('held'); });
  f.noteNudgeActivity.mockImplementation(() => { expect(f.turn.text).toBe(''); f.calls.push('activity'); });
  const emit = vi.fn(() => { expect(f.turn.text).toBe('answer\nHSQ:PR=12'); f.calls.push('emit'); });
  const handled = f.delivery.handleReceiptEvent(f.recipient.id, f.state, f.turn, event, 'step-text', emit, f.state.liveSession.session);
  expect(handled).toBe(event.type === 'text');
  expect(f.calls).toEqual(event.type === 'text' ? ['unread', 'held', 'activity', 'emit'] : ['unread', 'held', 'activity']);
  if (event.type === 'text') expect(emit).toHaveBeenCalledWith({ type: 'text', stepId: 'step-text', text: 'answer' });
  else expect(emit).not.toHaveBeenCalled();
});

it.each([true, false])('accepts opening before UI only for continuation=%s', continuation => {
  const f = receiptFixture();
  const sink = {} as UiEventSink;
  const onUi = (_id: string, _state: ActiveRun, _sink: UiEventSink, event: { type: string }) => {
    if (event.type === 'turn.started') expect(!!f.saved().agentInputs?.[0]?.deliveredAt).toBe(continuation);
    f.calls.push('ui');
  };
  f.reconcileWorkerWaits.mockImplementation(() => { f.calls.push('receipt'); });
  const callbacks = f.delivery.inputReceiptCallbacks(f.recipient.id, f.state, () => f.session, sink, continuation, onUi, () => false);
  callbacks.onUiEvent({ type: 'item.completed', item: { id: 'message', kind: 'message', role: 'assistant', text: 'complete' } });
  callbacks.onUiEvent({ type: 'turn.started', turnId: 'turn' });
  expect(f.calls).toEqual(continuation ? ['ui', 'receipt', 'ui'] : ['ui', 'ui']);
});

it.each([
  ['starting', true], ['attached', true], ['cancelled', false], ['stale', false], ['replaced', false], ['retired', false], ['disposed', false], ['closed', false],
] as const)('a thinking signal from a %s session reaches the store: %s', (mode, reaches) => {
  const f = receiptFixture();
  const session = mode === 'starting' ? undefined : f.session;
  if (mode === 'starting' || mode === 'retired') f.state.liveSession.retireSession();
  if (mode === 'cancelled') f.state.liveSession.cancel();
  if (mode === 'stale') f.active.delete(f.recipient.id);
  if (mode === 'replaced') f.state.liveSession.attachSession({ ...f.session });
  if (mode === 'disposed') f.context.disposed = () => true;
  const listener = vi.fn();
  store.progress.subscribe(listener);
  const callbacks = f.delivery.inputReceiptCallbacks(f.recipient.id, f.state, () => session, {} as UiEventSink, false, vi.fn(), () => mode === 'closed');
  callbacks.onThinkingProgress();
  expect(listener.mock.calls).toEqual(reaches ? [[f.recipient.id, expect.any(String)]] : []);
});

it.each(['consume', 'opening', 'bundled', 'close'] as const)('warns and skips reconciliation after a refused %s checkpoint', operation => {
  const f = receiptFixture();
  if (operation !== 'opening') f.accept();
  f.state.inputState.bundleInputs([f.id]);
  const before = f.saved();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(store, 'commitOutcome').mockImplementation(() => { throw new Error('refused'); });
  const run = () => invokeReceipt(operation, f);
  expect(run).not.toThrow();
  expect(f.saved()).toEqual(before);
  expect(f.reconcileWorkerWaits).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('refused'));
  if (operation === 'bundled' || operation === 'close') expect(f.state.inputState.bundledInputIds).toBeUndefined();
});

function invokeReceipt(operation: string, f: ReturnType<typeof receiptFixture>) {
  switch (operation) {
    case 'consume': return f.delivery.handleAgentInputConsumed(f.recipient.id, f.state, f.session, [f.id]);
    case 'opening': return f.delivery.recordOpeningAccepted(f.recipient.id, f.state);
    case 'bundled': return f.delivery.readBundledInputs(f.recipient.id, f.state);
    case 'close': return f.delivery.requeueUnreadAtClose(f.recipient.id, f.state, f.session);
  }
}

it.each(['latched', 'interrupt', 'event'] as const)('preserves durable unread input through retirement failure: %s', failure => {
  const f = receiptFixture(); f.accept();
  vi.spyOn(store, 'commitOutcome').mockImplementation(() => { throw new Error('refused'); });
  const append = vi.spyOn(store.eventLog, 'appendEvent');
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  if (failure === 'latched') f.state.inputState.recordInputError('earlier failure');
  if (failure === 'interrupt') vi.mocked(f.session.interrupt).mockImplementation(() => { throw new Error('interrupt refused'); });
  if (failure === 'event') append.mockImplementation(() => { throw new Error('event refused'); });
  const retire = () => f.delivery.retireUnreadInputs(f.recipient.id, f.state, [f.id], true);
  if (failure === 'interrupt') expect(retire).toThrow('interrupt refused');
  else expect(retire).not.toThrow();
  expect(f.saved().agentInputs?.[0]?.deliveredAt).toBeDefined();
  expect([...f.state.inputState.unreadInputIds!]).toEqual([f.id]);
  expect(f.flushAgentInputs).not.toHaveBeenCalled();
  assertRetirementTail(f, failure, append, error);
});

function assertRetirementTail(f: ReturnType<typeof receiptFixture>, failure: string, append: ReturnType<typeof vi.spyOn>, error: ReturnType<typeof vi.spyOn>) {
  if (failure === 'latched') {
    expect(f.session.interrupt).not.toHaveBeenCalled(); expect(append).not.toHaveBeenCalled();
    expect(f.state.inputState.agentInputError).toBe('earlier failure'); return;
  }
  expect(f.session.interrupt).toHaveBeenCalledOnce();
  expect(append).toHaveBeenCalledWith(f.recipient.id, { type: 'error', message: f.state.inputState.agentInputError });
  if (failure === 'event') expect(error).toHaveBeenCalledWith(expect.stringContaining('refused'));
  else expect(store.eventLog.readEvents(f.recipient.id).at(-1)).toMatchObject({ type: 'error', message: f.state.inputState.agentInputError });
}

it('finishes setup in order before attaching close result handling', async () => {
  const f = receiptFixture(); f.accept();
  const register = vi.spyOn(processes, 'registerRunProcess').mockImplementation(() => { f.calls.push('register'); });
  f.flushAgentInputs.mockImplementation(() => { f.calls.push('inputs'); return false; });
  const session = { ...f.session, pid: 12345 }; f.state.liveSession.attachSession(session);
  const result = f.delivery.sessionResultWithReceipts(f.recipient.id, f.state, session, () => { f.calls.push('prepared'); });
  expect(f.calls).toEqual(['deferred', 'inputs', 'register', 'record', 'prepared']);
  expect(register).toHaveBeenCalledWith(f.recipient.id, 12345);
  await result;
});

it.each(['deferred', 'inputs', 'register', 'record'] as const)('does not prepare or attach result handling if setup fails at %s', failure => {
  const f = receiptFixture();
  const order = ['deferred', 'inputs', 'register', 'record'];
  const step = (name: string) => { f.calls.push(name); if (name === failure) throw new Error(name); };
  f.flushDeferred.mockImplementation(() => step('deferred'));
  f.flushAgentInputs.mockImplementation(() => { step('inputs'); return false; });
  vi.spyOn(processes, 'registerRunProcess').mockImplementation(() => step('register'));
  f.recordWorkerProcess.mockImplementation(() => step('record'));
  const result = vi.spyOn(f.session.result, 'finally');
  const prepared = vi.fn();
  expect(() => f.delivery.sessionResultWithReceipts(f.recipient.id, f.state, { ...f.session, pid: 12345 }, prepared)).toThrow(failure);
  expect(f.calls).toEqual(order.slice(0, order.indexOf(failure) + 1));
  expect(prepared).not.toHaveBeenCalled(); expect(result).not.toHaveBeenCalled();
});

it.each(['cancelled', 'empty'] as const)('takes bundled IDs without a commit for %s input', mode => {
  const f = receiptFixture(); f.accept();
  f.state.inputState.bundleInputs(mode === 'empty' ? [] : [f.id]);
  if (mode === 'cancelled') f.state.liveSession.cancel();
  const commit = vi.spyOn(store, 'commitOutcome');
  f.delivery.readBundledInputs(f.recipient.id, f.state);
  expect(f.state.inputState.bundledInputIds).toBeUndefined();
  expect(commit).not.toHaveBeenCalled();
  expect(f.saved().agentInputs?.[0]?.consumedAt).toBeUndefined();
  expect(f.reconcileWorkerWaits).not.toHaveBeenCalled();
});

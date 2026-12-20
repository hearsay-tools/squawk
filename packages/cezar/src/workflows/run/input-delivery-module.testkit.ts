import '../../built-in-wait-kinds.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import type { AgentInput } from '@open-mercato/cezar-contract';
import { STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { AgentEvent, AgentRunResult, AgentSession, InputDelivery as InputDeliveryPolicy } from '../../core/agent-runner.ts';
import { RunStore } from '../../runs/store.ts';
import type { RunEventInput } from '../../runs/ports.ts';
import { createActiveRun, type ActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import { MAX_AUTO_CONTINUES, UNREAD_INPUT_GRACE_MS } from './constants.ts';
import { InputDelivery, type InputDeliveryFacade, type InputDeliveryPeers, type InputGroup } from './input-delivery.ts';
import { clearHeldHumanInputTimer, clearUnreadInputTimer } from './input-timers.ts';
import type { RunLine } from './run-line.ts';
import { markTurnBoundary } from './session-events.ts';
import type { RunModuleContext, SessionTurn } from './types.ts';
import { pendingConversationWakes } from './wake-ledger.ts';
import { closeAsk } from './pending-question-answer.ts';
import { RecoveryGate } from './run-recovery.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).

/** What the fake runner session does: its acknowledgement and whether it holds human input. */
export interface WireControls { ack: () => Promise<void>; holds: boolean }

export interface InputDeliveryModule {
  store: RunStore; runId: string; state: ActiveRun; group: InputGroup; context: RunModuleContext;
  delivery: InputDelivery; wire: WireControls;
  input(text: string): AgentInput;
  receipt(id: string): AgentInput | undefined;
  /** The runner's `onAgentInputConsumed` callback. */
  consumed(ids: readonly string[]): void;
  /** A session event through the receipt handler, as both launch entries route it; content it
   *  publishes is appended to the store. */
  receiptEvent(event: AgentEvent): boolean;
  /** The session reached a turn end (`markTurnBoundary`). */
  turnEnd(): void;
}

/** Wires delivery facade and peers back into the module, as `run/compose.ts` does. */
function deliveryParts(context: RunModuleContext, active: Map<string, ActiveRun>): { facade: InputDeliveryFacade; peers: InputDeliveryPeers } {
  const line = unused<RunLine>('input line', {
    isParked: () => false, isAdmitted: () => false, hasWake: () => false,
    unpark: () => undefined, retireAdmission: () => false, admissions: () => new Set(),
  });
  const reads = { routedAnswer: () => undefined, countAutomaticWakes: () => 0, providerOwnsInboxInput: () => false };
  const facade = unused<InputDeliveryFacade>('input facade', {
    active,
    unreadInputGraceMs: () => UNREAD_INPUT_GRACE_MS,
    reconcileWorkerWaits: () => undefined,
  });
  const peers = unused<InputDeliveryPeers>('input peers', {
    line,
    recoveryGate: new RecoveryGate(context.store),
    workerExecutions: unused<InputDeliveryPeers['workerExecutions']>('worker executions', {
      isStopped: () => false,
      trackDelivery: () => undefined,
      recordWorkerProcess: () => undefined,
    }),
    waitEngine: unused<InputDeliveryPeers['waitEngine']>('wait engine', { resolvePeerWaits: () => undefined }),
    workerQuestions: unused<InputDeliveryPeers['workerQuestions']>('worker questions', {
      supersedeWorkerFallback: () => false,
      retireQuestionNotice: () => {},
      closeAsk: (id, close) => closeAsk(context.store, () => undefined, id, close),
    }),
    humanWaits: unused<InputDeliveryPeers['humanWaits']>('human waits', { holdsAgentWaits: () => true }),
    subagentWaits: unused<InputDeliveryPeers['subagentWaits']>('subagent waits', { endParkHold: () => undefined }),
    turnNudges: unused<InputDeliveryPeers['turnNudges']>('turn nudges', {
      canAutoContinue: () => true,
      noteNudgeActivity: () => undefined,
      noteNoWaitNudgeContent: () => undefined,
    }),
    turnSettler: unused<InputDeliveryPeers['turnSettler']>('turn settler', {
      settleTurn: vi.fn(() => true),
      boundaryTurn: (_id, _state, _session, done) => ({ done, stepId: 'task', ask: null, nudgedLastTurn: false, humanGate: false, monitoring: false }),
    }),
    wakeAdmission: unused<InputDeliveryPeers['wakeAdmission']>('wake admission', {
      routedAnswer: () => undefined,
      owesWake: () => false,
      automaticWakes: () => 0,
      pendingConversationWakes: run => pendingConversationWakes(run, reads, MAX_AUTO_CONTINUES),
      holdPeerWakesAtCap: () => undefined,
    }),
  });
  return { facade, peers };
}

function fakeWire(wire: WireControls): AgentSession {
  let open = true;
  let finish!: (value: AgentRunResult) => void;
  const result = new Promise<AgentRunResult>(resolve => { finish = resolve; });
  const close = () => { open = false; finish({ text: '', toolCalls: [], tokensUsed: 0 }); };
  return {
    get open() { return open; }, result, sendMessage: () => true, sendAgentMessage: () => wire.ack(),
    discardQueuedMessages: () => {}, holdsHumanInput: () => wire.holds, end: close, interrupt: close,
  };
}

/** One running root run with an open session of `policy`: `InputDelivery` over a real store, with no `RunManager`. */
export function inputDeliveryModule(policy: InputDeliveryPolicy): InputDeliveryModule {
  const root = mkdtempSync(join(tmpdir(), 'cez-input-delivery-'));
  const store = RunStore.open(join(root, '.ai/squawk'));
  const runId = store.createRun({ title: 'input', task: 'work', workflow: 'quick-task', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] }).id;
  store.move(runId, 'start');
  store.updateStep(runId, 'task', { status: STEP_STATUS.running });
  store.commitDelegation([{ id: runId, delegation: { role: 'root', permissions: [], receipts: [] } }]);
  const state = createActiveRun({ cwd: root, pendingHumanAsk: false, autonomous: false });
  const active = new Map([[runId, state]]);
  const wire: WireControls = { ack: () => Promise.resolve(), holds: false };
  const session = fakeWire(wire);
  state.inputState.declareDelivery(policy); state.inputState.resetUnreadInputs(); state.inputState.resetEarlyConsumption();
  state.liveSession.attachSession(session); state.liveSession.selectStep('task');
  const context = unused<RunModuleContext>('context', { store, repoRoot: root, dataDir: join(root, '.ai/squawk'), disposed: () => false });
  const { facade, peers } = deliveryParts(context, active);
  const delivery = new InputDelivery(context, facade, peers, MAX_AUTO_CONTINUES);
  const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
  onTestFinished(async () => {
    clearUnreadInputTimer(state); clearHeldHumanInputTimer(state);
    store.persistence.flush(); await store.transcriptFacts.factsWarmIdle(); store.close(); rmSync(root, { recursive: true, force: true });
  });
  return {
    store, runId, state, group: state.inputState, context, delivery, wire,
    input: text => ({ id: randomUUID(), parentRunId: runId, source: 'lifecycle', text, createdAt: new Date().toISOString() }),
    receipt: id => store.getRun(runId)?.agentInputs?.find(entry => entry.id === id),
    consumed: ids => delivery.handleAgentInputConsumed(runId, state, session, ids),
    receiptEvent: event => delivery.handleReceiptEvent(runId, state, turn, event, 'task',
      published => { store.eventLog.appendEvent(runId, published as RunEventInput); }, session),
    turnEnd: () => markTurnBoundary(delivery, runId, state, { type: 'turn-end' }),
  };
}

import '../../built-in-wait-kinds.testkit.ts';
import { WaitEngine } from './wait-engine.ts';
import type { RunLine } from './run-line.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { AgentSession } from '../../core/agent-runner.ts';
import { type RunRecord, RunStore } from '../../runs/store.ts';
import { WorkspaceSemaphore } from '../../workspace/semaphore.ts';
import { createActiveRun, type ActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import { TurnSettler, type TurnSettlerPeers } from './turn-settler.ts';
import { HumanWaits } from './human-waits.ts';
import { WorkerQuestions } from './worker-questions.ts';
import type { RunModuleContext } from './types.ts';
import * as turnEnd from '../turn-end.ts';
import type { TurnEndOutcome } from '../turn-end.ts';
import { clearIdleTimer } from './input-timers.ts';
import * as boundary from './turn-boundary.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).

/** Fact traces mark completed writes. Effect entries are traced before their named collaborators. */
export function traceBoundary(log: string[], observe?: (state: ActiveRun, event: boundary.TurnBoundaryEvent) => void,
  after?: (state: ActiveRun, event: boundary.TurnBoundaryEvent) => void): void {
  const original = boundary.transitionTurnBoundary;
  const trace = (...args:
    | [state: ActiveRun, event: boundary.FactOnlyBoundaryEvent]
    | [runId: string, state: ActiveRun, event: boundary.EffectBoundaryEvent, effects: boundary.TurnBoundaryEffects]
  ): TurnEndOutcome | undefined => {
    const event = args.length === 2 ? args[1] : args[2];
    observe?.(args.length === 2 ? args[0] : args[1], event);
    const entry = `boundary:${event.kind}/${'phase' in event ? event.phase : 'request'}`;
    if (args.length === 4) log.push(entry);
    const result = Reflect.apply(original, undefined, args);
    after?.(args.length === 2 ? args[0] : args[1], event);
    if (args.length === 2) log.push(entry);
    return result;
  };
  const spy = vi.spyOn(boundary, 'transitionTurnBoundary').mockImplementation(trace as typeof original);
  onTestFinished(() => spy.mockRestore());
}

interface BoundaryOrderFixture {
  root: string; run: RunRecord; store: RunStore; log: string[]; state: ActiveRun; wire: AgentSession;
  active: Map<string, ActiveRun>; context: RunModuleContext; waitEngine: WaitEngine; humanWaits: HumanWaits; questions: WorkerQuestions;
  questionHost: ConstructorParameters<typeof WorkerQuestions>[1]; peers: TurnSettlerPeers;
  line: RunLine; settler: TurnSettler;
}
export function boundaryOrderFixture(autonomous = false, moveLabel = 'move'): BoundaryOrderFixture {
  const root = mkdtempSync(join(tmpdir(), 'cez-boundary-order-'));
  const log: string[] = [];
  const store = RunStore.open(join(root, '.ai/squawk'));
  const run = store.createRun({ title: 'boundary', task: 'work', workflow: 'quick-task', steps: [{ id: 'step', name: 'Step', kind: STEP_KIND.agent }] });
  store.move(run.id, 'start');
  store.updateStep(run.id, 'step', { status: STEP_STATUS.running });
  const state = createActiveRun({ cwd: root, pendingHumanAsk: false, autonomous });
  const active = new Map([[run.id, state]]);
  const call = <T>(name: string, result: T) => vi.fn(() => { log.push(name); return result; });
  const wire: AgentSession = { open: true, result: Promise.resolve({ text: '', toolCalls: [], tokensUsed: 0 }),
    sendMessage: call('human-input', true), sendAgentMessage: call('agent-input', Promise.resolve()),
    holdsHumanInput: call('holds', false), discardQueuedMessages: call('discard', undefined), end: call('end', undefined), interrupt: call('interrupt', undefined) };
  state.liveSession.attachSession(wire); state.liveSession.selectStep('step');
  const append = store.eventLog.appendEvent.bind(store.eventLog);
  vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((id, event) => { log.push(`event:${event.type}`); return append(id, event); });
  const flush = store.persistence.flush.bind(store.persistence);
  vi.spyOn(store.persistence, 'flush').mockImplementation(() => { log.push('flush'); flush(); });
  const move = store.move.bind(store);
  vi.spyOn(store, 'move').mockImplementation((id, exit, patch, details) => { if (id === run.id) log.push(moveLabel); return move(id, exit, patch, details); });
  const outcomeSpy = vi.spyOn(turnEnd, 'settledTurnOutcome').mockImplementation((_id, _entry, outcome) => { log.push('outcome'); return outcome; });
  const context = unused<RunModuleContext>('context', { store, repoRoot: root, dataDir: join(root, '.ai/squawk'), disposed: () => false,
    semaphore: unused<WorkspaceSemaphore>('semaphore', { monitoringWakeIntervalMinutes: () => 1, memoryLimitMb: () => 1 }) });
  const waitEngine = new WaitEngine(context, unused<ConstructorParameters<typeof WaitEngine>[1]>('engine', {}), 40);
  const humanWaits = new HumanWaits(context, { waitEngine, routeWorkerQuestion: call('route', undefined) }, 40);
  type QuestionHost = ConstructorParameters<typeof WorkerQuestions>[1];
  const questionHost = unused<QuestionHost>('workerQuestions', {
    active: id => active.get(id), deliverConversationInput: call('parent-input', undefined), openHumanAlias: (...args) => { log.push('alias'); return humanWaits.openHumanAlias(...args); },
    prepareHumanAsk: value => { log.push('prepare'); humanWaits.prepareHumanAsk(value); },
    markHumanWaitSurfaced: (...args) => { log.push('surfaced'); humanWaits.markHumanWaitSurfaced(...args); },
  });
  const questions = new WorkerQuestions(context, questionHost, 40);
  const line = unused<RunLine>('line', {
    park: call('line-park', undefined), isParked: () => false,
    inPool: () => false, joinPool: call('join', undefined), releaseSlot: call('release', undefined),
  });
  const peers = unused<TurnSettlerPeers>('settler', {
    waitEngine, humanWaits, line, workerQuestions: unused<WorkerQuestions>('settler questions', {
      noticeParkedWorker: call('notice', undefined),
      routeWorkerQuestion: call('route', undefined),
      askParentForWorker: (...args) => questions.askParentForWorker(...args),
    }),
    subagentWaits: unused<TurnSettlerPeers['subagentWaits']>('subagents', { holdsLiveSubagents: () => false, atTurnEnd: call('subagents', undefined) }),
    workerExecutions: unused<TurnSettlerPeers['workerExecutions']>('workerExecutions', { isStopped: () => false }),
    wakeAdmission: unused<TurnSettlerPeers['wakeAdmission']>('wakeAdmission', {
      automaticWakes: () => 0,
      queueWaitWake: call('wake', undefined),
      leaveMonitoringPool: call('leave-pool', undefined),
    }),
    turnNudges: unused<TurnSettlerPeers['turnNudges']>('turnNudges', {
      canAutoContinue: () => true,
    }),
    runFinish: unused<TurnSettlerPeers['runFinish']>('runFinish', {
      monitorsLiveWorkers: () => false,
    }),
    inputDelivery: unused<TurnSettlerPeers['inputDelivery']>('inputDelivery', {
      hasQueuedAgentInputs: () => false,
      releaseNativeInputs: () => false,
    }),
  });
  const settler = new TurnSettler(context, peers, 60_000, 40, 'wait for workers', 3600);
  traceBoundary(log);
  onTestFinished(async () => {
    outcomeSpy.mockRestore();
    clearIdleTimer(state); store.persistence.flush(); await store.transcriptFacts.factsWarmIdle(); store.close(); rmSync(root, { recursive: true, force: true });
  });
  log.length = 0;
  return { root, run, store, log, state, wire, active, context, waitEngine, humanWaits, questions, questionHost, peers, line, settler };
}

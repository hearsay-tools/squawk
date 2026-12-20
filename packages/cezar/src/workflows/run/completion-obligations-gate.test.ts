// real-clock: static ISO timestamps are used only to build fixtures.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { AgentSession } from '../../core/agent-runner.ts';
import { noRunners } from '../../core/runners-under-test.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RunStore } from '../../runs/store.ts';
import { WorkspaceSemaphore } from '../../workspace/semaphore.ts';
import type { ActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import { TrackedWork } from './tracked-work.ts';
import type { RunModuleContext } from './types.ts';

const T1 = '2026-12-03T12:00:00.000Z';

function makeSession(): AgentSession {
  return {
    get open() { return true; },
    result: Promise.resolve({ text: '', toolCalls: [], tokensUsed: 0 }),
    sendMessage: vi.fn(() => true),
    sendAgentMessage: vi.fn(() => Promise.resolve()),
    end: vi.fn(),
    interrupt: vi.fn(),
    discardQueuedMessages: vi.fn(),
    holdsHumanInput: () => false,
  };
}

describe('core done gate and CompletionObligationRegistry integration (E5 S4)', () => {
  let root: string;
  let store: RunStore;
  const active = new Map<string, ActiveRun>();
  let clearIdle: ((state: ActiveRun) => void) | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-s4-gate-'));
    store = RunStore.open(join(root, '.ai/squawk'));
    active.clear();
    clearIdle = undefined;
  });

  afterEach(() => {
    for (const state of active.values()) clearIdle?.(state);
    active.clear();
    vi.restoreAllMocks();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function loadFreshModules() {
    vi.resetModules();
    const waitKinds = await import('../../built-in-wait-kinds.ts');
    waitKinds.registerBuiltInWaitKinds();
    waitKinds.sealBuiltInWaitKinds();
    const activeRun = await import('../active-run.ts');
    const inputTimers = await import('./input-timers.ts');
    clearIdle = inputTimers.clearIdleTimer;
    const registry = await import('../../core/completion-obligation-registry.ts');
    const delegationObligations = await import('../../features/conversations/completion-obligations.ts');
    const runFinish = await import('./run-finish.ts');
    const turnSettler = await import('./turn-settler.ts');
    const launchContext = await import('./launch-context.ts');
    return { activeRun, registry, delegationObligations, runFinish, turnSettler, launchContext };
  }

  function makeContext(): RunModuleContext {
    return {
      createRunner: noRunners,
      home: testHome(),
      store,
      repoRoot: root,
      dataDir: join(root, '.ai/squawk'),
      work: new TrackedWork(),
      semaphore: new WorkspaceSemaphore({ home: testHome() }),
      disposed: () => false,
    };
  }

  function createRunningTask(
    createActiveRun: typeof import('../active-run.ts').createActiveRun,
    title: string,
  ): { id: string; generation: string; state: ActiveRun; session: AgentSession } {
    const run = store.createRun({
      title,
      task: title,
      workflow: 'quick-task',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, run.id, RUN_STATUS.running, { currentStepId: 'task' });
    store.updateStep(run.id, 'task', { status: STEP_STATUS.running });
    const session = makeSession();
    const state = createActiveRun({ cwd: root, pendingHumanAsk: false, autonomous: false });
    const generation = randomUUID();
    state.liveSession.attachSession(session);
    state.liveSession.selectStep('task');
    state.liveSession.beginCiGeneration(generation);
    active.set(run.id, state);
    return { id: run.id, generation, state, session };
  }

  it('enforces all three core done-gate checks for a non-family supervisor (live, pendingAsk, unacknowledged, acknowledged)', async () => {
    const { activeRun, registry, runFinish } = await loadFreshModules();
    registry.sealCompletionObligations();

    const supervisor = createRunningTask(activeRun.createActiveRun, 'non-family-supervisor');
    const child = store.createRun({
      title: 'supervised-child',
      task: 'work',
      workflow: 'quick-task',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    store.updateRun(child.id, { supervisorRunId: supervisor.id, executionRevision: 2 });
    setRunStatus(store, child.id, RUN_STATUS.running);
    await store.transcriptFacts.factsWarmIdle();

    let childActive = true;
    const context = makeContext();
    vi.spyOn(store.queries, 'listWorkersOf').mockImplementation((id) =>
      id === supervisor.id ? [store.getRun(child.id)!] : []);

    type FinishArgs = ConstructorParameters<typeof runFinish.RunFinish>;
    const finish = new runFinish.RunFinish(
      context,
      unused<FinishArgs[1]>('facade', {
        active,
        isActive: (id) => id === child.id ? childActive : id === supervisor.id,
      }),
      unused<FinishArgs[2]>('peers', {
        humanWaits: unused<FinishArgs[2]['humanWaits']>('humanWaits', { holdsAgentWaits: () => false }),
        workerQuestions: unused<FinishArgs[2]['workerQuestions']>('workerQuestions', { unansweredQuestions: () => [] }),
        workerExecutions: unused<FinishArgs[2]['workerExecutions']>('workerExecutions', { has: () => false }),
        wakeAdmission: unused<FinishArgs[2]['wakeAdmission']>('wakeAdmission', { automaticWakes: () => 0 }),
      }),
    );

    // 1. Live supervised task blocks squawk_done and human Finish.
    expect(finish.acceptDone(supervisor.id, supervisor.generation, {})).toMatchObject({
      ok: false,
      code: 'workers_outstanding',
      workers: [{ worker_id: child.id, reason: 'outstanding' }],
    });
    expect(finish.finishBlockedReason(supervisor.id)).toContain(child.id);

    // 2. Open pendingAsk on live supervised task blocks with worker_questions (highest core priority).
    setRunStatus(store, child.id, RUN_STATUS.waiting);
    store.eventLog.appendEvent(child.id, {
      type: 'ask.requested',
      requestId: randomUUID(),
      questions: [{ header: 'Confirm', question: 'Proceed?' }],
    });
    expect(finish.acceptDone(supervisor.id, supervisor.generation, {})).toMatchObject({
      ok: false,
      code: 'worker_questions',
      workers: [{ worker_id: child.id, reason: 'question' }],
    });
    expect(finish.finishBlockedReason(supervisor.id))
      .toBe(`Answer your workers' questions before finishing: ${child.id}`);

    // Close the ask and settle status to done, but keep childActive = true -> still outstanding (not ended).
    const askSeq = store.transcriptFacts.transcriptFacts(child.id).pendingAsk!.seq;
    store.eventLog.appendEvent(child.id, { type: 'human-ask-closed', askSeq, reason: 'finish' });
    setRunStatus(store, child.id, RUN_STATUS.done, { executionEnded: { revision: 2, at: T1 } });
    expect(finish.acceptDone(supervisor.id, supervisor.generation, {})).toMatchObject({
      ok: false,
      code: 'workers_outstanding',
      workers: [{ worker_id: child.id, reason: 'outstanding' }],
    });

    // 3. Execution ended, but latest revision 2 is not acknowledged -> workers_uncollected.
    childActive = false;
    expect(finish.acceptDone(supervisor.id, supervisor.generation, {})).toMatchObject({
      ok: false,
      code: 'workers_uncollected',
      workers: [{ worker_id: child.id, reason: 'uncollected' }],
    });
    expect(finish.finishBlockedReason(supervisor.id))
      .toContain(`${child.id} (uncollected)`);

    // 4. Acknowledge revision 2 with matching status -> squawk_done and human Finish pass.
    store.updateRun(supervisor.id, {
      workerAcknowledgements: [{ workerId: child.id, revision: 2, status: RUN_STATUS.done, observedAt: T1 }],
    });
    expect(finish.acceptDone(supervisor.id, supervisor.generation, {})).toMatchObject({
      ok: true,
      finishes: 'at_turn_end',
      completes: 'task',
    });
    expect(finish.completionGate(supervisor.id)).toBe('accept');
    expect(finish.finishBlockedReason(supervisor.id)).toBeUndefined();
  });

  it('supports sentRefused auto-wait, noWaitNudge, monitorsLiveObligation, and human Finish bypass through the registry', async () => {
    const { activeRun, registry, delegationObligations, runFinish, turnSettler, launchContext } = await loadFreshModules();

    const registerAutoWait = vi.fn();
    const observedSentRefused: boolean[] = [];
    let customActive = true;
    let customBypass = true;
    let customMonitoring = false;

    registry.registerCompletionObligation({
      id: 'test:custom-obligation',
      get bypassOnHumanFinish() { return customBypass; },
      evaluate(ctx) {
        if (!customActive || ctx.run.delegation?.role === 'root') return undefined;
        observedSentRefused.push(ctx.sentRefused);
        return {
          code: 'requests_outstanding',
          message: 'Custom obligation still pending.',
          registerAutoWait,
        };
      },
      noWaitNudge({ run }) {
        return customActive && run.delegation?.role !== 'root' ? 'Custom nudge reminder.' : undefined;
      },
      monitorsLiveObligation() {
        return customMonitoring;
      },
    });
    delegationObligations.registerDelegationCompletionObligations();
    registry.sealCompletionObligations();

    const plain = createRunningTask(activeRun.createActiveRun, 'plain-task-with-obligation');
    const context = makeContext();
    await store.transcriptFacts.factsWarmIdle();

    const sentNudges: string[] = [];
    const registerCompletionWait = vi.fn();
    type FinishArgs = ConstructorParameters<typeof runFinish.RunFinish>;
    const finish = new runFinish.RunFinish(
      context,
      unused<FinishArgs[1]>('facade', { active, isActive: (id) => active.has(id) }),
      unused<FinishArgs[2]>('peers', {
        humanWaits: unused<FinishArgs[2]['humanWaits']>('humanWaits', { holdsAgentWaits: () => false }),
        workerQuestions: unused<FinishArgs[2]['workerQuestions']>('workerQuestions', { unansweredQuestions: () => [] }),
        workerExecutions: unused<FinishArgs[2]['workerExecutions']>('workerExecutions', { has: () => false }),
        wakeAdmission: unused<FinishArgs[2]['wakeAdmission']>('wakeAdmission', { automaticWakes: () => 0 }),
      }),
    );

    type SettlerArgs = ConstructorParameters<typeof turnSettler.TurnSettler>;
    const settler = new turnSettler.TurnSettler(
      context,
      unused<SettlerArgs[1]>('settlerPeers', {
        runFinish: finish,
        inputDelivery: unused<SettlerArgs[1]['inputDelivery']>('inputDelivery', {
          flushAgentInputs: () => false,
          armUnreadInputTimer: vi.fn(),
          hasQueuedAgentInputs: () => false,
          releaseNativeInputs: () => false,
        }),
        wakeAdmission: unused<SettlerArgs[1]['wakeAdmission']>('wakeAdmission', {
          automaticWakes: () => 0,
          parkOnWaits: () => false,
          leaveMonitoringPool: vi.fn(),
          queueWaitWake: vi.fn(),
        }),
        turnNudges: unused<SettlerArgs[1]['turnNudges']>('turnNudges', {
          canAutoContinue: () => true,
          sendTurnEndNudge: (_id, _state, _step, text) => { sentNudges.push(text); return true; },
        }),
        workerQuestions: unused<SettlerArgs[1]['workerQuestions']>('workerQuestions', {
          noticeParkedWorker: vi.fn(),
        }),
        workerExecutions: unused<SettlerArgs[1]['workerExecutions']>('workerExecutions', {
          isStopped: () => false,
        }),
        humanWaits: unused<SettlerArgs[1]['humanWaits']>('humanWaits', {
          holdsAgentWaits: () => false,
          withdrawSquawkHumanWaits: vi.fn(),
        }),
        line: unused<SettlerArgs[1]['line']>('line', {
          park: vi.fn(),
          inPool: () => false,
          isParked: () => false,
          releaseSlot: vi.fn(),
        }),
        subagentWaits: unused<SettlerArgs[1]['subagentWaits']>('subagentWaits', {
          holdsLiveSubagents: () => false,
        }),
        waitRegistry: unused<SettlerArgs[1]['waitRegistry']>('waitRegistry', {
          registerCompletionWait,
        }),
      }),
      60_000,
      40,
      'Will wait.',
      3600,
    );

    // 1. launchRunSnapshot reflects custom obligation without importing delegation/.
    expect(launchContext.launchRunSnapshot(store, plain.id)?.hasOpenCompletionRequests).toBe(true);

    // 2. noWaitNudge appends custom obligation reminder.
    settler.settleTurn(plain.id, plain.state, 'turn-end', {
      stepId: 'task',
      monitoring: false,
      humanGate: false,
      ask: null,
      done: false,
      nudgedLastTurn: false,
    });
    expect(sentNudges).toHaveLength(1);
    expect(sentNudges[0]).toContain('Custom nudge reminder.');

    // 3. sentRefused auto-wait: first squawk_done refuses (sentRefused: false), second marks requestRefusedDone (sentRefused: true),
    // and the turn end triggers registerAutoWait() instead of waitRegistry.registerCompletionWait.
    expect(finish.acceptDone(plain.id, plain.generation, {})).toMatchObject({
      ok: false,
      code: 'requests_outstanding',
      message: 'Custom obligation still pending.',
    });
    expect(plain.state.boundary.sentRequestRefused).toBe(true);
    expect(plain.state.boundary.requestRefusedDone).toBeUndefined();

    expect(finish.acceptDone(plain.id, plain.generation, {})).toMatchObject({
      ok: false,
      code: 'requests_outstanding',
    });
    expect(plain.state.boundary.requestRefusedDone).toBe(plain.session);
    expect(observedSentRefused.slice(-2)).toEqual([false, true]);

    settler.settleTurn(plain.id, plain.state, 'turn-end', {
      stepId: 'task',
      monitoring: false,
      humanGate: false,
      ask: null,
      done: true,
      nudgedLastTurn: false,
    });
    expect(registerAutoWait).toHaveBeenCalledTimes(1);
    expect(registerCompletionWait).not.toHaveBeenCalled();

    // 4. Human Finish bypasses obligations marked bypassOnHumanFinish: true, but blocks when bypassOnHumanFinish is false.
    expect(finish.finishBlockedReason(plain.id)).toBeUndefined();
    plain.state.liveSession.requestFinish();
    expect(finish.completionMayPass(plain.id)).toBe(true);
    expect(finish.completionGate(plain.id)).toBe('accept');

    customBypass = false;
    expect(finish.finishBlockedReason(plain.id)).toBe('Custom obligation still pending.');
    expect(finish.completionMayPass(plain.id)).toBe(false);

    // 5. monitorsLiveObligation suppresses implicit live-worker monitoring when true.
    customActive = false;
    const liveWorkerId = randomUUID();
    const liveWorker = store.createRun({ title: 'w', task: 'w', workflow: 'quick-task', steps: [] });
    store.updateRun(liveWorker.id, { supervisorRunId: plain.id });
    const liveFinish = new runFinish.RunFinish(
      context,
      unused<FinishArgs[1]>('liveFacade', { active }),
      unused<FinishArgs[2]>('livePeers'),
    );
    vi.spyOn(liveFinish, 'parentCompletionBlockers').mockReturnValue([{ workerId: liveWorker.id, reason: 'outstanding' as const }]);
    expect(liveWorkerId).toBeTruthy();
    customMonitoring = false;
    expect(liveFinish.monitorsLiveWorkers(plain.id)).toBe(true);
    customMonitoring = true;
    expect(liveFinish.monitorsLiveWorkers(plain.id)).toBe(false);

    // 6. Human Finish bypasses conversations:open-requests on a family root with an open sent request.
    const rootRun = createRunningTask(activeRun.createActiveRun, 'family-root');
    const peerRun = createRunningTask(activeRun.createActiveRun, 'family-peer');
    store.commitDelegation([
      { id: rootRun.id, delegation: { role: 'root', permissions: ['wait'], receipts: [] } },
      { id: peerRun.id, delegation: { role: 'root', permissions: ['wait'], receipts: [] } },
    ]);
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const sentReq = { id: randomUUID(), senderRunId: rootRun.id, recipientRunId: peerRun.id, kind: 'request' as const, relationship: 'peer' as const,
      text: 'Check', createdAt: T1, deadline: '2026-12-03T12:10:00.000Z', state: 'accepted' as const, requestHash: 'a'.repeat(64) };
    store.commitConversation(rootRun.id, { messages: [sentReq], outcomes: [] });

    expect(launchContext.launchRunSnapshot(store, rootRun.id)?.hasOpenCompletionRequests).toBe(true);
    expect(launchContext.launchRunSnapshot(store, peerRun.id)?.hasOpenCompletionRequests).toBe(true);
    expect(finish.acceptDone(rootRun.id, rootRun.generation, {})).toMatchObject({
      ok: false,
      code: 'requests_outstanding',
      message: expect.stringContaining(sentReq.id),
    });
    expect(finish.finishBlockedReason(rootRun.id)).toBeUndefined();
    rootRun.state.liveSession.requestFinish();
    expect(finish.completionMayPass(rootRun.id)).toBe(true);
    expect(finish.completionGate(rootRun.id)).toBe('accept');
  });

  it('preserves main verdicts for humanFinish completionMayPass with unansweredQuestions, deleted workers, and taskExecutions overrides', async () => {
    const { activeRun, registry, delegationObligations, runFinish } = await loadFreshModules();
    delegationObligations.registerDelegationCompletionObligations();
    registry.sealCompletionObligations();

    const rootRun = createRunningTask(activeRun.createActiveRun, 'compat-root');
    const deletedWorkerId = randomUUID();
    const liveWorker = store.createRun({ title: 'worker', task: 'work', workflow: 'quick-task', steps: [] });
    const resourceId = randomUUID();
    const sha = 'a'.repeat(40);
    setRunStatus(store, liveWorker.id, RUN_STATUS.review);
    store.commitDelegation([
      {
        id: rootRun.id,
        delegation: {
          role: 'root',
          permissions: ['spawn', 'inspect', 'wait'],
          receipts: [
            { workerId: deletedWorkerId, requestId: randomUUID(), requestHash: 'b'.repeat(64) },
            { workerId: liveWorker.id, requestId: randomUUID(), requestHash: 'c'.repeat(64) },
          ],
        },
      },
      {
        id: liveWorker.id,
        delegation: {
          role: 'worker',
          parentRunId: rootRun.id,
          permissions: [],
          workspace: { ownerRunId: liveWorker.id, resourceId, kind: 'owned-isolated', path: '/tmp/wt', branch: 'cez/w', baselineSha: sha },
        },
      },
    ]);

    const context = makeContext();
    type FinishArgs = ConstructorParameters<typeof runFinish.RunFinish>;
    const questionFinish = new runFinish.RunFinish(
      context,
      unused<FinishArgs[1]>('questionFacade', { active, isActive: () => false }),
      unused<FinishArgs[2]>('questionPeers', {
        workerQuestions: unused<FinishArgs[2]['workerQuestions']>('workerQuestions', {
          unansweredQuestions: () => [{ workerId: liveWorker.id, messageId: randomUUID(), askSeq: 1 }],
        }),
        workerExecutions: unused<FinishArgs[2]['workerExecutions']>('workerExecutions', { has: () => false }),
      }),
    );
    const blockersSpy = vi.spyOn(questionFinish, 'parentCompletionBlockers').mockReturnValue([]);

    // 1. Without humanFinish, unansweredQuestions blocks completionMayPass; with humanFinish (and empty blockers),
    // completionMayPass preserves main's verdict and returns true.
    expect(questionFinish.completionMayPass(rootRun.id)).toBe(false);
    rootRun.state.liveSession.requestFinish();
    expect(questionFinish.completionMayPass(rootRun.id)).toBe(true);
    blockersSpy.mockRestore();

    // 2. Deleted worker: settled + cleanup 'complete' clears; missing/incomplete stays outstanding (matching main).
    const readResult = vi.spyOn(store.taskResults, 'read');
    const readTaskState = vi.spyOn(store.taskExecutions, 'readTaskExecutionState');

    readResult.mockReturnValue(undefined);
    readTaskState.mockReturnValue({ generation: randomUUID(), phase: 'complete' });

    const blockersMissingDeleted = questionFinish.parentCompletionBlockers(rootRun.id);
    // Deleted worker has no retained result -> outstanding; liveWorker has complete execution state -> uncollected.
    expect(blockersMissingDeleted).toEqual([
      { workerId: deletedWorkerId, reason: 'outstanding' },
      { workerId: liveWorker.id, reason: 'uncollected' },
    ]);

    // Retained settled + cleanup: 'complete' clears deleted worker; absent execution state keeps liveWorker outstanding.
    readResult.mockImplementation((_runId, opts) => (opts?.scope === 'deleted' ? {
      result: {
        taskId: deletedWorkerId,
        parentRunId: rootRun.id,
        revision: 0,
        observedAt: T1,
        status: RUN_STATUS.done,
        outcome: 'completed',
        lastExecutionOutcome: 'completed',
        partial: false,
        settled: true,
        baselineSha: sha,
        workspace: { resourceId: randomUUID(), kind: 'owned', path: '/tmp/wt2', branch: 'cez/w2', baselineSha: sha, state: 'deleted' },
        cleanup: 'complete',
        summary: { state: 'available', text: 'Done.', source: 'assistant', seq: 1, truncated: false, totalLines: 1 },
        head: { state: 'unavailable', reason: 'missing' },
        diff: { state: 'unavailable', reason: 'missing' },
        artifacts: { state: 'available', items: [], truncated: false },
      },
    } : undefined));
    readTaskState.mockReturnValue('absent');

    const blockersCompleteDeleted = questionFinish.parentCompletionBlockers(rootRun.id);
    expect(blockersCompleteDeleted).toEqual([
      { workerId: liveWorker.id, reason: 'outstanding' },
    ]);
  });

  it('carries human Finish intent through sessionless waiting plain-task settlement for bypassable obligations and blocks non-bypassable ones', async () => {
    const { registry, runFinish } = await loadFreshModules();
    let bypass = true;
    registry.registerCompletionObligation({
      id: 'test:plain-parked-obligation',
      get bypassOnHumanFinish() { return bypass; },
      evaluate: () => ({ code: 'requests_outstanding', message: 'Plugin obligation still open.' }),
    });
    registry.sealCompletionObligations();

    const context = makeContext();
    const queueCompletionRefusal = vi.fn();
    type FinishArgs = ConstructorParameters<typeof runFinish.RunFinish>;
    const finish = new runFinish.RunFinish(
      context,
      unused<FinishArgs[1]>('facade', { active, isActive: () => false }),
      unused<FinishArgs[2]>('peers', {
        humanWaits: unused<FinishArgs[2]['humanWaits']>('humanWaits', { holdsAgentWaits: () => false }),
        workerQuestions: unused<FinishArgs[2]['workerQuestions']>('workerQuestions', { unansweredQuestions: () => [] }),
        workerExecutions: unused<FinishArgs[2]['workerExecutions']>('workerExecutions', { has: () => false }),
        continuationAcceptance: unused<FinishArgs[2]['continuationAcceptance']>('continuationAcceptance', { generation: () => undefined }),
        turnNudges: unused<FinishArgs[2]['turnNudges']>('turnNudges', { queueCompletionRefusal }),
        questionCards: unused<FinishArgs[2]['questionCards']>('questionCards', { closeCardsOnFinish: () => undefined }),
        worktreeAutosave: unused<FinishArgs[2]['worktreeAutosave']>('worktreeAutosave', { autosaveCleanupBlocker: () => undefined }),
        taskCleanup: unused<FinishArgs[2]['taskCleanup']>('taskCleanup', { reapTerminalScratch() {}, enforceRetention: async () => {} }),
        memory: unused<FinishArgs[2]['memory']>('memory', { forgetExecution() {}, releaseIfEnded() {} }),
      }),
      40,
      'closed',
      'cap',
    );

    const makeParkedPlain = (title: string) => {
      const run = store.createRun({
        title,
        task: title,
        workflow: 'quick-task',
        steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
      });
      setRunStatus(store, run.id, RUN_STATUS.waiting, { currentStepId: 'task' });
      store.updateStep(run.id, 'task', { status: STEP_STATUS.waiting });
      return run;
    };

    // 1. Bypassable plugin obligation: sessionless parked plain task Finishes and settles to done with no refusal queued.
    const bypassableRun = makeParkedPlain('parked-plain-bypassable');
    expect(finish.finish(bypassableRun.id)).toBe(true);
    await Promise.all([...context.work.pending.keys()]);
    expect(store.getRun(bypassableRun.id)?.status).toBe(RUN_STATUS.done);
    expect(queueCompletionRefusal).not.toHaveBeenCalled();

    // 2. Non-bypassable plugin obligation: Finish is refused (stays waiting), and direct humanFinish settlement check still blocks and queues refusal.
    bypass = false;
    const nonBypassableRun = makeParkedPlain('parked-plain-non-bypassable');
    expect(finish.finish(nonBypassableRun.id)).toBe(false);
    await Promise.all([...context.work.pending.keys()]);
    expect(store.getRun(nonBypassableRun.id)?.status).toBe(RUN_STATUS.waiting);
    expect(queueCompletionRefusal).not.toHaveBeenCalled();

    expect(finish.deferParentCompletion(nonBypassableRun.id, true)).toBe(true);
    expect(queueCompletionRefusal).toHaveBeenCalledTimes(1);
    expect(queueCompletionRefusal).toHaveBeenCalledWith(nonBypassableRun.id, expect.objectContaining({
      code: 'requests_outstanding',
      message: 'Plugin obligation still open.',
    }));
  });
});

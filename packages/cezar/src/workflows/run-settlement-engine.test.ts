import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { runnerHook, setupMonitoringFixture, waitForProduct } from './run-fixture.testkit.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { createFixtureManager, fixtureWorkSettled } from './fixture-manager.testkit.ts';
import { seedSettlementRun } from './run-settlement.testkit.ts';
import { CLAUDE_SPEC_SUPPORT } from '../runners/claude/spec-support.ts';
import type { AgentSession, AgentRunResult } from '../core/agent-runner.ts';
import type { RunManager } from './run.ts';
import { NOW, RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, makeTimerWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunLifecycleEvents } from '../runs/lifecycle.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunStore } from '../runs/store.ts';
import { worktreeDiff } from '../git-worktree.ts';
import { deletionRefusal } from '../runs/removal-slots.ts';

sealTestRunners();

vi.mock('../git-worktree.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../git-worktree.ts')>(),
  worktreeDiff: vi.fn(async () => 'a changed file'),
}));

vi.mock('../runs/removal-slots.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../runs/removal-slots.ts')>();
  return {
    ...actual,
    deletionRefusal: vi.fn((...args: Parameters<typeof actual.deletionRefusal>) => actual.deletionRefusal(...args)),
  };
});

/** Success settlement through the public manager: completion deferral, usage-limit holds and
 *  disposal cross RunFinish, the session and the manager. `run-settlement.test.ts` covers what
 *  RunSettlement alone does to the steps. */
describe('successful run settlement on the engine', () => {
  let root: string;
  let store: RunStore;
  const f = setupMonitoringFixture();
  let manager: RunManager;
  let settle: (id: string, durable?: boolean) => Promise<void>;

  beforeEach(() => {
    root = f.repoRoot;
    store = f.store;
    manager = f.manager;
    runnerHook.runner = { backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
      startSession: () => ({ open: false, result: Promise.resolve({ text: '', toolCalls: [], tokensUsed: 0 }),
        sendMessage: () => false, sendAgentMessage: () => false, end: () => {}, interrupt: () => {},
        discardQueuedMessages: () => {}, holdsHumanInput: () => false }),
    };
    settle = async (id, durable) => {
      if (durable) expect(manager.finish(id)).toBe(true);
      else expect(manager.continueRun(id, { text: 'complete', runner: 'claude' })).toMatchObject({ ok: true });
      await fixtureWorkSettled(root);
    };
    vi.mocked(worktreeDiff).mockResolvedValue('a changed file');
    vi.stubEnv('CEZ_REVIEW_GATE', '0');
  });

  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const seed = (durable: boolean) => seedSettlementRun(store, root, durable);

  it.each(['before diff', 'during diff'])('parent attention deferral %s leaves live steps untouched', async timing => {
    const id = seed(true);
    const steps = structuredClone(store.getRun(id)!.steps);
    const ask = () => store.eventLog.appendEvent(id, { type: 'ask.requested', requestId: randomUUID(), questions: [{
      header: 'Choice', question: 'Which option?', options: [{ label: 'One' }, { label: 'Two' }],
    }] });
    const family = () => store.commitDelegation([{ id, delegation: { role: 'root', permissions: [], receipts: [{ requestId: randomUUID(), workerId: randomUUID(), requestHash: 'b'.repeat(64) }] } }]);
    if (timing === 'before diff') ask();
    // The question holds completion only for a root with workers (hearsay-tools/cezarion#2784).
    else vi.mocked(worktreeDiff).mockImplementationOnce(async () => { family(); ask(); return 'changed'; });
    if (timing === 'before diff') { family(); expect(manager.finish(id)).toBe(false); }
    else await settle(id, true);
    expect(store.getRun(id)?.status).toBe('waiting');
    expect(store.getRun(id)?.finishedAt).toBeUndefined();
    expect(store.getRun(id)?.steps).toEqual(steps);
  });

  async function usageLimitFailure(late: boolean) {
    manager.dispose();
    const semaphore = new WorkspaceSemaphore({ home: testHome() });
    manager = createFixtureManager(store, root, { home: testHome(), semaphore });
    f.manager = manager;
    let fail!: (error: Error) => void;
    let finish!: (result: AgentRunResult) => void;
    const tools = vi.spyOn(manager, 'squawkToolHandlers');
    let started = false;
    const startSession = vi.fn<NonNullable<typeof runnerHook.runner>['startSession']>((_spec, onEvent) => {
      const session: AgentSession = { open: true, result: new Promise((resolve, reject) => { finish = resolve; fail = reject; }),
        sendMessage: () => true, sendAgentMessage: () => false, discardQueuedMessages: () => {}, holdsHumanInput: () => false,
        end: () => finish({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: () => finish({ text: '', toolCalls: [], tokensUsed: 0 }) };
      started = true;
      queueMicrotask(() => onEvent?.({ type: 'session', sessionId: 'limited', resumed: false }));
      return session;
    });
    runnerHook.runner = { backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {}, startSession };
    const record = manager.startRun(f.SINGLE_STEP, { task: 'wait', runner: 'claude', worktree: false });
    f.currentId = record.id;
    await waitForProduct(manager, store, () => started);
    const handlers = tools.mock.results.find(result => result.type === 'return')!.value;
    expect((await handlers.registerWait({ kind: WAIT_KIND.timer, seconds: 3600 }, 'cezar_wait', new AbortController().signal)).answer.ok).toBe(true);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    store.commitAgentInputs(record.id, [{ id: randomUUID(), parentRunId: record.id, source: 'lifecycle',
      text: 'pending', createdAt: new Date().toISOString() }]);
    let raced = false;
    let heldSnapshot: ReturnType<RunStore['getRun']>;
    const lateWait = makeTimerWait({ id: randomUUID(), registeredAt: new Date().toISOString(),
      deadline: new Date(Date.now() + 3_600_000).toISOString() });
    const commitLateWait = ({ runId, event }: { runId: string; event: { type: string; message?: string } }) => {
      if (!late || runId !== record.id || event.type !== 'lifecycle' || !event.message?.startsWith('usage limit reached') || raced) return;
      raced = true;
      store.commitWait(record.id, lateWait);
      heldSnapshot = structuredClone(store.getRun(record.id));
    };
    const stopCommitLateWait = store.lifecycle.subscribe({ 'run.event': commitLateWait });
    const releaseSlot = semaphore.release.bind(semaphore);
    const release = vi.spyOn(semaphore, 'release').mockImplementation(() => {
      expect(store.getRun(record.id)?.autoResumeAt).toEqual(expect.any(String));
      return releaseSlot();
    });
    try {
      fail(new Error(`Claude AI usage limit reached|${reset}`));
      await waitForProduct(manager, store, () => !!store.getRun(record.id)?.autoResumeAt && !manager.isActive(record.id));
      await fixtureWorkSettled(root);
      expect(raced).toBe(late);
      // The hold is the failure's own write (hearsay-tools/squawk#3337): a wait committed as it lands
      // stays open on the held run, and the retry delivers it (hold.wait-resolves).
      if (late) {
        expect(heldSnapshot).toMatchObject({ status: RUN_STATUS.waiting, autoResumeAt: expect.any(String),
          waits: expect.arrayContaining([expect.objectContaining({ id: lateWait.id, phase: WAIT_PHASE.open })]) });
        expect(store.getRun(record.id)?.waits).toContainEqual(expect.objectContaining({ id: lateWait.id, phase: WAIT_PHASE.open }));
      }
      expect(startSession).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalled();
      expect(store.getRun(record.id)).toMatchObject({ status: RUN_STATUS.waiting, autoResumeAt: expect.any(String) });
      expect(store.eventLog.readEvents(record.id).filter(event => String(event.message).includes('continu'))).toEqual([]);
    } finally {
      stopCommitLateWait();
    }

  }

  it('publishes a usage-limit resume before releasing a failed run', () => usageLimitFailure(false));
  it('a timer wait committed as the run holds stays open without queuing a wake', () => usageLimitFailure(true));

  it.each(['finish', 'cancel'] as const)('public %s survives disposal during success diff I/O', async intent => {
    const id = seed(true);
    vi.mocked(worktreeDiff).mockImplementationOnce(async () => {
      if (intent === 'cancel') {
        expect(manager.cancel(id)).toBe(true);
        expect(store.getRun(id)?.status).toBe(RUN_STATUS.cancelled);
      }
      manager.dispose();
      return 'changed';
    });
    await settle(id, true);
    const completed = store.getRun(id)!;
    expect(completed.status).toBe(intent === 'cancel' ? RUN_STATUS.cancelled : RUN_STATUS.done);
    expect(completed.finishedAt).toBeDefined();
    expect(completed.steps.some(step => step.status === 'running' || step.status === 'waiting')).toBe(false);
  });

  describe('non-worker run.execution-ended exit paths', () => {
    const collectEnded = (id: string) => {
      const events: RunLifecycleEvents['run.execution-ended'][] = [];
      const stop = store.lifecycle.subscribe({
        'run.execution-ended': event => { if (event.runId === id) events.push(event); },
      });
      return { events, stop };
    };

    it('emits run.execution-ended once on queued cancel', async () => {
      manager.dispose();
      const semaphore = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } });
      manager = createFixtureManager(store, root, { home: testHome(), semaphore });
      f.manager = manager;
      let finishBlocker!: (result: AgentRunResult) => void;
      let blockerStarted = false;
      runnerHook.runner = {
        backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
        startSession: () => {
          blockerStarted = true;
          return {
            open: true,
            result: new Promise<AgentRunResult>(resolve => { finishBlocker = resolve; }),
            sendMessage: () => true, sendAgentMessage: () => false,
            end: () => finishBlocker({ text: '', toolCalls: [], tokensUsed: 0 }),
            interrupt: () => finishBlocker({ text: '', toolCalls: [], tokensUsed: 0 }),
            discardQueuedMessages: () => {}, holdsHumanInput: () => false,
          };
        },
      };
      const blocker = manager.startRun(f.SINGLE_STEP, { task: 'occupy slot', runner: 'claude', worktree: false });
      f.currentId = blocker.id;
      await waitForProduct(manager, store, () => blockerStarted);

      const queued = manager.startRun(f.SINGLE_STEP, { task: 'cancel while queued', runner: 'claude', worktree: false });
      const { events, stop } = collectEnded(queued.id);
      try {
        expect(store.getRun(queued.id)?.status).toBe(RUN_STATUS.queued);
        expect(manager.cancel(queued.id)).toBe(true);
        expect(store.getRun(queued.id)?.status).toBe(RUN_STATUS.cancelled);
        expect(store.getRun(queued.id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: queued.id, revision: 0, status: RUN_STATUS.cancelled, settled: true });
      } finally {
        stop();
        finishBlocker({ text: '', toolCalls: [], tokensUsed: 0 });
        await fixtureWorkSettled(root);
      }
    });

    it('emits run.execution-ended once on sessionless Finish', async () => {
      const id = seed(true);
      const { events, stop } = collectEnded(id);
      try {
        await settle(id, true);
        expect(store.getRun(id)?.status).toBe(RUN_STATUS.done);
        expect(store.getRun(id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: id, revision: 0, status: RUN_STATUS.done, settled: true });
      } finally {
        stop();
      }
    });

    it('emits run.execution-ended once on usage-limit hold withdrawal', () => {
      const id = seed(true);
      store.updateRun(id, {
        autoResumeAt: NOW,
        autoResumeReason: 'usage-limit',
      });
      const { events, stop } = collectEnded(id);
      try {
        expect(manager.cancelAutoResume(id)).toBe(true);
        expect(store.getRun(id)?.status).toBe(RUN_STATUS.failed);
        expect(store.getRun(id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: id, revision: 0, status: RUN_STATUS.failed, settled: true });
      } finally {
        stop();
      }
    });

    it('emits run.execution-ended once on pre-activate removed-runner failure', async () => {
      manager.dispose();
      const semaphore = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } });
      manager = createFixtureManager(store, root, { home: testHome(), semaphore });
      f.manager = manager;
      let finishBlocker!: (result: AgentRunResult) => void;
      let blockerStarted = false;
      runnerHook.runner = {
        backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
        startSession: () => {
          blockerStarted = true;
          return {
            open: true,
            result: new Promise<AgentRunResult>(resolve => { finishBlocker = resolve; }),
            sendMessage: () => true, sendAgentMessage: () => false,
            end: () => finishBlocker({ text: '', toolCalls: [], tokensUsed: 0 }),
            interrupt: () => finishBlocker({ text: '', toolCalls: [], tokensUsed: 0 }),
            discardQueuedMessages: () => {}, holdsHumanInput: () => false,
          };
        },
      };
      const blocker = manager.startRun(f.SINGLE_STEP, { task: 'occupy slot', runner: 'claude', worktree: false });
      f.currentId = blocker.id;
      await waitForProduct(manager, store, () => blockerStarted);

      const target = manager.startRun(f.SINGLE_STEP, { task: 'removed runner', runner: 'claude', worktree: false });
      store.updateRun(target.id, { removedRunner: 'retired-runner' });
      const { events, stop } = collectEnded(target.id);
      try {
        finishBlocker({ text: '', toolCalls: [], tokensUsed: 0 });
        await waitForProduct(manager, store, () => store.getRun(target.id)?.status === RUN_STATUS.failed);
        await fixtureWorkSettled(root);
        expect(store.getRun(target.id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: target.id, revision: 0, status: RUN_STATUS.failed, settled: true });
      } finally {
        stop();
      }
    });

    it('emits run.execution-ended once on post-recovery settlement and never for a re-queued interrupted run', async () => {
      manager.dispose();
      const semaphore = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } });
      manager = createFixtureManager(store, root, { home: testHome(), semaphore });
      f.manager = manager;
      // Hold the runner session open so a re-queued interrupted run stays active during recovery.
      let finishResumed!: (result: AgentRunResult) => void;
      runnerHook.runner = {
        backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
        startSession: () => ({
          open: true,
          result: new Promise<AgentRunResult>(resolve => { finishResumed = resolve; }),
          sendMessage: () => true, sendAgentMessage: () => false,
          end: () => finishResumed({ text: '', toolCalls: [], tokensUsed: 0 }),
          interrupt: () => finishResumed({ text: '', toolCalls: [], tokensUsed: 0 }),
          discardQueuedMessages: () => {}, holdsHumanInput: () => false,
        }),
      };

      const unrecoverable = store.createRun({
        title: 'fail on recover',
        workflow: 'missing-workflow',
        task: 'fail on recover',
        runner: 'claude',
        steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
      });

      const interrupted = store.createRun({
        title: 'resume on recover',
        workflow: 'quick-task',
        task: 'resume on recover',
        runner: 'claude',
        steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
      });
      store.updateStep(interrupted.id, 'task', { status: STEP_STATUS.running, sessionId: 'sess-1', backend: 'claude' });
      setRunStatus(store, interrupted.id, RUN_STATUS.running, { currentStepId: 'task' });

      const failedEvents = collectEnded(unrecoverable.id);
      const interruptedEvents = collectEnded(interrupted.id);
      try {
        await manager.recover();
        expect(store.getRun(unrecoverable.id)?.status).toBe(RUN_STATUS.failed);
        expect(store.getRun(unrecoverable.id)?.executionEnded?.revision).toBe(0);
        expect(failedEvents.events).toHaveLength(1);
        expect(failedEvents.events[0]).toMatchObject({
          runId: unrecoverable.id, revision: 0, status: RUN_STATUS.failed, settled: true,
        });
        expect(interruptedEvents.events).toHaveLength(0);
      } finally {
        failedEvents.stop();
        interruptedEvents.stop();
        manager.cancel(interrupted.id);
        finishResumed?.({ text: '', toolCalls: [], tokensUsed: 0 });
        await fixtureWorkSettled(root);
      }
    });

    it('does not emit run.execution-ended while stopping until the session closes', async () => {
      let finishSession!: (result: AgentRunResult) => void;
      let started = false;
      runnerHook.runner = {
        backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
        startSession: () => {
          started = true;
          return {
            open: true,
            result: new Promise<AgentRunResult>(resolve => { finishSession = resolve; }),
            sendMessage: () => true, sendAgentMessage: () => false,
            end: () => {},
            interrupt: () => {},
            discardQueuedMessages: () => {}, holdsHumanInput: () => false,
          };
        },
      };
      const record = manager.startRun(f.SINGLE_STEP, { task: 'slow stop', runner: 'claude', worktree: false });
      f.currentId = record.id;
      await waitForProduct(manager, store, () => started);

      const { events, stop } = collectEnded(record.id);
      try {
        expect(manager.cancel(record.id)).toBe(true);
        expect(store.getRun(record.id)?.stopping).toBe(true);
        expect(events).toHaveLength(0);

        finishSession({ text: '', toolCalls: [], tokensUsed: 0 });
        await waitForProduct(manager, store, () => !manager.isActive(record.id));
        await fixtureWorkSettled(root);
        expect(store.getRun(record.id)?.status).toBe(RUN_STATUS.cancelled);
        expect(store.getRun(record.id)?.stopping).toBeUndefined();
        expect(store.getRun(record.id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: record.id, revision: 0, status: RUN_STATUS.cancelled, settled: true });
      } finally {
        stop();
      }
    });

    it('emits run.execution-ended exactly once with settled: true on active run completion (#dropActive + status listener)', async () => {
      const record = manager.startRun(f.SINGLE_STEP, { task: 'complete normally', runner: 'claude', worktree: false });
      const { events, stop } = collectEnded(record.id);
      try {
        await waitForProduct(manager, store, () => store.getRun(record.id)?.status === RUN_STATUS.done && !manager.isActive(record.id));
        await fixtureWorkSettled(root);
        expect(store.getRun(record.id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: record.id, revision: 0, status: RUN_STATUS.done, settled: true });
      } finally {
        stop();
      }
    });

    it('emits settled: false when a waiting session closes and exactly one settled: true on later sessionless Finish', async () => {
      let fail!: (error: Error) => void;
      let started = false;
      runnerHook.runner = {
        backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
        startSession: (_spec, onEvent) => {
          started = true;
          queueMicrotask(() => onEvent?.({ type: 'session', sessionId: 'sess-hold', resumed: false }));
          return {
            open: true,
            result: new Promise<AgentRunResult>((_resolve, reject) => { fail = reject; }),
            sendMessage: () => true, sendAgentMessage: () => false,
            end: () => {}, interrupt: () => {},
            discardQueuedMessages: () => {}, holdsHumanInput: () => false,
          };
        },
      };
      const record = manager.startRun(f.SINGLE_STEP, { task: 'hold then finish', runner: 'claude', worktree: false });
      f.currentId = record.id;
      const { events, stop } = collectEnded(record.id);
      try {
        await waitForProduct(manager, store, () => started);
        const reset = Math.floor(Date.now() / 1000) + 3600;
        fail(new Error(`Claude AI usage limit reached|${reset}`));
        await waitForProduct(manager, store, () => !!store.getRun(record.id)?.autoResumeAt && !manager.isActive(record.id));
        await fixtureWorkSettled(root);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: record.id, revision: 0, status: RUN_STATUS.waiting, settled: false });

        expect(manager.finish(record.id)).toBe(true);
        await waitForProduct(manager, store, () => store.getRun(record.id)?.status === RUN_STATUS.done);
        await fixtureWorkSettled(root);
        expect(events.filter(event => event.settled)).toHaveLength(1);
        expect(events).toHaveLength(2);
        expect(events[1]).toMatchObject({ runId: record.id, revision: 0, status: RUN_STATUS.done, settled: true });
      } finally {
        stop();
      }
    });

    it('retries and publishes run.execution-ended only after a failed executionEnded checkpoint succeeds', async () => {
      const id = seed(true);
      const { events, stop } = collectEnded(id);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const realCommit = store.persistence.commitIndex.bind(store.persistence);
      let failedOnce = false;
      const commitSpy = vi.spyOn(store.persistence, 'commitIndex').mockImplementation((input, ...rest) => {
        const next = input.get(id);
        if (!failedOnce && next?.executionEnded !== undefined) {
          failedOnce = true;
          throw new Error('injected: disk full');
        }
        return realCommit(input, ...rest);
      });
      try {
        await settle(id, true);
        expect(failedOnce).toBe(true);
        expect(store.getRun(id)?.status).toBe(RUN_STATUS.done);
        expect(store.getRun(id)?.executionEnded).toBeUndefined();
        expect(events).toHaveLength(0);
        expect(warn).toHaveBeenCalledOnce();

        // Storage recovers: the 1 s liveness retry commits the marker and publishes once.
        await waitForProduct(manager, store, () => events.length === 1);
        expect(store.getRun(id)?.executionEnded?.revision).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: id, revision: 0, status: RUN_STATUS.done, settled: true });
      } finally {
        commitSpy.mockRestore();
        warn.mockRestore();
        stop();
      }
    });

    it('still publishes run.execution-ended and settles open peer requests when terminal scratch removal throws', async () => {
      const sender = store.createRun({
        title: 'peer sender',
        workflow: 'quick-task',
        task: 'await peer',
        runner: 'claude',
        steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
      });
      setRunStatus(store, sender.id, RUN_STATUS.waiting, {
        delegation: { role: 'root', permissions: [], receipts: [] },
      });

      const targetId = seed(false);
      store.commitDelegation([
        { id: targetId, delegation: { role: 'root', permissions: [], receipts: [] } },
      ]);
      const requestId = randomUUID();
      store.commitConversation(sender.id, {
        messages: [{
          id: requestId,
          relationship: 'peer',
          // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
          kind: 'request',
          senderRunId: sender.id,
          recipientRunId: targetId,
          text: 'need answer',
          createdAt: NOW,
          requestHash: 'a'.repeat(64),
          state: 'accepted',
        }],
        outcomes: [],
      });

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(deletionRefusal).mockImplementation(() => { throw new Error('injected: scratch gate exploded'); });
      runnerHook.runner = {
        backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
        startSession: () => ({
          open: false,
          result: Promise.reject(new Error('session crashed')),
          sendMessage: () => false, sendAgentMessage: () => false,
          end: () => {}, interrupt: () => {},
          discardQueuedMessages: () => {}, holdsHumanInput: () => false,
        }),
      };
      const { events, stop } = collectEnded(targetId);
      try {
        await settle(targetId, false);
        expect(store.getRun(targetId)?.status).toBe(RUN_STATUS.failed);
        expect(store.getRun(targetId)?.executionEnded?.revision).toBe(1);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ runId: targetId, revision: 1, status: RUN_STATUS.failed, settled: true });
        expect(store.conversations.findOutcome(sender.id, requestId)).toMatchObject({
          requestId,
          status: RUN_STATUS.failed,
        });
        expect(warn).toHaveBeenCalled();
      } finally {
        vi.mocked(deletionRefusal).mockReset();
        warn.mockRestore();
        stop();
      }
    });
  });
});

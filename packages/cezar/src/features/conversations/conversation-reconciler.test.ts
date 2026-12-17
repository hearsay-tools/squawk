import './request-wait-kind.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import '../../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { setRunStatus, seedWaits } from '../../runs/run-store.testkit.ts';
import { acquireInertCiResources } from '../../ci-wait/inert-ci-resources.testkit.ts';
import { createRunner } from '../../core/runner-registry.ts';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { ConversationMessage } from '@open-mercato/cezar-contract/conversations';
import type { RequestWaitEntry } from '@open-mercato/cezar-contract/waits';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from '../../runs/store.ts';
import { RunManager } from '../../workflows/run.ts';
import { FamilyReconciler, type FamilyReconcileParticipant } from '../../workflows/run/family-reconciler.ts';
import { boundaryOrderFixture } from '../../workflows/run/boundary-order.testkit.ts';
import { unused } from '../../workflows/unused.testkit.ts';
import { CoreSessionController, type SessionRunManager } from '../../core/session-controller.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import { projectPaths } from '../../project-paths.ts';
import { attachConversationReconciler } from './conversation-reconciler.ts';

sealTestRunners(claudeRunner);

function makePeerRequest(senderRunId: string, recipientRunId: string, deadline: string): ConversationMessage {
  return {
    id: randomUUID(),
    senderRunId,
    recipientRunId,
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    kind: 'request',
    relationship: 'peer',
    text: 'Check status',
    createdAt: new Date().toISOString(),
    deadline,
    requestHash: 'a'.repeat(64),
    state: 'accepted',
  };
}

function makeRequestWait(requestIds: string[], deadline: string): RequestWaitEntry {
  return {
    id: randomUUID(),
    kind: WAIT_KIND.request,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: new Date().toISOString(),
    deadline,
    timeoutSeconds: 600,
    turnId: 'turn-1',
    phase: WAIT_PHASE.open,
    mode: 'any',
    requestIds,
    requestOutcomes: [],
  };
}

describe('conversation reconciler participant', () => {
  let root: string;
  let store: RunStore;
  let manager: RunManager;
  let detach: (() => void) | undefined;

  const createRoot = (status: Parameters<typeof setRunStatus>[2] = RUN_STATUS.waiting) => {
    const run = store.createRun({
      title: 'root',
      task: 'work',
      workflow: 'quick-task',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    setRunStatus(store, run.id, status, {
      delegation: { role: 'root', permissions: ['spawn', 'wait', 'steer'], receipts: [] },
    });
    return run;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-conv-reconcile-'));
    store = RunStore.open(join(root, '.ai/squawk'), { keepLive: true });
    manager = new RunManager(store, root, {
      acquireCiResources: acquireInertCiResources,
      createRunner,
      home: testHome(),
    });
  });

  afterEach(() => {
    detach?.();
    detach = undefined;
    manager.dispose();
    store.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('allows one participant per project, rejects a second, and makes unregister idempotent', async () => {
    const first = attachConversationReconciler({ store, manager });
    expect(() => attachConversationReconciler({ store, manager })).toThrow(/already attached/);
    first();
    const second = attachConversationReconciler({ store, manager });
    // Calling the first unregister again must not clear the newly attached participant.
    first();
    expect(() => attachConversationReconciler({ store, manager })).toThrow(/already attached/);
    second();
    second();

    const controller = await CoreSessionController.start();
    try {
      const a = controller.attachProject({ home: testHome(), id: 'p', root, dataDir: projectPaths(root).write, store, manager: manager as unknown as SessionRunManager });
      // Re-attaching the same project id detaches the previous participant first.
      const b = controller.attachProject({ home: testHome(), id: 'p', root, dataDir: projectPaths(root).write, store, manager: manager as unknown as SessionRunManager });
      a();
      b();
    } finally {
      await controller.close();
    }
  });

  it('acts as a no-op when no participant is attached and lets ordinary tasks run', async () => {
    const controller = await CoreSessionController.start();
    await controller.close();
    // Closed controller does not attach.
    const noop = controller.attachProject({ home: testHome(), id: 'p', root, dataDir: projectPaths(root).write, store, manager: manager as unknown as SessionRunManager });
    noop();

    const sender = createRoot(RUN_STATUS.waiting);
    const peer = createRoot(RUN_STATUS.waiting);
    const req = makePeerRequest(sender.id, peer.id, new Date(Date.now() - 1_000).toISOString());
    store.commitConversation(sender.id, { messages: [req], outcomes: [] });

    expect(() => manager.reconcileWorkerWaits(sender.id)).not.toThrow();
    expect(store.retention.deleteRun(peer.id)).toBe(true);
    const state = store.getRun(sender.id)?.delegation;
    expect(state?.role === 'root' ? state.conversation?.outcomes : undefined).toEqual([]);
  });

  const outcomesOf = (runId: string) => {
    const delegation = store.getRun(runId)?.delegation;
    return delegation?.role === 'root' ? (delegation.conversation?.outcomes ?? []) : [];
  };

  it('arms one timer at the earliest peer-request deadline, re-arms on an earlier request, and retries failed checkpoints', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-04T12:00:00.000Z'));
    detach = attachConversationReconciler({ store, manager });

    const sender = createRoot(RUN_STATUS.waiting);
    const peer = createRoot(RUN_STATUS.waiting);
    const later = makePeerRequest(sender.id, peer.id, '2026-12-04T12:00:20.000Z');
    store.commitConversation(sender.id, { messages: [later], outcomes: [] });
    manager.reconcileWorkerWaits(sender.id);

    // Adding an earlier request replaces the timer and fires at +5s.
    const earlier = makePeerRequest(sender.id, peer.id, '2026-12-04T12:00:05.000Z');
    store.commitConversation(sender.id, { messages: [later, earlier], outcomes: [] });
    const reqWait = makeRequestWait([earlier.id], '2026-12-04T12:01:00.000Z');
    seedWaits(store, sender.id, { waits: [reqWait] });
    manager.reconcileWorkerWaits(sender.id);

    vi.advanceTimersByTime(4_999);
    expect(outcomesOf(sender.id)).toEqual([]);
    expect(store.getRun(sender.id)?.waits?.find(w => w.id === reqWait.id)?.phase).toBe(WAIT_PHASE.open);

    // Inject one checkpoint failure at expiry; the same pass must not resolve the request wait from
    // uncommitted state, and the bounded 1 s retry commits and resolves the wait in one pass (P6).
    vi.spyOn(store, 'commitConversation').mockImplementationOnce(() => {
      throw new Error('disk busy');
    });
    vi.advanceTimersByTime(1);
    expect(outcomesOf(sender.id)).toEqual([]);
    expect(store.getRun(sender.id)?.waits?.find(w => w.id === reqWait.id)?.phase).toBe(WAIT_PHASE.open);

    vi.advanceTimersByTime(1_000);
    expect(outcomesOf(sender.id)).toEqual([
      expect.objectContaining({ requestId: earlier.id, status: 'timed-out' }),
    ]);
    expect(store.getRun(sender.id)?.waits?.find(w => w.id === reqWait.id)?.phase).toBe(WAIT_PHASE.resolved);
    expect(store.eventLog.readEvents(sender.id).some(e => e.type === 'request-outcome')).toBe(true);
  });

  it('clears armed request-deadline timers on detach and on store.closed', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-04T12:00:00.000Z'));
    detach = attachConversationReconciler({ store, manager });

    const sender = createRoot(RUN_STATUS.waiting);
    const peer = createRoot(RUN_STATUS.waiting);
    const first = makePeerRequest(sender.id, peer.id, '2026-12-04T12:00:10.000Z');
    store.commitConversation(sender.id, { messages: [first], outcomes: [] });
    manager.reconcileWorkerWaits(sender.id);

    // Detach clears the armed timer before expiry.
    detach();
    detach = undefined;
    vi.advanceTimersByTime(15_000);
    expect(outcomesOf(sender.id)).toEqual([]);

    // Re-attach, arm a future deadline, then close the store: store.closed clears the timer.
    detach = attachConversationReconciler({ store, manager });
    const second = makePeerRequest(sender.id, peer.id, '2026-12-04T12:00:25.000Z');
    store.commitConversation(sender.id, { messages: [second], outcomes: [] });
    manager.reconcileWorkerWaits(sender.id);
    const reconcileSpy = vi.spyOn(manager, 'reconcileWorkerWaits');
    store.close();
    vi.advanceTimersByTime(20_000);
    expect(reconcileSpy).not.toHaveBeenCalled();
  });

  it('commits conversation outcomes before request-wait evaluation on peer settlement and deleted peer', () => {
    detach = attachConversationReconciler({ store, manager });
    const sender = createRoot(RUN_STATUS.waiting);
    const settledPeer = createRoot(RUN_STATUS.running);
    const deletedPeer = createRoot(RUN_STATUS.running);
    const future = new Date(Date.now() + 600_000).toISOString();
    const reqSettle = makePeerRequest(sender.id, settledPeer.id, future);
    const reqDelete = makePeerRequest(sender.id, deletedPeer.id, future);
    store.commitConversation(sender.id, { messages: [reqSettle, reqDelete], outcomes: [] });

    const waitSettle = makeRequestWait([reqSettle.id], future);
    const waitDelete = makeRequestWait([reqDelete.id], future);
    seedWaits(store, sender.id, { waits: [waitSettle, waitDelete] });

    const order: string[] = [];
    const origCommitConv = store.commitConversation.bind(store);
    vi.spyOn(store, 'commitConversation').mockImplementation((...args) => {
      order.push(`conversation:${args[1].outcomes.map(o => `${o.requestId}:${o.status}`).join(',')}`);
      return origCommitConv(...args);
    });
    const origCommitWait = store.commitWait.bind(store);
    vi.spyOn(store, 'commitWait').mockImplementation((id, wait, ...rest) => {
      if (wait.kind === WAIT_KIND.request && wait.phase === WAIT_PHASE.resolved) {
        order.push(`wait:${wait.id}:${wait.requestOutcomes[0]?.status ?? ''}`);
      }
      return origCommitWait(id, wait, ...rest);
    });

    // Peer settlement commits completed-without-reply before waitSettle resolves.
    setRunStatus(store, settledPeer.id, RUN_STATUS.done);
    expect(order[0]).toBe(`conversation:${reqSettle.id}:completed-without-reply`);
    expect(order[1]).toBe(`wait:${waitSettle.id}:completed-without-reply`);

    // Peer deletion commits deleted before waitDelete resolves.
    order.length = 0;
    expect(store.retention.deleteRun(deletedPeer.id)).toBe(true);
    expect(order[0]).toContain(`${reqDelete.id}:deleted`);
    expect(order[1]).toBe(`wait:${waitDelete.id}:deleted`);
  });

  it('recovers unprojected messages, overdue deadlines, and future deadline timers after restart', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-04T12:00:00.000Z'));

    const sender = createRoot(RUN_STATUS.waiting);
    const peer = createRoot(RUN_STATUS.waiting);
    const overdue = makePeerRequest(sender.id, peer.id, '2026-12-04T12:00:10.000Z');
    const upcoming = makePeerRequest(sender.id, peer.id, '2026-12-04T12:00:30.000Z');
    store.commitConversation(sender.id, { messages: [overdue, upcoming], outcomes: [] });
    manager.dispose();
    store.close();

    // Advance past `overdue` while the process is down, then reopen and re-attach.
    vi.setSystemTime(new Date('2026-12-04T12:00:15.000Z'));
    store = RunStore.open(join(root, '.ai/squawk'), { keepLive: true });
    manager = new RunManager(store, root, {
      acquireCiResources: acquireInertCiResources,
      createRunner,
      home: testHome(),
    });
    detach = attachConversationReconciler({ store, manager });
    try {
      await manager.recover();

      const afterRecover = store.getRun(sender.id)?.delegation;
      expect(afterRecover?.role === 'root' ? afterRecover.conversation?.outcomes : []).toEqual([
        expect.objectContaining({ requestId: overdue.id, status: 'timed-out' }),
      ]);
      expect(store.eventLog.readEvents(sender.id).some(e => e.type === 'conversation-message')).toBe(true);

      // Re-armed timer settles `upcoming` at +15s without manual reconcile calls.
      vi.advanceTimersByTime(15_000);
      const afterTimer = store.getRun(sender.id)?.delegation;
      expect(afterTimer?.role === 'root' ? afterTimer.conversation?.outcomes : []).toEqual([
        expect.objectContaining({ requestId: overdue.id, status: 'timed-out' }),
        expect.objectContaining({ requestId: upcoming.id, status: 'timed-out' }),
      ]);
    } finally {
      detach?.();
      detach = undefined;
    }
  });

  it('dedupes live peer roots on run.execution-ended and skips delegation-destroy-progress', () => {
    const f = boundaryOrderFixture();
    const awaitingRoot = f.store.createRun({
      title: 'awaiting peer',
      workflow: 'quick-task',
      task: 'wait',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    f.store.commitDelegation([
      { id: f.run.id, delegation: { role: 'root', permissions: [], receipts: [] } },
      { id: awaitingRoot.id, delegation: { role: 'root', permissions: [], receipts: [] } },
    ]);

    const reconcileWorkerWaits = vi.fn();
    const familiesAwaiting = vi.fn((runId: string) => (runId === f.run.id ? [awaitingRoot.id] : []));
    const participant: FamilyReconcileParticipant = {
      beforeFamilyPass: () => {},
      familiesAwaiting,
    };
    type Host = ConstructorParameters<typeof FamilyReconciler>[1];
    const waitEngine = { cancelAll: () => undefined, resolvePeerWaits: () => undefined } as unknown as Host['waitEngine'];
    const reconciler = new FamilyReconciler(f.context, unused<Host>('family host', {
      reapTerminalScratch: () => undefined,
      waitEngine,
      active: () => undefined,
      recoveringRun: () => false,
      reconcileWorkerWaits,
    }));
    const unregister = reconciler.setParticipant(participant);
    try {
      const done = { ...f.store.getRun(f.run.id)!, status: RUN_STATUS.done };
      // delegation-destroy-progress skips familiesAwaiting and reconcileWorkerWaits.
      reconciler.onDelegationRun(done, 'delegation-destroy-progress');
      expect(familiesAwaiting).not.toHaveBeenCalled();
      expect(reconcileWorkerWaits).not.toHaveBeenCalled();

      // run.execution-ended reconciles settled root and live peer root once each (no duplicate).
      reconciler.onExecutionEnded({ runId: done.id, run: done, revision: 0, status: RUN_STATUS.done, settled: true });
      expect(reconcileWorkerWaits.mock.calls).toEqual([[f.run.id], [awaitingRoot.id]]);
    } finally {
      unregister();
      reconciler.dispose();
    }
  });

  it.each([
    { name: 'human-input-delivered', event: (askSeq: number) => ({ type: 'human-input-delivered' as const, askSeq }), expectedStatus: 'completed-without-reply' },
    { name: 'human-ask-closed', event: (askSeq: number) => ({ type: 'human-ask-closed' as const, askSeq, reason: 'finish' as const }), expectedStatus: 'completed-without-reply' },
  ])('reconciles the worker request wait immediately on $name for a legacy routed question while parent root is active', ({ event, expectedStatus }) => {
    detach = attachConversationReconciler({ store, manager });
    const parent = createRoot(RUN_STATUS.waiting);
    const worker = store.createRun({
      title: 'legacy worker',
      task: 'ask',
      workflow: 'quick-task',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    const future = new Date(Date.now() + 600_000).toISOString();
    setRunStatus(store, worker.id, RUN_STATUS.waiting, {
      delegation: {
        role: 'worker',
        permissions: ['inspect'],
        parentRunId: parent.id,
        workspace: { ownerRunId: worker.id, resourceId: randomUUID(), kind: 'shared', path: root, hostRunId: parent.id, baselineSha: 'a'.repeat(40) },
      },
    });
    const askSeq = 7;
    const legacyRequestId = uuidFrom(`worker-question:${worker.id}:${askSeq}`);
    const legacyMessage: ConversationMessage = {
      id: legacyRequestId,
      senderRunId: worker.id,
      recipientRunId: parent.id,
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      kind: 'request',
      relationship: 'family',
      text: 'Legacy question?',
      createdAt: new Date().toISOString(),
      deadline: future,
      requestHash: 'b'.repeat(64),
      state: 'accepted',
      question: { questions: [{ header: 'Legacy', question: 'Legacy question?' }] },
    };
    store.commitConversation(parent.id, { messages: [legacyMessage], outcomes: [] });
    const reqWait = makeRequestWait([legacyRequestId], future);
    seedWaits(store, worker.id, { waits: [reqWait] });

    store.eventLog.appendEvent(worker.id, event(askSeq));

    expect(outcomesOf(parent.id)).toEqual([
      expect.objectContaining({ requestId: legacyRequestId, status: expectedStatus }),
    ]);
    const settledWait = store.getRun(worker.id)?.waits?.find(w => w.id === reqWait.id)
      ?? store.getRun(worker.id)?.lastWaits?.find(w => w.id === reqWait.id);
    expect(settledWait).toMatchObject({
      id: reqWait.id,
      phase: WAIT_PHASE.resolved,
      requestOutcomes: [expect.objectContaining({ requestId: legacyRequestId, status: expectedStatus })],
    });
  });
});

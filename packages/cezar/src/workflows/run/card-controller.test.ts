// real-clock: exercises SQLite RunStore durability and real timestamps
import '../../built-in-wait-kinds.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_OPEN_LIMIT, CARD_PHASES, CARD_RECENT_CLOSED_LIMIT, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { manualCardKind } from '../../core/manual-card.ts';
import { OPERATOR_ACTOR } from '../../core/task-actor-policy.ts';
import { INBOX_LIMIT } from '../../core/uuid-from.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { openTestRunStore } from '../../runs/run-store-open.testkit.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import type { RunStore } from '../../runs/store.ts';
import { WorkspaceSemaphore } from '../../workspace/semaphore.ts';
import { createActiveRun, type ActiveRun } from '../active-run.ts';
import { CardController, retainCards, workerCardNoticeId } from './card-controller.ts';
import { RunMemory } from './run-memory.ts';
import { TrackedWork } from './tracked-work.ts';

function activeSession(generation: string): ActiveRun {
  const state = createActiveRun({ cwd: '/tmp', pendingHumanAsk: false, autonomous: false });
  state.liveSession.attachSession({ open: true } as never);
  state.liveSession.beginCiGeneration(generation);
  return state;
}

describe('CardController', () => {
  let dataDir: string;
  let store: RunStore;
  let active: Map<string, ActiveRun>;
  let deliverConversationInput: ReturnType<typeof vi.fn>;
  let continueRun: ReturnType<typeof vi.fn>;
  let memory: RunMemory;
  let controller: CardController;
  let unsubscribeLifecycle: (() => void) | undefined;

  function subscribeLifecycle() {
    unsubscribeLifecycle?.();
    unsubscribeLifecycle = store.lifecycle.subscribe({
      'run.updated': ({ run }) => {
        memory.releaseIfEnded(run.id, () => store.getRun(run.id), () => active.has(run.id));
        controller.onRunUpdated(run);
      },
    });
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-card-ctrl-'));
    store = openTestRunStore(dataDir, { keepLive: true });
    active = new Map();
    deliverConversationInput = vi.fn();
    continueRun = vi.fn(() => ({ ok: true }));
    memory = new RunMemory();
    controller = new CardController(
      {
        home: testHome(),
        createRunner: () => { throw new Error('unused'); },
        store,
        repoRoot: dataDir,
        dataDir,
        semaphore: new WorkspaceSemaphore({ home: testHome() }),
        disposed: () => false,
        work: new TrackedWork(),
      },
      {
        active,
        deliverConversationInput: deliverConversationInput as (runId: string) => void,
        continueRun: continueRun as (runId: string, opts: { text: string }, defer?: boolean) => { ok: boolean; error?: string },
      },
      memory,
    );
    subscribeLifecycle();
  });

  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function createRunningRun(delegation?: Parameters<typeof setRunStatus>[3]) {
    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 'work', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running, delegation);
    const generation = randomUUID();
    active.set(run.id, activeSession(generation));
    return { runId: run.id, generation };
  }

  it('creates/updates up to 5 open manual cards, rejects 6th with cards_full, rejects invalid policies, and clears open cards', () => {
    const { runId, generation } = createRunningRun();

    // Reject invalid (blocking, notify) policies with invalid_card_policy first without writing state.
    expect(controller.handleAction(runId, generation, {
      action: 'set', kind: 'manual', title: 'Bad never', blocking: true, notify: 'never',
    })).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(controller.handleAction(runId, generation, {
      action: 'set', kind: 'manual', title: 'Bad always', blocking: true, notify: 'always',
    })).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(controller.handleAction(runId, generation, {
      action: 'set', kind: 'manual', title: 'Blocking unsupported in S1a', blocking: true, notify: 'while-open',
    })).toMatchObject({ ok: false, code: 'blocking_cards_unsupported' });
    expect(store.getRun(runId)?.cards).toBeUndefined();

    // Open 5 cards; updating by key succeeds in place; 6th open card returns cards_full.
    const createdIds: string[] = [];
    for (let i = 1; i <= CARD_OPEN_LIMIT; i++) {
      const answer = controller.handleAction(runId, generation, {
        action: 'set', kind: 'manual', title: `Item ${i}`, key: `k-${i}`,
      });
      expect(answer.ok).toBe(true);
      if (answer.ok && answer.action === 'set') {
        expect(answer.updated).toBe(false);
        createdIds.push(answer.card.id);
      }
    }

    const updated = controller.handleAction(runId, generation, {
      action: 'set', kind: 'manual', title: 'Item 1 updated', key: 'k-1', context: 'New context',
    });
    expect(updated).toMatchObject({ ok: true, action: 'set', updated: true, card: { id: createdIds[0], title: 'Item 1 updated' } });

    const sixth = controller.handleAction(runId, generation, {
      action: 'set', kind: 'manual', title: 'Item 6',
    });
    expect(sixth).toMatchObject({ ok: false, code: 'cards_full' });

    // Clear by key frees a slot and records card.cleared transcript event.
    const cleared = controller.handleAction(runId, generation, { action: 'clear', key: 'k-1' });
    expect(cleared).toMatchObject({ ok: true, action: 'clear', card_id: createdIds[0] });
    expect(store.getRun(runId)?.cards?.find(c => c.id === createdIds[0])).toMatchObject({ phase: 'cleared', resolvedBy: 'agent' });

    const events = store.eventLog.readEvents(runId);
    expect(events.some(e => e.type === 'card.created')).toBe(true);
    expect(events.some(e => e.type === 'card.updated')).toBe(true);
    expect(events.some(e => e.type === 'card.cleared')).toBe(true);
  });

  it('retains up to 16 closed cards while exempting cards holding deliveryPending', () => {
    const now = '2026-12-06T00:00:00.000Z';
    const makeClosed = (index: number, deliveryPending?: 'notify' | 'continue'): SupervisorCard => ({
      id: randomUUID(),
      kind: 'manual',
      authority: 'supervisor',
      blocking: false,
      notify: 'always',
      phase: 'submitted',
      title: `Closed ${index}`,
      payload: {},
      createdAt: now,
      updatedAt: now,
      resolvedAt: now,
      resolvedBy: 'operator',
      createdByRunId: 'run-1',
      ...(deliveryPending ? { deliveryPending } : {}),
    });
    const pendingCard = makeClosed(0, 'continue');
    const regularClosed = Array.from({ length: CARD_RECENT_CLOSED_LIMIT + 4 }, (_, i) => makeClosed(i + 1));
    const retained = retainCards([pendingCard, ...regularClosed]);
    expect(retained).toHaveLength(CARD_RECENT_CLOSED_LIMIT + 1);
    expect(retained.some(c => c.id === pendingCard.id)).toBe(true);
    // Retains by resolution time, so an older-created card resolved last is kept over earlier-resolved cards.
    const oldestCreatedNewestResolved: SupervisorCard = {
      ...makeClosed(99),
      createdAt: '2026-12-05T00:00:00.000Z',
      resolvedAt: '2026-12-06T23:59:59.000Z',
    };
    const byResolution = retainCards([oldestCreatedNewestResolved, ...regularClosed]);
    expect(byResolution).toHaveLength(CARD_RECENT_CLOSED_LIMIT);
    expect(byResolution.some(c => c.id === oldestCreatedNewestResolved.id)).toBe(true);
  });

  it('delivers deterministic lifecycle notice to live direct parent when a worker creates a card, and skips settled/finishing parents', () => {
    const parent = store.createRun({ title: 'parent', workflow: 'quick-task', task: 'parent', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.running, {
      delegation: { role: 'root', permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'], receipts: [] },
    });
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'child', steps: [] });
    setRunStatus(store, worker.id, RUN_STATUS.running, {
      supervisorRunId: parent.id,
      delegation: {
        role: 'worker',
        parentRunId: parent.id,
        supervisorRunId: parent.id,
        workspace: {
          kind: 'shared',
          path: dataDir,
          ownerRunId: worker.id,
          resourceId: 'res-1',
          hostRunId: parent.id,
          baselineSha: 'a'.repeat(40),
        },
        permissions: ['inspect'],
      },
    });
    const workerGen = randomUUID();
    active.set(worker.id, activeSession(workerGen));

    const created = controller.handleAction(worker.id, workerGen, {
      action: 'set', kind: 'manual', title: 'Check migration',
    });
    expect(created.ok).toBe(true);
    if (!created.ok || created.action !== 'set') throw new Error('expected set');

    const parentInputs = store.getRun(parent.id)?.agentInputs ?? [];
    expect(parentInputs).toHaveLength(1);
    expect(parentInputs[0]).toMatchObject({
      id: workerCardNoticeId(worker.id, created.card.id),
      source: 'lifecycle',
    });
    expect(deliverConversationInput).toHaveBeenCalledWith(parent.id);

    // Settled parent gets no notice.
    setRunStatus(store, parent.id, RUN_STATUS.done);
    deliverConversationInput.mockClear();
    const second = controller.handleAction(worker.id, workerGen, {
      action: 'set', kind: 'manual', title: 'Another item',
    });
    expect(second.ok).toBe(true);
    expect(store.getRun(parent.id)?.agentInputs).toHaveLength(1);
    expect(deliverConversationInput).not.toHaveBeenCalled();
  });

  it('handles submit notify policies: never, while-open, always on settled/no_session/race/cancelled', async () => {
    const { runId, generation } = createRunningRun();

    const addCard = (notify: 'never' | 'while-open' | 'always', title: string) => {
      const res = controller.handleAction(runId, generation, { action: 'set', kind: 'manual', title, notify });
      if (!res.ok || res.action !== 'set') throw new Error('failed to create card');
      return res.card.id;
    };

    // notify: 'never' on running task -> silent.
    const neverId = addCard('never', 'Silent check');
    const neverRes = await controller.submitCard(runId, neverId, {}, OPERATOR_ACTOR);
    expect(neverRes).toMatchObject({ status: 200, body: { submitted: true } });
    expect(store.getRun(runId)?.agentInputs ?? []).toHaveLength(0);

    // notify: 'while-open' on running task -> delivers lifecycle notice.
    const whileOpenLiveId = addCard('while-open', 'Live notice');
    const liveRes = await controller.submitCard(runId, whileOpenLiveId, {}, OPERATOR_ACTOR);
    expect(liveRes).toMatchObject({ status: 200, body: { submitted: true } });
    expect(store.getRun(runId)?.agentInputs).toHaveLength(1);
    expect(deliverConversationInput).toHaveBeenCalledWith(runId);

    // Create 4 more cards before settling to test done, no_session, 409 race, and cancelled.
    const whileOpenDoneId = addCard('while-open', 'Done silent');
    const alwaysDoneId = addCard('always', 'Resume done');
    const alwaysNoSessionId = addCard('always', 'No session');
    const alwaysRaceId = addCard('always', 'Race active');
    const alwaysCancelledId = addCard('always', 'Cancelled no resume');

    setRunStatus(store, runId, RUN_STATUS.done);
    deliverConversationInput.mockClear();

    // while-open on done -> silent.
    const doneSilent = await controller.submitCard(runId, whileOpenDoneId, {}, OPERATOR_ACTOR);
    expect(doneSilent).toMatchObject({ status: 200, body: { submitted: true } });
    expect(continueRun).not.toHaveBeenCalled();

    // always on done -> triggers Continue and clears deliveryPending.
    const resumed = await controller.submitCard(runId, alwaysDoneId, {}, OPERATOR_ACTOR);
    expect(resumed).toMatchObject({ status: 200, body: { submitted: true, resumed: true } });
    expect(continueRun).toHaveBeenCalledWith(runId, { text: expect.stringContaining('Resume done') });
    expect(store.getRun(runId)?.cards?.find(c => c.id === alwaysDoneId)?.deliveryPending).toBeUndefined();

    // always with no_session refusal -> stays submitted, returns resumeRefusal: 'no_session'.
    continueRun.mockReturnValueOnce({ ok: false, error: 'no agent session to resume' });
    const noSession = await controller.submitCard(runId, alwaysNoSessionId, {}, OPERATOR_ACTOR);
    expect(noSession).toMatchObject({ status: 200, body: { submitted: true, resumed: false, resumeRefusal: 'no_session' } });
    expect(store.getRun(runId)?.cards?.find(c => c.id === alwaysNoSessionId)?.phase).toBe('submitted');

    // always with 409 active race -> falls back to lifecycle notice on the now-running task.
    const raceRes = await controller.submitCard(runId, alwaysRaceId, {}, OPERATOR_ACTOR, () => {
      setRunStatus(store, runId, RUN_STATUS.running);
      return { ok: false, error: 'run is still active' };
    });
    expect(raceRes).toMatchObject({ status: 200, body: { submitted: true, resumed: false } });
    expect(store.getRun(runId)?.agentInputs?.length).toBeGreaterThanOrEqual(2);
    expect(deliverConversationInput).toHaveBeenCalledWith(runId);

    // always on cancelled -> stays submitted, NEVER invokes Continue, returns resumeRefusal: 'cancelled'.
    setRunStatus(store, runId, RUN_STATUS.cancelled);
    continueRun.mockClear();
    const cancelledRes = await controller.submitCard(runId, alwaysCancelledId, {}, OPERATOR_ACTOR);
    expect(cancelledRes).toMatchObject({ status: 200, body: { submitted: true, resumed: false, resumeRefusal: 'cancelled' } });
    expect(continueRun).not.toHaveBeenCalled();
  });

  it('rejects concurrent double-submit while handler is pending and re-submission after completion', async () => {
    const { runId, generation } = createRunningRun();
    const created = controller.handleAction(runId, generation, { action: 'set', kind: 'manual', title: 'Once only', notify: 'never' });
    if (!created.ok || created.action !== 'set') throw new Error('failed');
    const cardId = created.card.id;

    let release!: (value: { outcomeSummary: string }) => void;
    let started!: () => void;
    const executeStarted = new Promise<void>((resolve) => { started = resolve; });
    const spy = vi.spyOn(manualCardKind, 'execute').mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => { release = resolve; });
    });
    try {
      const firstPromise = controller.submitCard(runId, cardId, {}, OPERATOR_ACTOR);
      await executeStarted;
      expect(store.getRun(runId)?.cards?.find(c => c.id === cardId)?.phase).toBe('submitting');
      expect(await controller.submitCard(runId, cardId, {}, OPERATOR_ACTOR)).toMatchObject({ status: 409, body: { code: 'card_already_submitting' } });
      expect(spy).toHaveBeenCalledTimes(1);
      release({ outcomeSummary: 'Done once' });
      expect(await firstPromise).toMatchObject({ status: 200, body: { submitted: true } });
      expect(await controller.submitCard(runId, cardId, {}, OPERATOR_ACTOR)).toMatchObject({ status: 409, body: { code: 'card_already_submitted' } });
    } finally {
      spy.mockRestore();
    }

    // Submit on a settled (done) run keeps the in-process guard even when `run.updated` runs `memory.releaseIfEnded`.
    const doneRun = store.createRun({ title: 'settled concurrent', workflow: 'quick-task', task: 'work', steps: [] });
    const doneCardId = randomUUID();
    setRunStatus(store, doneRun.id, RUN_STATUS.done, {
      cards: [{
        id: doneCardId,
        kind: 'manual',
        authority: 'supervisor',
        blocking: false,
        notify: 'never',
        phase: CARD_PHASES[0],
        title: 'Settled once only',
        payload: {},
        createdAt: '2026-12-06T22:00:00.000Z',
        updatedAt: '2026-12-06T22:00:00.000Z',
        createdByRunId: doneRun.id,
      }],
    });
    let releaseDone!: (value: { outcomeSummary: string }) => void;
    let startedDone!: () => void;
    const doneExecuteStarted = new Promise<void>((resolve) => { startedDone = resolve; });
    const spyDone = vi.spyOn(manualCardKind, 'execute').mockImplementationOnce(() => {
      startedDone();
      return new Promise((resolve) => { releaseDone = resolve; });
    });
    try {
      const firstDone = controller.submitCard(doneRun.id, doneCardId, {}, OPERATOR_ACTOR);
      await doneExecuteStarted;
      expect(await controller.submitCard(doneRun.id, doneCardId, {}, OPERATOR_ACTOR)).toMatchObject({ status: 409, body: { code: 'card_already_submitting' } });
      expect(spyDone).toHaveBeenCalledTimes(1);
      releaseDone({ outcomeSummary: 'Settled ok' });
      expect(await firstDone).toMatchObject({ status: 200, body: { submitted: true } });
      expect(memory.holds(doneRun.id)).toBe(false);
    } finally {
      spyDone.mockRestore();
    }

    // Operator submit/dismiss is refused on stopping or history-deleting tasks.
    const stoppingRun = store.createRun({ title: 'stopping', workflow: 'quick-task', task: 'work', steps: [] });
    const stoppingCardId = randomUUID();
    setRunStatus(store, stoppingRun.id, RUN_STATUS.running, {
      stopping: true,
      cards: [{
        id: stoppingCardId,
        kind: 'manual',
        authority: 'supervisor',
        blocking: false,
        notify: 'while-open',
        phase: CARD_PHASES[0],
        title: 'Do not run while stopping',
        payload: {},
        createdAt: '2026-12-06T22:00:00.000Z',
        updatedAt: '2026-12-06T22:00:00.000Z',
        createdByRunId: stoppingRun.id,
      }],
    });
    expect(await controller.submitCard(stoppingRun.id, stoppingCardId, {}, OPERATOR_ACTOR)).toMatchObject({ status: 409, body: { code: 'incompatible_state' } });
    expect(controller.dismissCard(stoppingRun.id, stoppingCardId, OPERATOR_ACTOR)).toMatchObject({ status: 409, body: { code: 'incompatible_state' } });

    // Two distinct cards submitting concurrently keep the maintenance pin held until both finish.
    const dualA = controller.handleAction(runId, generation, { action: 'set', kind: 'manual', title: 'Dual A', notify: 'never' });
    const dualB = controller.handleAction(runId, generation, { action: 'set', kind: 'manual', title: 'Dual B', notify: 'never' });
    if (!dualA.ok || dualA.action !== 'set' || !dualB.ok || dualB.action !== 'set') throw new Error('failed');
    let releaseA!: (v: { outcomeSummary: string }) => void;
    let releaseB!: (v: { outcomeSummary: string }) => void;
    let startedA!: () => void;
    let startedB!: () => void;
    const pStartA = new Promise<void>((r) => { startedA = r; });
    const pStartB = new Promise<void>((r) => { startedB = r; });
    const unpinSpy = vi.spyOn(store.runPins, 'unpin');
    const dualSpy = vi.spyOn(manualCardKind, 'execute')
      .mockImplementationOnce(() => { startedA(); return new Promise((r) => { releaseA = r; }); })
      .mockImplementationOnce(() => { startedB(); return new Promise((r) => { releaseB = r; }); });
    try {
      const subA = controller.submitCard(runId, dualA.card.id, {}, OPERATOR_ACTOR);
      await pStartA;
      const subB = controller.submitCard(runId, dualB.card.id, {}, OPERATOR_ACTOR);
      await pStartB;
      unpinSpy.mockClear();
      releaseA({ outcomeSummary: 'A' });
      await subA;
      expect(unpinSpy).not.toHaveBeenCalledWith(runId, 'maintenance');
      releaseB({ outcomeSummary: 'B' });
      await subB;
      expect(unpinSpy).toHaveBeenCalledWith(runId, 'maintenance');
    } finally {
      dualSpy.mockRestore();
      unpinSpy.mockRestore();
    }
  });

  it('redacts secrets in card fields and preserves full card history in transcript events', async () => {
    const secret = 'ghp_SecretTokenValue1234567890abcd';
    store.redaction.registerSessionSecret(secret);
    const { runId, generation } = createRunningRun();

    const setRes = controller.handleAction(runId, generation, {
      action: 'set',
      kind: 'manual',
      key: 'secret-check',
      title: `Verify ${secret}`,
      context: `Context with ${secret}`,
      payload: { description: `Payload ${secret}` },
      notify: 'never',
    });
    expect(setRes.ok).toBe(true);
    if (!setRes.ok || setRes.action !== 'set') throw new Error('failed');
    const cardId = setRes.card.id;

    const stored = store.getRun(runId)?.cards?.find(c => c.id === cardId);
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(stored?.context).toContain('[REDACTED]');

    const eventsAfterCreate = store.eventLog.readEvents(runId);
    const createdEvent = eventsAfterCreate.find(e => e.type === 'card.created');
    expect(createdEvent?.card).toMatchObject({ id: cardId, context: expect.stringContaining('[REDACTED]'), payload: { description: expect.stringContaining('[REDACTED]') } });
    expect(JSON.stringify(eventsAfterCreate)).not.toContain(secret);

    const submitRes = await controller.submitCard(runId, cardId, { note: `Submit ${secret}` }, OPERATOR_ACTOR);
    expect(submitRes.status).toBe(200);
    expect(JSON.stringify(submitRes)).not.toContain(secret);
    expect(JSON.stringify(store.getRun(runId)?.cards)).not.toContain(secret);
    expect(JSON.stringify(store.eventLog.readEvents(runId))).not.toContain(secret);
  });

  it('keeps deliveryPending when inbox is full and reconciles stale submitting + pending deliveries after restart', async () => {
    const { runId, generation } = createRunningRun();
    const created = controller.handleAction(runId, generation, { action: 'set', kind: 'manual', title: 'Full inbox card', notify: 'while-open' });
    if (!created.ok || created.action !== 'set') throw new Error('failed');
    const cardId = created.card.id;

    // Fill the worker/run inbox to INBOX_LIMIT so outcome notice cannot be durably enqueued yet.
    const fullInputs = Array.from({ length: INBOX_LIMIT }, (_, i) => ({
      id: randomUUID(),
      source: 'lifecycle' as const,
      parentRunId: runId,
      text: `pending ${i}`,
      createdAt: '2026-12-06T22:00:00.000Z',
    }));
    store.commitAgentInputs(runId, fullInputs);

    const fullRes = await controller.submitCard(runId, cardId, {}, OPERATOR_ACTOR);
    expect(fullRes).toMatchObject({ status: 200, body: { submitted: true } });
    expect(store.getRun(runId)?.cards?.find(c => c.id === cardId)?.deliveryPending).toBe('notify');

    // Free inbox space -> run.updated subscriber delivers automatically without requiring restart.
    store.commitAgentInputs(runId, []);
    await new Promise((resolve) => setTimeout(resolve, 0)); // bound: allow queueMicrotask delivery drain to settle
    expect(store.getRun(runId)?.cards?.find(c => c.id === cardId)?.deliveryPending).toBeUndefined();
    expect(store.getRun(runId)?.agentInputs?.some(i => i.text.includes('Full inbox card'))).toBe(true);

    // Worker card whose creation notice was lost before crash is replayed once on recovery.
    const parent = store.createRun({ title: 'live parent', workflow: 'quick-task', task: 'p', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.running, {
      delegation: { role: 'root', permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'], receipts: [] },
    });
    const worker = store.createRun({ title: 'crashed worker', workflow: 'quick-task', task: 'w', steps: [] });
    const workerCardId = randomUUID();
    setRunStatus(store, worker.id, RUN_STATUS.running, {
      delegation: {
        role: 'worker',
        parentRunId: parent.id,
        workspace: { kind: 'shared', path: dataDir, ownerRunId: worker.id, resourceId: randomUUID(), hostRunId: parent.id, baselineSha: 'a'.repeat(40) },
        permissions: ['inspect'],
      },
      cards: [{
        id: workerCardId,
        kind: 'manual',
        authority: 'supervisor',
        blocking: false,
        notify: 'while-open',
        phase: CARD_PHASES[0],
        title: 'Missed parent notice',
        payload: {},
        createdAt: '2026-12-06T22:00:00.000Z',
        updatedAt: '2026-12-06T22:00:00.000Z',
        createdByRunId: worker.id,
      }],
    });
    await controller.reconcilePendingCards();
    await controller.reconcilePendingCards();
    const expectedNoticeId = workerCardNoticeId(worker.id, workerCardId);
    expect((store.getRun(parent.id)?.agentInputs ?? []).filter(i => i.id === expectedNoticeId)).toHaveLength(1);
  });

  it('reconciles stale submitting cards and pending Continue intents after restart without duplicate notices', async () => {
    // Simulate crash on a done run: seed persisted crashed state offline, then re-attach lifecycle before boot recovery.
    unsubscribeLifecycle?.();
    const doneRun = store.createRun({ title: 'crashed done', workflow: 'quick-task', task: 'work', steps: [] });
    setRunStatus(store, doneRun.id, RUN_STATUS.done);
    const stuckId = randomUUID();
    const pendingContinueId = randomUUID();
    store.updateRun(doneRun.id, {
      cards: [
        {
          id: stuckId,
          kind: 'manual',
          authority: 'supervisor',
          blocking: false,
          notify: 'never',
          phase: 'submitting',
          title: 'Crashed mid-submit',
          payload: {},
          createdAt: '2026-12-06T22:00:00.000Z',
          updatedAt: '2026-12-06T22:00:00.000Z',
          createdByRunId: doneRun.id,
          submitToken: randomUUID(),
          submitStartedAt: '2026-12-06T22:00:00.000Z',
        },
        {
          id: pendingContinueId,
          kind: 'manual',
          authority: 'supervisor',
          blocking: false,
          notify: 'always',
          phase: 'submitted',
          title: 'Crashed before continue',
          payload: {},
          createdAt: '2026-12-06T22:00:00.000Z',
          updatedAt: '2026-12-06T22:00:00.000Z',
          createdByRunId: doneRun.id,
          resolvedAt: '2026-12-06T22:00:01.000Z',
          resolvedBy: 'operator',
          submitToken: randomUUID(),
          deliveryPending: 'continue',
        },
      ],
    });
    store.persistence.flush();
    subscribeLifecycle();

    continueRun.mockReset();
    continueRun.mockImplementationOnce((id: string) => {
      setRunStatus(store, id, RUN_STATUS.running);
      return { ok: true };
    });
    await controller.reconcilePendingCards();
    await new Promise((resolve) => setTimeout(resolve, 0)); // bound: allow microtasks to flush and prove no duplicate notice
    const recoveredCards = store.getRun(doneRun.id)?.cards ?? [];
    expect(recoveredCards.find(c => c.id === stuckId)?.phase).toBe('open');
    expect(recoveredCards.find(c => c.id === stuckId)?.submitToken).toBeUndefined();
    expect(recoveredCards.find(c => c.id === pendingContinueId)?.deliveryPending).toBeUndefined();
    expect(continueRun).toHaveBeenCalledWith(doneRun.id, { text: expect.stringContaining('Crashed before continue') }, true);
    expect(store.getRun(doneRun.id)?.agentInputs ?? []).toHaveLength(0);
  });
});

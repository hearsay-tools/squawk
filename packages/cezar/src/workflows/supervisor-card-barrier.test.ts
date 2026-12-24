import '../server/start-task-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveAttention, deriveTaskState } from '@open-mercato/cezar-contract/attention';
import { computeWaitingOn } from '@open-mercato/cezar-contract/waiting-on';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import type { AgentRunSpec, SessionOptions } from '../core/agent-runner.ts';
import * as runners from '../core/runner-registry.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { withUsage } from '../server/task-projections.ts';
import { IDLE_TIMEOUT_MS } from './run.ts';
import { stateOf } from './run-states.ts';
import { matchTaskWait } from './run/task-wait-match.ts';
import { observationClock } from '../core/observation-clock.testkit.ts';
import {
  controlledWire,
  manager,
  parent,
  restart,
  root,
  store,
  toolGenerationOf,
  until,
  useWorkerWaitFixture,
} from './worker-wait-core.testkit.ts';
import { fireCapturedTimer } from './waits.testkit.ts';
import { submitAsShown } from './run/submit-card.testkit.ts';

sealTestRunners(claudeRunner);

/**
 * End-to-end RunManager integration tests for Supervisor Cards Slice S2:
 * `waiting:card` barrier lifecycle, gates (`squawk_done`, Finish, Continue, Stop), ask precedence,
 * `squawk_ask` coexistence, idle-close continuation, restart recovery, and `start_task` launch.
 */

let idleClock: ReturnType<typeof observationClock>;
const callbacks = new Map<string, SessionOptions>();
const specs = new Map<string, AgentRunSpec>();
const CARD_OPEN = 'open' as const;

function useBarrierFixture() {
  useWorkerWaitFixture({});
  beforeEach(() => {
    callbacks.clear();
    specs.clear();
    idleClock = observationClock((delay) => delay === IDLE_TIMEOUT_MS && /armIdleTimer/.test(new Error().stack ?? ''));
    const create = runners.createRunner;
    vi.spyOn(runners, 'createRunner').mockImplementation(async (...args) => {
      const runner = await create(...args);
      const start = runner.startSession.bind(runner);
      vi.spyOn(runner, 'startSession').mockImplementation((spec, event, options) => {
        if (spec.env?.HSQ_TASK_ID) {
          callbacks.set(spec.env.HSQ_TASK_ID, options ?? {});
          specs.set(spec.env.HSQ_TASK_ID, spec);
        }
        return start(spec, event, options);
      });
      return runner;
    });
  });
  afterEach(() => {
    idleClock.restore();
    vi.restoreAllMocks();
  });
}

async function heldParent() {
  const gate = join(root, `release-${randomUUID()}`);
  const wire = controlledWire({ firstResultGate: gate, replay: true });
  const run = await parent();
  await until(wire.initialReceived);
  return { run, release: () => writeFileSync(gate, 'release') };
}

const delivered = (runId: string, inputId: string) => store.getRun(runId)?.agentInputs?.find((input) => input.id === inputId)?.deliveredAt;

async function setBlockingCard(runId: string, title: string, key?: string) {
  const res = await manager.handleCardAction(
    runId,
    { action: 'set', kind: 'manual', title, ...(key ? { key } : {}), blocking: true, notify: 'while-open' },
    toolGenerationOf(runId),
  );
  if (!res.ok) throw new Error(res.message);
  return res.card;
}

describe('Supervisor Cards S2 barrier & start_task lifecycle', () => {
  useBarrierFixture();

  it('parks in waiting:card, enforces done/Finish/Continue gates, delivers worker input and human messages beside the cards, and wakes once on final submit', async () => {
    const { run, release } = await heldParent();
    const c1 = await setBlockingCard(run.id, 'Approve schema');
    const c2 = await setBlockingCard(run.id, 'Confirm window');

    // Gates refuse while blocking cards are open
    expect(manager.acceptDone(run.id, toolGenerationOf(run.id), {})).toMatchObject({ ok: false, code: 'blocking_card_pending' });
    expect(manager.finish(run.id)).toBe(false);
    expect(manager.continueRun(run.id, { text: 'go' }, false)).toMatchObject({ ok: false, error: 'run is still active' });

    // Turn ends -> parks in waiting:card with parkReason: 'turn', Needs you attention + task state + task wait match
    const barrierWaitId = store.getRun(run.id)?.waits?.find((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open)?.id;
    expect(barrierWaitId).toBeTruthy();
    const cancelCardWait = await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).cancelWait({ wait_id: barrierWaitId! }, new AbortController().signal);
    expect(cancelCardWait).toMatchObject({ cancelled: false, code: 'blocking_card' });
    // Worker/lifecycle input queued beside open blocking cards is delivered; the run then parks again.
    const queuedId = randomUUID();
    store.commitAgentInputs(run.id, [{ id: queuedId, source: 'lifecycle', parentRunId: run.id, text: 'Beside the barrier', createdAt: new Date().toISOString() }]);
    release();
    await until(() => !!delivered(run.id, queuedId) && store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const parked = store.getRun(run.id)!;
    expect(stateOf(parked)).toBe('waiting:card');
    expect(parked.parkReason).toBe('turn');
    expect(computeWaitingOn(parked)).toEqual({ kind: WAIT_KIND.card, count: 2 });
    expect(deriveAttention(parked).rung).toBe('needs-you');
    expect(deriveTaskState(parked)).toBe('needs-you');
    expect(matchTaskWait({ run: parked, unreadable: false, executionEnded: false }, ['attention'])).toMatchObject({ state: 'matched', reason: 'attention' });

    // Open blocking cards hold no delivery (hearsay-tools/squawk#5226): a worker message is delivered
    // beside them, the cards stay open, and the run parks again on the barrier.
    const workerInputId = randomUUID();
    store.commitAgentInputs(run.id, [...(store.getRun(run.id)?.agentInputs ?? []), { id: workerInputId, source: 'lifecycle', parentRunId: run.id, text: 'worker ping', createdAt: new Date().toISOString() }]);
    manager.deliverConversationInput(run.id);
    await until(() => !!delivered(run.id, workerInputId) && stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(computeWaitingOn(store.getRun(run.id)!)).toEqual({ kind: WAIT_KIND.card, count: 2 });

    expect(manager.sendMessage(run.id, [{ type: 'text', text: 'checking in' }])).toBe(true);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');

    // Partial submit stays parked; final submit wakes live session once with bundled outcomes in submission order
    const firstSubmit = await submitAsShown(manager, store, run.id, c2.id, { note: 'Window OK' }, OPERATOR_ACTOR);
    expect(firstSubmit).toMatchObject({ submitted: true, resumed: false });
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');

    const finalSubmit = await submitAsShown(manager, store, run.id, c1.id, { note: 'Schema OK' }, OPERATOR_ACTOR);
    expect(finalSubmit).toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.delivered)));
    const deliveredInput = store.getRun(run.id)?.agentInputs?.find((i) => i.text.includes('Confirm window') && i.text.includes('Approve schema'));
    expect(deliveredInput).toBeDefined();
    expect(deliveredInput!.text.indexOf('Confirm window')).toBeLessThan(deliveredInput!.text.indexOf('Approve schema'));
  });

  // hearsay-tools/squawk#5226, owner decision 2026-12-10: no blocking card holds deliveries. A worker
  // message and a resolved timer reach the agent beside an open manual card and an open question
  // card; both cards stay open and the run parks again on the barrier.
  it('delivers a worker message and a resolved timer beside an open blocking card and an open question card, which stay open', async () => {
    const { run, release } = await heldParent();
    const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
    const manual = await setBlockingCard(run.id, 'Approve schema');
    const asked = await tools.ask({ context: 'About the env.', questions: [{ header: 'Env', question: 'Ship to staging?', options: [{ label: 'Yes' }, { label: 'No' }] }] }, new AbortController().signal);
    if (!asked.ok) throw new Error(`squawk_ask refused: ${asked.code}`);
    const registered = await tools.registerWait({ kind: WAIT_KIND.timer, seconds: 60, note: 'beside the cards' }, 'squawk_wait', new AbortController().signal);
    if (!('wait' in registered)) throw new Error('timer registration refused');
    const timerId = registered.wait.id;
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    const openCards = () => (store.getRun(run.id)?.cards ?? []).filter((card) => card.phase === CARD_OPEN).map((card) => card.id).sort();
    const expectedCards = [manual.id, asked.card_id].sort();
    expect(openCards()).toEqual(expectedCards);

    const workerInputId = randomUUID();
    store.commitAgentInputs(run.id, [...(store.getRun(run.id)?.agentInputs ?? []), { id: workerInputId, source: 'lifecycle', parentRunId: run.id, text: 'worker ping beside the cards', createdAt: new Date().toISOString() }]);
    manager.deliverConversationInput(run.id);
    await until(() => !!delivered(run.id, workerInputId) && stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(openCards()).toEqual(expectedCards);

    fireCapturedTimer(timerId);
    await until(() => store.getRun(run.id)?.lastWaits?.some((wait) => wait.id === timerId && wait.phase === WAIT_PHASE.delivered) === true &&
      stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(openCards()).toEqual(expectedCards);
    expect(store.getRun(run.id)?.waits?.find((wait) => wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.open)).toMatchObject({ cardIds: expect.arrayContaining(expectedCards) });
  });

  it('reopens after 15m idle close on final blocking submit, refuses a bare Continue, delivers a routed answer beside the cards, survives restart, and respects squawk_ask & Stop', async () => {
    const { run, release } = await heldParent();
    const c1 = await setBlockingCard(run.id, 'Gate 1');
    const c2 = await setBlockingCard(run.id, 'Gate 2');
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);

    // 15m idle closes session while keeping waiting:card; a bare Operator Continue, which carries nothing, refuses
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run.id));
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');
    expect(manager.continueRun(run.id, {}, false)).toMatchObject({ ok: false, error: 'pending blocking card' });
    expect(manager.finish(run.id)).toBe(false);

    // A routed parent answer is delivered beside the cards: it reopens the closed session and the barrier stays open.
    // As in production, the answer is a stored agent input; the opening turn's checkpoint marks it handled.
    const replyId = randomUUID();
    store.commitAgentInputs(run.id, [...(store.getRun(run.id)?.agentInputs ?? []), { id: replyId, source: WAIT_SOURCE.agent, parentRunId: run.id, text: 'Routed parent reply', createdAt: new Date().toISOString() }]);
    expect(manager.continueRun(run.id, { text: 'Routed parent reply', answerInputId: replyId }, true)).toMatchObject({ ok: true });
    await until(() => !!store.getRun(run.id)?.agentInputs?.find((input) => input.id === replyId)?.consumedAt &&
      stateOf(store.getRun(run.id)!) === 'waiting:card' && manager.isActive(run.id));
    expect(store.getRun(run.id)?.error).toBeUndefined();
    expect(store.getRun(run.id)?.waits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open)).toBe(true);
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run.id));

    // Explicit human message after idle close reopens the closed session while keeping the card barrier open
    expect(manager.continueRun(run.id, { text: 'Use staging cluster while reviewing gates' }, false)).toMatchObject({ ok: true });
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card' && manager.isActive(run.id));
    expect(store.getRun(run.id)?.waits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open)).toBe(true);
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run.id));

    // Restart between accepting a human correction and opening-input delivery replays it while keeping the card barrier open
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.updateRun(run.id, {
      continuationMessage: { id: 'continue-human-crash', text: 'Replay after restart', createdAt: new Date().toISOString(), origin: 'human' },
    });
    await restart();
    await until(() => store.getRun(run.id)?.continuationMessage === undefined && stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(store.getRun(run.id)?.waits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open)).toBe(true);
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run.id));

    // Restart keeps waiting:card parked with open barrier wait
    await restart();
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');

    // Partial submit stays parked; final submit reopens via continuation and delivers bundled outcomes
    await submitAsShown(manager, store, run.id, c1.id, { note: 'First done' }, OPERATOR_ACTOR);
    expect(manager.isActive(run.id)).toBe(false);
    await submitAsShown(manager, store, run.id, c2.id, { note: 'Second done' }, OPERATOR_ACTOR);
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.delivered)));

    // Spontaneous runner activity while parked in waiting:card resumes to running, cancels timers, and preserves the card barrier
    const third = await heldParent();
    const run3 = third.run;
    await setBlockingCard(run3.id, 'Async work gate');
    const timer = await manager.squawkToolHandlers(run3.id, toolGenerationOf(run3.id)).registerWait(
      { kind: WAIT_KIND.timer, seconds: 120, note: 'poll' },
      WAIT_VIA.squawk_wait,
      new AbortController().signal,
    );
    if (!timer.answer.ok) throw new Error(timer.answer.message);
    const timerWaitId = timer.answer.wait_id;
    third.release();
    await until(() => stateOf(store.getRun(run3.id)!) === 'waiting:card');
    callbacks.get(run3.id)?.onUiEvent?.({ type: 'turn.started', turnId: 'runner-async-turn' });
    expect(store.getRun(run3.id)?.status).toBe(RUN_STATUS.running);
    expect(store.getRun(run3.id)?.waits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open)).toBe(true);
    expect(store.getRun(run3.id)?.waits?.some((w) => w.id === timerWaitId)).toBe(false);
    await idleClock.advance(IDLE_TIMEOUT_MS);
    expect(manager.isActive(run3.id)).toBe(true);
    manager.cancel(run3.id);
    await until(() => store.getRun(run3.id)?.status === RUN_STATUS.cancelled);
  });

  it('holds a squawk_ask question on the card barrier beside another blocking card and keeps Stop cancellation reachable when card cleanup throws', async () => {
    const second = await heldParent();
    const run2 = second.run;
    const blk = await setBlockingCard(run2.id, 'Final signoff');
    const nb = await manager.handleCardAction(run2.id, { action: 'set', kind: 'manual', title: 'Optional note', blocking: false, notify: 'never' }, toolGenerationOf(run2.id));
    if (!nb.ok) throw new Error(nb.message);
    await manager.squawkToolHandlers(run2.id, toolGenerationOf(run2.id)).ask({
      context: 'Need choice',
      questions: [{ header: 'Choice', question: 'Pick one?', options: [{ label: 'A' }, { label: 'B' }] }],
    }, new AbortController().signal);
    const timer = await manager.squawkToolHandlers(run2.id, toolGenerationOf(run2.id)).registerWait(
      { kind: WAIT_KIND.timer, seconds: 1800, note: 'ci check' },
      WAIT_VIA.squawk_wait,
      new AbortController().signal,
    );
    if (!timer.answer.ok) throw new Error(timer.answer.message);
    const timerId = timer.answer.wait_id;
    second.release();
    await until(() => store.getRun(run2.id)?.status === RUN_STATUS.waiting);
    // hearsay-tools/squawk#5226: a squawk_ask question is a blocking card, not a human wait, so the
    // run waits on the card barrier, before and after the other blocking card is submitted.
    expect(stateOf(store.getRun(run2.id)!)).toBe('waiting:card');
    expect(await submitAsShown(manager, store, run2.id, blk.id, {}, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: false });
    expect(stateOf(store.getRun(run2.id)!)).toBe('waiting:card');

    // Slice 4: squawk_ask joins the shared card barrier, so submitting `blk` keeps the barrier open
    // on the question card and holds the background timer across idle close until the question closes.
    const qCard = store.getRun(run2.id)?.cards?.find((c) => c.kind === 'question' && c.phase === CARD_OPEN);
    expect(qCard).toBeDefined();
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run2.id));
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => Boolean(store.getRun(run2.id)?.waits?.some((w) => w.id === timerId && w.phase === WAIT_PHASE.resolved)));
    expect(store.getRun(run2.id)?.waits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open)).toBe(true);
    expect(await submitAsShown(manager, store, run2.id, qCard!.id, { q_0: 'A' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(store.getRun(run2.id)?.lastWaits?.some((w) => w.id === timerId && w.phase === WAIT_PHASE.delivered)));
    await until(() => manager.isActive(run2.id));

    const blkStop = await setBlockingCard(run2.id, 'Stop me');
    // A DB error during card cleanup must not skip Stop cancellation of waits and the session
    const failClear = vi.spyOn(store, 'updateRun').mockImplementationOnce(() => { throw new Error('transient card clear error'); });
    expect(manager.cancel(run2.id)).toBe(true);
    failClear.mockRestore();
    await until(() => store.getRun(run2.id)?.status === RUN_STATUS.cancelled);
    expect(store.getRun(run2.id)?.waits ?? []).toHaveLength(0);
    expect(store.getRun(run2.id)?.cards?.find((c) => c.id === nb.card.id)).toMatchObject({ phase: CARD_OPEN });
    expect(store.getRun(run2.id)?.cards?.find((c) => c.id === blkStop.id)?.phase).toBe(CARD_OPEN);
  });

  it('launches a top-level task with proposedByRunId via start_task card and projects cardUis', async () => {
    const { run, release } = await heldParent();
    const created = await manager.handleCardAction(
      run.id,
      {
        action: 'set',
        kind: 'start_task',
        title: 'Start release check',
        payload: { task: 'Run smoke tests', title: 'Smoke tests', workflow: 'quick-task', effort: 'high', worktree: false },
      },
      toolGenerationOf(run.id),
    );
    if (!created.ok) throw new Error(created.message);
    const projected = withUsage(store.getRun(run.id)!);
    expect(projected.cardUis?.[created.card.id]?.submitLabel).toBe('Start task');
    expect(projected.cardUis?.[created.card.id]?.fields.map((f) => f.id)).toContain('task');

    // D3: operator provider gate refuses disabled runner and reopens the card without creating a run
    await expect(
      submitAsShown(manager, store, run.id, created.card.id, { task: 'Run full smoke suite' }, OPERATOR_ACTOR, {
        checkProviders: async (required) => (required.length > 0 ? `${required[0]} is disabled.` : null),
      }),
    ).rejects.toThrow(/is disabled/);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === created.card.id)?.phase).toBe(CARD_OPEN);

    const submitted = await submitAsShown(manager, store, 
      run.id,
      created.card.id,
      { task: 'Run full smoke suite', title: 'Operator smoke suite', engine: { effort: 'auto' }, worktree: false },
      OPERATOR_ACTOR,
    );
    const taskId = String(submitted.card.outcomeData?.taskId);
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.getRun(taskId)).toMatchObject({
      title: 'Operator smoke suite',
      task: 'Run full smoke suite',
      proposedByRunId: run.id,
      worktree: false,
    });

    // D2: startRun creates/enqueues a run and throws on a later write -> submitCard reconciles submitToken without duplicating
    const partial = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'start_task', title: 'Partial launch', payload: { task: 'Partial work', worktree: false } },
      toolGenerationOf(run.id),
    );
    if (!partial.ok) throw new Error(partial.message);
    const realUpdate = store.updateRun.bind(store);
    let threwOnce = false;
    const updateSpy = vi.spyOn(store, 'updateRun').mockImplementation((id, patch) => {
      if (!threwOnce && id !== run.id) {
        threwOnce = true;
        throw new Error('post-create write failed');
      }
      return realUpdate(id, patch);
    });
    const recovered = await submitAsShown(manager, store, run.id, partial.card.id, { task: 'Partial work', worktree: false }, OPERATOR_ACTOR);
    updateSpy.mockRestore();
    expect(recovered.card.phase).toBe('submitted');
    expect(store.getRun(String(recovered.card.outcomeData?.taskId))?.proposedByRunId).toBe(run.id);
    release();
  });

  it('gives a task launched from a start_task card the execution policy of the task that proposed it', async () => {
    const { run, release } = await heldParent();
    const executionPolicy = { provider: 'box', config: { network: 'off' } };
    const created = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'start_task', title: 'Boxed work', payload: { task: 'Boxed work', worktree: false } },
      toolGenerationOf(run.id),
    );
    if (!created.ok) throw new Error(created.message);
    const read = store.getRun.bind(store);
    const getRun = vi.spyOn(store, 'getRun').mockImplementation((id) => {
      const record = read(id);
      return record && id === run.id ? { ...record, executionPolicy } : record;
    });
    const submitted = await submitAsShown(manager, store, run.id, created.card.id, { task: 'Boxed work', worktree: false }, OPERATOR_ACTOR);
    getRun.mockRestore();
    expect(store.getRun(String(submitted.card.outcomeData?.taskId))?.executionPolicy).toEqual(executionPolicy);
    release();
  });

  it('retains submitToken on failed start_task reconciliation and aborts blocking launch raced with Stop', async () => {
    const { run } = await heldParent();
    const lookupFail = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'start_task', title: 'Lookup fail', payload: { task: 'Keep token', worktree: false } },
      toolGenerationOf(run.id),
    );
    if (!lookupFail.ok) throw new Error(lookupFail.message);
    const failLookupSpy = vi.spyOn(store.queries, 'findRunByClientRequestId').mockImplementationOnce(() => { throw new Error('db busy'); });
    await expect(
      submitAsShown(manager, store, run.id, lookupFail.card.id, {}, OPERATOR_ACTOR, { checkProviders: async () => 'runner down' }),
    ).rejects.toThrow(/runner down/);
    failLookupSpy.mockRestore();
    const kept = store.getRun(run.id)?.cards?.find((c) => c.id === lookupFail.card.id);
    expect(kept?.phase).toBe('submitting');
    expect(kept?.submitToken).toBeTruthy();

    // Blocking start_task cancelled by Stop while awaiting checkProviders creates no orphan task
    const blkStart = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'start_task', title: 'Race stop', blocking: true, notify: 'while-open', payload: { task: 'No orphan' } },
      toolGenerationOf(run.id),
    );
    if (!blkStart.ok) throw new Error(blkStart.message);
    let releaseGate!: () => void;
    const gate = new Promise<null>((resolve) => { releaseGate = () => resolve(null); });
    const raceSubmit = submitAsShown(manager, store, run.id, blkStart.card.id, {}, OPERATOR_ACTOR, { checkProviders: () => gate });
    await until(() => store.getRun(run.id)?.cards?.find((c) => c.id === blkStart.card.id)?.phase === 'submitting');
    const runsBeforeRace = store.queries.listRuns().length;
    manager.cancel(run.id);
    releaseGate();
    await expect(raceSubmit).rejects.toThrow();
    expect(store.queries.listRuns().length).toBe(runsBeforeRace);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === blkStart.card.id)).toMatchObject({ phase: 'cleared', resolvedBy: 'stop' });
  });

  it('launches a top-level skill task via start_task card and refuses workflow+skill together', async () => {
    const { run, release } = await heldParent();
    const conflict = await manager.handleCardAction(
      run.id,
      {
        action: 'set',
        kind: 'start_task',
        title: 'Invalid combo',
        payload: { task: 'Run both', workflow: 'quick-task', skill: 'dev-flow' },
      },
      toolGenerationOf(run.id),
    );
    expect(conflict).toMatchObject({ ok: false, code: 'invalid_request' });

    const created = await manager.handleCardAction(
      run.id,
      {
        action: 'set',
        kind: 'start_task',
        title: 'Run dev flow',
        payload: { task: 'Work issue 42', skill: 'dev-flow', worktree: false },
      },
      toolGenerationOf(run.id),
    );
    if (!created.ok) throw new Error(created.message);
    const projected = withUsage(store.getRun(run.id)!);
    expect(projected.cardUis?.[created.card.id]?.fields.map((f) => f.id)).toContain('skill');

    const submitted = await submitAsShown(manager, store, run.id, created.card.id, {}, OPERATOR_ACTOR);
    const taskId = String(submitted.card.outcomeData?.taskId);
    const launched = store.getRun(taskId);
    expect(launched).toMatchObject({
      task: 'Work issue 42',
      workflow: '(planned)',
      proposedByRunId: run.id,
      worktree: false,
    });
    expect(launched?.workflowDef?.steps).toEqual([{ id: 'task', name: 'dev-flow', skill: 'dev-flow', prompt: '{{task}}' }]);
    release();
  });

  it('keeps open asks adopted across MCP reconnects and surfaces them on MCP initialize and resumed launchOpening', async () => {
    const { CiToolController } = await import('../ci-wait/controller.ts');
    const { remoteSquawkTools } = await import('../ci-wait/client.ts');
    const { openHumanWaitsNotice } = await import('./run/launch-context.ts');
    const { run, release } = await heldParent();
    const gen1 = toolGenerationOf(run.id);
    const ask = {
      context: 'Pick the rollout strategy.',
      questions: [{ header: 'Rollout', question: 'Ship now or stage?', options: [{ label: 'Now' }, { label: 'Stage' }] }],
    };

    const first = await manager.squawkToolHandlers(run.id, gen1).ask(ask, new AbortController().signal);
    if (!first.ok) throw new Error(first.message);
    // Add a second blocking card so a follow-up human message reopens the session without answering the sole ask
    await setBlockingCard(run.id, 'Approval gate');
    expect(openHumanWaitsNotice(store.getRun(run.id))).toContain(first.card_id);
    expect(openHumanWaitsNotice(store.getRun(run.id))).toContain(first.wait_id);
    expect(openHumanWaitsNotice(store.getRun(run.id))).toContain('Rollout');

    // MCP-only reconnect while the runner stays alive reads open asks live in GET /api/v1/tools instructions
    const controller = await CiToolController.start();
    try {
      const liveSession = controller.provision(manager.squawkToolHandlers(run.id, gen1));
      const reconnected = await remoteSquawkTools(liveSession.env);
      expect(reconnected.instructions).toContain(first.card_id);
      expect(reconnected.instructions).toContain(first.wait_id);
      expect(reconnected.instructions).toContain('Rollout');
      expect(reconnected.instructions).toContain('point-in-time snapshot');
      expect(reconnected.instructions).toContain('follow any newer answer');
      expect(reconnected.instructions).toContain('do not re-post duplicate question cards');
      liveSession.revoke();
    } finally {
      await controller.close();
    }

    // End the turn, idle-close, and reopen via Continue (provisions a new MCP server generation & turn identity)
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    await idleClock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run.id));
    expect(manager.continueRun(run.id, { text: 'Check progress after reconnect' }, false)).toMatchObject({ ok: true });
    await until(() => manager.isActive(run.id) && toolGenerationOf(run.id) !== gen1);
    const gen2 = toolGenerationOf(run.id);

    // Resumed launchOpening puts the live open-asks notice in userPrompt (not in the persistent systemPrompt)
    const resumedSpec = specs.get(run.id);
    expect(resumedSpec?.systemPrompt).not.toContain(first.card_id);
    expect(resumedSpec?.userPrompt).toContain(first.card_id);
    expect(resumedSpec?.userPrompt).toContain(first.wait_id);
    expect(resumedSpec?.userPrompt).toContain('Rollout');
    expect(resumedSpec?.userPrompt).toContain('point-in-time snapshot');
    expect(resumedSpec?.userPrompt).toContain('follow any newer answer');
    expect(resumedSpec?.userPrompt).toContain('do not re-post duplicate question cards');

    // Repeating the same ask after MCP reconnect adopts the existing card instead of duplicating it
    const repeated = await manager.squawkToolHandlers(run.id, gen2).ask(ask, new AbortController().signal);
    expect(repeated).toMatchObject({ ok: true, card_id: first.card_id, wait_id: first.wait_id });
    expect(store.getRun(run.id)?.cards?.filter((c) => c.kind === 'question' && c.phase === CARD_OPEN)).toHaveLength(1);

    // Legacy open agent human wait is also surfaced while Squawk-owned no-wait human wait is ignored
    const legacyWaitId = randomUUID();
    const squawkWaitId = randomUUID();
    const registeredAt = run.createdAt;
    const legacyNotice = openHumanWaitsNotice({
      cards: [],
      waits: [
        {
          id: legacyWaitId,
          kind: WAIT_KIND.human,
          source: WAIT_SOURCE.agent,
          via: WAIT_VIA.cezar_ask,
          registeredAt,
          phase: WAIT_PHASE.open,
          turnId: 'turn-1',
          questions: [{ header: 'Scope', question: 'Confirm scope?' }],
        },
        {
          id: squawkWaitId,
          kind: WAIT_KIND.human,
          source: WAIT_SOURCE.cezar,
          via: WAIT_VIA['no-wait'],
          registeredAt,
          phase: WAIT_PHASE.open,
          turnId: 'no-wait',
        },
      ],
    });
    expect(legacyNotice).toContain(legacyWaitId);
    expect(legacyNotice).toContain('Scope');
    expect(legacyNotice).not.toContain(squawkWaitId);

    // Submitting card (answer in flight) is excluded from openHumanWaitsNotice and MCP instructions
    const cards = store.getRun(run.id)!.cards!.map((c) => (c.id === first.card_id ? { ...c, phase: 'submitting' as const } : c));
    store.updateRun(run.id, { cards });
    expect(openHumanWaitsNotice(store.getRun(run.id))).toBeUndefined();
    const afterController = await CiToolController.start();
    try {
      const afterSession = afterController.provision(manager.squawkToolHandlers(run.id, gen2));
      const afterTools = await remoteSquawkTools(afterSession.env);
      expect(afterTools.instructions).not.toContain(first.card_id);
      afterSession.revoke();
    } finally {
      await afterController.close();
    }
  });
});

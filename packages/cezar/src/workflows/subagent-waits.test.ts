import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { observationClock } from '../core/observation-clock.testkit.ts';
import * as runners from '../core/runner-registry.ts';
import type { AgentSession, SessionOptions } from '../core/agent-runner.ts';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import type { SubagentWaitEntry, Wait } from '@open-mercato/cezar-contract/waits';
import { WAIT_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePeerWait, SUBAGENT_STATUS, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { ToolStatus, UiEvent, UiToolItem } from '../core/ui-events.ts';
import { IDLE_TIMEOUT_MS, MAX_AUTO_CONTINUES } from './run.ts';
import { stateOf } from './run-states.ts';
import { openQuestionCards, questionCardAskSeq } from './run/question-cards.ts';
import { NO_WAIT_NUDGE_NOTE } from './turn-end.ts';
import { controlledWire, manager, parent, restart, root, store, semaphore, work, toolGenerationOf, worker, until, useWorkerWaitFixture } from './worker-wait-core.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';

sealTestRunners(claudeRunner);

/**
 * Squawk's wait on native subagents (hearsay-tools/cezarion#2431): one test per `waiting:subagents`
 * row of its Transitions out table, on the controlled Claude wire. The runner's own mapping of a
 * backgrounded child is the parity cells' (`waits-subagents-parity-cells.testkit.ts` U30–U37); here the
 * child's UI events reach the engine through the same handler the runners feed.
 */

let idleClock: ReturnType<typeof observationClock>;
const callbacks = new Map<string, SessionOptions>();
const sessions = new Map<string, AgentSession>();
function useSubagentFixture(options: Parameters<typeof useWorkerWaitFixture>[0]) {
  useWorkerWaitFixture(options);
  beforeEach(() => {
    callbacks.clear();
    sessions.clear();
    vi.spyOn(semaphore, 'maxMonitoringSessions').mockReturnValue(0);
    idleClock = observationClock(delay => delay === IDLE_TIMEOUT_MS && /armIdleTimer/.test(new Error().stack ?? ''));
    const create = runners.createRunner;
    vi.spyOn(runners, 'createRunner').mockImplementation(async (...args) => {
      const runner = await create(...args);
      const start = runner.startSession.bind(runner);
      vi.spyOn(runner, 'startSession').mockImplementation((spec, event, options) => {
        callbacks.set(spec.env!.CEZ_TASK_ID!, options ?? {});
        const session = start(spec, event, options);
        sessions.set(spec.env!.CEZ_TASK_ID!, session);
        return session;
      });
      return runner;
    });
  });
  afterEach(() => { idleClock.restore(); vi.restoreAllMocks(); });
}
/** The grace a child end arms (`SubagentWaits.armGrace`), on a fake clock the test moves. */
const graceClock = () => observationClock(() => /SubagentWaits\.armGrace/.test(new Error().stack ?? ''));
async function noIdleClose(id: string) {
  await idleClock.advance(IDLE_TIMEOUT_MS);
  expect(manager.isActive(id)).toBe(true);
  expect(sessions.get(id)?.open).toBe(true);
}
async function besideWait(runId: string, kind: 'peer' | 'worker') {
  if (kind === 'worker') {
    const child = await worker(runId);
    manager.registerWorkerListWait(runId, { workerIds: [child.id], timeoutSeconds: 600 }, 'squawk_wait');
  } else {
    const peer = store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', steps: [], runner: 'claude' });
    const entry = manager.registerTaskWait(runId, { ids: [peer.id], timeoutSeconds: 600 }, 'task_wait');
    expect(entry.kind).toBe(WAIT_KIND.task);
  }
}
const entryOf = (runId: string, waitId: string): Wait | undefined => store.getRun(runId)?.waits?.find(wait => wait.id === waitId);
const settledOf = (runId: string, waitId: string): Wait | undefined => store.getRun(runId)?.lastWaits?.filter(wait => wait.id === waitId).at(-1);
const subagentWait = (runId: string): SubagentWaitEntry | undefined =>
  store.getRun(runId)?.waits?.find((wait): wait is SubagentWaitEntry => wait.kind === WAIT_KIND.subagent && wait.phase === WAIT_PHASE.open);
const turnEnds = (runId: string) => store.eventLog.readEvents(runId).filter(event => event.type === 'turn-end').length;
/** Wakes the waits spent: the record's count less the no-wait nudges, which the controlled wire's
 *  markerless reply to a wake earns as any turn end without a wait does. */
const nudges = (runId: string) => store.eventLog.readEvents(runId).filter(event => event.type === 'note' && String(event.message).startsWith(NO_WAIT_NUDGE_NOTE)).length;
const wakes = (runId: string) => (store.getRun(runId)?.automaticWakes ?? 0) - nudges(runId);
const inputsNaming = (runId: string, text: string) => (store.getRun(runId)?.agentInputs ?? []).filter(input => input.text.includes(text));

/** The background children's `item.completed` events: id, status, title and step. */
const backgroundEnds = (runId: string) => store.eventLog.readEvents(runId).filter(event => event.type === 'item.completed' && (event.item as UiToolItem | undefined)?.background === true)
  .map(event => [(event.item as UiToolItem).id, (event.item as UiToolItem).status, (event.item as UiToolItem).title, event.stepId]);
/** The step a child's `item.started` was recorded under. */
const startStep = (runId: string, childId: string) => store.eventLog.readEvents(runId).find(event => event.type === 'item.started' && (event.item as UiToolItem | undefined)?.id === childId)?.stepId;

/** A backgrounded native subagent's root task item, as a runner mapper marks it. */
const child = (id: string, status: ToolStatus, background = true): UiToolItem => ({
  kind: 'tool', id, name: 'Agent', toolKind: 'task', title: `Background research ${id}`, status, ...(background ? { background: true as const } : {}),
});

/** One UI event, through the handler every runner's `onUiEvent` reaches. */
function emitUi(runId: string, event: UiEvent): void {
  const callback = callbacks.get(runId)?.onUiEvent;
  if (!callback) throw new Error(`No runner callback for ${runId}`);
  callback(event);
}
const startChild = (runId: string, id: string) => emitUi(runId, { type: 'item.started', item: child(id, 'running') });
const endChild = (runId: string, id: string, status: ToolStatus = 'completed') => emitUi(runId, { type: 'item.completed', item: child(id, status, false) });

/** A parent whose first turn is held until `release()`: children start inside it. */
async function heldParent(humanAnswerGate?: string, task?: string) {
  const gate = join(root, `release-${randomUUID()}`);
  const wire = controlledWire({ firstResultGate: gate, replay: true, ...(humanAnswerGate ? { humanAnswerGate } : {}) });
  const run = await parent(task); await until(wire.initialReceived);
  return { run, release: () => writeFileSync(gate, 'release') };
}

/** A parent parked on the subagent wait for `children` running native subagents. */
async function parkedOnSubagents(children = ['toolu_bg_01'], beforeRelease?: (runId: string) => Promise<void>, humanAnswerGate?: string) {
  const { run, release } = await heldParent(humanAnswerGate);
  for (const id of children) startChild(run.id, id);
  await beforeRelease?.(run.id);
  release();
  await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && subagentWait(run.id) !== undefined);
  return { id: run.id, wait: subagentWait(run.id)! };
}

describe('the subagent wait (hearsay-tools/cezarion#2431)', () => {
  useSubagentFixture({ subagentGraceMs: 50 });

  it('running → waiting:subagents: the turn end parks on the subagent wait with no timer and no wake spent', async () => {
    const { id, wait } = await parkedOnSubagents();
    const run = store.getRun(id)!;
    expect(stateOf(run)).toBe('waiting:subagents');
    expect(deriveAttention(run)).toMatchObject({ rung: 'waiting-on-subagents', label: 'waiting for 1 subagent', pulse: false, shape: 'workers' });
    expect(wait).toMatchObject({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['native-subagents'], children: [{ id: 'toolu_bg_01', status: SUBAGENT_STATUS.running }] });
    expect(run.waits?.filter(entry => entry.kind === WAIT_KIND.timer)).toEqual([]);
    expect(wakes(id)).toBe(0);
    // It keeps its session and a monitoring slot, so the idle close never applies.
    expect(semaphore.busy()).toBe(1);
    await noIdleClose(id);
    expect(store.eventLog.readEvents(id).some(event => event.type === 'note' && String(event.message).startsWith('no wait or done'))).toBe(false);
  });

  for (const kind of ['peer', 'worker'] as const) {
    it(`a ${kind} wait beside the subagent wait still keeps the session and its slot, with no idle close`, async () => {
      const { id } = await parkedOnSubagents(['toolu_bg_01'], async runId => {
        await besideWait(runId, kind);
      });
      // The other wait ranks first for display; the native child still needs this session.
      expect(semaphore.busy()).toBe(1);
      await noIdleClose(id);
      expect(sessions.get(id)?.open).toBe(true);
    });
  }

  it('the last child ending wakes the parent once after the grace and spends no wake', async () => {
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01', 'toolu_bg_02']);
    expect(deriveAttention(store.getRun(id)!).label).toBe('waiting for 2 subagents');
    const turns = turnEnds(id);
    endChild(id, 'toolu_bg_01');
    // One child still runs: the wait saves the end, reads 1, and stays open.
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open, children: [{ id: 'toolu_bg_02', status: SUBAGENT_STATUS.running }, { id: 'toolu_bg_01', status: SUBAGENT_STATUS.completed }] });
    expect(deriveAttention(store.getRun(id)!).label).toBe('waiting for 1 subagent');
    endChild(id, 'toolu_bg_02');
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered && turnEnds(id) > turns && store.getRun(id)?.status === RUN_STATUS.waiting);
    expect(settledOf(id, wait.id)).toMatchObject({ result: { reason: 'settled' } });
    expect(inputsNaming(id, `Subagent wait ${wait.id}`)).toEqual([expect.objectContaining({ deliveredAt: expect.any(String) })]);
    expect(inputsNaming(id, `Subagent wait ${wait.id}`)[0]!.text).toContain('toolu_bg_01 completed, toolu_bg_02 completed');
    // The wake turn, and the reply to the nudge its markerless end earns.
    expect(turnEnds(id)).toBe(turns + 1 + nudges(id));
    expect(wakes(id)).toBe(0);
  });

  for (const [status, reads] of [['failed', 'failed'], ['declined', 'cancelled']] as const) {
    it(`a child that ends ${reads} wakes the parent once and spends no wake`, async () => {
      const { id, wait } = await parkedOnSubagents();
      endChild(id, 'toolu_bg_01', status);
      await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered);
      expect(settledOf(id, wait.id)).toMatchObject({ result: { reason: 'settled' }, children: [{ id: 'toolu_bg_01', status: reads }] });
      expect(inputsNaming(id, `Subagent wait ${wait.id}`)[0]!.text).toContain(`toolu_bg_01 ${reads}`);
      expect(wakes(id)).toBe(0);
    });
  }

  it('a child that starts during the grace voids it, and its own end gets a full grace', async () => {
    const grace = graceClock();
    const { id, wait } = await parkedOnSubagents();
    endChild(id, 'toolu_bg_01');
    await grace.advance(30);
    startChild(id, 'toolu_bg_02');
    expect(grace.pending).toBe(0);
    endChild(id, 'toolu_bg_02');
    expect(grace.pending).toBe(1);
    await grace.advance(49);
    expect(settledOf(id, wait.id)?.resolvedAt).toBeUndefined();
    await grace.advance(1);
    // The second child gets a full grace; the old grace cannot resolve it early.
    await until(() => settledOf(id, wait.id)?.resolvedAt !== undefined);
  });

  it('a parent turn that starts in the grace sees the ends itself: no settled wake, its turn end cancels the wait', async () => {
    const gate = join(root, `human-${randomUUID()}`);
    const grace = graceClock();
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01'], undefined, gate);
    endChild(id, 'toolu_bg_01');
    expect(grace.pending).toBe(1);
    expect(manager.sendMessage(id, [{ type: 'text', text: 'human answer mock:hold' }])).toBe(true);
    await until(() => store.getRun(id)?.status === RUN_STATUS.running);
    // The grace runs out while the human's turn is held.
    await grace.advance(50);
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open });
    writeFileSync(gate, 'release');
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.cancelled);
    expect(inputsNaming(id, `Subagent wait ${wait.id}`)).toEqual([]);
  });

  it('a child end whose checkpoint fails starts no grace, so no wake settles a stale snapshot', async () => {
    const deadline = observationClock(() => /WaitEngine\.armWait/.test(new Error().stack ?? ''));
    const grace = graceClock();
    const { id, wait } = await parkedOnSubagents();
    const commit = vi.spyOn(store, 'commitWait').mockImplementationOnce(() => { throw Error('injected: disk full'); });
    endChild(id, 'toolu_bg_01');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(grace.captured).toBe(0);
    // The saved wait still reads the child running; its armed deadline is the fallback.
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open, children: [{ id: 'toolu_bg_01', status: SUBAGENT_STATUS.running }] });
    expect(deadline.pending).toBe(1);
    expect(inputsNaming(id, 'Subagent wait')).toEqual([]);
  });

  it('a runner resume whose cancellation fails keeps every wait open and armed', async () => {
    const deadline = observationClock(() => /WaitEngine\.armWait/.test(new Error().stack ?? ''));
    const { id, wait } = await parkedOnSubagents();
    const real = store.commitOutcome.bind(store);
    const commit = vi.spyOn(store, 'commitOutcome').mockImplementation((runId, outcome, ...rest) => {
      if (!Array.isArray(outcome) && (outcome as { kind?: string }).kind === 'cancelled') throw Error('injected: disk full');
      return real(runId, outcome, ...rest);
    });
    emitUi(id, { type: 'turn.started', turnId: 'turn_runner' });
    expect(commit.mock.calls.some(([, outcome]) => !Array.isArray(outcome) && (outcome as { kind?: string }).kind === 'cancelled')).toBe(true);
    commit.mockRestore();
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open });
    expect(deadline.pending).toBe(1);
  });

  it('a question asked while the subagent wait is open keeps the session and its slot, with no idle close', async () => {
    const { id, wait } = await parkedOnSubagents();
    const turns = turnEnds(id);
    expect(manager.sendMessage(id, [{ type: 'text', text: 'mock:cezar-ask which one?' }])).toBe(true);
    await until(() => turnEnds(id) > turns && store.getRun(id)?.status === RUN_STATUS.waiting);
    // hearsay-tools/squawk#5226: the question is an open question card on the card barrier.
    expect(openQuestionCards(store.getRun(id))).toHaveLength(1);
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open });
    expect(semaphore.busy()).toBe(1);
    await noIdleClose(id);
    expect(sessions.get(id)?.open).toBe(true);
  });

  it('a first turn that asks with children running opens the wait beside the question and keeps the session and slot', async () => {
    const { run, release } = await heldParent(undefined, 'mock:cezar-ask which one?');
    startChild(run.id, 'toolu_bg_01');
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    // The question ranks first for the user; the wait carries the children's deadline and restart.
    expect(deriveAttention(store.getRun(run.id)!).rung).toBe('needs-you');
    expect(subagentWait(run.id)).toMatchObject({ children: [{ id: 'toolu_bg_01', status: SUBAGENT_STATUS.running }] });
    expect(semaphore.busy()).toBe(1);
    await noIdleClose(run.id);
  });

  // hearsay-tools/squawk#5226: the question is a blocking card, which holds background wait
  // deliveries until it closes (Supervisor Cards §2). The child end resolves the wait; its result
  // waits behind the card, and the answer wakes the parent once with both.
  it('a child end beside the question card is held behind it; the park gives the slot back and the answer wakes the parent once', async () => {
    const { run, release } = await heldParent(undefined, 'mock:cezar-ask which one?');
    startChild(run.id, 'toolu_bg_01');
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const wait = subagentWait(run.id)!;
    const turns = turnEnds(run.id);
    endChild(run.id, 'toolu_bg_01');
    await until(() => entryOf(run.id, wait.id)?.phase === WAIT_PHASE.resolved && semaphore.busy() === 0 && idleClock.pending === 1);
    const parked = store.getRun(run.id)!;
    expect(stateOf(parked)).toBe('waiting:card');
    expect(deriveAttention(parked).rung).toBe('needs-you');
    expect(openQuestionCards(parked)).toHaveLength(1);
    expect(inputsNaming(run.id, `Subagent wait ${wait.id}`)).toEqual([expect.not.objectContaining({ deliveredAt: expect.any(String) })]);
    expect(turnEnds(run.id)).toBe(turns);
    expect(wakes(run.id)).toBe(0);
    const [question] = openQuestionCards(parked);
    expect(manager.answerPendingQuestion(run.id, { askSeq: questionCardAskSeq(question!), text: 'The first one.', source: 'user' })).toMatchObject({ ok: true });
    await until(() => settledOf(run.id, wait.id)?.phase === WAIT_PHASE.delivered && turnEnds(run.id) > turns);
    expect(inputsNaming(run.id, `Subagent wait ${wait.id}`)).toEqual([expect.objectContaining({ deliveredAt: expect.any(String) })]);
    expect(openQuestionCards(store.getRun(run.id))).toEqual([]);
  });

  it('past the child bound the saved wait keeps the latest ends, so a new child\'s end is never dropped', async () => {
    const ids = Array.from({ length: 33 }, (_, index) => `toolu_bg_${String(index).padStart(2, '0')}`);
    const { id, wait } = await parkedOnSubagents(ids);
    for (const child of ids.slice(0, 32)) endChild(id, child, 'failed');
    endChild(id, 'toolu_bg_32', 'failed');
    await until(() => settledOf(id, wait.id)?.phase !== undefined && settledOf(id, wait.id)?.phase !== WAIT_PHASE.open);
    const saved = (settledOf(id, wait.id) as SubagentWaitEntry).children.map(child => child.id);
    expect(saved).toHaveLength(32);
    expect(saved.at(-1)).toBe('toolu_bg_32');
    expect(saved).not.toContain('toolu_bg_00');
  });

  it('a duplicate child end changes nothing and wakes nothing', async () => {
    const { id, wait } = await parkedOnSubagents();
    const turns = turnEnds(id);
    endChild(id, 'toolu_bg_01');
    endChild(id, 'toolu_bg_01');
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered && turnEnds(id) > turns && store.getRun(id)?.status === RUN_STATUS.waiting);
    const run = store.getRun(id)!;
    endChild(id, 'toolu_bg_01');
    expect(store.getRun(id)).toEqual(run);
    expect(inputsNaming(id, 'Subagent wait')).toHaveLength(1);
    expect(turnEnds(id)).toBe(turns + 1 + nudges(id));
  });

  it('a child the runner reports running again after its end voids the grace, and its new end settles the wait', async () => {
    const grace = graceClock();
    const { id, wait } = await parkedOnSubagents();
    endChild(id, 'toolu_bg_01', 'failed');
    expect(grace.pending).toBe(1);
    // Claude resumes an ended background agent when the parent sends it a message.
    emitUi(id, { type: 'item.updated', item: child('toolu_bg_01', 'running') });
    expect(grace.pending).toBe(0);
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open, children: [{ id: 'toolu_bg_01', status: SUBAGENT_STATUS.running }] });
    expect(deriveAttention(store.getRun(id)!).label).toBe('waiting for 1 subagent');
    endChild(id, 'toolu_bg_01');
    await grace.advance(50);
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered);
    expect(settledOf(id, wait.id)).toMatchObject({ result: { reason: 'settled' }, children: [{ id: 'toolu_bg_01', status: SUBAGENT_STATUS.completed }] });
    expect(inputsNaming(id, `Subagent wait ${wait.id}`)).toHaveLength(1);
  });

  it('a parent turn the runner starts closes the subagent wait and every timer, and takes no wake', async () => {
    let timerId = '';
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01'], async runId => {
      const handlers = manager.squawkToolHandlers(runId, toolGenerationOf(runId));
      const registered = await handlers.registerWait({ kind: WAIT_KIND.timer, seconds: 600, note: 'beside the subagents' }, 'squawk_wait', new AbortController().signal);
      if (!('wait' in registered)) throw new Error('timer not registered');
      timerId = registered.wait.id;
    });
    // The subagents outrank the timer, so the park reads them.
    expect(deriveAttention(store.getRun(id)!).rung).toBe('waiting-on-subagents');
    const inputs = store.getRun(id)?.agentInputs?.length ?? 0;
    const grace = graceClock();
    endChild(id, 'toolu_bg_01');
    expect(grace.pending).toBe(1);
    emitUi(id, { type: 'turn.started', turnId: 'turn_runner' });
    expect(store.getRun(id)?.status).toBe(RUN_STATUS.running);
    expect(settledOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.cancelled, result: { reason: 'superseded' } });
    expect(settledOf(id, timerId)).toMatchObject({ phase: WAIT_PHASE.cancelled });
    expect(store.getRun(id)?.waits ?? []).toEqual([]);
    // The runner's turn cleared the grace, and past it no wake goes: the runner's own turn is the only one.
    expect(grace.pending).toBe(0);
    await grace.advance(50);
    expect(store.getRun(id)?.agentInputs?.length ?? 0).toBe(inputs);
    expect(wakes(id)).toBe(0);
  });

  it('a human message keeps the subagent wait and its timers open, and the turn end parks on it again', async () => {
    let timerId = '';
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01'], async runId => {
      const handlers = manager.squawkToolHandlers(runId, toolGenerationOf(runId));
      const registered = await handlers.registerWait({ kind: WAIT_KIND.timer, seconds: 600, note: 'beside the subagents' }, 'squawk_wait', new AbortController().signal);
      if (!('wait' in registered)) throw new Error('timer not registered');
      timerId = registered.wait.id;
    });
    const turns = turnEnds(id);
    // Claude starts the turn inside Squawk's own write: that turn is the human's, not the runner's.
    expect(manager.sendMessage(id, [{ type: 'text', text: 'how is it going?' }])).toBe(true);
    await until(() => turnEnds(id) > turns && store.getRun(id)?.status === RUN_STATUS.waiting);
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open });
    expect(entryOf(id, timerId)).toMatchObject({ phase: WAIT_PHASE.open });
    expect(stateOf(store.getRun(id)!)).toBe('waiting:subagents');
  });

  it('children that all end before the turn ends open no wait', async () => {
    const { run, release } = await heldParent();
    startChild(run.id, 'toolu_bg_01');
    endChild(run.id, 'toolu_bg_01');
    const turns = turnEnds(run.id);
    release();
    await until(() => turnEnds(run.id) > turns);
    expect([...store.getRun(run.id)?.waits ?? [], ...store.getRun(run.id)?.lastWaits ?? []].some(entry => entry.kind === WAIT_KIND.subagent)).toBe(false);
  });

  it('a nested child item never counts as a background child', async () => {
    const { run, release } = await heldParent();
    emitUi(run.id, { type: 'item.started', item: { ...child('nested', 'running'), parentItemId: 'toolu_parent' } });
    const turns = turnEnds(run.id);
    release();
    await until(() => turnEnds(run.id) > turns);
    expect([...store.getRun(run.id)?.waits ?? [], ...store.getRun(run.id)?.lastWaits ?? []].some(entry => entry.kind === WAIT_KIND.subagent)).toBe(false);
  });

  it('a restart ends every running child in the transcript, past the wait\'s child bound', async () => {
    const ids = Array.from({ length: 33 }, (_, index) => `toolu_bg_${String(index).padStart(2, '0')}`);
    const { id, wait } = await parkedOnSubagents(ids);
    await restart();
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered);
    expect(backgroundEnds(id).map(([child, status]) => [child, status])).toEqual(ids.map(child => [child, 'declined']));
  });

  it('a restart ends the children of a question park and resolves its subagent wait interrupted', async () => {
    const { run, release } = await heldParent(undefined, 'mock:cezar-ask which one?');
    startChild(run.id, 'toolu_bg_01');
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const wait = subagentWait(run.id)!;
    await restart();
    const now = () => entryOf(run.id, wait.id) ?? settledOf(run.id, wait.id);
    await until(() => backgroundEnds(run.id).length > 0 && now()?.phase !== WAIT_PHASE.open);
    expect(now()).toMatchObject({ result: { reason: 'interrupted' } });
    expect(backgroundEnds(run.id)).toEqual([['toolu_bg_01', 'declined', 'Background research toolu_bg_01', startStep(run.id, 'toolu_bg_01')]]);
  });

  it('a restart with no session resolves the wait interrupted and continues the run once, free', async () => {
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01', 'toolu_bg_02']);
    await restart();
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered && store.getRun(id)?.status === RUN_STATUS.waiting);
    expect(settledOf(id, wait.id)).toMatchObject({ result: { reason: 'interrupted' } });
    const [input, ...more] = inputsNaming(id, `Subagent wait ${wait.id}`);
    expect(more).toEqual([]);
    expect(input!.text).toContain(`Squawk restarted, and the 2 native subagents still running in your last session stopped with it.`);
    expect(wakes(id)).toBe(0);
    // The transcript ends each stopped child, so the activity view no longer shows it running.
    const ends = backgroundEnds(id);
    expect(ends).toEqual([['toolu_bg_01', 'declined', 'Background research toolu_bg_01', startStep(id, 'toolu_bg_01')], ['toolu_bg_02', 'declined', 'Background research toolu_bg_02', startStep(id, 'toolu_bg_02')]]);
    expect(startStep(id, 'toolu_bg_01')).toEqual(expect.any(String));
  });
});

describe('the subagent wait deadline (hearsay-tools/cezarion#2431)', () => {
  useSubagentFixture({ subagentGraceMs: 50, subagentDeadlineMs: 1_000 });

  it('an interruption whose transcript write fails keeps the wait open and retries, so the wait never outruns the activity view', async () => {
    const { id, wait } = await parkedOnSubagents();
    const real = store.eventLog.appendEvent.bind(store.eventLog);
    let refuse = true;
    const append = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      if (refuse && event.type === 'item.completed') { refuse = false; throw Error('injected: disk full'); }
      return real(runId, event);
    });
    [...work.liveSessions][0]!.end();
    await until(() => append.mock.calls.some(([, event]) => event.type === 'item.completed'));
    // The end did not land, so the wait still reads its children as running.
    expect(entryOf(id, wait.id)).toMatchObject({ phase: WAIT_PHASE.open });
    expect(backgroundEnds(id)).toEqual([]);
    await until(() => entryOf(id, wait.id)?.phase !== WAIT_PHASE.open || settledOf(id, wait.id) !== undefined);
    append.mockRestore();
    expect(backgroundEnds(id).map(([child, status]) => [child, status])).toEqual([['toolu_bg_01', 'declined']]);
    expect(entryOf(id, wait.id) ?? settledOf(id, wait.id)).toMatchObject({ result: { reason: 'interrupted' } });
  });

  /** A parent with its first turn held and a full wait list, so no subagent wait fits. */
  async function fullListParent() {
    const { run, release } = await heldParent();
    startChild(run.id, 'toolu_bg_01');
    for (let index = 0; index < WAIT_LIMIT; index += 1) store.commitWait(run.id, makePeerWait({ turnId: 'full' }));
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(subagentWait(run.id)).toBeUndefined();
    return run.id;
  }

  it('a full wait list leaves no room for the subagent wait, yet the park keeps the session and slot until the last child ends', async () => {
    const id = await fullListParent();
    expect(semaphore.busy()).toBe(1);
    await noIdleClose(id);
    endChild(id, 'toolu_bg_01');
    expect(semaphore.busy()).toBe(0);
    expect(idleClock.pending).toBe(1);
  });

  it('a worker-led park whose subagent wait closed early still gives its slot back when the last child ends', async () => {
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01'], async runId => {
      await besideWait(runId, 'worker');
    });
    expect(semaphore.busy()).toBe(1);
    store.commitOutcome(id, { kind: 'cancelled', waitIds: [wait.id] });
    endChild(id, 'toolu_bg_01');
    expect(semaphore.busy()).toBe(0);
    expect(idleClock.pending).toBe(1);
  });

  it('a lost continuation session with no subagent wait retries a failed transcript end', async () => {
    const first = await heldParent();
    first.release();
    // bound: Continue requires the first turn to park and its runner session to close.
    await until(() => store.getRun(first.run.id)?.status === RUN_STATUS.waiting);
    sessions.get(first.run.id)!.end();
    // bound: session teardown removes the first execution before Continue can start.
    await until(() => !manager.isActive(first.run.id));
    rmSync(join(root, 'first-input-received'));
    const gate = join(root, `continue-${randomUUID()}`);
    const wire = controlledWire({ firstResultGate: gate, replay: true });
    const id = first.run.id;
    expect(manager.continueRun(id, { text: 'continue with background child' })).toMatchObject({ ok: true });
    // bound: the controlled continuation reports receiving its opening input before UI events.
    await until(wire.initialReceived);
    startChild(id, 'toolu_bg_01');
    for (let index = 0; index < WAIT_LIMIT; index += 1) store.commitWait(id, makePeerWait({ turnId: 'full' }));
    const turns = turnEnds(id);
    writeFileSync(gate, 'release');
    // bound: turn end is the public signal that the full list prevented a subagent wait.
    await until(() => turnEnds(id) > turns && store.getRun(id)?.status === RUN_STATUS.waiting);
    expect(subagentWait(id)).toBeUndefined();
    const retry = observationClock(() => /\bat SubagentWaits\.armRetry \(/.test(new Error().stack ?? ''));
    const real = store.eventLog.appendEvent.bind(store.eventLog);
    let refuse = true;
    const append = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      if (refuse && event.type === 'item.completed') { refuse = false; throw Error('injected: disk full'); }
      return real(runId, event);
    });
    sessions.get(id)!.end();
    // bound: dropActive runs the transcript-end attempt before removing its execution.
    await until(() => !manager.isActive(id));
    expect(refuse).toBe(false);
    expect(backgroundEnds(id)).toEqual([]);
    expect(retry.pending).toBe(1);
    retry.fire(0);
    expect(backgroundEnds(id).map(([child, status]) => [child, status])).toEqual([['toolu_bg_01', 'declined']]);
    expect(retry.pending).toBe(0);
    append.mockRestore();
  });

  // hearsay-tools/squawk#2701: a native ask holds its turn open, so no turn end opens a subagent
  // wait beside it; the hold for its children ends at the same deadline.
  const nativeAsk = (runId: string) => emitUi(runId, { type: 'ask.requested', requestId: 'native-ask-1',
    questions: [{ header: 'Library', question: 'Which test library?', options: [{ label: 'Vitest' }, { label: 'Node test' }] }] });

  it('a native ask beside running children keeps the session and its slot only until the subagent deadline', async () => {
    const { run } = await heldParent();
    startChild(run.id, 'toolu_bg_01');
    nativeAsk(run.id);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(semaphore.busy()).toBe(1);
    expect(idleClock.pending).toBe(0);
    // bound: the 1-second subagent deadline of this fixture ends the hold.
    await until(() => semaphore.busy() === 0);
    expect(idleClock.pending).toBe(1);
    expect(manager.isActive(run.id)).toBe(true);
    expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.waiting);
  });

  it('a child event moves a native ask\'s hold deadline, and the replaced deadline does nothing', async () => {
    const hold = observationClock(() => /SubagentWaits\.boundNativeAskHold/.test(new Error().stack ?? ''));
    try {
      const { run } = await heldParent();
      startChild(run.id, 'toolu_bg_01');
      nativeAsk(run.id);
      await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
      expect(hold.pending).toBe(1);
      startChild(run.id, 'toolu_bg_02');
      expect([hold.captured, hold.pending]).toEqual([2, 1]);
      hold.fire(0);
      expect(semaphore.busy()).toBe(1);
      hold.fire(1);
      expect(semaphore.busy()).toBe(0);
      expect(idleClock.pending).toBe(1);
    } finally { hold.restore(); }
  });

  it('a running child\'s progress moves a native ask\'s hold deadline', async () => {
    const hold = observationClock(() => /SubagentWaits\.boundNativeAskHold/.test(new Error().stack ?? ''));
    try {
      const { run } = await heldParent();
      startChild(run.id, 'toolu_bg_01');
      nativeAsk(run.id);
      await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
      expect([hold.captured, hold.pending]).toEqual([1, 1]);
      emitUi(run.id, { type: 'item.updated', item: { ...child('toolu_bg_01', 'running'), title: 'Background research: reading files' } });
      expect([hold.captured, hold.pending]).toEqual([2, 1]);
      hold.fire(0);
      expect(semaphore.busy()).toBe(1);
      hold.fire(1);
      expect(semaphore.busy()).toBe(0);
    } finally { hold.restore(); }
  });

  it('a native ask answered, then a permission request in the same turn: the permission park stays, with no idle close', async () => {
    const hold = observationClock(() => /SubagentWaits\.boundNativeAskHold/.test(new Error().stack ?? ''));
    try {
      const { run } = await heldParent();
      startChild(run.id, 'toolu_bg_01');
      nativeAsk(run.id);
      await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
      expect(hold.pending).toBe(1);
      expect(manager.sendMessage(run.id, [{ type: 'text', text: 'Library: Vitest' }])).toBe(true);
      await until(() => store.getRun(run.id)?.status === RUN_STATUS.running);
      emitUi(run.id, { type: 'permission.requested', requestId: 'permission-1', title: 'Run command', options: [{ id: 'deny', label: 'Decline', kind: 'reject_once' }] });
      await until(() => store.getRun(run.id)?.hasPendingPermission === true);
      expect(hold.pending).toBe(0);
      hold.fire(0);
      endChild(run.id, 'toolu_bg_01');
      expect(idleClock.pending).toBe(0);
      expect(store.getRun(run.id)).toMatchObject({ status: RUN_STATUS.waiting, hasPendingPermission: true });
      expect(sessions.get(run.id)?.open).toBe(true);
    } finally { hold.restore(); }
  });

  it('a native ask beside running children gives the slot back when the last child ends', async () => {
    const { run } = await heldParent();
    startChild(run.id, 'toolu_bg_01');
    nativeAsk(run.id);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(semaphore.busy()).toBe(1);
    endChild(run.id, 'toolu_bg_01');
    expect(semaphore.busy()).toBe(0);
    expect(idleClock.pending).toBe(1);
  });

  it('the deadline wakes the parent and spends one wake', async () => {
    const { id, wait } = await parkedOnSubagents();
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.delivered && store.getRun(id)?.status === RUN_STATUS.waiting);
    expect(settledOf(id, wait.id)).toMatchObject({ result: { reason: 'timeout' } });
    expect(inputsNaming(id, `Subagent wait ${wait.id}`)[0]!.text).toContain('1 native subagent still running');
    expect(wakes(id)).toBe(1);
  });

  it('a child event moves the deadline', async () => {
    const { id, wait } = await parkedOnSubagents(['toolu_bg_01', 'toolu_bg_02']);
    await new Promise(resolve => setTimeout(resolve, 5)); // bound: the new deadline must fall on a later millisecond
    endChild(id, 'toolu_bg_01');
    expect(Date.parse((entryOf(id, wait.id) as SubagentWaitEntry).deadline)).toBeGreaterThan(Date.parse(wait.deadline));
  });

  it('the deadline with the budget spent opens the budget human wait', async () => {
    const { id, wait } = await parkedOnSubagents();
    store.commitOutcome(id, { kind: 'charged', automaticWakes: MAX_AUTO_CONTINUES });
    await until(() => settledOf(id, wait.id)?.phase === WAIT_PHASE.cancelled);
    await until(() => stateOf(store.getRun(id)!) === 'waiting:human');
    expect(store.getRun(id)?.waits).toEqual([expect.objectContaining({ kind: WAIT_KIND.human, source: WAIT_SOURCE.cezar, via: WAIT_VIA.budget })]);
    expect(store.eventLog.readEvents(id).some(event => event.type === 'note' && String(event.message).includes(`subagent wait ${wait.id} cancelled`))).toBe(true);
  });
});

import '../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { Wait } from '@open-mercato/cezar-contract/waits';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '../core/created-runners.testkit.ts';
import { manager, restart, root, semaphore, store, until, toolGenerationOf } from './worker-wait-core.testkit.ts';
import { idleClose, observeIdleClose } from './worker-wait-readiness.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { nativeWire, openWait, parkedOnTimers, fireTimer, turnEnds, waitById, settled, prompted, label, notes, pump, useWaitsWakeFixture } from './waits-wake.testkit.ts';

sealTestRunners(claudeRunner);

const register = (id: string, request: Record<string, unknown>) =>
  manager.squawkToolHandlers(id, toolGenerationOf(id)).registerWait({ kind: WAIT_KIND.timer, ...request } as never, WAIT_VIA.squawk_wait, new AbortController().signal);
const parkedAfter = (id: string, turns: number) => until(() => turnEnds(id) > turns && store.getRun(id)?.status === RUN_STATUS.waiting);

/** One timer wake of a parked run: a new timer fires, and its turn ends in the next park. */
async function wakeByTimer(id: string, note: string): Promise<void> {
  const timer = await openWait(id, { kind: WAIT_KIND.timer, seconds: 60, note });
  const turns = turnEnds(id);
  fireTimer(timer.id);
  await until(() => settled(id, timer.id)?.phase === WAIT_PHASE.delivered);
  await parkedAfter(id, turns);
}

describe('the timer wake-up limit (hearsay-tools/squawk#188)', { timeout: 90_000 }, () => {
  useWaitsWakeFixture();

  it('claude a run with no limit continues past 40 timer wake-ups', async () => {
    nativeWire('claude');
    const { run } = await parkedOnTimers({ seconds: 7200, note: 'later' });
    store.updateRun(run.id, { wakeLimit: 'none' });
    for (let n = 1; n <= 42; n++) await wakeByTimer(run.id, `tick ${n}`);
    expect(store.getRun(run.id)).toMatchObject({ timerWakes: 42, automaticWakes: 0, status: RUN_STATUS.waiting });
    expect(notes(run.id, 'automatic timer wake-up (').map(event => event.message).at(-1)).toBe('automatic timer wake-up (42, no limit)');
    expect(label(run.id)).toBe('monitoring');
  });

  it('claude at the limit the next timer is refused, an open one is cancelled when due, and a message starts the count again', async () => {
    nativeWire('claude');
    const { run, waits: [first, second] } = await parkedOnTimers({ seconds: 60, note: 'first' }, { seconds: 120, note: 'second' });
    store.updateRun(run.id, { wakeLimit: 1 });
    const turns = turnEnds(run.id);
    fireTimer(first.id);
    await until(() => settled(run.id, first.id)?.phase === WAIT_PHASE.delivered);
    await parkedAfter(run.id, turns);
    expect(notes(run.id, 'automatic timer wake-up (').map(event => event.message)).toEqual(['automatic timer wake-up (1/1)']);
    expect((await register(run.id, { seconds: 60, note: 'third' })).answer).toMatchObject({ ok: false, code: 'wake_budget_spent', message: expect.stringContaining('Task settings') });
    fireTimer(second.id);
    await until(() => settled(run.id, second.id)?.phase === WAIT_PHASE.cancelled);
    expect(notes(run.id, 'cap reached').map(event => event.message)).toEqual([`automatic timer wake-up cap reached (1); timer ${second.id} cancelled`]);
    expect(store.getRun(run.id)?.waits).toMatchObject([{ kind: WAIT_KIND.human, via: WAIT_VIA.budget, source: WAIT_SOURCE.cezar, phase: WAIT_PHASE.open }]);
    expect(label(run.id)).toBe('needs you');
    // A higher limit alone does not restart it.
    store.updateRun(run.id, { wakeLimit: 100 });
    await pump();
    expect(label(run.id)).toBe('needs you');
    expect(manager.sendMessage(run.id, [{ type: 'text', text: 'carry on' }])).toBe(true);
    expect(store.getRun(run.id)).toMatchObject({ timerWakes: 0 });
  });

  it('claude a timer wakes a run whose other automatic turns are used up, and restarts their count', async () => {
    nativeWire('claude');
    const { run, waits: [timer] } = await parkedOnTimers({ seconds: 60, note: 'check' }, { seconds: 7200, note: 'later' });
    store.updateRun(run.id, { wakeLimit: 100, automaticWakes: 40 });
    fireTimer(timer.id);
    await until(() => settled(run.id, timer.id)?.phase === WAIT_PHASE.delivered);
    expect(store.getRun(run.id)).toMatchObject({ timerWakes: 1, automaticWakes: 0 });
  });
});

describe('timers that release the session (hearsay-tools/squawk#188)', { timeout: 45_000 }, () => {
  useWaitsWakeFixture();

  it('claude close_session frees the slot, the idle close ends the session, and the timer reopens the same conversation', async () => {
    nativeWire('claude');
    const idle = observeIdleClose();
    const { run, waits: [timer] } = await parkedOnTimers({ seconds: 60, note: 'poll', close_session: true });
    expect(waitById(run.id, timer.id)).toMatchObject({ closeSession: true, phase: WAIT_PHASE.open });
    await pump();
    expect(semaphore.busy()).toBe(0);
    const conversation = store.getRun(run.id)?.steps[0]?.sessionId;
    expect(conversation).toBeTruthy();
    await idleClose(idle, run.id, manager, store, until);
    expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.waiting);
    fireTimer(timer.id);
    await until(() => settled(run.id, timer.id)?.phase === WAIT_PHASE.delivered);
    expect(prompted('claude', `Timer ${timer.id} fired`)).toHaveLength(1);
    expect(store.getRun(run.id)?.steps[0]?.sessionId).toBe(conversation);
  });

  it('claude the answer to a timer that lets the session close names hsq job; a short timer has no reminder', async () => {
    nativeWire('claude');
    const { run } = await parkedOnTimers({ seconds: 60, note: 'short' });
    expect((await register(run.id, { seconds: 7201, note: 'long' })).answer).toMatchObject({ ok: true, reminder: expect.stringContaining('hsq job start') });
    expect((await register(run.id, { seconds: 300, note: 'closing', close_session: true })).answer).toMatchObject({ ok: true, reminder: expect.stringContaining('hsq job start') });
    expect((await register(run.id, { seconds: 300, note: 'plain' })).answer).not.toHaveProperty('reminder');
  });

  it('claude a short timer keeps the session beside an earlier timer that releases it', async () => {
    nativeWire('claude');
    const idle = observeIdleClose();
    const { run } = await parkedOnTimers({ seconds: 60, note: 'releases', close_session: true }, { seconds: 7200, note: 'keeps' });
    expect(store.getRun(run.id)?.waits).toHaveLength(2);
    expect(() => idle.fireRun(run.id)).toThrow('No idle timer observed');
  });

  it('claude a short timer cancelled at the limit gives its slot back when only a long timer is left', async () => {
    nativeWire('claude');
    const idle = observeIdleClose();
    const { run, waits: [short, long] } = await parkedOnTimers({ seconds: 60, note: 'keeps' }, { seconds: 86_400, note: 'daily' });
    expect(() => idle.fireRun(run.id)).toThrow('No idle timer observed');
    store.updateRun(run.id, { wakeLimit: 5, timerWakes: 5 });
    fireTimer(short.id);
    await until(() => settled(run.id, short.id)?.phase === WAIT_PHASE.cancelled);
    expect(store.getRun(run.id)?.waits).toMatchObject([{ id: long.id, phase: WAIT_PHASE.open }]);
    await idleClose(idle, run.id, manager, store, until);
    expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.waiting);
  });

  it('claude a long timer whose time passed while Squawk was stopped fires once after the restart', async () => {
    nativeWire('claude');
    const { run, waits: [timer] } = await parkedOnTimers({ seconds: 86_400, note: 'daily' });
    store.persistence.flush();
    // real-clock: the restart compares the stored deadline with the real time, and any past date will do.
    const past = '2026-01-01T00:00:00.000Z';
    const disk = readPersistedRuns(join(root, '.ai/squawk')).map(row => ({ ...row, waits: (row.waits as Wait[]).map(wait => ({ ...wait, deadline: past })) }));
    await restart(false, disk);
    await until(() => settled(run.id, timer.id)?.phase === WAIT_PHASE.delivered);
    expect(prompted('claude', `Timer ${timer.id} fired`)).toHaveLength(1);
    expect(notes(run.id, 'automatic timer wake-up (')).toHaveLength(1);
  });
});

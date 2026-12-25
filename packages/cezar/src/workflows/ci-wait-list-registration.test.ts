import '../features/pull-requests/boot.testkit.ts';
import { WAIT_KIND, WAIT_PHASE, makeTimerWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Wait } from '@open-mercato/cezar-contract/waits';
import { WAIT_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import { seedWaits } from '../runs/run-store.testkit.ts';
import { GENERATION, identityOf, prUrl, waitRegistryFixture, type WaitRegistryFixture } from './ci-wait-registration.testkit.ts';
import { timed } from './waits.testkit.ts';
import { openedByWake } from './opened-by-wake.testkit.ts';
import { commitTurnStart } from './run/wake-ledger.ts';

// The wait list's registration policy in `WaitRegistry`: identity, duplicate deadlines, concurrent
// lookups, cancellation, the automatic-wake refusals and the capacity. Delivery to the run is on the
// real engine in `ci-wait-list-registration-engine.test.ts`.
type Fixture = WaitRegistryFixture;
const settledById = (f: Fixture, waitId: string) => f.store.getRun(f.run.id)?.lastWaits?.find(entry => entry.id === waitId);
const inputsFor = (f: Fixture, waitId: string) => f.store.getRun(f.run.id)?.agentInputs?.filter(input => input.id === waitId) ?? [];
const flushMicrotasks = async () => { for (let n = 0; n < 5; n++) await Promise.resolve(); };

describe('Wait list registration and resolution', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('identical CI registration returns the existing wait id; a different timeout is refused without changing it', async () => {
    const f = waitRegistryFixture();
    const wait = timed(await f.registerPr(12, 30));
    const again = await f.registry.registerWait(f.run.id, { kind: WAIT_KIND.pr, pr: 'https://github.com/Acme/Repo/pull/12', timeout_seconds: 30 }, 'squawk_wait', GENERATION);
    expect(again).toMatchObject({ id: wait.id, deadline: wait.deadline, timeoutSeconds: 30, until: 'checks' as const, wakeOnConflict: true });
    await expect(f.registerPr(12, 600)).rejects.toMatchObject({ code: 'duplicate_deadline', retainedWait: { id: wait.id, deadline: wait.deadline } });
    const timer = await f.registerTimer(120, 'deploy');
    expect((await f.registerTimer(120, 'deploy')).id).toBe(timer.id);
    expect((await f.registerTimer(180, 'deploy')).id).not.toBe(timer.id);
    expect(f.store.getRun(f.run.id)?.waits).toHaveLength(3);
  });

  // hearsay-tools/squawk#5866: a call on the same target is a repeat, whatever its note.
  it.each([
    ['PR', { kind: WAIT_KIND.pr, pr: prUrl(12), timeout_seconds: 30 }],
    ['process', { kind: WAIT_KIND.process, pid: process.ppid }],
  ] as const)('a repeated %s wait takes a new note, and keeps its note without one', async (_kind, request) => {
    const f = waitRegistryFixture();
    const register = async (extra: { note?: string; operation_id?: string } = {}) => (await f.tools().registerWait({ ...request, ...extra }, 'squawk_wait', new AbortController().signal)).answer;
    const first = await register({ note: 'first' });
    if (!first.ok) throw new Error(first.message);
    const noteOf = () => f.waitById(first.wait_id)?.note;
    expect(noteOf()).toBe('first');
    expect(await register({ note: 'first' })).toMatchObject({ wait_id: first.wait_id, effect: 'unchanged', deduplicated: true });
    expect(await register()).toMatchObject({ wait_id: first.wait_id, effect: 'unchanged' });
    expect(noteOf()).toBe('first');
    const operation_id = '22222222-2222-4222-8222-222222222222';
    expect(await register({ note: 'second', operation_id })).toMatchObject({ wait_id: first.wait_id, effect: 'applied', deadline: first.deadline });
    expect(noteOf()).toBe('second');
    expect(await register({ note: 'second', operation_id })).toMatchObject({ wait_id: first.wait_id, replayed: true });
    expect(await register({ note: 'third', operation_id })).toMatchObject({ ok: false, code: 'operation_conflict' });
    expect(noteOf()).toBe('second');
    expect(f.store.getRun(f.run.id)?.waits).toHaveLength(1);
    await register({ note: '' });
    expect(noteOf()).toBe('');
  });

  // A timer has no target: its note says what it is for, so a repeat never takes another timer's note.
  it('opens two timers with the same seconds and different notes in one turn, and each wake gives back its own note', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = waitRegistryFixture();
    const register = async (note?: string) => {
      const { answer } = await f.tools().registerWait({ kind: WAIT_KIND.timer, seconds: 60, ...(note === undefined ? {} : { note }) }, 'squawk_wait', new AbortController().signal);
      if (!answer.ok) throw new Error(answer.message);
      return answer;
    };
    const notes = ['check the deploy', 'read the review', undefined];
    const opened = [];
    for (const note of notes) opened.push(await register(note));
    expect(opened).toMatchObject(notes.map(() => ({ effect: 'applied', deduplicated: false })));
    expect(new Set(opened.map(answer => answer.wait_id)).size).toBe(3);
    expect(await register('read the review')).toMatchObject({ wait_id: opened[1]!.wait_id, effect: 'unchanged', deduplicated: true });
    expect(await register()).toMatchObject({ wait_id: opened[2]!.wait_id, effect: 'unchanged' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(opened.map(answer => inputsFor(f, answer.wait_id).map(input => input.text))).toEqual([
      [expect.stringContaining('fired: check the deploy.')], [expect.stringContaining('fired: read the review.')], [expect.stringContaining('fired. Continue')],
    ]);
  });

  it('gives the replaced note of a one-shot PR wait back at the wake, also after a restart', async () => {
    const f = waitRegistryFixture();
    const wait = await f.registry.registerWait(f.run.id, { kind: WAIT_KIND.pr, pr: prUrl(12), timeout_seconds: 30, note: 'first' }, 'squawk_wait', GENERATION);
    await f.registry.registerWait(f.run.id, { kind: WAIT_KIND.pr, pr: prUrl(12), timeout_seconds: 30, note: 'read the review, then merge' }, 'squawk_wait', GENERATION);
    await expect(f.registry.registerWait(f.run.id, { kind: WAIT_KIND.pr, pr: prUrl(12), timeout_seconds: 60, note: 'refused' }, 'squawk_wait', GENERATION))
      .rejects.toMatchObject({ code: 'duplicate_deadline' });
    // The new note changed the saved wait only: its one watch went on.
    expect(f.github.supervisor.watch).toHaveBeenCalledOnce();
    f.restart();
    f.engine.rearm(f.store.getRun(f.run.id)!);
    f.github.settle(12);
    await flushMicrotasks();
    expect(inputsFor(f, wait.id)).toEqual([expect.objectContaining({ text: expect.stringMatching(/^CI wait observation .*\nYour note: read the review, then merge$/s) })]);
  });

  it('two concurrent registrations of one PR keep the note of the later one', async () => {
    const f = waitRegistryFixture();
    const request = { kind: WAIT_KIND.pr, pr: prUrl(12), timeout_seconds: 30 };
    const [first, second] = await Promise.all(['first', 'second'].map(note => f.registry.registerWait(f.run.id, { ...request, note }, 'squawk_wait', GENERATION)));
    expect(second!.id).toBe(first!.id);
    expect(f.waitById(first!.id)?.note).toBe('second');
  });

  it('cancelWait on an open CI wait aborts its watch and no observation is ever enqueued, even when the watcher settles afterwards', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = waitRegistryFixture();
    const wait = await f.registerPr(12);
    const kept = await f.registerTimer(600);
    expect(f.registry.cancelWait(f.run.id, wait.id, GENERATION)).toEqual({ cancelled: true });
    expect(f.github.aborted(12)).toBe(true);
    expect(settledById(f, wait.id)?.phase).toBe('cancelled');
    f.github.settle(12);
    await flushMicrotasks();
    expect(inputsFor(f, wait.id)).toEqual([]);
    expect(f.registry.cancelWait(f.run.id, wait.id, GENERATION)).toEqual({ cancelled: false, code: 'not_found' });
    expect(f.waitById(kept.id)?.phase).toBe('open');
    // The tool answer lists what is still open.
    const answer = await f.tools().cancelWait({ wait_id: kept.id }, new AbortController().signal);
    expect(answer).toEqual({ cancelled: true, wait_id: kept.id, open_waits: [] });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(inputsFor(f, kept.id)).toEqual([]);
    expect(settledById(f, kept.id)?.phase).toBe('cancelled');
  });

  it('two concurrent squawk_wait ci calls for different PRs both register', async () => {
    const f = waitRegistryFixture();
    let release!: () => void;
    const lookupGate = new Promise<void>(resolve => { release = resolve; });
    f.github.supervisor.resolve.mockImplementation(async url => { await lookupGate; return identityOf(url); });
    const pending = Promise.all([f.registerPr(12), f.registerPr(13)]);
    expect(f.github.supervisor.resolve).toHaveBeenCalledTimes(2);
    release();
    const [first, second] = await pending;
    expect(first.id).not.toBe(second.id);
    expect(f.store.getRun(f.run.id)?.waits?.map(wait => wait.kind === 'pr' ? wait.prNumber : undefined)).toEqual([12, 13]);
  });

  it('timer refuses wake_budget_spent once the run spent its automatic wakes', async () => {
    const f = waitRegistryFixture();
    f.store.updateRun(f.run.id, { automaticWakes: 40 });
    await expect(f.registerTimer()).rejects.toMatchObject({ code: 'wake_budget_spent' });
    await expect(f.registerPr(12)).resolves.toMatchObject({ kind: WAIT_KIND.pr });
  });

  it('timer refuses wake_budget_spent in the turn that the last permitted timer opened (hearsay-tools/squawk#188)', async () => {
    const f = waitRegistryFixture();
    f.store.updateRun(f.run.id, { wakeLimit: 2, timerWakes: 1 });
    const opener = makeTimerWait({ phase: WAIT_PHASE.resolved });
    seedWaits(f.store, f.run.id, { waits: [opener] });
    await expect(f.registerTimer(60)).resolves.toMatchObject({ kind: WAIT_KIND.timer });
    // The wake is charged when its opening turn ends; until then it is only reserved.
    f.active.set(f.run.id, openedByWake(f.state, [opener.id]));
    await expect(f.registerTimer(120)).rejects.toMatchObject({ code: 'wake_budget_spent' });
    await expect(f.registerPr(12)).resolves.toMatchObject({ kind: WAIT_KIND.pr });
  });

  it('process registers in the turn that a timer opened after the other automatic turns were used up (hearsay-tools/squawk#188)', async () => {
    const f = waitRegistryFixture();
    f.store.updateRun(f.run.id, { wakeLimit: 100, automaticWakes: 40 });
    const opener = makeTimerWait({ phase: WAIT_PHASE.resolved });
    seedWaits(f.store, f.run.id, { waits: [opener] });
    // A process that ended registers and resolves at once, so no watch stays open.
    const { pid } = spawnSync('true');
    const registerProcess = async () => (await f.tools().registerWait({ kind: WAIT_KIND.process, pid, timeout_seconds: 60 }, 'squawk_wait', new AbortController().signal)).answer;
    await expect(registerProcess()).resolves.toMatchObject({ ok: false, code: 'wake_budget_spent' });
    commitTurnStart(f.store, f.run.id, [opener.id]);
    f.active.set(f.run.id, openedByWake(f.state, [opener.id]));
    await expect(registerProcess()).resolves.toMatchObject({ ok: true });
  });

  it('registration refuses capacity at 16 open waits', async () => {
    const f = waitRegistryFixture();
    const opened: Wait[] = [];
    for (let n = 0; n < WAIT_LIMIT; n++) opened.push(await f.registerTimer(60 + n));
    await expect(f.registerTimer(600)).rejects.toMatchObject({ code: 'capacity' });
    await expect(f.registerPr(12)).rejects.toMatchObject({ code: 'capacity' });
    const answer = await f.tools().registerWait({ kind: WAIT_KIND.timer, seconds: 600 }, 'squawk_wait', new AbortController().signal);
    expect(answer.answer).toMatchObject({ ok: false, code: 'capacity' });
    expect(answer.answer.open_waits).toHaveLength(WAIT_LIMIT);
    // Only open waits count, as the store counts them: a resolved one frees its place. The timer's
    // deadline settles it through the engine, as its fired timer does.
    f.engine.settleWait(f.run.id, opened[0]!.id);
    expect(f.waitById(opened[0]!.id)?.phase).not.toBe('open');
    await expect(f.registerPr(12)).resolves.toMatchObject({ kind: WAIT_KIND.pr });
  });
});

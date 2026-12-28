import { describe, expect, it } from 'vitest';
import { activityToolSchema } from '@open-mercato/cezar-contract/activity';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { UiEvent, UiToolItem } from '../../core/ui-events.ts';
import { publishRunWrite, snapshotRun } from '../../runs/lifecycle.ts';
import type { RunRecord } from '../../runs/store.ts';
import { CountedLifecycle } from '../../runs/counted-lifecycle.testkit.ts';
import { ToolActivityTracker } from './tool-activity.ts';

const T0 = Date.parse('2026-11-05T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const RUN = 'run-1';
/** The contract's tool statuses, named through the schema. */
const TOOL_STATUS = activityToolSchema.shape.status.enum;

function tool(id: string, over: Partial<UiToolItem> = {}): UiToolItem {
  return { kind: 'tool', id, name: 'Bash', toolKind: 'execute', title: `Ran ${id}`, status: TOOL_STATUS.running, ...over };
}
const started = (item: UiToolItem): UiEvent => ({ type: 'item.started', item });
const updated = (item: UiToolItem): UiEvent => ({ type: 'item.updated', item });
const completed = (item: UiToolItem): UiEvent => ({ type: 'item.completed', item });
/** Each tracker's own store: `see` publishes through it. */
const stores = new WeakMap<ToolActivityTracker, ReturnType<typeof fakeStore>>();
/** One event of `runId`, as the tracker's own store publishes it. */
const see = (tracked: ToolActivityTracker, runId: string, event: UiEvent) => stores.get(tracked)!.emit(runId, event);

/** A tracker on a clock the test moves, attached to a store whose runs are running. */
function tracker() {
  const clock = { now: T0 };
  const tracked = new ToolActivityTracker({ now: () => clock.now });
  const store = fakeStore();
  tracked.attach(store);
  stores.set(tracked, store);
  return { clock, tracked, read: (at = clock.now) => tracked.read(RUN, at) };
}

/**
 * A run store as the tracker sees it: run changes and events published to its lifecycle, and each
 * run's current record (running until a run change says otherwise). It publishes events as given:
 * a real store has redacted them already.
 */
function fakeStore() {
  const statuses = new Map<string, RunRecord['status']>();
  const lifecycle = new CountedLifecycle();
  const record = (id: string) => makeRunRecord({ id, status: statuses.get(id) ?? RUN_STATUS.running });
  let seq = 0;
  return {
    lifecycle,
    getRun: record,
    /** One event of the run, as the store publishes it; `synthetic` when Squawk wrote it. */
    emit(runId: string, event: UiEvent, synthetic?: true) {
      lifecycle.publish('run.event', { runId, event: { ...event, seq: ++seq, ts: iso(T0) }, ...(synthetic ? { synthetic } : {}) });
    },
    /** One write of the run that sets `status`, as the store publishes it. */
    change(id: string, status: RunRecord['status']) {
      const before = snapshotRun(record(id));
      statuses.set(id, status);
      publishRunWrite(lifecycle, record(id), before);
    },
    delete: (runId: string) => lifecycle.publish('run.deleted', { runId }),
    close: () => lifecycle.publish('store.closed', {}),
  };
}
const zeros = () => Array.from({ length: 30 }, () => 0);
const rateWith = (counts: Record<number, number>) => zeros().map((zero, index) => counts[index] ?? zero);

describe('ToolActivityTracker', () => {
  it('knows nothing about a run that ran no tool, and ignores events that are not tool items', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, { type: 'item.started', item: { kind: 'message', id: 'm', role: 'assistant', text: 'hi' } } as UiEvent);
    see(tracked, RUN, { type: 'item.completed', item: { kind: 'hook', id: 'h', event: 'Stop', status: TOOL_STATUS.completed, entries: [] } });
    see(tracked, RUN, { type: 'item.delta', itemId: 'x', field: 'output', delta: 'out' });
    expect(read()).toBeUndefined();
  });

  it('records a started tool and counts it once in the current second', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    see(tracked, RUN, { type: 'item.delta', itemId: 'a', field: 'output', delta: 'x' });
    expect(read()).toEqual({ tool: { title: 'Ran a', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0) }, rate: rateWith({ 29: 1 }) });
  });

  it.each([TOOL_STATUS.completed, TOOL_STATUS.failed, TOOL_STATUS.declined])('ends the latest tool when it is %s, without counting it again', (status) => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    clock.now += 2_500;
    see(tracked, RUN, completed(tool('a', { status })));
    expect(read()).toEqual({
      tool: { title: 'Ran a', toolKind: 'execute', status, startedAt: iso(T0), endedAt: iso(T0 + 2_500) },
      rate: rateWith({ 27: 1 }),
    });
  });

  it('ends the latest tool on an update to a terminal status, and ignores its later completion', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    clock.now += 1_000;
    see(tracked, RUN, updated(tool('a', { status: TOOL_STATUS.failed })));
    clock.now += 1_000;
    see(tracked, RUN, completed(tool('a', { status: TOOL_STATUS.failed })));
    expect(read()?.tool).toMatchObject({ status: TOOL_STATUS.failed, endedAt: iso(T0 + 1_000) });
    expect(read()?.rate.reduce((sum, count) => sum + count, 0)).toBe(1);
  });

  it('counts a tool first seen at its completion once, with startedAt and endedAt at that event', () => {
    const { clock, tracked, read } = tracker();
    clock.now += 400;
    see(tracked, RUN, completed(tool('a', { status: TOOL_STATUS.completed, toolKind: 'edit', title: 'Edited a.ts' })));
    expect(read()).toEqual({
      tool: { title: 'Edited a.ts', toolKind: 'edit', status: TOOL_STATUS.completed, startedAt: iso(T0 + 400), endedAt: iso(T0 + 400) },
      rate: rateWith({ 29: 1 }),
    });
  });

  it('takes a non-terminal update’s title and status, and does not count it again', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, started(tool('a', { status: TOOL_STATUS.pending, title: 'Bash' })));
    see(tracked, RUN, updated(tool('a', { status: TOOL_STATUS.running, title: 'Ran npm test' })));
    expect(read()).toEqual({ tool: { title: 'Ran npm test', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0) }, rate: rateWith({ 29: 1 }) });
  });

  it('takes a title that arrives only with the completion, and keeps the last one when the completion carries none', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, started(tool('a', { toolKind: 'edit', title: 'Edit' })));
    see(tracked, RUN, completed(tool('a', { toolKind: 'edit', status: TOOL_STATUS.completed, title: 'Edited src/a.ts' })));
    expect(read()?.tool?.title).toBe('Edited src/a.ts');

    see(tracked, RUN, started(tool('b', { title: 'Ran ls' })));
    see(tracked, RUN, completed(tool('b', { status: TOOL_STATUS.completed, title: '' })));
    expect(read()?.tool).toMatchObject({ title: 'Ran ls', status: TOOL_STATUS.completed });
  });

  it('shows a second tool that starts before the first ends; the first one’s events change nothing', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    clock.now += 300;
    see(tracked, RUN, started(tool('b', { toolKind: 'read', title: 'Read b.ts' })));
    clock.now += 300;
    see(tracked, RUN, updated(tool('a', { title: 'Ran something else' })));
    see(tracked, RUN, completed(tool('a', { status: TOOL_STATUS.failed })));
    expect(read()).toEqual({ tool: { title: 'Read b.ts', toolKind: 'read', status: TOOL_STATUS.running, startedAt: iso(T0 + 300) }, rate: rateWith({ 29: 2 }) });
  });

  it('shifts the ring across idle seconds, oldest first', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    see(tracked, RUN, started(tool('b')));
    clock.now += 3_000;
    see(tracked, RUN, started(tool('c')));
    clock.now += 5_000;
    expect(read()?.rate).toEqual(rateWith({ 21: 2, 24: 1 }));
    // A read at the same second shifts nothing more.
    expect(read()?.rate).toEqual(rateWith({ 21: 2, 24: 1 }));
    expect(read(T0 + 29_999)?.rate).toEqual(rateWith({ 0: 2, 3: 1 }));
  });

  it('empties the ring after more than 30 idle seconds, and keeps the latest tool', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    expect(read(T0 + 30_000)?.rate).toEqual(zeros());
    clock.now += 95_000;
    see(tracked, RUN, started(tool('b')));
    expect(read()).toMatchObject({ tool: { title: 'Ran b', startedAt: iso(T0 + 95_000) }, rate: rateWith({ 29: 1 }) });
  });

  it('never counts a background subagent; a spawn call that turns background has ended', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('agent', { name: 'Agent', toolKind: 'task', title: 'Agent: research' })));
    clock.now += 1_000;
    see(tracked, RUN, updated(tool('agent', { name: 'Agent', toolKind: 'task', title: 'Agent: research', background: true })));
    see(tracked, RUN, started(tool('spawn', { toolKind: 'task', title: 'Task: child', background: true })));
    clock.now += 1_000;
    see(tracked, RUN, completed(tool('agent', { name: 'Agent', toolKind: 'task', title: 'Agent: research', status: TOOL_STATUS.completed, background: true })));
    expect(read()).toEqual({
      tool: { title: 'Agent: research', toolKind: 'task', status: TOOL_STATUS.completed, startedAt: iso(T0), endedAt: iso(T0 + 1_000) },
      rate: rateWith({ 27: 1 }),
    });
  });

  it('ignores a later event of a completed tool, but takes a new title of the latest one', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    clock.now += 1_000;
    see(tracked, RUN, completed(tool('a', { status: TOOL_STATUS.completed })));
    clock.now += 1_000;
    see(tracked, RUN, completed(tool('a', { status: TOOL_STATUS.failed, title: 'Ran a, final' })));
    see(tracked, RUN, started(tool('a', { title: 'Ran a, final' })));
    expect(read()).toEqual({
      tool: { title: 'Ran a, final', toolKind: 'execute', status: TOOL_STATUS.completed, startedAt: iso(T0), endedAt: iso(T0 + 1_000) },
      rate: rateWith({ 27: 1 }),
    });
  });

  it('remembers the last 64 completed tool ids, and forgets the oldest', () => {
    const { tracked, read } = tracker();
    const ids = Array.from({ length: 65 }, (_, index) => `t${index}`);
    for (const id of ids) see(tracked, RUN, completed(tool(id, { status: TOOL_STATUS.completed })));
    const calls = () => read()!.rate.reduce((sum, count) => sum + count, 0);
    expect(calls()).toBe(65);
    // t1 is still remembered: its repeat changes nothing.
    see(tracked, RUN, completed(tool('t1', { status: TOOL_STATUS.completed })));
    expect(calls()).toBe(65);
    expect(read()!.tool!.title).toBe('Ran t64');
    // t0 fell out of the memory: its repeat reads as a new call.
    see(tracked, RUN, completed(tool('t0', { status: TOOL_STATUS.completed })));
    expect(calls()).toBe(66);
  });

  it('clamps the title to 160 characters, never inside a surrogate pair', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, started(tool('a', { title: `${'x'.repeat(159)}😀 and more` })));
    const shown = read()!.tool!;
    expect(shown.title).toBe('x'.repeat(159));
    expect(activityToolSchema.parse(shown)).toEqual(shown);
    see(tracked, RUN, started(tool('b', { title: 'y'.repeat(400) })));
    expect(read()!.tool!.title).toBe('y'.repeat(160));
  });

  it('keeps runs apart', () => {
    const { tracked, read } = tracker();
    see(tracked, 'other', started(tool('a', { title: 'Ran elsewhere' })));
    expect(read()).toBeUndefined();
    expect(tracked.read('other', T0)?.tool?.title).toBe('Ran elsewhere');
  });

  it('drops a run when it settles or is deleted, on the run change itself; a live change keeps it', () => {
    const { tracked } = tracker();
    const store = fakeStore();
    tracked.attach(store);
    for (const id of ['settles', 'waits', 'deleted']) store.emit(id, started(tool('a')));

    store.change('waits', RUN_STATUS.waiting);
    store.change('settles', RUN_STATUS.review);
    store.delete('deleted');
    expect(['settles', 'waits', 'deleted'].map((id) => tracked.output(id) !== undefined)).toEqual([false, true, false]);
    expect(['settles', 'waits', 'deleted'].map((id) => tracked.read(id, T0) !== undefined)).toEqual([false, true, false]);
  });

  it('prunes an entry after 60 s with no event once its latest tool has ended', () => {
    const { clock, tracked, read } = tracker();
    see(tracked, RUN, started(tool('a')));
    clock.now += 1_000;
    see(tracked, RUN, completed(tool('a', { status: TOOL_STATUS.completed })));
    expect(read(T0 + 1_000 + 59_999)?.tool).toMatchObject({ title: 'Ran a', status: TOOL_STATUS.completed });
    expect(read(T0 + 1_000 + 60_000)).toBeUndefined();
    // The prune is final: a later read finds nothing either.
    expect(read(T0 + 1_000)).toBeUndefined();
  });

  it('keeps a running tool older than 60 s', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, started(tool('a', { title: 'Ran the full test suite' })));
    expect(read(T0 + 10 * 60_000)).toEqual({
      tool: { title: 'Ran the full test suite', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0) }, rate: zeros(),
    });
  });

  it('prunes other runs’ idle entries when an event arrives, with no read of them', () => {
    const { clock, tracked } = tracker();
    see(tracked, 'idle', completed(tool('a', { status: TOOL_STATUS.completed })));
    see(tracked, 'busy', started(tool('a')));
    clock.now += 60_000;
    see(tracked, RUN, started(tool('b')));
    // A read at T0 would not prune on its own: only the sweep can have removed the idle entry.
    expect(tracked.read('idle', T0)).toBeUndefined();
    expect(tracked.read('busy', T0)).toBeDefined();
  });

  it('tracks a run afresh once the store reports it live again (a resume)', () => {
    const { clock, tracked, read } = tracker();
    const store = fakeStore();
    tracked.attach(store);
    store.emit(RUN, started(tool('a')));
    store.change(RUN, RUN_STATUS.review);
    store.change(RUN, RUN_STATUS.running);
    clock.now += 2_000;
    store.emit(RUN, started(tool('b', { title: 'Ran b after resume' })));
    expect(read()).toEqual({ tool: { title: 'Ran b after resume', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0 + 2_000) }, rate: rateWith({ 29: 1 }) });
  });

  it('shows no tool from before a resume: a late tool start after a stop is cleared when the run turns live', () => {
    const { clock, tracked, read } = tracker();
    const store = fakeStore();
    tracked.attach(store);
    // Stopped before its first tool; its session still reports a tool that never completes.
    store.change(RUN, RUN_STATUS.cancelled);
    store.emit(RUN, started(tool('late', { title: 'Ran late' })));
    expect(read()).toBeUndefined();
    // A running tool is never pruned: the marked entry outlives 60 s and another run's sweep.
    clock.now += 120_000;
    store.emit('other', started(tool('a')));

    store.change(RUN, RUN_STATUS.running);
    expect(read()).toBeUndefined();
    store.emit(RUN, started(tool('new', { title: 'Ran after resume' })));
    expect(read()).toEqual({ tool: { title: 'Ran after resume', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0 + 120_000) }, rate: rateWith({ 29: 1 }) });
  });

  it('marks a late tool start long after the stop, so a resume still shows no tool until a new event', () => {
    const { clock, tracked, read } = tracker();
    const store = fakeStore();
    tracked.attach(store);
    store.emit(RUN, started(tool('a')));
    store.emit(RUN, completed(tool('a', { status: TOOL_STATUS.completed })));
    store.change(RUN, RUN_STATUS.cancelled);
    // 61 s later the stop marker has idled out; another run's event sweeps it away.
    clock.now += 61_000;
    store.emit('other', started(tool('x')));
    store.emit(RUN, started(tool('late', { title: 'Ran late' })));
    expect(read()).toBeUndefined();

    store.change(RUN, RUN_STATUS.running);
    expect(read()).toBeUndefined();
    clock.now += 1_000;
    store.emit(RUN, started(tool('new', { title: 'Ran after resume' })));
    expect(read()).toEqual({ tool: { title: 'Ran after resume', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0 + 62_000) }, rate: rateWith({ 29: 1 }) });
  });

  it('keeps a live run’s entry on a live run change, and hides a stopped run’s event after its marker idled out', () => {
    const { clock, tracked, read } = tracker();
    const store = fakeStore();
    tracked.attach(store);
    store.emit(RUN, started(tool('a')));
    store.change(RUN, RUN_STATUS.waiting);
    expect(read()?.tool?.title).toBe('Ran a');

    store.change('stopped', RUN_STATUS.done);
    clock.now += 60_000;
    store.emit(RUN, completed(tool('a', { status: TOOL_STATUS.completed })));
    // The sweep pruned the idle marker; the run is still stopped, so a much later event creates an
    // entry marked stopped again, which read() never shows.
    store.emit('stopped', completed(tool('b', { status: TOOL_STATUS.completed, title: 'Ran b' })));
    expect(tracked.read('stopped', clock.now)).toBeUndefined();
  });

  it('reads the run as it stands now when an older snapshot of it arrives last, and a conflict’s record as given', () => {
    const { tracked, read } = tracker();
    const store = fakeStore();
    tracked.attach(store);
    store.emit(RUN, started(tool('a')));
    // The outer write's snapshot says review; a nested write already made the run live again.
    const stale = makeRunRecord({ id: RUN, status: RUN_STATUS.review });
    store.lifecycle.publish('run.updated', { run: stale, before: snapshotRun(stale) });
    expect(read()?.tool?.title).toBe('Ran a');
    store.lifecycle.publish('run.updated', { run: stale, before: snapshotRun(stale), source: 'conflict' });
    expect(read()).toBeUndefined();
  });

  it.each(['detach', 'store close'] as const)('drops only the runs of a store on its %s, stops listening, and ignores its later events', (how) => {
    const { tracked } = tracker();
    const store = fakeStore();
    const other = fakeStore();
    tracked.attach(other);
    const detach = tracked.attach(store);
    // Interleaved stores: each run's entry belongs to the store whose event made it.
    store.emit('mine', started(tool('a')));
    other.emit('theirs', started(tool('a')));
    store.emit('mine', completed(tool('a', { status: TOOL_STATUS.completed })));

    if (how === 'detach') detach();
    else store.close();
    store.emit('mine', started(tool('b')));
    store.change('theirs', RUN_STATUS.done);
    expect(tracked.read('mine', T0)).toBeUndefined();
    expect(tracked.read('theirs', T0)).toBeDefined();
    expect(store.lifecycle.subscriptions).toBe(0);
    expect(other.lifecycle.subscriptions).toBe(1);
    // A second detach, or a close after it, changes nothing.
    detach();
    store.close();
    expect(tracked.read('theirs', T0)).toBeDefined();
  });

  it('never counts a declined end Squawk wrote for a dead session; a declined end the session sent ends the tool', () => {
    const { clock, tracked, read } = tracker();
    const store = stores.get(tracked)!;
    see(tracked, RUN, started(tool('a')));
    clock.now += 1_000;
    // A restart or a stopped wait closes the item for the dead session: no call, no end.
    store.emit(RUN, completed(tool('a', { status: TOOL_STATUS.declined })), true);
    store.emit(RUN, completed(tool('ghost', { status: TOOL_STATUS.declined, title: 'Ran ghost' })), true);
    expect(read()).toEqual({ tool: { title: 'Ran a', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(T0) }, rate: rateWith({ 28: 1 }) });
    // The same end from the session is genuine: the owner refused the call.
    store.emit(RUN, completed(tool('a', { status: TOOL_STATUS.declined })));
    expect(read()).toEqual({
      tool: { title: 'Ran a', toolKind: 'execute', status: TOOL_STATUS.declined, startedAt: iso(T0), endedAt: iso(T0 + 1_000) },
      rate: rateWith({ 28: 1 }),
    });
  });

  it('clamps the store’s already redacted title and never counts another store event', () => {
    const { tracked, read } = tracker();
    see(tracked, RUN, started(tool('a', { title: `${'x'.repeat(150)}[REDACTED] tail` })));
    expect(read()!.tool!.title).toBe(`${'x'.repeat(150)}[REDACTED]`);
    stores.get(tracked)!.emit(RUN, { type: 'turn.completed' } as UiEvent);
    stores.get(tracked)!.emit(RUN, { type: 'item.started' } as unknown as UiEvent);
    expect(read()!.rate.reduce((sum, count) => sum + count, 0)).toBe(1);
  });
});

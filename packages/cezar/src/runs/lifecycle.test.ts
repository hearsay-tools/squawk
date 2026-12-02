import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord, NOW, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait, makePeerWait, makeTimerWait, makeWorkerWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { RunEvent } from '@open-mercato/cezar-contract';
import { publishRunWrite, RunLifecycle, snapshotRun, type RunLifecycleEvents, type RunLifecycleHandlers } from './lifecycle.ts';

/**
 * The run lifecycle with no run store (.ai/specs/2026-11-21-run-lifecycle-and-store-ports.md § The
 * lifecycle): a test builds a `RunLifecycle`, subscribes and publishes the events of one run.
 */

afterEach(() => vi.restoreAllMocks());

/** Every handler of `handlers` that records `<label>:<type>` in `log`. */
function recording(log: string[], label = 'a'): RunLifecycleHandlers {
  return {
    'run.created': ({ run }) => { log.push(`${label}:run.created:${run.status}`); },
    'run.updated': ({ run, before, source }) => { log.push(`${label}:run.updated:${before.status}->${run.status}${source ? `:${source}` : ''}`); },
    'run.status-changed': ({ exit, from, to }) => { log.push(`${label}:run.status-changed:${exit}:${from}->${to}`); },
    'run.deleted': ({ runId }) => { log.push(`${label}:run.deleted:${runId}`); },
    'run.event': ({ event }) => { log.push(`${label}:run.event:${event.type}`); },
    'store.closed': () => { log.push(`${label}:store.closed`); },
  };
}

const lifecycleEvent = (seq: number): RunEvent => ({ type: 'lifecycle', message: 'run cancelled', seq, ts: '2026-11-21T10:00:00.000Z' } as RunEvent);

describe('RunLifecycle', () => {
  it('delivers the events of one run in order', () => {
    const lifecycle = new RunLifecycle();
    const log: string[] = [];
    lifecycle.subscribe(recording(log));
    const queued = makeRunRecord({ status: RUN_STATUS.queued });
    publishRunWrite(lifecycle, queued, undefined);
    const running = { ...queued, status: RUN_STATUS.running };
    publishRunWrite(lifecycle, running, snapshotRun(queued), undefined, 'start');
    const cancelled = { ...running, status: RUN_STATUS.cancelled };
    publishRunWrite(lifecycle, cancelled, snapshotRun(running), undefined, 'cancel');
    lifecycle.publish('run.event', { runId: queued.id, event: lifecycleEvent(1) });
    lifecycle.publish('run.deleted', { runId: queued.id });
    lifecycle.publish('store.closed', {});
    expect(log).toEqual([
      'a:run.created:queued',
      'a:run.updated:queued->running',
      'a:run.status-changed:start:queued->running',
      'a:run.updated:running->cancelled',
      'a:run.status-changed:cancel:running->cancelled',
      'a:run.event:lifecycle',
      `a:run.deleted:${queued.id}`,
      'a:store.closed',
    ]);
  });

  it('publishes no status change when the status stayed, and a patch or a conflict without an exit', () => {
    const lifecycle = new RunLifecycle();
    const log: string[] = [];
    lifecycle.subscribe(recording(log));
    const run = makeRunRecord({ status: RUN_STATUS.running });
    publishRunWrite(lifecycle, { ...run, title: 'renamed' }, snapshotRun(run), 'live-release');
    publishRunWrite(lifecycle, { ...run, status: RUN_STATUS.done }, snapshotRun(run));
    publishRunWrite(lifecycle, { ...run, status: RUN_STATUS.failed }, snapshotRun(run), 'conflict', 'fail');
    expect(log).toEqual([
      'a:run.updated:running->running:live-release',
      'a:run.updated:running->done',
      'a:run.status-changed:patch:running->done',
      'a:run.updated:running->failed:conflict',
      'a:run.status-changed:conflict:running->failed',
    ]);
  });

  it('reports the status of this write, not one a nested write set during run.updated', () => {
    const lifecycle = new RunLifecycle();
    const log: string[] = [];
    const run = makeRunRecord({ status: RUN_STATUS.queued });
    const before = snapshotRun(run);
    run.title = 'renamed';
    // A listener that starts the run: a nested write changes the held record and publishes its own change.
    lifecycle.subscribe({ 'run.updated': ({ run: held }) => {
      if (held.status !== RUN_STATUS.queued) return;
      const nestedBefore = snapshotRun(held);
      held.status = RUN_STATUS.running;
      publishRunWrite(lifecycle, held, nestedBefore, undefined, 'start');
    } });
    lifecycle.subscribe(recording(log));
    publishRunWrite(lifecycle, run, before);
    expect(log).toEqual([
      'a:run.updated:queued->running',
      'a:run.status-changed:start:queued->running',
      'a:run.updated:queued->running',
    ]);
  });

  it('keeps the outer transition when a nested write moves the status again during run.updated', () => {
    const lifecycle = new RunLifecycle();
    const log: string[] = [];
    const run = makeRunRecord({ status: RUN_STATUS.queued });
    const before = snapshotRun(run);
    run.status = RUN_STATUS.running;
    lifecycle.subscribe({ 'run.updated': ({ run: held }) => {
      if (held.status !== RUN_STATUS.running) return;
      const nestedBefore = snapshotRun(held);
      held.status = RUN_STATUS.waiting;
      publishRunWrite(lifecycle, held, nestedBefore, undefined, 'park');
    } });
    lifecycle.subscribe(recording(log));
    publishRunWrite(lifecycle, run, before, undefined, 'start');
    expect(log).toEqual([
      'a:run.updated:running->waiting',
      'a:run.status-changed:park:running->waiting',
      'a:run.updated:queued->waiting',
      'a:run.status-changed:start:queued->running',
    ]);
  });

  it('calls listeners in subscription order, and logs a throwing listener with its event type and run id', () => {
    const lifecycle = new RunLifecycle();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log: string[] = [];
    lifecycle.subscribe(recording(log, 'first'));
    lifecycle.subscribe({ 'run.deleted': () => { throw new Error('listener broke'); } });
    lifecycle.subscribe(recording(log, 'third'));
    lifecycle.publish('run.deleted', { runId: 'run-1' });
    expect(log).toEqual(['first:run.deleted:run-1', 'third:run.deleted:run-1']);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toContain('run.deleted');
    expect(error.mock.calls[0]![0]).toContain('run-1');
    expect(error.mock.calls[0]![0]).toContain('listener broke');
  });

  it('does not await a listener\'s promise, and logs its rejection', async () => {
    const lifecycle = new RunLifecycle();
    const logged = new Promise<string>((resolve) => {
      vi.spyOn(console, 'error').mockImplementation((message: string) => resolve(message));
    });
    const log: string[] = [];
    let settle!: () => void;
    const pending = new Promise<void>((resolve) => { settle = resolve; });
    lifecycle.subscribe({ 'run.event': async ({ runId }) => { await pending; throw new Error(`late failure ${runId}`); } });
    lifecycle.subscribe(recording(log));
    lifecycle.publish('run.event', { runId: 'run-2', event: lifecycleEvent(1) });
    // The second listener ran while the first one's promise is still pending.
    expect(log).toEqual(['a:run.event:lifecycle']);
    settle();
    const message = await logged;
    expect(message).toContain('run.event');
    expect(message).toContain('run-2');
    expect(message).toContain('late failure run-2');
  });

  it('delivers a nested publish at once, before the outer delivery continues', () => {
    const lifecycle = new RunLifecycle();
    const log: string[] = [];
    lifecycle.subscribe({
      'run.deleted': ({ runId }) => {
        log.push(`outer-first:${runId}`);
        if (runId === 'outer') lifecycle.publish('run.deleted', { runId: 'nested' });
      },
    });
    lifecycle.subscribe({ 'run.deleted': ({ runId }) => { log.push(`outer-second:${runId}`); } });
    lifecycle.publish('run.deleted', { runId: 'outer' });
    expect(log).toEqual(['outer-first:outer', 'outer-first:nested', 'outer-second:nested', 'outer-second:outer']);
  });

  it('stops delivering to an unsubscribed listener, also one removed during a delivery', () => {
    const lifecycle = new RunLifecycle();
    const log: string[] = [];
    let unsubscribeSecond = () => {};
    const unsubscribeFirst = lifecycle.subscribe({ 'run.deleted': ({ runId }) => { log.push(`first:${runId}`); unsubscribeSecond(); } });
    unsubscribeSecond = lifecycle.subscribe({ 'run.deleted': ({ runId }) => { log.push(`second:${runId}`); } });
    lifecycle.publish('run.deleted', { runId: 'one' });
    unsubscribeFirst();
    unsubscribeFirst();
    lifecycle.publish('run.deleted', { runId: 'two' });
    expect(log).toEqual(['first:one']);
  });

  it('gives a subscriber no replay of earlier events', () => {
    const lifecycle = new RunLifecycle();
    lifecycle.publish('run.deleted', { runId: 'earlier' });
    const log: string[] = [];
    lifecycle.subscribe(recording(log));
    expect(log).toEqual([]);
  });

  it('publishes run.attention-changed once after run.updated and run.status-changed, never on run.created or live-release', () => {
    const lifecycle = new RunLifecycle();
    const order: string[] = [];
    const attentionEvents: RunLifecycleEvents['run.attention-changed'][] = [];
    lifecycle.subscribe({
      'run.created': () => { order.push('run.created'); },
      'run.updated': () => { order.push('run.updated'); },
      'run.status-changed': () => { order.push('run.status-changed'); },
      'run.attention-changed': (event) => { order.push('run.attention-changed'); attentionEvents.push(event); },
    });
    const queued = makeRunRecord({ status: RUN_STATUS.queued });
    publishRunWrite(lifecycle, queued, undefined);
    expect(attentionEvents).toHaveLength(0);

    const running = { ...queued, status: RUN_STATUS.running };
    publishRunWrite(lifecycle, running, snapshotRun(queued), undefined, 'start');
    expect(order).toEqual(['run.created', 'run.updated', 'run.status-changed', 'run.attention-changed']);
    expect(attentionEvents).toHaveLength(1);
    expect(attentionEvents[0]).toMatchObject({
      previous: { attention: { rung: 'queued' }, waitingOnKind: undefined, webhookState: undefined, asksQuestion: false },
      current: { attention: { rung: 'running' }, waitingOnKind: undefined, webhookState: 'running', asksQuestion: false },
    });

    // Unrelated update (same rung, webhookState, asksQuestion): silent.
    publishRunWrite(lifecycle, { ...running, title: 'renamed' }, snapshotRun(running));
    expect(attentionEvents).toHaveLength(1);

    // live-release is always silent, even if status or waits differ.
    publishRunWrite(lifecycle, { ...running, status: RUN_STATUS.waiting }, snapshotRun(running), 'live-release');
    expect(attentionEvents).toHaveLength(1);
  });

  it('publishes run.attention-changed once on same-rung webhookState and asksQuestion transitions', () => {
    const lifecycle = new RunLifecycle();
    const attentionEvents: RunLifecycleEvents['run.attention-changed'][] = [];
    lifecycle.subscribe({ 'run.attention-changed': (event) => { attentionEvents.push(event); } });

    const workerWait = makeWorkerWait({ id: '00000000-0000-4000-8000-000000000001', workerIds: ['00000000-0000-4000-8000-000000000011'] });
    const peerWait = makePeerWait({ id: '00000000-0000-4000-8000-000000000002', peerIds: ['00000000-0000-4000-8000-000000000022'] });
    const waitingWorkers = makeRunRecord({ status: RUN_STATUS.waiting, waits: [workerWait] });
    const waitingPeers = { ...waitingWorkers, waits: [peerWait] };
    publishRunWrite(lifecycle, waitingPeers, snapshotRun(waitingWorkers));
    expect(attentionEvents).toHaveLength(1);
    expect(attentionEvents[0]!.previous.attention.rung).toBe('waiting-on-workers');
    expect(attentionEvents[0]!.current.attention.rung).toBe('waiting-on-workers');
    expect(attentionEvents[0]!.previous.webhookState).toBe('waiting-workers');
    expect(attentionEvents[0]!.current.webhookState).toBe('waiting-other');
    expect(attentionEvents[0]!.previous.waitingOnKind).toBe('workers');
    expect(attentionEvents[0]!.current.waitingOnKind).toBe('peers');

    const timerWait = makeTimerWait({ id: '00000000-0000-4000-8000-000000000003' });
    const pluginWait = {
      id: '00000000-0000-4000-8000-000000000004', kind: WAIT_KIND.plugin, pluginKind: 'custom',
      source: WAIT_SOURCE.agent, via: WAIT_VIA.cezar_wait, registeredAt: NOW,
      phase: WAIT_PHASE.open, turnId: 'turn-1', summary: 'waiting', payload: {},
    };
    const waitingTimer = makeRunRecord({ status: RUN_STATUS.waiting, waits: [timerWait] });
    const waitingPlugin = { ...waitingTimer, waits: [pluginWait] };
    publishRunWrite(lifecycle, waitingPlugin, snapshotRun(waitingTimer));
    expect(attentionEvents).toHaveLength(2);
    expect(attentionEvents[1]!.previous.attention.rung).toBe('monitoring');
    expect(attentionEvents[1]!.current.attention.rung).toBe('monitoring');
    expect(attentionEvents[1]!.previous.webhookState).toBe('waiting-timer');
    expect(attentionEvents[1]!.current.webhookState).toBe('waiting-other');

    const plainWaiting = makeRunRecord({ status: RUN_STATUS.waiting, waits: [] });
    const askedWaiting = {
      ...plainWaiting,
      waits: [makeHumanWait({ id: '00000000-0000-4000-8000-000000000005', via: WAIT_VIA.cezar_ask })],
    };
    publishRunWrite(lifecycle, askedWaiting, snapshotRun(plainWaiting));
    expect(attentionEvents).toHaveLength(3);
    expect(attentionEvents[2]!.previous.attention.rung).toBe('needs-you');
    expect(attentionEvents[2]!.current.attention.rung).toBe('needs-you');
    expect(attentionEvents[2]!.previous.webhookState).toBe('needs-you');
    expect(attentionEvents[2]!.current.webhookState).toBe('needs-you');
    expect(attentionEvents[2]!.previous.asksQuestion).toBe(false);
    expect(attentionEvents[2]!.current.asksQuestion).toBe(true);
  });

  it('delivers run.execution-ended in subscription order and contains listener errors', () => {
    const lifecycle = new RunLifecycle();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: Array<RunLifecycleEvents['run.execution-ended']> = [];
    const run = makeRunRecord({ status: RUN_STATUS.done, executionRevision: 2 });
    lifecycle.subscribe({ 'run.execution-ended': () => { throw new Error('ended listener failed'); } });
    lifecycle.subscribe({ 'run.execution-ended': (event) => { seen.push(event); } });
    lifecycle.publish('run.execution-ended', { runId: run.id, run, revision: 2, status: RUN_STATUS.done, settled: true, generation: 'gen-1' });
    expect(seen).toEqual([{ runId: run.id, run, revision: 2, status: RUN_STATUS.done, settled: true, generation: 'gen-1' }]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toContain('run.execution-ended');
    expect(error.mock.calls[0]![0]).toContain(run.id);
  });
});

describe('snapshotRun', () => {
  it('is a shallow frozen copy', () => {
    const run = makeRunRecord({ status: RUN_STATUS.running });
    const before = snapshotRun(run);
    run.status = RUN_STATUS.done;
    expect(before.status).toBe(RUN_STATUS.running);
    expect(Object.isFrozen(before)).toBe(true);
    expect(before.steps).toBe(run.steps);
    expect(snapshotRun(undefined)).toBeUndefined();
  });
});

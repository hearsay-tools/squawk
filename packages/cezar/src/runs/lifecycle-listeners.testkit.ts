import type { RunLifecycleEventType, RunLifecycleHandlers, RunLifecycleSource, RunUpdateSource } from './lifecycle.ts';
import type { RunRecord } from './store.ts';

/**
 * Count the live subscriptions `source` holds for one event type, as `listenerCount` counted the
 * store emitter's listeners. Only subscriptions made after this call are counted, so call it before
 * the code under test subscribes; an unsubscribe removes its subscription from the count.
 */
export function lifecycleListeners(source: RunLifecycleSource): (type: RunLifecycleEventType) => number {
  const live = new Set<RunLifecycleHandlers>();
  const subscribe = source.subscribe.bind(source);
  source.subscribe = (handlers) => {
    const unsubscribe = subscribe(handlers);
    live.add(handlers);
    return () => { live.delete(handlers); unsubscribe(); };
  };
  return (type) => [...live].filter((handlers) => handlers[type]).length;
}

/**
 * Observe every record write, as the store emitter's `run` event did: `run.created` for a new
 * record, `run.updated` for every other write, with the update's source. The returned function
 * unsubscribes. `run` is the write's value, as the lifecycle delivers it; re-read the store for the
 * current record.
 */
export function onRunWrite(source: RunLifecycleSource, handler: (run: RunRecord, source?: RunUpdateSource) => void): () => void {
  return source.subscribe({
    'run.created': ({ run }) => handler(run),
    'run.updated': ({ run, source: updateSource }) => handler(run, updateSource),
  });
}

/**
 * Resolves once `assertion` stops throwing: checked now, then after each record write `source`
 * publishes. The store's own write is the signal, so a test that waits on stored state needs no
 * poll. It rejects with the last assertion error when no write satisfies it within `ms`.
 */
export function waitForRunWrite(source: RunLifecycleSource, assertion: () => void, ms = 20_000): Promise<void> {
  return waitForPublished(handler => onRunWrite(source, handler), assertion, ms);
}

/**
 * `waitForRunWrite` that also checks after each run event the store appends (`run.event`): for a
 * test that waits on the event log as well as on the record.
 */
export function waitForRunActivity(source: RunLifecycleSource, assertion: () => void, ms = 20_000): Promise<void> {
  return waitForPublished(handler => {
    const stopWrites = onRunWrite(source, handler);
    const stopEvents = source.subscribe({ 'run.event': () => handler() });
    return () => { stopWrites(); stopEvents(); };
  }, assertion, ms);
}

function waitForPublished(subscribe: (handler: () => void) => () => void, assertion: () => void, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false, queued = false, last: unknown;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      stop();
      if (error === undefined) resolve(); else reject(error);
    };
    const check = () => {
      queued = false;
      if (done) return;
      try { assertion(); finish(); } catch (error) { last = error; }
    };
    const stop = subscribe(() => {
      if (queued || done) return;
      queued = true;
      queueMicrotask(check);
    });
    // bound: a hang guard only, below the callers' 30 s test timeout so the failure shows the last assertion; every write is the signal.
    const guard = setTimeout(() => finish(last ?? new Error('no store write satisfied the assertion')), ms);
    check();
  });
}

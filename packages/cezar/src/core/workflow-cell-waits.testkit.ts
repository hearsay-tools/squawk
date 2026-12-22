import { watch } from 'node:fs';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';
import type { RunStore } from '../runs/store.ts';
import { fixtureWork } from '../workflows/fixture-manager.testkit.ts';
import type { RunManager } from '../workflows/run.ts';

/** Subscribe `wake` to a signal; the returned function unsubscribes. */
export type OnSignal = (wake: () => void) => () => void;

/** A signal a test fires from the place that records a fact no store write carries: a child's
 *  exit, a timer the product arms. */
export function cellSignal(): { fire: () => void; on: OnSignal } {
  const listeners = new Set<() => void>();
  return {
    fire: () => { for (const listener of [...listeners]) listener(); },
    on: wake => { listeners.add(wake); return () => { listeners.delete(wake); }; },
  };
}

/** An `observationClock` capture predicate that also fires `on` for each timer it captures, so a
 *  wait on `captured` or `pending` checks after the product arms the timer. `capture` gets the stack
 *  of the `setTimeout` call, read here so the product's frame stays inside the stack limit. */
export function capturedTimers(capture: (delay: number | undefined, stack: string) => boolean): { capture: (delay: number | undefined) => boolean; on: OnSignal } {
  const signal = cellSignal();
  return {
    capture: delay => {
      if (!capture(delay, new Error().stack ?? '')) return false;
      // The clock records the timer once this returns.
      queueMicrotask(signal.fire);
      return true;
    },
    on: signal.on,
  };
}

interface CellWait {
  dirs?: readonly string[];
  on?: readonly OnSignal[];
  progress?: () => unknown;
  what?: () => string;
}

/**
 * `waitForProduct` for a condition that also reads what a native mock writes to a file or what a
 * cell signal reports. Checked now, after each record write and run event of `store`, each engine
 * call of `manager` that settles, each entry change in `dirs`, and each `on` signal. Time only
 * bounds a missing signal: `ms` restarts whenever `progress` changes value, and `what` names the
 * missing condition in the failure.
 */
export function waitForCell(manager: RunManager, store: RunStore, ready: () => boolean,
  { dirs = [], on = [], progress = () => undefined, what = () => `condition not met in time: ${ready}` }: CellWait = {}, ms = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const stops: Array<() => void> = [];
    let queued = false;
    let done = false;
    const end = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      for (const stop of stops.splice(0)) stop();
      if (error === undefined) resolve(); else reject(error);
    };
    const check = () => {
      queued = false;
      if (done) return;
      try {
        if (ready()) { end(); return; }
        const now = progress();
        if (now === last) return;
        last = now;
        clearTimeout(guard);
        guard = startGuard();
      } catch (error) { end(error); }
    };
    const wake = () => {
      if (queued || done) return;
      queued = true;
      queueMicrotask(check);
    };
    // bound: a hang guard only, the caller's per-transition bound; every signal below checks the condition.
    const startGuard = () => setTimeout(() => end(new Error(what())), ms);
    let last = progress();
    let guard = startGuard();
    stops.push(onRunWrite(store.lifecycle, wake), store.lifecycle.subscribe({ 'run.event': wake }), fixtureWork(manager).onSettle(wake));
    // Watch before the first check: a write between the check and the watch would go unseen.
    for (const dir of dirs) {
      const watcher = watch(dir, wake);
      watcher.on('error', end);
      stops.push(() => watcher.close());
    }
    for (const signal of on) stops.push(signal(wake));
    check();
  });
}

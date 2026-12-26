import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** Called with the resolved root when a flight that a reader did not wait for has settled. */
export type LateListener = (root: string) => void;

/** The answer, or `late`: the flight passed its limit, and `last` is the last completed value. */
export type RootProbeRead<T> = { result: T; late?: never } | { late: true; last: T | undefined };

interface Flight<T> {
  result: Promise<T>;
  /** Resolves when the flight has run for `lateMs`. One limit per flight, not one per reader. */
  late: Promise<'late'>;
  overdue: boolean;
  settled: boolean;
  last: T | undefined;
  listeners: Set<LateListener>;
}

/**
 * Completed values and flights share a slot. Replacing a slot fences late writes. A reader waits
 * for a flight until it is `lateMs` old; later readers of that flight are answered at once.
 */
export function createRootProbeCache<T>({ compute, now, ttlMs, lateMs }: {
  compute: (root: string) => Promise<T>;
  now: () => number;
  ttlMs: number;
  lateMs: number;
}) {
  interface Slot { value?: { at: number; result: T }; flight?: Flight<T> }
  const slots = new Map<string, Slot>();

  const takeOff = (key: string, slot: Slot): Flight<T> => {
    const last = slot.value?.result;
    const listeners = new Set<LateListener>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((yes) => {
      timer = setTimeout(() => { flight.overdue = true; yes('late'); }, lateMs);
    });
    const settle = (changed: boolean): void => {
      clearTimeout(timer);
      flight.settled = true;
      if (slot.flight === flight) delete slot.flight;
      // An unchanged answer is not news: each event makes every cockpit read all roots again, and
      // with a slow `git` on two roots those reads would start the next late flights for ever.
      if (changed) for (const listener of listeners) listener(key);
    };
    const result = Promise.resolve().then(() => compute(key)).then((value) => {
      if (slots.get(key) === slot) slot.value = { at: now(), result: value };
      settle(!isDeepStrictEqual(value, last));
      return value;
    }, (error: unknown) => {
      settle(true);
      throw error;
    });
    // Late readers have left: a rejection they no longer wait for is not unhandled.
    result.catch(() => undefined);
    const flight: Flight<T> = { result, late, overdue: false, settled: false, last, listeners };
    return flight;
  };

  return {
    async read(root: string, onLate?: LateListener): Promise<RootProbeRead<T>> {
      const key = resolve(root);
      let slot = slots.get(key);
      if (!slot) { slot = {}; slots.set(key, slot); }
      if (slot.value && now() - slot.value.at < ttlMs) return { result: slot.value.result };
      const flight = slot.flight ??= takeOff(key, slot);
      // A reader of an overdue flight adds nothing to its promises, which a hung compute keeps for ever.
      if (!flight.overdue) {
        const first = await Promise.race([flight.result.then((result) => ({ result })), flight.late]);
        if (first !== 'late') return first;
      }
      // It settled in the same moment as the limit: its listeners have been called already.
      if (flight.settled) return { result: await flight.result };
      if (onLate) flight.listeners.add(onLate);
      return { late: true, last: flight.last };
    },
    invalidate(root: string): void { slots.delete(resolve(root)); },
    clear(): void { slots.clear(); },
  };
}

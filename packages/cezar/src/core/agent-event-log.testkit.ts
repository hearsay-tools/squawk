import type { AgentEvent, SessionOptions } from './agent-runner.ts';

interface Waiter {
  ready: () => boolean;
  what: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface AgentEventLog {
  /** Every event the session emitted, in order. */
  readonly events: AgentEvent[];
  /** The session's event callback: records the event, then wakes each waiter it satisfies. */
  push(event: AgentEvent): void;
  /** Resolves on the event that makes `ready` true; rejects when the session settles first. `what`
   *  names the wait in that failure; it defaults to the source of `ready`. */
  until(ready: () => boolean, what?: string): Promise<void>;
  /** Rechecks every open wait. Call it where a condition reads state other than the events: a
   *  session callback, or a mock that records what the runner sent. */
  wake(): void;
  /** `opts` with each session callback wrapped to wake the open waits once the callback and the
   *  frame that fired it have run (`onActivity` fires before its frame is handled). Runners only
   *  call these hints, so a missing one is added; `onUiEvent` stays out when `opts` leaves it out,
   *  since it opens the v2 channel. */
  options(opts?: SessionOptions): SessionOptions;
  /** Call once the session's result settles: no event follows, so a waiter left now never resolves. */
  settle(): void;
}

/**
 * Waits on a session's own event callback instead of polling the event array on a clock. A
 * condition that never comes true fails when the session settles, or at the test timeout when
 * the session stays open.
 */
export function agentEventLog(): AgentEventLog {
  const events: AgentEvent[] = [];
  const waiters = new Set<Waiter>();
  let settled = false;
  const fail = (waiter: Waiter) => {
    waiters.delete(waiter);
    waiter.reject(new Error(`the session settled before ${waiter.what}; events: ${events.map(event => event.type).join(', ') || 'none'}`));
  };
  // A condition may call the session (retry a refused offer), which can push an event and wake
  // again: a wait under check is skipped, so its condition never runs twice at once.
  const checking = new Set<Waiter>();
  const satisfied = (waiter: Waiter): boolean => {
    checking.add(waiter);
    try { return waiter.ready(); } finally { checking.delete(waiter); }
  };
  const wake = () => {
    for (const waiter of [...waiters]) {
      if (checking.has(waiter) || !waiters.has(waiter) || !satisfied(waiter)) continue;
      waiters.delete(waiter);
      waiter.resolve();
    }
  };
  const wakeAfter = <A extends unknown[]>(callback: ((...args: A) => void) | undefined) => (...args: A) => {
    callback?.(...args);
    queueMicrotask(wake);
  };
  return {
    events,
    push(event) {
      events.push(event);
      wake();
    },
    until(ready, what = `${ready}`) {
      if (ready()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const waiter = { ready, what, resolve, reject };
        waiters.add(waiter);
        if (settled) fail(waiter);
      });
    },
    wake,
    options(opts = {}) {
      return {
        ...opts,
        onActivity: wakeAfter(opts.onActivity),
        onAgentInputReady: wakeAfter(opts.onAgentInputReady),
        onAgentInputConsumed: wakeAfter(opts.onAgentInputConsumed),
        onPidChange: wakeAfter(opts.onPidChange),
        ...(opts.onUiEvent ? { onUiEvent: wakeAfter(opts.onUiEvent) } : {}),
      };
    },
    settle() {
      settled = true;
      wake();
      for (const waiter of waiters) fail(waiter);
    },
  };
}

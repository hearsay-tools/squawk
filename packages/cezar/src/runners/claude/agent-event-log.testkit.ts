import type { AgentEvent } from '../../core/agent-runner.ts';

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
  /** Resolves on the event that makes `ready` true; rejects when the session settles first. */
  until(ready: () => boolean, what: string): Promise<void>;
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
  return {
    events,
    push(event) {
      events.push(event);
      for (const waiter of waiters) {
        if (!waiter.ready()) continue;
        waiters.delete(waiter);
        waiter.resolve();
      }
    },
    until(ready, what) {
      if (ready()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const waiter = { ready, what, resolve, reject };
        waiters.add(waiter);
        if (settled) fail(waiter);
      });
    },
    settle() {
      settled = true;
      for (const waiter of waiters) fail(waiter);
    },
  };
}

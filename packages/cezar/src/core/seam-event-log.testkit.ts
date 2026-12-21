import { agentEventLog, type AgentEventLog } from './agent-event-log.testkit.ts';
import type { DriveSeamOptions } from './harness-parity-core.testkit.ts';

export interface SeamEventLog extends Pick<AgentEventLog, 'until' | 'wake'> {
  /** `opts` for `driveSeam` with the session's events and hints wired to this log: each v1 event
   *  is recorded and wakes the open waits, each v2 event and session hint wakes them, and a
   *  `whileOpen` body settles the log when the session result settles. */
  drive(opts?: DriveSeamOptions): DriveSeamOptions;
}

/**
 * Waits on a `driveSeam` session's own events instead of polling its event arrays on a clock.
 * `until` reads the `v1`/`v2` arrays `whileOpen` receives; a condition that never comes true
 * fails when the session settles.
 */
export function seamEventLog(): SeamEventLog {
  const log = agentEventLog();
  return {
    until: log.until,
    wake: log.wake,
    drive(opts = {}) {
      const { whileOpen, onEvent } = opts;
      return {
        ...opts,
        sessionOptions: log.options(opts.sessionOptions),
        onEvent: entry => {
          onEvent?.(entry);
          if ('v1' in entry) log.push(entry.v1); else log.wake();
        },
        ...(whileOpen ? {
          whileOpen: async (session, observed) => {
            session.result.then(log.settle, log.settle);
            await whileOpen(session, observed);
          },
        } : {}),
      };
    },
  };
}

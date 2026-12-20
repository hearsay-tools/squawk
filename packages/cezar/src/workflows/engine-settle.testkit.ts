import type { RunLifecycleSource } from '../runs/lifecycle.ts';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';
import type { TrackedWork } from './run/tracked-work.ts';

/**
 * Resolves once `assertion` stops throwing: checked now, then after each record write `source`
 * publishes and after each engine call `work` tracks settles. A run's status changes only by a
 * record write, and a manager lets go of a run (queue, start, session, execution) only inside a
 * tracked engine call, so these are the moments `isActive` and the stored status can change. The
 * test's own timeout is the hang guard.
 */
export function waitForEngine(source: RunLifecycleSource, work: TrackedWork, assertion: () => void): Promise<void> {
  return new Promise(resolve => {
    let queued = false;
    const stops: Array<() => void> = [];
    const check = (): void => {
      queued = false;
      try { assertion(); } catch { return; }
      for (const stop of stops.splice(0)) stop();
      resolve();
    };
    const later = (): void => {
      if (queued) return;
      queued = true;
      queueMicrotask(check);
    };
    stops.push(onRunWrite(source, later), work.onSettle(later));
    check();
  });
}

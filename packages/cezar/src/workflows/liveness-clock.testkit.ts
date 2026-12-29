import { onTestFinished, vi } from 'vitest';
import { observationClock } from '../core/observation-clock.testkit.ts';
import { LivenessTimers, type LivenessBound } from './run/liveness-timers.ts';

let arming: LivenessBound | undefined;
let restoreArm: (() => void) | undefined;
const observers = new Set<ReturnType<typeof observationClock>>();

/** Share one spy so a second observer cannot replace the first or restore it too early. */
function observeArms() {
  const arm = LivenessTimers.prototype.arm;
  const spy = vi.spyOn(LivenessTimers.prototype, 'arm').mockImplementation(function (this: LivenessTimers, bound, expire) {
    const previous = arming;
    arming = bound;
    try { return arm.call(this, bound, expire); }
    finally { arming = previous; }
  });
  return () => spy.mockRestore();
}

/** Freeze only this run's bound. Native processes and their drains keep real time. */
export function livenessClock({ kind, runId, delayMs }: Pick<LivenessBound, 'kind' | 'runId' | 'delayMs'>, onCapture?: () => void) {
  const clock = observationClock(delay => arming?.kind === kind && arming.runId === runId && delay === delayMs, onCapture);
  restoreArm ??= observeArms();
  observers.add(clock);
  const restoreClock = clock.restore;
  clock.restore = () => {
    if (!observers.delete(clock)) return;
    if (!observers.size) {
      restoreArm?.();
      restoreArm = undefined;
    }
    restoreClock();
  };
  onTestFinished(clock.restore);
  return clock;
}

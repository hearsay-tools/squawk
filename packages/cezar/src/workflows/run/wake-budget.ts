import type { WakeLimit } from '@open-mercato/cezar-contract/task-options';
import type { Wait } from '@open-mercato/cezar-contract/waits';
import type { RunOutcome } from '../../runs/outcome-commit.ts';
import { WAIT_KINDS } from './wait-kinds.ts';

/**
 * The automatic-wake budget (hearsay-tools/squawk#188). A run with no `wakeLimit` spends one count,
 * `automaticWakes`, on every automatic turn. A run with one counts its timer wake-ups apart, in
 * `timerWakes`, against that limit: a timer waits at least a minute, while other automatic turns can
 * follow each other with no pause and so keep the fixed limit. Each timer wake-up restarts theirs.
 */
export interface WakeCounts {
  readonly wakeLimit?: WakeLimit | undefined;
  readonly automaticWakes?: number | undefined;
  readonly timerWakes?: number | undefined;
}

/** What starts the automatic turn: a timer, or anything else that charges the budget. */
export type WakeSource = 'timer' | 'turn';

export function wakeSourceOf(wait: Wait): WakeSource {
  return WAIT_KINDS.timer.is(wait) ? 'timer' : 'turn';
}

/** One automatic turn carries a whole batch and spends one unit: the timer's, when it carries one. */
export function batchWakeSource(waits: readonly Wait[]): WakeSource {
  return waits.some(wait => WAIT_KINDS.timer.is(wait)) ? 'timer' : 'turn';
}

/** The run's own timer limit is used up. Always false without one. */
export function timerLimitReached(run: WakeCounts | undefined, timerWakes = run?.timerWakes ?? 0): boolean {
  return typeof run?.wakeLimit === 'number' && timerWakes >= run.wakeLimit;
}

/** May no further automatic turn of this source start? `turns` is the run's `automaticWakes` with
 *  the unit a batch in flight reserved. A used-up timer limit stops every source, as the shared
 *  count does; a used-up turn count never stops a timer that has its own. */
export function wakeBudgetSpent(run: WakeCounts | undefined, source: WakeSource, turns: number, turnLimit: number, timerWakes?: number): boolean {
  if (run?.wakeLimit === undefined) return turns >= turnLimit;
  return timerLimitReached(run, timerWakes) || (source === 'turn' && turns >= turnLimit);
}

/** `wakeBudgetSpent` for a live run: its record from the store, its turns from the wake admission. */
export function runBudgetSpent(store: { getRun(id: string): WakeCounts | undefined }, wakes: { automaticWakes(runId: string): number },
  runId: string, source: WakeSource, turnLimit: number): boolean {
  return wakeBudgetSpent(store.getRun(runId), source, wakes.automaticWakes(runId), turnLimit);
}

/** The run's `automaticWakes` when a turn of this source starts. A timer that counts apart restarts
 *  them here, before its own charge, so what the other turns spend during its turn stays counted. */
export function turnsAtStart(run: WakeCounts | undefined, source: WakeSource): number {
  return source === 'timer' && run?.wakeLimit !== undefined ? 0 : run?.automaticWakes ?? 0;
}

export interface WakeCharge {
  readonly outcome: Extract<RunOutcome, { kind: 'charged' }>;
  /** The count after the charge beside its limit, as the transcript notes show it. */
  readonly label: string;
}

/** Spend one unit for a turn of this source. `turns` is the run's `automaticWakes` before it. */
export function chargeWake(run: WakeCounts | undefined, source: WakeSource, turnLimit: number, turns = run?.automaticWakes ?? 0): WakeCharge {
  if (run?.wakeLimit === undefined || source === 'turn') {
    const automaticWakes = turns + 1;
    return { outcome: { kind: 'charged', automaticWakes }, label: `${automaticWakes}/${turnLimit}` };
  }
  const timerWakes = (run.timerWakes ?? 0) + 1;
  return {
    outcome: { kind: 'charged', automaticWakes: turns, timerWakes },
    label: run.wakeLimit === 'none' ? `${timerWakes}, no limit` : `${timerWakes}/${run.wakeLimit}`,
  };
}

/** The user wrote: every count starts again. Empty when nothing was spent. */
export function restartWakeBudget(run: WakeCounts | undefined): RunOutcome[] {
  if (!run?.automaticWakes && !run?.timerWakes) return [];
  return [run.timerWakes ? { kind: 'charged', automaticWakes: 0, timerWakes: 0 } : { kind: 'charged', automaticWakes: 0 }];
}

/** The limit a wait of this source is cancelled at. */
export function wakeLimitOf(run: WakeCounts | undefined, source: WakeSource, turnLimit: number, timerWakes?: number): number {
  return typeof run?.wakeLimit === 'number' && (source === 'timer' || timerLimitReached(run, timerWakes)) ? run.wakeLimit : turnLimit;
}

/** Why the run waits for the user once its budget is spent. */
export function budgetSpentNote(run: WakeCounts | undefined, turnLimit: number): string {
  return timerLimitReached(run)
    ? `timer wake-up limit reached (${String(run?.wakeLimit)}); waiting for you`
    : `automatic-wake budget spent (${turnLimit}); waiting for you`;
}

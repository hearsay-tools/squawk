import type { ActiveRun } from './active-run.ts';
import { unused } from './unused.testkit.ts';

/** The run in the turn a wake of these inputs opened: its automatic wake is reserved, not yet charged. */
export function openedByWake(state: ActiveRun, inputIds: readonly string[]): ActiveRun {
  return { ...state, inputState: unused<ActiveRun['inputState']>('input state', { agentInputFlight: undefined, openingWake: { inputIds, wakeReserved: true, refusal: false } }) };
}

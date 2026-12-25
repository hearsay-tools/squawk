import type { RunStore } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import { QuestionSettlement, type QuestionSettlementHost } from './question-settlement.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { WaitEngine } from './wait-engine.ts';

export const refreshOver = (active: ReadonlyMap<string, ActiveRun>): QuestionSettlementHost['refreshPendingQuestion'] => (id, kind, pending) => {
  const state = active.get(id);
  if (state) transitionTurnBoundary(state, { kind, phase: 'refresh-question', session: state.liveSession.session, pending });
};

/** The module for a test of one of its callers: the task has no supervisor and no shown
 *  wait, so the ask, its card and the live turn are its only records. */
export function unsupervisedSettlement(store: RunStore, active: ReadonlyMap<string, ActiveRun>, waitEngine?: WaitEngine): QuestionSettlement {
  return new QuestionSettlement(store, { waitEngine, retireQuestionNotice: () => {}, retireInput: () => {}, withdrawQuestionWaits: () => {}, refreshPendingQuestion: refreshOver(active) });
}

import { isOpenCardPhase, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { CARD_EXITS, closeCards, type CardExit, type CardExitId } from '../../runs/card-exits.ts';
import type { RunStore } from '../../runs/store.ts';
import { detachBlockingCardFromBarrier, openCardBarrierWait, settleSubmittedBlockingCard } from './card-barrier.ts';
import type { WaitEngine } from './wait-engine.ts';

/** Applies card exits (`runs/card-exits.ts`) to a live run, always in one order: the cards, then
 *  their events, then the barrier effect. */

/** Write the cards, then their events. Returns the closed cards as saved, without a barrier effect. */
export function writeCardExits(store: RunStore, runId: string, exits: readonly CardExit[]): SupervisorCard[] {
  const run = store.getRun(runId);
  if (!run?.cards?.length) return [];
  const before = new Set(run.cards);
  const { cards, closed, events } = closeCards(run, exits, new Date().toISOString());
  if (closed.length === 0) return [];
  const saved = store.updateRun(runId, { cards: cards?.map((card) => (before.has(card) ? card : supervisorCardSchema.parse(card))) });
  for (const event of events) {
    const binding = closed.find(card => card.id === event.cardId)?.outcomeData?.messageBinding;
    store.eventLog.appendEvent(runId, typeof binding === 'string' ? { ...event, projectionId: `card-message-submitted:${binding}` } : event);
  }
  return closed.map((card) => saved?.cards?.find((entry) => entry.id === card.id) ?? card);
}

/** What `exit` does to the open card barrier. `queueWake: false`: a Continue is starting, so a
 *  resolved barrier must not queue a second wake. */
export function applyCardBarrierEffect(
  store: RunStore,
  waitEngine: WaitEngine,
  runId: string,
  exit: CardExitId,
  card: SupervisorCard,
  options?: { readonly queueWake?: boolean | undefined },
): { barrierResolved: boolean } {
  const effect = CARD_EXITS[exit].barrier;
  if (effect === 'outcome') return settleSubmittedBlockingCard(store, waitEngine, runId, card);
  if (effect === 'detach') detachBlockingCardFromBarrier(store, waitEngine, runId, card.id, options?.queueWake === false ? { queueWake: false } : undefined);
  return { barrierResolved: false };
}

/**
 * Close one card of a live run. `beforeBarrier` runs after the card's event and before the barrier
 * effect, for a record that a wake must find written. Undefined when the card is gone or not in a
 * phase `exit` may leave.
 */
export function applyCardExit(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  exit: CardExit,
  options?: { readonly queueWake?: boolean | undefined; readonly beforeBarrier?: (card: SupervisorCard) => void },
): { card: SupervisorCard; barrierResolved: boolean } | undefined {
  // Persist the detach decision with the card: the wait still names it until a later write.
  const closing = exit.exit === 'question-answer-delivered'
    ? { ...exit, outcomeData: { ...exit.outcomeData, deliveredAsMessage: true } } : exit;
  const [card] = writeCardExits(store, runId, [closing]);
  if (!card) return undefined;
  options?.beforeBarrier?.(card);
  const inBarrier = openCardBarrierWait(store.getRun(runId))?.cardIds.includes(card.id) === true;
  if (!waitEngine || !inBarrier) return { card, barrierResolved: false };
  return { card, ...applyCardBarrierEffect(store, waitEngine, runId, exit.exit, card, options) };
}

/** Operator Stop (`waiting.stop`, `waiting.stop-root-finish`): clear every open blocking card with
 *  `resolvedBy: 'stop'`, leaving non-blocking cards untouched. */
export function clearBlockingCardsOnStop(store: RunStore, runId: string): void {
  const openBlocking = (store.getRun(runId)?.cards ?? []).filter(
    (card) => card.blocking && isOpenCardPhase(card.phase)
      && !(card.phase === 'submitting' && card.submitToken && store.queries.findRunByClientRequestId(card.submitToken)),
  );
  writeCardExits(store, runId, openBlocking.map(({ id }) => ({ cardId: id, exit: 'stop' })));
}

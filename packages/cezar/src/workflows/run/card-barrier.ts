import {
  CARD_OPEN_LIMIT,
  hasBlockingOpenCard,
  isOpenCardPhase,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { CARD_BARRIER_OUTCOMES_MAX, type CardBarrierOutcome, type CardWaitEntry } from '@open-mercato/cezar-contract/waits';
import {
  registerCompletionObligation,
  type CompletionObligationDefinition,
} from '../../core/completion-obligation-registry.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import type { WaitEngine } from './wait-engine.ts';
import { cardWaitEntry, formatCardBarrierResultText, waitSelectors } from './wait-kinds.ts';
import { processWaitCompletionObligation } from './process-wait-obligation.ts';
import { cardKind } from '../../core/card-kind-registry.ts';

export { formatCardBarrierResultText };

/**
 * Multi-card blocking barrier wait (`kind: 'card'`) and completion obligation helpers
 * (`.ai/specs/2026-12-06-supervisor-cards.md` §2, §3, Transitions Out, Resume Table 2a).
 */

/** Core owns this kind, so its records read the same before the wait kinds seal. */
const cardWaits = waitSelectors('card');

export interface CardBarrierResolvePayload {
  readonly cardIds?: readonly string[];
  readonly outcomes?: readonly CardBarrierOutcome[];
}

export function openCardBarrierWait(run: Pick<RunRecord, 'waits'> | undefined): CardWaitEntry | undefined {
  return cardWaits.selectOpen(run?.waits ?? [])[0];
}

/** Card IDs referenced by any open or resolved `kind: 'card'` barrier wait so closed-card eviction
 *  never drops submitted barrier outcomes before delivery. */
export function barrierReferencedCardIds(run: Pick<RunRecord, 'waits'> | undefined): Set<string> {
  const ids = new Set<string>();
  for (const wait of cardWaits.select(run?.waits ?? [])) {
    if (wait.phase !== 'open' && wait.phase !== 'resolved') continue;
    for (const id of wait.cardIds) ids.add(id);
    for (const outcome of wait.outcomes ?? []) ids.add(outcome.cardId);
  }
  return ids;
}

export function cardOutcomeFromCard(card: SupervisorCard): CardBarrierOutcome {
  return {
    cardId: card.id,
    kind: card.kind,
    title: card.title,
    resolvedBy: card.resolvedBy ?? 'operator',
    resolvedAt: card.resolvedAt ?? card.updatedAt,
    ...(card.outcomeSummary !== undefined ? { outcomeSummary: card.outcomeSummary } : {}),
    ...(card.outcomeData !== undefined ? { outcomeData: card.outcomeData } : {}),
  };
}

function appendBarrierOutcome(
  existing: readonly CardBarrierOutcome[] | undefined,
  card: SupervisorCard,
): CardBarrierOutcome[] {
  const list = [...(existing ?? [])];
  if (list.some((entry) => entry.cardId === card.id)) return list;
  list.push(cardOutcomeFromCard(card));
  return list;
}

const CARD_BARRIER_IDS_MAX = CARD_OPEN_LIMIT + 1;

/** True when the card barrier of `run` can take `cardId`: the open barrier has room for one more
 *  card ID and outcome, or a new barrier wait fits the wait list. `freesWaitSlot`: the caller
 *  cancels one of the run's open waits before it opens the barrier. */
export function barrierCanTake(run: RunRecord, waitEngine: Pick<WaitEngine, 'hasRoom'>, cardId: string | undefined, freesWaitSlot = false): boolean {
  const existing = openCardBarrierWait(run);
  if (!existing) return freesWaitSlot || waitEngine.hasRoom(run);
  return (cardId !== undefined && existing.cardIds.includes(cardId))
    || (existing.cardIds.length < CARD_BARRIER_IDS_MAX
      && existing.cardIds.length + (existing.outcomes?.length ?? 0) < CARD_BARRIER_OUTCOMES_MAX);
}

/** Why the card barrier of `run` cannot take `cardId`, or undefined when it can. */
export function barrierRefusal(run: RunRecord, waitEngine: Pick<WaitEngine, 'hasRoom'>, cardId: string): string | undefined {
  if (barrierCanTake(run, waitEngine, cardId)) return undefined;
  return openCardBarrierWait(run)
    ? `At most ${CARD_BARRIER_OUTCOMES_MAX} blocking card outcomes can accumulate in one barrier wait.`
    : 'Wait list is full; cancel an unused wait before opening a blocking card.';
}

/** Attach a blocking card to the run's single open `kind: 'card'` barrier wait (creating one if absent). */
export function attachBlockingCardToBarrier(
  store: RunStore,
  waitEngine: WaitEngine,
  runId: string,
  state: ActiveRun | undefined,
  cardId: string,
): { ok: true; waitId: string } | { ok: false; code: 'unavailable'; message: string } {
  const run = store.getRun(runId);
  if (!run) return { ok: false, code: 'unavailable', message: 'Task no longer exists.' };
  const existing = openCardBarrierWait(run);
  if (existing?.cardIds.includes(cardId)) return { ok: true, waitId: existing.id };
  const refusal = barrierRefusal(run, waitEngine, cardId);
  if (refusal) return { ok: false, code: 'unavailable', message: refusal };
  if (existing) {
    const updated: CardWaitEntry = { ...existing, cardIds: [...existing.cardIds, cardId] };
    store.commitWait(runId, updated);
    return { ok: true, waitId: existing.id };
  }
  const barrier = newCardBarrier(run, state, cardId);
  const opened = waitEngine.open(runId, state, barrier.wait, {
    withdraw: true,
    onCommitFailure: { log: '[hsq] card barrier wait checkpoint failed' },
    park: false,
  });
  if (opened.status !== 'opened') {
    return { ok: false, code: 'unavailable', message: 'Could not open blocking card barrier wait.' };
  }
  markJoinedCards(store, runId, barrier.joinedIds, opened.wait.id);
  return { ok: true, waitId: opened.wait.id };
}

/** A new barrier wait for `cardId`, not yet committed. */
export function newCardBarrier(run: RunRecord, state: ActiveRun | undefined, cardId: string): { wait: CardWaitEntry; joinedIds: string[] } {
  const joinedIds = (run.cards ?? [])
    .filter((card) => card.id !== cardId && card.blocking && isOpenCardPhase(card.phase) && card.waitId === undefined)
    .map((card) => card.id)
    .slice(0, CARD_BARRIER_IDS_MAX - 1);
  return { wait: cardWaitEntry(state?.waitIdentity.ciTurnId ?? 'squawk_action', [...joinedIds, cardId]), joinedIds };
}

/** Point the cards a new barrier wait took in (`newCardBarrier`) at that wait. */
export function markJoinedCards(store: RunStore, runId: string, joinedIds: readonly string[], waitId: string): void {
  if (joinedIds.length === 0) return;
  const latest = store.getRun(runId);
  if (!latest?.cards?.length) return;
  const joined = new Set(joinedIds);
  store.updateRun(runId, { cards: latest.cards.map((card) => (joined.has(card.id) ? { ...card, waitId } : card)) });
}

/** Remove a cleared/downgraded/immediately-delivered blocking card from the barrier wait and clear
 *  its `waitId` association so later reconciliation never folds it back into the barrier outcomes.
 *  Resolves if other outcomes were already submitted, or cancels when none remain. Pass
 *  `queueWake: false` when a Continue is already starting so the barrier resolves durably without
 *  queuing a second wake before the opening turn runs. */
export function detachBlockingCardFromBarrier(
  store: RunStore,
  waitEngine: WaitEngine,
  runId: string,
  cardId: string,
  options?: { readonly queueWake?: boolean },
): void {
  const run = store.getRun(runId);
  const barrier = openCardBarrierWait(run);
  if (!barrier) return;
  if (run?.cards?.some((card) => card.id === cardId && card.waitId === barrier.id)) {
    const nextCards = run.cards.map((card): SupervisorCard => {
      if (card.id !== cardId || card.waitId !== barrier.id) return card;
      const { waitId: _removed, ...rest } = card;
      return rest;
    });
    store.updateRun(runId, { cards: nextCards });
  }
  if (!barrier.cardIds.includes(cardId)) return;
  const remaining = barrier.cardIds.filter((id) => id !== cardId);
  if (remaining.length > 0) {
    store.commitWait(runId, { ...barrier, cardIds: remaining });
    return;
  }
  if (barrier.outcomes && barrier.outcomes.length > 0) {
    waitEngine.resolveWait(runId, barrier.id, { cardIds: [], outcomes: barrier.outcomes } satisfies CardBarrierResolvePayload, undefined, undefined, options);
    return;
  }
  waitEngine.cancel(runId, [barrier.id], { onCommitFailure: 'skip', log: '[hsq] card barrier wait cancel failed' });
}

/** Record a submitted blocking card's outcome on the barrier wait. Resolves the barrier wait once
 *  the last open/submitting blocking card closes. */
export function settleSubmittedBlockingCard(
  store: RunStore,
  waitEngine: WaitEngine,
  runId: string,
  submittedCard: SupervisorCard,
): { barrierResolved: boolean } {
  const run = store.getRun(runId);
  if (!run) return { barrierResolved: false };
  const barrier = openCardBarrierWait(run);
  if (!barrier) return { barrierResolved: false };

  const outcomes = appendBarrierOutcome(barrier.outcomes, submittedCard);
  const remaining = collectOpenBlockingIds(run.cards ?? [], barrier.cardIds, submittedCard.id);
  if (remaining.length > 0) {
    store.commitWait(runId, { ...barrier, cardIds: remaining, outcomes });
    return { barrierResolved: false };
  }
  waitEngine.resolveWait(runId, barrier.id, { cardIds: [], outcomes } satisfies CardBarrierResolvePayload);
  return { barrierResolved: true };
}

function collectBarrierOutcomes(
  cards: readonly SupervisorCard[],
  barrier: CardWaitEntry,
): { outcomes: CardBarrierOutcome[]; changed: boolean } {
  let outcomes = [...(barrier.outcomes ?? [])];
  let changed = false;
  for (const card of cards) {
    const belongs = card.waitId === barrier.id || barrier.cardIds.includes(card.id);
    if (!card.blocking || card.phase !== 'submitted' || !belongs) continue;
    if (outcomes.some((entry) => entry.cardId === card.id)) continue;
    outcomes = appendBarrierOutcome(outcomes, card);
    changed = true;
  }
  return { outcomes, changed };
}

function collectOpenBlockingIds(
  cards: readonly SupervisorCard[],
  existingIds: readonly string[],
  excludeId?: string,
): string[] {
  const openSet = new Set(
    cards
      .filter((card) => card.blocking && isOpenCardPhase(card.phase) && card.id !== excludeId)
      .map((card) => card.id),
  );
  const ordered = existingIds.filter((id) => openSet.has(id)).slice(0, CARD_BARRIER_IDS_MAX);
  const seen = new Set(ordered);
  for (const id of openSet) {
    if (ordered.length >= CARD_BARRIER_IDS_MAX) break;
    if (!seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  return ordered;
}

/** Reconcile an open `kind: 'card'` barrier wait against `run.cards` after crash/restart recovery. */
export function reconcileCardBarrier(store: RunStore, waitEngine: WaitEngine, runId: string): void {
  const run = store.getRun(runId);
  const barrier = run && !run.archived ? openCardBarrierWait(run) : undefined;
  if (!run || !barrier) return;

  const cards = run.cards ?? [];
  const { outcomes, changed: outcomesChanged } = collectBarrierOutcomes(cards, barrier);
  const remaining = collectOpenBlockingIds(cards, barrier.cardIds);

  if (remaining.length === 0) {
    if (outcomes.length > 0) {
      waitEngine.resolveWait(runId, barrier.id, { cardIds: [], outcomes } satisfies CardBarrierResolvePayload);
    } else {
      waitEngine.cancel(runId, [barrier.id], { onCommitFailure: 'skip', log: '[hsq] card barrier reconcile cancel failed' });
    }
    return;
  }

  const idsChanged = remaining.length !== barrier.cardIds.length
    || remaining.some((id, index) => id !== barrier.cardIds[index]);
  if (idsChanged || outcomesChanged) {
    store.commitWait(runId, { ...barrier, cardIds: remaining, ...(outcomes.length > 0 ? { outcomes } : {}) });
  }
}

/** Operator Stop (`waiting.stop`, `waiting.stop-root-finish`): clear every open blocking card with
 *  `resolvedBy: 'stop'`, leaving non-blocking cards untouched. */
export function clearBlockingCardsOnStop(store: RunStore, runId: string): void {
  const run = store.getRun(runId);
  if (!run?.cards?.length) return;
  const openBlocking = run.cards.filter(
    (card) => card.blocking && isOpenCardPhase(card.phase)
      && !(card.phase === 'submitting' && card.submitToken && store.queries.findRunByClientRequestId(card.submitToken)),
  );
  if (openBlocking.length === 0) return;

  const now = new Date().toISOString();
  const clearedIds = new Set(openBlocking.map((card) => card.id));
  const nextCards = pruneClosedCards(
    run.cards.map((card): SupervisorCard => {
      if (!clearedIds.has(card.id)) return card;
      const {
        submitToken: _token,
        submitStartedAt: _startedAt,
        submittedValues: _values,
        effectiveTarget: _target,
        deliveryPending: _pending,
        ...clean
      } = card;
      return supervisorCardSchema.parse({
        ...clean,
        phase: 'cleared',
        resolvedAt: now,
        resolvedBy: 'stop',
        updatedAt: now,
      });
    }),
    barrierReferencedCardIds(run),
  );
  store.updateRun(runId, { cards: nextCards.length > 0 ? nextCards : undefined });
  for (const card of openBlocking) {
    store.eventLog.appendEvent(runId, {
      type: 'card.cleared',
      cardId: card.id,
      kind: card.kind,
      resolvedBy: 'stop',
    });
  }
}

/** Whether operator Finish closes `card` instead of refusing on it: its kind declares
 *  `closeOnFinish` (`question`, hearsay-tools/squawk#5226). */
export function closesOnFinish(card: Pick<SupervisorCard, 'kind'>): boolean {
  return cardKind(card.kind)?.closeOnFinish === true;
}

/** Core completion obligation refusing both `squawk_done` (`blocking_card_pending`) and Operator
 *  Finish (`bypassOnHumanFinish: false`) while any blocking card is open (§2). Finish closes the
 *  cards of a `closeOnFinish` kind instead. */
export const blockingCardsCompletionObligation: CompletionObligationDefinition = {
  id: 'core:blocking-cards',
  order: 0,
  bypassOnHumanFinish: false,
  evaluate({ run, humanFinish }) {
    if (!hasBlockingOpenCard(run)) return undefined;
    const blocking = (run.cards ?? []).filter(
      (card) => card.blocking && isOpenCardPhase(card.phase)
        && !(humanFinish && closesOnFinish(card)),
    );
    const count = blocking.length;
    if (count === 0) return undefined;
    const noun = count === 1 ? '1 required supervisor card is' : `${count} required supervisor cards are`;
    return {
      code: 'blocking_card_pending',
      message: `${noun} still open. End your turn to wait for completion, or clear the card with squawk_action before finishing.`,
    };
  },
};

export function registerCoreCompletionObligations(): void {
  registerCompletionObligation(blockingCardsCompletionObligation);
  registerCompletionObligation(processWaitCompletionObligation);
}

import { askCardIdOf, askOf, askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import type { RunEvent } from '@open-mercato/cezar-contract/events';
import { cardAttachmentsSchema } from '@open-mercato/cezar-contract/card-attachments';
import { pruneClosedCards, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { RunStore } from '../../runs/store.ts';
import { barrierReferencedCardIds, openCardBarrierWait } from './card-barrier.ts';
import { askCardKey, buildQuestionCard } from './question-cards.ts';

/**
 * A question card is saved in two writes: its `ask.requested` (which names the card by `cardId`)
 * and then `run.cards`. Both writers, `squawk_ask` and saved-ask conversion, put the card on the
 * card barrier before the ask. A stop between the two writes leaves the barrier naming a card that
 * `run.cards` does not hold. This step recreates each such card from its `ask.requested`: same id,
 * `askSeq` and `requestId`, open on that barrier. It runs before the barrier is reconciled against
 * `run.cards`, which would otherwise drop the card and lose the question.
 *
 * A card the barrier does not name is not restored: the ask that opened it failed and said so, or
 * Stop or a cancel ended its barrier. An ask the transcript shows closed (a card close event, an
 * answer or `human-ask-closed` for its `askSeq`) is not restored either. Returns true when cards
 * were restored.
 */
export function restoreUnsavedAskCards(store: RunStore, runId: string): boolean {
  const run = store.getRun(runId);
  const barrier = run && !run.archived && !store.claims.writeRefusal(runId) ? openCardBarrierWait(run) : undefined;
  if (!run || !barrier) return false;
  const saved = new Set((run.cards ?? []).map((card) => card.id));
  const missing = new Set(barrier.cardIds.filter((id) => !saved.has(id)));
  if (missing.size === 0) return false;
  const events = store.eventLog.readEvents(runId);
  const restored: SupervisorCard[] = [];
  for (const [index, event] of events.entries()) {
    const cardId = askCardIdOf(event);
    if (cardId === undefined || !missing.has(cardId)) continue;
    missing.delete(cardId);
    const card = unsavedAskCard(runId, cardId, event, barrier.id);
    if (card && !askClosedAfter(events.slice(index + 1), card.id, event.seq)) restored.push(card);
  }
  if (restored.length === 0) return false;
  const latest = store.getRun(runId) ?? run;
  const cards = pruneClosedCards([...(latest.cards ?? []), ...restored], barrierReferencedCardIds(latest)).map((entry) => supervisorCardSchema.parse(entry));
  store.updateRun(runId, { cards });
  for (const card of restored) store.eventLog.appendEvent(runId, { type: 'card.created', cardId: card.id, kind: 'question', title: card.title, key: card.key });
  return true;
}

function unsavedAskCard(runId: string, cardId: string, event: RunEvent, waitId: string): SupervisorCard | undefined {
  const ask = askOf(event);
  const request = ask && askRequestOf(ask);
  if (!ask || !request) return undefined;
  const attachments = cardAttachmentsSchema.optional().safeParse(ask.attachments).data;
  return buildQuestionCard({
    id: cardId, key: askCardKey({ ...request, attachments }), runId, questions: request.questions, context: request.context, attachments,
    askSeq: ask.seq, askRequestId: ask.requestId, waitId, now: event.ts,
  });
}

const CARD_CLOSE_EVENTS: ReadonlySet<string> = new Set(['card.submitted', 'card.cleared', 'card.dismissed']);

function askClosedAfter(later: readonly RunEvent[], cardId: string, askSeq: number): boolean {
  return later.some((event) => (CARD_CLOSE_EVENTS.has(event.type) && event.cardId === cardId)
    || ((event.type === 'human-input-delivered' || event.type === 'human-ask-closed') && event.askSeq === askSeq));
}

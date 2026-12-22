import { randomUUID } from 'node:crypto';
import { askOf, askOfCard, askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import type { PendingAskFacts } from '../../runs/transcript-facts.ts';
import { pruneClosedCards, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { HumanWaitEntry } from '@open-mercato/cezar-contract/waits';
import type { AskRequest } from '../../core/ask.ts';
import { isNativeQuestionCard, questionCardAskSeq } from '../../core/question-card.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { stripSubmitScratch } from '../../runs/pr-card-clear.ts';
import { attachBlockingCardToBarrier, barrierCanTake, barrierReferencedCardIds, markJoinedCards, newCardBarrier } from './card-barrier.ts';
import { boundAskSeqOfInput } from './pending-question-answer.ts';
import { reconcileSubmittingAskQuestionCard } from './question-card-bridge.ts';
import { askCardKey, buildQuestionCard } from './question-cards.ts';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS } from './wait-kinds.ts';

/**
 * Saved data (`.ai/specs/2026-12-10-questions-as-cards.md` §7): a run saved with an open ask, an
 * agent `human` wait that carries questions or a transcript `ask.requested` with no close, converts
 * once into an open `question` card on the card barrier. The old wait is cancelled and the ask
 * closes with `reason: 'converted'`, so the `pendingAsk` fold, which reads only for this
 * conversion, no longer holds it. A newer ask that silently replaced an older one in an old
 * transcript converts as the fold read it (the newest); no question is resurrected.
 */

/** The deterministic id of the card a saved ask converts into: a second recovery finds it. */
export function convertedQuestionCardId(runId: string, askSeq: number): string {
  return uuidFrom(`question-card:${runId}:${askSeq}`);
}

interface SavedAsk { askSeq: number | undefined; request: AskRequest; waitIds: string[]; requestId?: string | undefined }

function savedAsks(run: RunRecord, pendingAsk: PendingAskFacts | undefined): SavedAsk[] {
  const waits = WAIT_KINDS.human.selectOpen(run.waits ?? []).filter((wait) => wait.source === 'agent');
  const foldRequest = pendingAsk ? askRequestOf(pendingAsk) : undefined;
  const asks: SavedAsk[] = [];
  for (const wait of waits) {
    const own = waitRequest(wait);
    const fromFold = waitsOnFold(wait, own, pendingAsk, foldRequest) ? pendingAsk : undefined;
    const request = own ?? (fromFold ? foldRequest : undefined);
    if (!request) continue;
    const askSeq = wait.askSeq ?? fromFold?.seq;
    const same = asks.find((ask) => askSeq !== undefined && ask.askSeq === askSeq);
    if (same) { same.waitIds.push(wait.id); continue; }
    asks.push({ askSeq, request, waitIds: [wait.id], requestId: fromFold?.requestId });
  }
  if (pendingAsk && !pendingAsk.fallback && !asks.some((ask) => ask.askSeq === pendingAsk.seq)) {
    const request = askRequestOf(pendingAsk);
    if (request) asks.push({ askSeq: pendingAsk.seq, request, waitIds: [], requestId: pendingAsk.requestId });
  }
  return asks;
}

/** True when `wait` waits on the transcript's pending ask: it carries that askSeq, or it has no
 *  askSeq and either no questions (a legacy pending-ask row) or the questions the transcript shows
 *  (a crash between showing the question and recording its askSeq). */
function waitsOnFold(wait: HumanWaitEntry, own: AskRequest | undefined, pendingAsk: PendingAskFacts | undefined, foldRequest: AskRequest | undefined): boolean {
  if (!pendingAsk) return false;
  if (wait.askSeq !== undefined) return wait.askSeq === pendingAsk.seq;
  return !own || (!!foldRequest && askCardKey(own) === askCardKey(foldRequest));
}

function waitRequest(wait: HumanWaitEntry): AskRequest | undefined {
  return wait.questions?.length ? askRequestOf({ questions: wait.questions, ...(wait.context !== undefined ? { context: wait.context } : {}) }) : undefined;
}

/** True when an accepted answer bound to `askSeq` is still owed to the agent. */
function hasOwedAnswer(store: RunStore, run: RunRecord, askSeq: number): boolean {
  return (run.agentInputs ?? []).some(input => !input.consumedAt && (!input.deliveredAt || input.awaitingRead) && boundAskSeqOfInput(store, run.id, input) === askSeq);
}

/** Convert every saved open ask of `runId`. True when the run changed. A pre-E5 routed ask
 *  (`routedMessageId`) stays as it is: its answer is the parent's ledger reply, which the
 *  transcript fold still matches. An ask with an accepted answer still owed to the agent is
 *  answered, not open: it stays on its path, and recovery delivers that answer. */
export function convertSavedAsks(store: RunStore, waitEngine: WaitEngine, runId: string): boolean {
  const run = store.getRun(runId);
  if (!run || run.archived || store.claims.writeRefusal(runId)) return false;
  const pendingAsk = store.transcriptFacts.transcriptFacts(runId).pendingAsk;
  if (pendingAsk?.routedMessageId !== undefined) return false;
  const asks = savedAsks(run, pendingAsk).filter(ask => ask.askSeq === undefined || !hasOwedAnswer(store, run, ask.askSeq));
  let converted = false;
  for (const ask of asks) converted = convertSavedAsk(store, waitEngine, runId, ask, pendingAsk?.seq) || converted;
  return converted;
}

/** The id of the card an ask the transcript never showed converts into, from its saved wait: a
 *  second pass after an interrupted one finds that card and the `ask.requested` that names it. */
function unshownQuestionCardId(runId: string, waitId: string): string {
  return uuidFrom(`question-card:${runId}:wait:${waitId}`);
}

/** The card a saved ask already has: by its own id, by the id an earlier pass gave one of its
 *  waits while that wait was unshown (a pass whose wait cancel failed, after which recovery showed
 *  the wait), or by its `askSeq`. */
function savedQuestionCard(run: RunRecord, ask: SavedAsk, id: string): SupervisorCard | undefined {
  const ids = new Set([id, ...ask.waitIds.map((waitId) => unshownQuestionCardId(run.id, waitId))]);
  return (run.cards ?? []).find((card) => ids.has(card.id) || (ask.askSeq !== undefined && card.kind === 'question' && questionCardAskSeq(card) === ask.askSeq));
}

/** A card an older version saved mid-submit, settled first: when its answer reached the agent
 *  (delivered, queued or bound to the continuation) it is submitted; else the submission never
 *  happened, and the card is open again, to join the barrier like any open card. */
function settledSubmission(store: RunStore, waitEngine: WaitEngine, runId: string, card: SupervisorCard | undefined): SupervisorCard | undefined {
  if (card?.phase !== 'submitting') return card;
  if (!reconcileSubmittingAskQuestionCard(store, waitEngine, runId, card)) return { ...stripSubmitScratch(card), phase: 'open' };
  return store.getRun(runId)?.cards?.find((entry) => entry.id === card.id) ?? { ...stripSubmitScratch(card), phase: 'submitted' };
}

/** Converts one saved ask; false when it stays as saved. An open card must join the card barrier,
 *  so an ask whose card the barrier cannot take keeps its wait and transcript ask for a later pass. */
function convertSavedAsk(store: RunStore, waitEngine: WaitEngine, runId: string, ask: SavedAsk, foldSeq: number | undefined): boolean {
  const run = store.getRun(runId)!;
  const id = ask.askSeq === undefined ? unshownQuestionCardId(runId, ask.waitIds[0]!) : convertedQuestionCardId(runId, ask.askSeq);
  const saved = settledSubmission(store, waitEngine, runId, savedQuestionCard(run, ask, id));
  const opensCard = !saved || saved.phase === 'open';
  if (opensCard && !barrierCanTake(run, waitEngine, saved?.id, ask.waitIds.length > 0)) return false;
  const { askSeq, requestId } = transcriptAsk(store, runId, ask, id);
  if (opensCard) {
    const key = askCardKey(ask.request);
    const card = saved ? { ...saved, key } : buildQuestionCard({ id, key, runId, questions: ask.request.questions, context: ask.request.context, askSeq, askRequestId: requestId, now: new Date().toISOString() });
    if (!openConvertedCard(store, waitEngine, runId, card, ask.waitIds, !saved)) return false;
  } else if (ask.waitIds.length) {
    waitEngine.cancel(runId, ask.waitIds, { onCommitFailure: 'skip', log: '[hsq] converted ask wait cancel failed' });
  }
  if (foldSeq === askSeq) store.eventLog.appendEvent(runId, { type: 'human-ask-closed', askSeq, reason: 'converted' });
  return true;
}

/** Saves the converted card on its barrier, then closes the saved ask's waits, so an interruption
 *  leaves the old wait (a later pass converts it into this same card) or the card on its barrier.
 *  When the barrier needs a closed wait's slot, the card names the barrier it will have, and one
 *  commit closes the waits and opens that barrier. False when the waits stay open. */
function openConvertedCard(store: RunStore, waitEngine: WaitEngine, runId: string, card: SupervisorCard, waitIds: readonly string[], created: boolean): boolean {
  const run = store.getRun(runId)!;
  const inSlot = barrierCanTake(run, waitEngine, card.id) ? undefined : newCardBarrier(run, undefined, card.id);
  const attached = inSlot ? { ok: true as const, waitId: inSlot.wait.id } : attachBlockingCardToBarrier(store, waitEngine, runId, undefined, card.id);
  if (!attached.ok) return false;
  const converted = convertedNativeCard(card, attached.waitId);
  const latest = store.getRun(runId) ?? run;
  const others = (latest.cards ?? []).filter((entry) => entry.id !== converted.id);
  store.updateRun(runId, { cards: pruneClosedCards([...others, converted], barrierReferencedCardIds(latest)).map((entry) => supervisorCardSchema.parse(entry)) });
  if (created) store.eventLog.appendEvent(runId, { type: 'card.created', cardId: converted.id, kind: 'question', title: converted.title, key: converted.key });
  if (!waitIds.length) return true;
  const closed = waitEngine.cancel(runId, waitIds, { onCommitFailure: 'skip', log: '[hsq] converted ask wait cancel failed', ...(inSlot ? { successor: inSlot.wait } : {}) });
  if (!closed.length) return false;
  if (inSlot) markJoinedCards(store, runId, inSlot.joinedIds, inSlot.wait.id);
  return true;
}

/** The transcript ask a saved ask's card shows, by `askSeq` and `requestId`: the cockpit pins the
 *  card's ask by its `askRequestId` (`pinnedAskOf`). A wait the transcript never showed gets its
 *  `ask.requested` once, naming the card `cardId`. A wait bound to an ask the fold does not hold
 *  reads that ask's `requestId` from the transcript. */
function transcriptAsk(store: RunStore, runId: string, ask: SavedAsk, cardId: string): { askSeq: number; requestId: string | undefined } {
  if (ask.askSeq !== undefined) {
    const shown = ask.requestId === undefined ? store.eventLog.readEvents(runId).find((entry) => entry.seq === ask.askSeq) : undefined;
    return { askSeq: ask.askSeq, requestId: ask.requestId ?? (shown && askOf(shown)?.requestId) };
  }
  const recorded = askOfCard(store.eventLog.readEvents(runId), cardId);
  if (recorded) return { askSeq: recorded.seq, requestId: recorded.requestId };
  const requestId = randomUUID();
  const appended = store.eventLog.appendEvent(runId, {
    type: 'ask.requested', requestId, cardId, questions: ask.request.questions,
    ...(ask.request.context !== undefined ? { context: ask.request.context } : {}),
  });
  return { askSeq: appended.seq, requestId };
}

/** A native ask's card outlives its tool call after a restart: it becomes an ordinary question card.
 *  The person reads the same question, so the card keeps its `updatedAt`.
 *  The caller gives it the `squawk_ask` key of its ask, so a repeat of that ask returns this card. */
function convertedNativeCard(card: SupervisorCard, waitId: string | undefined): SupervisorCard {
  const { native: _native, ...payload } = card.payload;
  return { ...card, payload, ...(waitId !== undefined ? { waitId } : {}) };
}

/** After a restart, no live native tool call survived: demote any open `payload.native: true`
 *  question cards to ordinary blocking question cards on the card barrier (spec R5, §7). */
export function demoteRecoveredNativeCards(store: RunStore, waitEngine: WaitEngine, runId: string): boolean {
  const run = store.getRun(runId);
  if (!run || run.archived || !run.cards?.length || store.claims.writeRefusal(runId)) return false;
  const openNative = run.cards.filter((card) => card.phase === 'open' && isNativeQuestionCard(card));
  if (!openNative.length) return false;
  let changed = false;
  for (const card of openNative) {
    const attached = card.waitId !== undefined
      ? { ok: true as const, waitId: card.waitId }
      : attachBlockingCardToBarrier(store, waitEngine, runId, undefined, card.id);
    // Keep `payload.native` intact when the wait list is full so reconciliation retries once a wait
    // slot frees instead of leaving an unattached ordinary card whose answer would drop silently.
    if (!attached.ok) continue;
    const latest = store.getRun(runId);
    if (!latest?.cards) continue;
    const nextCards = latest.cards.map((entry) => (entry.id === card.id ? supervisorCardSchema.parse(convertedNativeCard(entry, attached.waitId)) : entry));
    store.updateRun(runId, { cards: nextCards });
    changed = true;
  }
  return changed;
}

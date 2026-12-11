import {
  CARD_OUTCOME_SUMMARY_MAX,
  isOpenCardPhase,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import {
  questionCardAskSeq,
  questionCardInputSchema,
  questionCardSubmitSchema,
  resolveQuestionCardOutcome,
} from '../../core/question-card.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunStore } from '../../runs/store.ts';
import {
  barrierReferencedCardIds,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
  settleSubmittedBlockingCard,
} from './card-barrier.ts';
import { stripSubmitScratch } from './card-helpers.ts';
import { atContinue } from './launch-read-resolver.ts';
import {
  boundAskSeqOfId,
  boundAskSeqOfInput,
  isAskClosed,
  type AskCloseEvent,
} from './pending-question-answer.ts';
import type { WaitEngine } from './wait-engine.ts';

/**
 * Legacy saved-ask card settlement and crash-recovery helpers (`.ai/specs/2026-12-10-questions-as-cards.md` §7).
 * Both `squawk_ask` and runner-native asks are ordinary `question` cards (`question-card-actions.ts`);
 * these helpers remain only to settle legacy/fallback asks and pre-upgrade `submitting` cards.
 */

export function questionCardKeyForAsk(askSeq: number): string {
  return `question:ask:${askSeq}`;
}

export function questionCardIdForAsk(runId: string, askSeq: number): string {
  return uuidFrom(`question-card:${runId}:${askSeq}`);
}

/** Settle a matching open `question` card whenever a legacy/fallback ask is answered or closed via
 *  the transcript-fold close path. Because those paths deliver the answer directly rather than
 *  through the card barrier, any open barrier detaches the card without recording a duplicate
 *  barrier outcome. */
export function settleQuestionCardOnAskClose(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  close: AskCloseEvent,
  answerText?: string,
  options?: { readonly queueWake?: boolean },
): void {
  const run = store.getRun(runId);
  if (!run?.cards?.length || store.claims.writeRefusal(runId)) return;
  const target = run.cards.find((card) =>
    (close.type === 'human-input-delivered' ? card.phase === 'open' : isOpenCardPhase(card.phase))
    && questionCardAskSeq(card) === close.askSeq,
  );
  if (!target) return;

  const now = new Date().toISOString();
  if (close.type === 'human-input-delivered') {
    const resolvedBy = close.source === 'parent' ? 'parent' : 'operator';
    const summary = (answerText?.trim() || 'Answered').slice(0, CARD_OUTCOME_SUMMARY_MAX);
    // Strip `waitId` when detaching so `reconcileCardBarrier` never re-attaches this card as a
    // barrier outcome after a restart (hearsay-tools/squawk#5222).
    const { waitId: _waitId, ...detachedBase } = stripSubmitScratch(target);
    const submitted: SupervisorCard = supervisorCardSchema.parse({
      ...detachedBase,
      phase: 'submitted',
      resolvedAt: now,
      resolvedBy,
      outcomeSummary: summary,
      outcomeData: { askSeq: close.askSeq },
      updatedAt: now,
    });
    const nextCards = pruneClosedCards(
      run.cards.map((card) => (card.id === target.id ? submitted : card)),
      barrierReferencedCardIds(run),
    );
    store.updateRun(runId, { cards: nextCards });
    store.eventLog.appendEvent(runId, {
      type: 'card.submitted',
      cardId: submitted.id,
      kind: submitted.kind,
      resolvedBy,
      outcomeSummary: submitted.outcomeSummary,
    });
    if (waitEngine && openCardBarrierWait(store.getRun(runId))?.cardIds.includes(submitted.id)) {
      detachBlockingCardFromBarrier(store, waitEngine, runId, submitted.id, options);
    }
    return;
  }

  const resolvedBy = close.reason === 'finish'
    ? 'operator'
    : close.reason === 'parent-stopped' || close.reason === 'worker-stopped'
      ? 'stop'
      : 'auto-clear';
  const cleared: SupervisorCard = supervisorCardSchema.parse({
    ...stripSubmitScratch(target),
    phase: 'cleared',
    resolvedAt: now,
    resolvedBy,
    updatedAt: now,
  });
  const nextCards = pruneClosedCards(
    run.cards.map((card) => (card.id === target.id ? cleared : card)),
    barrierReferencedCardIds(run),
  );
  store.updateRun(runId, { cards: nextCards });
  store.eventLog.appendEvent(runId, {
    type: 'card.cleared',
    cardId: cleared.id,
    kind: cleared.kind,
    resolvedBy,
  });
  if (waitEngine && openCardBarrierWait(store.getRun(runId))?.cardIds.includes(cleared.id)) {
    detachBlockingCardFromBarrier(store, waitEngine, runId, cleared.id);
  }
}

/** An accepted Continue answers a linked legacy ask: settle its open `question` card now and detach
 *  it from any open card barrier without adding a duplicate outcome or queuing a wake while the
 *  Continue starts (hearsay-tools/squawk#5218, hearsay-tools/squawk#5222). */
export function settleQuestionCardOnAcceptedAnswer(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  close: Extract<AskCloseEvent, { type: 'human-input-delivered' }>,
  answerText: string | undefined,
): void {
  const run = store.getRun(runId);
  const card = run?.cards?.find((entry) => entry.phase === 'open' && questionCardAskSeq(entry) === close.askSeq);
  if (!card) return;
  try {
    settleQuestionCardOnAskClose(store, waitEngine, runId, close, answerText, { queueWake: false });
  } catch (error) {
    console.warn(`[hsq] question card settle on accepted answer failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function recoveredQuestionOutcome(
  card: SupervisorCard,
  askSeq: number,
): { outcomeSummary: string; outcomeData: Record<string, unknown> } {
  const input = questionCardInputSchema.safeParse(card.payload);
  const submit = questionCardSubmitSchema.safeParse(card.submittedValues);
  if (input.success && submit.success) {
    try {
      return resolveQuestionCardOutcome(input.data, submit.data);
    } catch {
      // Fall back to generic summary if persisted scratch values were partial.
    }
  }
  return { outcomeSummary: 'Answered', outcomeData: { askSeq } };
}

/** Reconcile a crashed `submitting` ask-linked `question` card: returns `true` if answer delivery
 *  intent was already persisted (finalizing the card to `submitted`), or `false` to revert to `open`. */
export function reconcileSubmittingAskQuestionCard(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  card: SupervisorCard,
): boolean {
  const askSeq = questionCardAskSeq(card);
  const run = store.getRun(runId);
  if (askSeq === undefined || !run?.cards?.length || card.phase !== 'submitting') return false;
  const facts = store.transcriptFacts.transcriptFacts(runId);
  const checkpoint = atContinue.checkpoint(run);
  const continuationBound = checkpoint?.origin === 'human'
    && boundAskSeqOfId(facts.projectionIds, checkpoint.id) === askSeq;
  const deliveredOrQueued = isAskClosed(facts.projectionIds, askSeq)
    || continuationBound
    || (run.agentInputs ?? []).some((input) => boundAskSeqOfInput(store, runId, input) === askSeq);
  if (!deliveredOrQueued) return false;

  const now = new Date().toISOString();
  const recovered = recoveredQuestionOutcome(card, askSeq);
  const submitted: SupervisorCard = supervisorCardSchema.parse({
    ...stripSubmitScratch(card),
    phase: 'submitted',
    resolvedAt: now,
    resolvedBy: 'operator',
    outcomeSummary: recovered.outcomeSummary,
    outcomeData: recovered.outcomeData,
    updatedAt: now,
  });
  const nextCards = pruneClosedCards(
    run.cards.map((entry) => (entry.id === card.id ? submitted : entry)),
    barrierReferencedCardIds(run),
  );
  store.updateRun(runId, { cards: nextCards });
  store.eventLog.appendEvent(runId, {
    type: 'card.submitted',
    cardId: submitted.id,
    kind: submitted.kind,
    resolvedBy: 'operator',
    outcomeSummary: submitted.outcomeSummary,
  });
  if (waitEngine && openCardBarrierWait(store.getRun(runId))?.cardIds.includes(submitted.id)) {
    settleSubmittedBlockingCard(store, waitEngine, runId, submitted);
  }
  return true;
}

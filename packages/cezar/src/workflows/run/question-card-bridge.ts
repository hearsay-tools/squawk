import {
  isOpenCardPhase,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import {
  isNativeQuestionCard,
  questionCardAskSeq,
  questionCardInputSchema,
  questionCardSubmitSchema,
  resolveQuestionCardOutcome,
} from '../../core/question-card.ts';
import type { CardWaitEntry } from '@open-mercato/cezar-contract/waits';
import { uuidFrom } from '../../core/uuid-from.ts';
import { LIVE_STATUSES } from './card-helpers.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { closeQuestionCard, recordQuestionAnswer } from './question-cards.ts';
import { detachBlockingCardFromBarrier, openCardBarrierWait } from './card-barrier.ts';
import { applyCardExit } from './card-exit-apply.ts';
import { atContinue } from './launch-read-resolver.ts';
import {
  boundAskSeqOfId,
  boundAskSeqOfInput,
  isAskClosed,
  messageBinding,
  sendingMessage,
  type AskCloseEvent,
} from './pending-question-answer.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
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
  options?: { readonly queueWake?: boolean; readonly beforeBarrier?: () => void },
): void {
  const run = store.getRun(runId);
  if (!run?.cards?.length || store.claims.writeRefusal(runId)) return;
  const target = run.cards.find((card) =>
    (close.type === 'human-input-delivered' ? card.phase === 'open' : isOpenCardPhase(card.phase))
    && questionCardAskSeq(card) === close.askSeq,
  );
  if (!target) return;

  if (close.type === 'human-input-delivered') {
    applyCardExit(store, waitEngine, runId, {
      cardId: target.id,
      exit: 'question-answer-delivered',
      resolvedBy: close.source === 'parent' ? 'parent' : 'operator',
      outcomeSummary: answerText?.trim() || 'Answered',
      outcomeData: { askSeq: close.askSeq },
    }, options);
    return;
  }

  const resolvedBy = close.reason === 'finish'
    ? 'operator'
    : close.reason === 'parent-stopped' || close.reason === 'worker-stopped'
      ? 'stop'
      : 'auto-clear';
  applyCardExit(store, waitEngine, runId, { cardId: target.id, exit: 'question-close', resolvedBy }, options);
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

/** Failed runs can Continue beside an unanswered card. Restoring the card does not
 * admit an answer until the run is live again. Never undo Stop or retirement. */
export function canReconcileMessage(run: RunRecord): boolean {
  return !run.stopping && !(run.delegation?.role === 'worker' && run.delegation.destroy)
    && (LIVE_STATUSES.has(run.status) || run.status === 'failed');
}

/** Only a receipt stamped on this exact submit counts. In particular a human checkpoint
 * with the same step name, a transcript message and a prior attempt are not receipts. */
function hasMessageReceipt(runId: string, card: SupervisorCard): boolean {
  const askSeq = questionCardAskSeq(card);
  const token = card.submitToken;
  const values = card.submittedValues;
  const via = values?.acceptedMessage;
  return askSeq !== undefined && !!token && (via === 'live' || via === 'continue')
    && values?.messageBinding === messageBinding({ runId, cardId: card.id, askSeq, token });
}

function queueRecoveredWake(run: RunRecord | undefined, via: unknown): boolean {
  return !run?.archived && run?.status !== 'failed' && (via !== 'continue' || !atContinue.checkpoint(run));
}

export function recoverMessage(store: RunStore, waitEngine: WaitEngine | undefined, runId: string, card: SupervisorCard): boolean {
  if (!hasMessageReceipt(runId, card)) return false;
  const answer = card.submittedValues?.messageAnswer;
  // Finish the barrier below, after the same validation as an already submitted retry.
  const closed = closeQuestionCard(store, undefined, runId, card.id, {
    phase: 'submitted', from: 'submitting', resolvedBy: 'operator', barrier: 'detach',
    answer: typeof answer === 'string' ? answer : undefined,
  });
  if (closed && waitEngine) detachRecoveredMessage(store, waitEngine, runId, closed.card);
  return true;
}

/** A crash between the card write and the answer event leaves a submitted card. Repair
 * its transcript before any barrier can resolve, without writing another user message. */
export function repairMessageAnswers(store: RunStore, runId: string): void {
  for (const card of store.getRun(runId)?.cards ?? []) repairMessageAnswer(store, runId, card);
}

function submittedMessage(card: SupervisorCard) {
  const data = card.outcomeData;
  if (card.phase !== 'submitted' || card.kind !== 'question' || typeof data?.messageBinding !== 'string' || !data.messageBinding) return;
  if (data.acceptedMessage !== 'live' && data.acceptedMessage !== 'continue') return;
  if (data.askSeq === undefined || data.askSeq !== questionCardAskSeq(card)) return;
  return data;
}

function provenBarrierMember(run: RunRecord, card: SupervisorCard | undefined): boolean {
  if (!card?.blocking || sendingMessage(card.submitToken)) return false;
  if (card.phase === 'submitting') return hasMessageReceipt(run.id, card);
  return submittedMessage(card)?.deliveredAsMessage === true;
}

export function hasSubmittedMessageAnswer(run: RunRecord): boolean {
  return run.cards?.some(card => submittedMessage(card)?.deliveredAsMessage === true) ?? false;
}

/** Complete only message answers with proof. The caller owns the family and must retire
 * the notice even when a previous recovery already detached the card before crashing. */
export function recoverWorkerMessageAnswers(store: RunStore, waitEngine: WaitEngine, runId: string, retire: (askSeq: number) => void): void {
  for (const { id } of store.getRun(runId)?.cards ?? []) {
    const run = store.getRun(runId);
    if (!run || run.archived || !canReconcileMessage(run) || run.status === 'failed') return;
    const card = run.cards?.find(entry => entry.id === id);
    if (!card || !provenBarrierMember(run, card)) continue;
    if (card.phase === 'submitting') recoverMessage(store, waitEngine, runId, card);
    else detachRecoveredMessage(store, waitEngine, runId, card);
    const closed = store.getRun(runId)?.cards?.find(entry => entry.id === id);
    const seq = closed && questionCardAskSeq(closed);
    if (closed && seq !== undefined && submittedMessage(closed)?.deliveredAsMessage === true) retire(seq);
  }
}

/** A failed run keeps resolved results but cancels open waits on its first update.
 * Commit the sibling input before publishing even a card close. On interruption the
 * receipt still owns the answer and normal reconciliation can finish the close. */
export function holdFailedMessageResults(run: RunRecord, waitEngine: WaitEngine): void {
  const barrier = openCardBarrierWait(run);
  if (!barrier?.outcomes?.length || !barrier.cardIds.length) return;
  if (!barrier.cardIds.every(id => provenBarrierMember(run, run.cards?.find(card => card.id === id)))) return;
  if (run.cards?.some(card => card.blocking && isOpenCardPhase(card.phase) && !barrier.cardIds.includes(card.id))) return;
  waitEngine.resolveWait(run.id, barrier.id, { cardIds: [], outcomes: barrier.outcomes }, undefined, undefined, { queueWake: false });
}

/** Filing again (including a parent cascade) refreshes archivedAt without a restore.
 * Only a restore changes manualUnarchivedAt. Match the exact owed results too:
 * if detach is interrupted, later outcomes must still wake. */
function heldResultId(run: RunRecord, barrier: CardWaitEntry): string {
  const outcomes = barrier.outcomes?.map(outcome => [outcome.cardId, outcome.resolvedAt]);
  return `archived-card-result:restore:${uuidFrom(JSON.stringify([run.id, run.manualUnarchivedAt, barrier.id, outcomes]))}`;
}

function detachRecoveredMessage(store: RunStore, waitEngine: WaitEngine, runId: string, card: SupervisorCard): void {
  const data = submittedMessage(card);
  const run = store.getRun(runId);
  const barrier = openCardBarrierWait(run);
  if (!data || !run || !barrier?.cardIds.includes(card.id)) return;
  if (run.archived && barrier.cardIds.length === 1 && barrier.outcomes?.length) {
    const projectionId = heldResultId(run, barrier);
    if (!store.eventLog.hasProjection(runId, projectionId)) {
      store.eventLog.appendEvent(runId, { type: 'question-answer-barrier-held', projectionId, waitId: barrier.id });
    }
  }
  detachBlockingCardFromBarrier(store, waitEngine, runId, card.id, { queueWake: queueRecoveredWake(run, data.acceptedMessage) });
}

export function archivedMessageResults(store: RunStore, run: RunRecord): Set<string> {
  const held = new Set<string>();
  for (const wait of WAIT_KINDS.card.select(run.waits ?? [])) {
    if (wait.phase === 'resolved' && wait.outcomes?.length && store.eventLog.hasProjection(run.id, heldResultId(run, wait))) held.add(wait.id);
  }
  return held;
}

/** A submitted card has shed its submit token. Only its saved outcome supplies the
 * delivery and retry identities; never use the incoming retry to fill in either. */
export function repairMessageAnswer(store: RunStore, runId: string, card: SupervisorCard, waitEngine?: WaitEngine): void {
  const data = submittedMessage(card);
  if (!data) return;
  const projectionId = `card-message-submitted:${data.messageBinding}`;
  if (!store.eventLog.hasProjection(runId, projectionId)) {
    store.eventLog.appendEvent(runId, { type: 'card.submitted', projectionId, cardId: card.id, kind: card.kind,
      resolvedBy: card.resolvedBy, outcomeSummary: card.outcomeSummary });
  }
  recordQuestionAnswer(store, runId, card, false);
  // Startup reconciles the whole barrier separately. An explicit retry must finish
  // the interrupted detach itself, even when the answer events already exist.
  if (waitEngine) detachRecoveredMessage(store, waitEngine, runId, card);
}

/** A legacy native or saved ask can also have a queued parent answer. */
export function reconcileSubmittingAskQuestionCard(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  card: SupervisorCard,
): boolean {
  const askSeq = questionCardAskSeq(card);
  const run = store.getRun(runId);
  if (askSeq === undefined || !run?.cards?.length || card.phase !== 'submitting') return false;
  if (store.unavailable || store.claims.writeRefusal(runId)) return true;
  if (card.submittedValues?.messageBinding !== undefined) return recoverMessage(store, waitEngine, runId, card);
  if (!isNativeQuestionCard(card) && card.key !== questionCardKeyForAsk(askSeq)) return false;
  const facts = store.transcriptFacts.transcriptFacts(runId);
  const checkpoint = atContinue.checkpoint(run);
  const continuationBound = checkpoint?.origin === 'human'
    && boundAskSeqOfId(facts.projectionIds, checkpoint.id) === askSeq;
  const deliveredOrQueued = isAskClosed(facts.projectionIds, askSeq)
    || continuationBound
    || (run.agentInputs ?? []).some((input) => boundAskSeqOfInput(store, runId, input) === askSeq);
  if (!deliveredOrQueued) return false;

  applyCardExit(store, waitEngine, runId, {
    cardId: card.id,
    exit: 'submit',
    resolvedBy: 'operator',
    ...recoveredQuestionOutcome(card, askSeq),
  });
  return true;
}

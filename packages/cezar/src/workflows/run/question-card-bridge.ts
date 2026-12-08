import type { AskQuestion, AskRequest } from '@open-mercato/cezar-contract/ask-schema';
import {
  CARD_OPEN_LIMIT,
  CARD_OUTCOME_SUMMARY_MAX,
  CARD_TITLE_MAX,
  isOpenCardPhase,
  openCardCountOf,
  pruneClosedCards,
  supervisorCardSchema,
  type SubmitCardResponse,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { cardKindsSealed, hasCardKind } from '../../core/card-kind-registry.ts';
import { isTaskActor, type TaskActor } from '../../core/task-actor-policy.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunStore } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import {
  attachBlockingCardToBarrier,
  barrierReferencedCardIds,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
  settleSubmittedBlockingCard,
} from './card-barrier.ts';
import {
  hasNonAskBlockingOpenCard,
  isAskLinkedQuestionCard,
  noSessionContinueRefusal,
  questionCardAskSeq,
  stripSubmitScratch,
} from './card-helpers.ts';
export { hasNonAskBlockingOpenCard, isAskLinkedQuestionCard, questionCardAskSeq };
import { isQuestionPending } from './human-waits.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import type {
  AnswerPendingQuestionOptions,
  AnswerPendingQuestionResult,
  AskCloseEvent,
} from './pending-question-answer.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { WaitEngine } from './wait-engine.ts';

/**
 * Bridge converging `squawk_ask` / native structured questions onto the shared Supervisor Cards
 * controller and `kind: 'card'` blocking barrier without breaking legacy `ask.requested`,
 * `HumanWaitEntry`, `task_send (askSeq)`, or `hsq worker answer` flows (Slice 4).
 */

export function questionCardKeyForAsk(askSeq: number): string {
  return `question:ask:${askSeq}`;
}

export function questionCardIdForAsk(runId: string, askSeq: number): string {
  return uuidFrom(`question-card:${runId}:${askSeq}`);
}

export function questionCardTitle(questions: readonly AskQuestion[]): string {
  if (questions.length === 1) return questions[0]!.header.slice(0, CARD_TITLE_MAX);
  return questions.map((question) => question.header).join(' · ').slice(0, CARD_TITLE_MAX);
}

/** Create and track a `question` card for a newly surfaced structured ask, joining any open
 *  `kind: 'card'` barrier wait automatically when another blocking card already exists. */
export function syncQuestionCardForAsk(
  store: RunStore,
  waitEngine: WaitEngine,
  runId: string,
  ask: AskRequest,
  askSeq: number,
  askRequestId?: string,
): SupervisorCard | undefined {
  if (!cardKindsSealed() || !hasCardKind('question')) return undefined;
  const run = store.getRun(runId);
  if (!run || run.archived || store.claims.writeRefusal(runId)) return undefined;
  if (!ask.questions.length) return undefined;

  const key = questionCardKeyForAsk(askSeq);
  const existing = (run.cards ?? []).find(
    (card) => card.key === key || questionCardAskSeq(card) === askSeq,
  );
  if (existing) return existing;
  if (openCardCountOf(run) >= CARD_OPEN_LIMIT) return undefined;

  const now = new Date().toISOString();
  const id = questionCardIdForAsk(runId, askSeq);
  let card: SupervisorCard = supervisorCardSchema.parse({
    id,
    key,
    kind: 'question',
    authority: 'supervisor',
    blocking: true,
    notify: 'while-open',
    phase: 'open',
    title: questionCardTitle(ask.questions),
    ...(ask.context !== undefined ? { context: ask.context } : {}),
    payload: {
      questions: ask.questions,
      askSeq,
      ...(askRequestId ? { askRequestId } : {}),
    },
    createdAt: now,
    updatedAt: now,
    createdByRunId: runId,
  });

  // Join the shared `kind: 'card'` barrier if another blocking card is already open.
  if (openCardBarrierWait(run)) {
    const attached = attachBlockingCardToBarrier(store, waitEngine, runId, undefined, card.id);
    if (attached.ok) card = { ...card, waitId: attached.waitId };
  }

  const latest = store.getRun(runId) ?? run;
  const nextCards = pruneClosedCards([...(latest.cards ?? []), card], barrierReferencedCardIds(latest));
  try {
    store.updateRun(runId, { cards: nextCards });
    store.eventLog.appendEvent(runId, {
      type: 'card.created',
      cardId: card.id,
      kind: card.kind,
      title: card.title,
      key: card.key,
    });
  } catch (error) {
    console.warn(`[hsq] question card sync failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  return card;
}

/** Settle the matching open `question` card whenever its linked ask is answered or closed via
 *  legacy/CLI paths (`POST /messages`, `Continue`, `task_send (askSeq)`, `worker answer`, Finish, Stop). */
export function settleQuestionCardOnAskClose(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  close: AskCloseEvent,
  answerText?: string,
): void {
  const run = store.getRun(runId);
  if (!run?.cards?.length || store.claims.writeRefusal(runId)) return;
  const target = run.cards.find(
    (card) => isOpenCardPhase(card.phase) && questionCardAskSeq(card) === close.askSeq,
  );
  if (!target) return;

  const now = new Date().toISOString();
  if (close.type === 'human-input-delivered') {
    const resolvedBy = close.source === 'parent' ? 'parent' : 'operator';
    const summary = (answerText?.trim() || 'Answered').slice(0, CARD_OUTCOME_SUMMARY_MAX);
    const submitted: SupervisorCard = supervisorCardSchema.parse({
      ...stripSubmitScratch(target),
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
      settleSubmittedBlockingCard(store, waitEngine, runId, submitted);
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

export interface AskCardSubmitDeps {
  readonly store: RunStore;
  readonly waitEngine?: WaitEngine | undefined;
  answerPendingQuestion?: ((taskId: string, opts: AnswerPendingQuestionOptions) => AnswerPendingQuestionResult) | undefined;
  settleLinkedAskForBarrier?: ((runId: string, askSeq: number, answerText: string, actor: TaskActor) => void) | undefined;
}

function formattedAnswerOf(card: SupervisorCard): string {
  const full = card.outcomeData?.formattedAnswer;
  if (typeof full === 'string' && full.trim().length > 0) return full;
  return card.outcomeSummary?.trim() || 'Answered';
}

function finishBarrierAskCard(
  deps: AskCardSubmitDeps,
  runId: string,
  submittedCard: SupervisorCard,
  askSeq: number,
  answerText: string,
  actor: TaskActor,
): SubmitCardResponse {
  deps.settleLinkedAskForBarrier?.(runId, askSeq, answerText, actor);
  const settled = deps.waitEngine
    ? settleSubmittedBlockingCard(deps.store, deps.waitEngine, runId, submittedCard)
    : { barrierResolved: false };
  const latestRun = deps.store.getRun(runId);
  const latest = latestRun?.cards?.find((entry) => entry.id === submittedCard.id) ?? submittedCard;
  return {
    submitted: true,
    card: latest,
    resumed: settled.barrierResolved && !isQuestionPending(latestRun),
  };
}

function finishStandaloneAskCard(
  deps: AskCardSubmitDeps,
  runId: string,
  submittedCard: SupervisorCard,
  askSeq: number,
  answerText: string,
  actor: TaskActor,
): SubmitCardResponse {
  if (!deps.answerPendingQuestion) {
    return { submitted: true, card: submittedCard, resumed: false };
  }
  const delivery = deps.answerPendingQuestion(runId, {
    text: answerText,
    source: isTaskActor(actor) ? 'parent' : 'user',
    askSeq,
  });
  const latest = deps.store.getRun(runId)?.cards?.find((entry) => entry.id === submittedCard.id) ?? submittedCard;
  if (delivery.ok) return { submitted: true, card: latest, resumed: true };
  if (delivery.code === 'stale_question') return { submitted: true, card: latest, resumed: false };
  return {
    submitted: true,
    card: latest,
    resumed: false,
    resumeRefusal: noSessionContinueRefusal(delivery.error) ? 'no_session' : 'unavailable',
  };
}

/** Finish submitting an ask-linked `question` card: either deliver directly through the shared
 *  `answerPendingQuestion` seam (standalone ask), or settle the linked ask and fold its answer
 *  into the shared `kind: 'card'` barrier wait (multi-card barrier). */
export function finishSubmittedAskQuestionCard(
  deps: AskCardSubmitDeps,
  runId: string,
  submittedCard: SupervisorCard,
  actor: TaskActor,
): SubmitCardResponse {
  const askSeq = questionCardAskSeq(submittedCard)!;
  const run = deps.store.getRun(runId);
  const barrier = openCardBarrierWait(run);
  const otherOpenBlocking = (run?.cards ?? []).some(
    (card) => card.id !== submittedCard.id && card.blocking && isOpenCardPhase(card.phase),
  );
  const hasOtherBarrierOutcomes = Boolean(barrier?.outcomes?.some((entry) => entry.cardId !== submittedCard.id));
  const answerText = formattedAnswerOf(submittedCard);

  if (barrier && (otherOpenBlocking || hasOtherBarrierOutcomes)) {
    return finishBarrierAskCard(deps, runId, submittedCard, askSeq, answerText, actor);
  }
  if (barrier && deps.waitEngine && barrier.cardIds.includes(submittedCard.id)) {
    detachBlockingCardFromBarrier(deps.store, deps.waitEngine, runId, submittedCard.id);
  }
  return finishStandaloneAskCard(deps, runId, submittedCard, askSeq, answerText, actor);
}

/** Settle a linked `ask.requested` / `HumanWaitEntry` when its `question` card closes inside a
 *  multi-card `kind: 'card'` barrier so the barrier owns the single bundled wake. */
export function settleLinkedAskForBarrier(
  deps: {
    store: RunStore;
    active: ReadonlyMap<string, ActiveRun>;
    closeAsk(taskId: string, close: AskCloseEvent): void;
    retireQuestionNotice(taskId: string, askSeq?: number): void;
  },
  runId: string,
  askSeq: number,
  answerText: string,
  actor: TaskActor,
): void {
  const state = deps.active.get(runId);
  const stepId = state?.liveSession.currentStepId ?? deps.store.getRun(runId)?.currentStepId;
  if (!isTaskActor(actor)) {
    deps.store.eventLog.appendEvent(runId, {
      type: 'user-message',
      ...(stepId ? { stepId } : {}),
      text: answerText,
      imageCount: 0,
      images: [],
    });
  }
  deps.store.commitOutcome(runId, { kind: 'answered', askSeq });
  deps.closeAsk(runId, {
    type: 'human-input-delivered',
    askSeq,
    source: isTaskActor(actor) ? 'parent' : 'human',
  });
  deps.retireQuestionNotice(runId, askSeq);
  if (state) {
    transitionTurnBoundary(state, {
      kind: 'input-submitted',
      phase: 'refresh-question',
      session: state.liveSession.session,
      pending: hasPendingHumanAsk(runId, (id) => pendingHumanAskSeq(deps.store.transcriptFacts, id)),
    });
  }
}

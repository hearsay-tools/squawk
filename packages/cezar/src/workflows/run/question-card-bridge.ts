import type { AskRequest } from '@open-mercato/cezar-contract/ask-schema';
import {
  CARD_OPEN_LIMIT,
  CARD_OUTCOME_SUMMARY_MAX,
  isOpenCardPhase,
  openCardCountOf,
  pruneClosedCards,
  supervisorCardSchema,
  type SubmitCardResponse,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { cardKindsSealed, hasCardKind, type CardExecutionResult } from '../../core/card-kind-registry.ts';
import {
  questionCardAskSeq,
  questionCardInputSchema,
  questionCardSubmitSchema,
  resolveQuestionCardOutcome,
} from '../../core/question-card.ts';
import { isTaskActor, type TaskActor } from '../../core/task-actor-policy.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import { openWaits } from '../waits.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import {
  attachBlockingCardToBarrier,
  barrierReferencedCardIds,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
  settleSubmittedBlockingCard,
} from './card-barrier.ts';
import {
  CardActionError,
  noSessionContinueRefusal,
  stripSubmitScratch,
} from './card-helpers.ts';
import { buildQuestionCard, isNativeQuestionCard } from './question-cards.ts';
import { atContinue } from './launch-read-resolver.ts';
import { isQuestionPending } from './human-waits.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import {
  boundAskSeqOfId,
  boundAskSeqOfInput,
  isAskClosed,
  type AnswerPendingQuestionOptions,
  type AnswerPendingQuestionResult,
  type AskCloseEvent,
} from './pending-question-answer.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { WaitEngine } from './wait-engine.ts';

/**
 * The card of a runner-native ask (`payload.native`), which keeps its `HumanWaitEntry`,
 * `ask.requested` fold and live tool call until hearsay-tools/squawk#5233 makes native asks
 * ordinary `question` cards. `squawk_ask` questions are cards from the start (`question-cards.ts`).
 */

export function questionCardKeyForAsk(askSeq: number): string {
  return `question:ask:${askSeq}`;
}

export function questionCardIdForAsk(runId: string, askSeq: number): string {
  return uuidFrom(`question-card:${runId}:${askSeq}`);
}

/** A newer native ask replaces the run's one native slot: only native cards are superseded, never
 *  a `squawk_ask` question. */
function supersedeOlderNativeCards(
  cards: readonly SupervisorCard[] | undefined,
  askSeq: number,
  now: string,
): { cards: SupervisorCard[]; supersededIds: string[] } {
  const supersededIds: string[] = [];
  const next = (cards ?? []).map((entry): SupervisorCard => {
    if (!isOpenCardPhase(entry.phase) || !isNativeQuestionCard(entry) || questionCardAskSeq(entry) === askSeq) {
      return entry;
    }
    supersededIds.push(entry.id);
    return supervisorCardSchema.parse({
      ...stripSubmitScratch(entry),
      phase: 'cleared',
      resolvedAt: now,
      resolvedBy: 'auto-clear',
      updatedAt: now,
    });
  });
  return { cards: next, supersededIds };
}

/** Create and track the `question` card of a newly surfaced native ask, joining any open
 *  `kind: 'card'` barrier wait automatically when another blocking card already exists. */
export function syncNativeQuestionCard(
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
  let card: SupervisorCard = buildQuestionCard({
    id, key, runId, questions: ask.questions, context: ask.context, askSeq, askRequestId, native: true, now,
  });

  // Join the shared `kind: 'card'` barrier if another blocking card is already open.
  // If attachment is refused (e.g. barrier at CARD_BARRIER_OUTCOMES_MAX), skip creating the
  // card so the legacy ask fallback remains intact without risking an oversized barrier wait.
  if (openCardBarrierWait(run)) {
    const attached = attachBlockingCardToBarrier(store, waitEngine, runId, undefined, card.id);
    if (!attached.ok) return undefined;
    card = { ...card, waitId: attached.waitId };
  }

  const latest = store.getRun(runId) ?? run;
  const { cards: baseCards, supersededIds } = supersedeOlderNativeCards(latest.cards, askSeq, now);
  const nextCards = pruneClosedCards([...baseCards, card], barrierReferencedCardIds(latest));
  try {
    store.updateRun(runId, { cards: nextCards });
    for (const staleId of supersededIds) {
      store.eventLog.appendEvent(runId, { type: 'card.cleared', cardId: staleId, kind: 'question', resolvedBy: 'auto-clear' });
      if (openCardBarrierWait(store.getRun(runId))?.cardIds.includes(staleId)) {
        detachBlockingCardFromBarrier(store, waitEngine, runId, staleId);
      }
    }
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
 *  legacy/CLI paths (`POST /messages`, `Continue`, `task_send (askSeq)`, `worker answer`, Finish, Stop).
 *  Because those paths deliver the answer directly rather than through the card barrier, any open
 *  barrier detaches the card without recording a duplicate barrier outcome. */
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

/** An accepted Continue answers the linked ask: settle its open `question` card now and detach it
 *  from any open card barrier without adding a duplicate outcome or queuing a wake while the
 *  Continue starts (hearsay-tools/squawk#5218, hearsay-tools/squawk#5222). The ask closes at the
 *  end of the opening turn, so a restart can replay the answer, and that close finds no open card. */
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
  // The Continue is already committed: a failed card write must not refuse it. The ask's close at
  // turn end settles the card then.
  try {
    settleQuestionCardOnAskClose(store, waitEngine, runId, close, answerText, { queueWake: false });
  } catch (error) {
    console.warn(`[hsq] question card settle on accepted answer failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface AskCardBridgeCallbacks {
  answerPendingQuestion?: ((taskId: string, opts: AnswerPendingQuestionOptions) => AnswerPendingQuestionResult) | undefined;
  settleLinkedAskForBarrier?: ((runId: string, askSeq: number, answerText: string, actor: TaskActor) => void) | undefined;
  isLiveNativeAsk?: ((runId: string, askSeq: number) => boolean) | undefined;
}

export interface AskCardSubmitDeps extends AskCardBridgeCallbacks {
  readonly store: RunStore;
  readonly waitEngine?: WaitEngine | undefined;
}

/** True when `askSeq` is an active runner-native ask (`via: 'native-ask'`) on an open live session
 *  whose RPC must receive the answer through `sendMessage` before `sendAgentMessage` can run. */
export function isLiveNativeAsk(
  store: RunStore,
  active: ReadonlyMap<string, ActiveRun>,
  runId: string,
  askSeq: number,
): boolean {
  if (!active.get(runId)?.liveSession.session?.open) return false;
  const run = store.getRun(runId);
  return WAIT_KINDS.human.select(openWaits(run ?? {}))
    .some((wait) => wait.askSeq === askSeq && wait.via === 'native-ask');
}

function formattedAnswerOfResult(result: CardExecutionResult): string {
  const full = result.outcomeData?.formattedAnswer;
  if (typeof full === 'string' && full.trim().length > 0) return full;
  return result.outcomeSummary?.trim() || 'Answered';
}

function commitBarrierAskCard(
  deps: AskCardSubmitDeps,
  runId: string,
  askSeq: number,
  answerText: string,
  actor: TaskActor,
  commitSubmitted: () => { card: SupervisorCard; runStatus: RunRecord['status'] },
): SubmitCardResponse {
  // Persist ask closure before committing the card `submitted` so a crash cannot leave
  // `pendingAsk` open behind an already-submitted card.
  deps.settleLinkedAskForBarrier?.(runId, askSeq, answerText, actor);
  const { card: submittedCard } = commitSubmitted();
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

function commitDirectAskCard(
  deps: AskCardSubmitDeps,
  runId: string,
  askSeq: number,
  answerText: string,
  actor: TaskActor,
  detachBarrierAfter: boolean,
  commitSubmitted: (options?: { readonly detachFromBarrier?: boolean }) => { card: SupervisorCard; runStatus: RunRecord['status'] },
  revertSubmitting: () => void,
): SubmitCardResponse {
  // Deliver or persist answer-delivery intent while the card is still `submitting`, so a crash
  // before delivery reverts the card to `open` instead of refusing retry with `card_already_submitted`.
  const delivery = deps.answerPendingQuestion?.(runId, {
    text: answerText,
    source: isTaskActor(actor) ? 'parent' : 'user',
    askSeq,
  });
  if (delivery && !delivery.ok && delivery.code !== 'stale_question' && !noSessionContinueRefusal(delivery.error)) {
    revertSubmitting();
    throw new CardActionError(409, 'incompatible_state', delivery.error);
  }
  const { card: submittedCard } = commitSubmitted({ detachFromBarrier: true });
  if (detachBarrierAfter && deps.waitEngine) {
    detachBlockingCardFromBarrier(
      deps.store,
      deps.waitEngine,
      runId,
      submittedCard.id,
      delivery?.ok && delivery.state === 'queued' ? { queueWake: false } : undefined,
    );
  }
  const latest = deps.store.getRun(runId)?.cards?.find((entry) => entry.id === submittedCard.id) ?? submittedCard;
  if (!delivery) return { submitted: true, card: latest, resumed: false };
  if (delivery.ok) return { submitted: true, card: latest, resumed: true };
  if (delivery.code === 'stale_question') return { submitted: true, card: latest, resumed: false };
  return {
    submitted: true,
    card: latest,
    resumed: false,
    resumeRefusal: 'no_session',
  };
}

/** Commit and finish an ask-linked `question` card: persists/delivers the answer BEFORE closing
 *  the card, routes live native asks through the runner's native answer seam, and folds
 *  non-native multi-card asks into the shared `kind: 'card'` barrier wait. */
export function commitAndFinishAskQuestionCard(
  deps: AskCardSubmitDeps,
  runId: string,
  submittingCard: SupervisorCard,
  result: CardExecutionResult,
  actor: TaskActor,
  commitSubmitted: (options?: { readonly detachFromBarrier?: boolean }) => { card: SupervisorCard; runStatus: RunRecord['status'] },
  revertSubmitting: () => void,
): SubmitCardResponse {
  const askSeq = questionCardAskSeq(submittingCard)!;
  const run = deps.store.getRun(runId);
  const barrier = openCardBarrierWait(run);
  const otherOpenBlocking = (run?.cards ?? []).some(
    (card) => card.id !== submittingCard.id && card.blocking && isOpenCardPhase(card.phase),
  );
  const hasOtherBarrierOutcomes = Boolean(barrier?.outcomes?.some((entry) => entry.cardId !== submittingCard.id));
  const answerText = formattedAnswerOfResult(result);
  const liveNative = deps.isLiveNativeAsk?.(runId, askSeq) ?? false;
  const inMultiBarrier = Boolean(barrier && (otherOpenBlocking || hasOtherBarrierOutcomes));

  if (inMultiBarrier && !liveNative) {
    return commitBarrierAskCard(deps, runId, askSeq, answerText, actor, commitSubmitted);
  }
  const detachBarrierAfter = Boolean(barrier?.cardIds.includes(submittingCard.id));
  return commitDirectAskCard(deps, runId, askSeq, answerText, actor, detachBarrierAfter, commitSubmitted, revertSubmitting);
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
      askSeq,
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

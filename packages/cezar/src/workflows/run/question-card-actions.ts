import { randomUUID } from 'node:crypto';
import type { AskQuestion } from '@open-mercato/cezar-contract/ask-schema';
import {
  CARD_KEY_MAX,
  CARD_OPEN_LIMIT,
  isOpenCardPhase,
  openCardCountOf,
  openCardsOf,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { SquawkAskRequest } from '@open-mercato/cezar-contract/wait-tools';
import type { NativeQuestionAnswerResult } from '../../core/card-kind-registry.ts';
import { isNativeQuestionCard, questionCardAskSeq } from '../../core/question-card.ts';
import { RUN_IN_USE_ELSEWHERE } from '../../runs/run-claims-topic.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import {
  attachBlockingCardToBarrier,
  barrierReferencedCardIds,
  closesOnFinish,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
} from './card-barrier.ts';
import { applyCardExit } from './card-exit-apply.ts';
import { messageBinding, sendingMessage, whileSendingMessage, type CardMessageAttempt } from './pending-question-answer.ts';
import { canReconcileMessage, recoverMessage, repairMessageAnswer } from './question-card-bridge.ts';
import { reopenedCard } from './card-helpers.ts';
import {
  askCardKey,
  buildQuestionCard,
  closeQuestionCard,
  isAgentQuestionCard,
  openQuestionCards,
  questionCardOfAsk,
  type QuestionCardClose,
} from './question-cards.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import { claimRunFamily } from './run-guards.ts';
import type { RunModuleContext } from './types.ts';
import type { WaitEngine } from './wait-engine.ts';

/** A refusal of `openAskCard`, thrown with the `squawk_ask` error code it answers. */
export class AskCardRefusal extends Error {
  constructor(readonly code: 'cards_full' | 'capacity' | 'unavailable', message: string, readonly openCards?: ReturnType<typeof openCardsOf>) {
    super(message);
    this.name = 'AskCardRefusal';
  }
}

/** The open card of an exact repeat of `ask`: a repeat returns it, also when an artifact it shows is gone. */
export function openAskCardOf(run: Pick<RunRecord, 'cards'> | undefined, ask: SquawkAskRequest): SupervisorCard | undefined {
  const key = askCardKey(ask);
  return run?.cards?.find((card) => isOpenCardPhase(card.phase) && card.key === key && card.kind === 'question');
}

/** Who answered a question card: the human (`user`), the direct parent, or Squawk's notice that the
 *  question could not reach a live parent (`cezar`). */
export type QuestionAnswerActor = 'user' | 'parent' | 'cezar';
const RESOLVED_BY: Record<QuestionAnswerActor, NonNullable<SupervisorCard['resolvedBy']>> = { user: 'operator', parent: 'parent', cezar: 'auto-clear' };

function answerCloseOptions(
  actor: QuestionAnswerActor,
  answer: string,
  delivered: { ok: true; state: 'delivered' | 'queued' } | undefined,
): QuestionCardClose {
  if (!delivered) return { phase: 'submitted', resolvedBy: RESOLVED_BY[actor], answer, barrier: 'outcome' };
  return {
    phase: 'submitted',
    resolvedBy: RESOLVED_BY[actor],
    answer,
    barrier: 'detach',
    from: 'submitting',
    ...(delivered.state === 'queued' ? { queueWake: false } : {}),
  };
}

/** `delivered`: the answer reached the agent, or its barrier's bundled wake was admitted.
 *  `queued`: it waits for that wake, or for the Continue that carries it. */
export type QuestionCardAnswer =
  | { ok: true; askSeq: number | undefined; state: 'delivered' | 'queued' }
  | { ok: false; code: 'stale_question' | 'incompatible_state'; error: string };

/** Delivers the person's message that answers a question card as itself (it carries images, or a
 *  Continue's runner, model or effort pick). */
export type QuestionCardMessageDelivery = (attempt: CardMessageAttempt) => { ok: true; state: 'delivered' | 'queued' } | { ok: false; error: string };

export type QuestionWithdrawal = { cleared: true } | { cleared: false; code: 'blocking_card' } | undefined;

export interface QuestionCardsHost {
  readonly waitEngine?: WaitEngine | undefined;
  /** A worker's question card notifies its parent with `--ask N` (`worker-questions.ts`). */
  routeWorkerQuestion(runId: string): void;
  readonly questionSettlement: Pick<QuestionSettlement, 'accepted' | 'closed'>;
  /** A human answer restarts the automatic-wake budget (`WakeAdmission.resetBudgetForHumanAnswer`). */
  resetBudgetForHumanAnswer(runId: string): void;
  /** Deliver a native question card's answer directly to its live runner tool call (spec R5). */
  answerNativeQuestion?(runId: string, requestId: string, answer: string): NativeQuestionAnswerResult;
  /** Post-commit lifecycle cleanup after a live native question answer succeeds. */
  afterNativeQuestionAnswered?(runId: string): void;
  /** True when the run currently holds a live open runner session. */
  isLiveNativeSession?(runId: string): boolean;
}

export interface NativeAskInput {
  readonly requestId: string;
  readonly questions: readonly AskQuestion[];
  readonly context?: string | undefined;
}

/**
 * The agent's questions as `question` cards (`.ai/specs/2026-12-10-questions-as-cards.md`,
 * hearsay-tools/squawk#5226): `squawk_ask` opens one (R1), the agent withdraws one (R2), a text
 * answer closes one (R3, R4), and operator Finish closes them unanswered (R7).
 */
export class QuestionCards {
  constructor(private readonly context: RunModuleContext, private readonly host: QuestionCardsHost) {}

  private claimFamily(run: RunRecord): boolean {
    return claimRunFamily(this.context.store, run);
  }

  /** The card was answered: the rest of its question settles too. */
  private acceptAnswer(runId: string, card: SupervisorCard): void {
    const askSeq = questionCardAskSeq(card);
    if (askSeq !== undefined) this.host.questionSettlement.accepted(runId, askSeq);
  }

  /** Close a question unanswered. A `question` card the agent opened with `squawk_action` has no
   *  ask, so its card is its only record. */
  private closeUnanswered(runId: string, card: SupervisorCard, reason: 'finish' | 'step-timeout' | 'withdrawn', resolvedBy: 'operator' | 'auto-clear' | 'agent'): boolean {
    const askSeq = questionCardAskSeq(card);
    if (askSeq !== undefined) return this.host.questionSettlement.closed(runId, askSeq, reason);
    return applyCardExit(this.context.store, this.host.waitEngine, runId, { cardId: card.id, exit: 'question-close', resolvedBy }) !== undefined;
  }

  /**
   * `squawk_ask` (spec R1): open one blocking `question` card on the run's card barrier. An open
   * card with the same context, questions and attachments is returned as it is, so an exact repeat is retry-safe;
   * any other ask opens another card, up to `CARD_OPEN_LIMIT`. Opening it records `ask.requested`,
   * whose `seq` the card keeps as `askSeq` (`--ask N`). The caller has passed the session gate.
   * Refusals throw `AskCardRefusal`.
   */
  openAskCard(runId: string, ask: SquawkAskRequest, state: ActiveRun | undefined): { waitId: string; cardId: string } {
    const run = this.context.store.getRun(runId);
    if (!run || !this.claimFamily(run)) throw new AskCardRefusal('unavailable', RUN_IN_USE_ELSEWHERE);
    const waitEngine = this.host.waitEngine;
    if (!waitEngine) throw new AskCardRefusal('unavailable', 'Blocking card barrier wait is unavailable.');
    const key = askCardKey(ask);
    const repeated = openAskCardOf(run, ask);
    if (repeated) return this.repeatAskCard(run, repeated, waitEngine, state);
    if (openCardCountOf(run) >= CARD_OPEN_LIMIT) {
      throw new AskCardRefusal('cards_full', `At most ${CARD_OPEN_LIMIT} open supervisor cards are allowed per task.`, openCardsOf(run));
    }
    const id = randomUUID();
    const attached = attachBlockingCardToBarrier(this.context.store, waitEngine, runId, state, id);
    if (!attached.ok) throw new AskCardRefusal(openCardBarrierWait(run) ? 'unavailable' : 'capacity', attached.message, openCardsOf(run));
    let card: SupervisorCard;
    try {
      card = this.commitAskCard(run, ask, { id, key, waitId: attached.waitId }, state);
    } catch (error) {
      detachBlockingCardFromBarrier(this.context.store, waitEngine, runId, id);
      throw error;
    }
    this.context.store.eventLog.appendEvent(runId, { type: 'card.created', cardId: id, kind: 'question', title: card.title, key });
    this.host.routeWorkerQuestion(runId);
    return { waitId: attached.waitId, cardId: id };
  }

  /**
   * Runner-native ask (spec R5, hearsay-tools/squawk#5233): open one blocking `question` card with
   * `payload.native: true`. An exact repeat of an open native `requestId` (e.g. OpenCode reply
   * failure re-emit) returns the existing card. Any older open native card is cleared visibly with
   * `resolvedBy: 'agent'` and note "replaced by a newer question". Does not refuse on
   * `CARD_OPEN_LIMIT` so a live blocked tool call is never stranded.
   */
  openNativeAskCard(runId: string, state: ActiveRun, ask: NativeAskInput): SupervisorCard | undefined {
    const run = this.context.store.getRun(runId);
    if (!run || run.archived || this.context.store.claims.writeRefusal(runId)) return undefined;
    const repeated = openQuestionCards(run).find(
      (card) => isNativeQuestionCard(card) && card.payload.askRequestId === ask.requestId,
    );
    if (repeated) return repeated;
    const stepId = state.liveSession.currentStepId ?? run.currentStepId;
    this.supersedeOlderNativeCards(runId, run, ask.requestId, stepId);
    const id = randomUUID();
    const key = `native:${ask.requestId}`.slice(0, CARD_KEY_MAX);
    const waitId = this.attachNativeCardToBarrier(runId, state, id);
    const requested = this.context.store.eventLog.appendEvent(runId, {
      type: 'ask.requested',
      requestId: ask.requestId,
      cardId: id,
      questions: ask.questions,
      ...(ask.context !== undefined ? { context: ask.context } : {}),
      ...(stepId ? { stepId } : {}),
    });
    const card = buildQuestionCard({
      id,
      key,
      runId,
      questions: ask.questions,
      context: ask.context,
      askSeq: requested.seq,
      askRequestId: ask.requestId,
      native: true,
      waitId,
      now: new Date().toISOString(),
    });
    const latest = this.context.store.getRun(runId) ?? run;
    const cards = pruneClosedCards([...(latest.cards ?? []), card], barrierReferencedCardIds(latest)).map((entry) => supervisorCardSchema.parse(entry));
    this.context.store.updateRun(runId, { cards });
    this.context.store.eventLog.appendEvent(runId, { type: 'card.created', cardId: id, kind: 'question', title: card.title, key });
    return card;
  }

  private supersedeOlderNativeCards(runId: string, run: RunRecord, incomingRequestId: string, stepId: string | undefined): void {
    for (const card of openQuestionCards(run)) {
      if (!isNativeQuestionCard(card) || card.payload.askRequestId === incomingRequestId) continue;
      const askSeq = questionCardAskSeq(card);
      if (askSeq === undefined || !this.host.questionSettlement.closed(runId, askSeq, 'replaced')) continue;
      this.context.store.eventLog.appendEvent(runId, {
        type: 'note',
        ...(stepId ? { stepId } : {}),
        message: 'Question replaced by a newer question',
      });
    }
  }

  private attachNativeCardToBarrier(runId: string, state: ActiveRun, cardId: string): string | undefined {
    const waitEngine = this.host.waitEngine;
    if (!waitEngine) return undefined;
    const attached = attachBlockingCardToBarrier(this.context.store, waitEngine, runId, state, cardId);
    return attached.ok ? attached.waitId : undefined;
  }

  /** An exact repeat returns the open card; one outside the barrier (a cancelled wait) joins it again. */
  private repeatAskCard(run: RunRecord, repeated: SupervisorCard, waitEngine: WaitEngine, state: ActiveRun | undefined): { waitId: string; cardId: string } {
    const barrier = openCardBarrierWait(run);
    if (barrier?.cardIds.includes(repeated.id)) return { waitId: barrier.id, cardId: repeated.id };
    const rejoined = attachBlockingCardToBarrier(this.context.store, waitEngine, run.id, state, repeated.id);
    if (!rejoined.ok) throw new AskCardRefusal('unavailable', rejoined.message, openCardsOf(run));
    return { waitId: rejoined.waitId, cardId: repeated.id };
  }

  /** `ask.requested` first: its `seq` is the card's `askSeq`. */
  private commitAskCard(run: RunRecord, ask: SquawkAskRequest, ids: { id: string; key: string; waitId: string }, state: ActiveRun | undefined): SupervisorCard {
    const stepId = state?.liveSession.currentStepId ?? run.currentStepId;
    const requestId = randomUUID();
    const requested = this.context.store.eventLog.appendEvent(run.id, {
      type: 'ask.requested', requestId, cardId: ids.id, questions: ask.questions,
      ...(ask.context !== undefined ? { context: ask.context } : {}), ...(ask.attachments?.length ? { attachments: ask.attachments } : {}), ...(stepId ? { stepId } : {}),
    });
    const card = buildQuestionCard({
      ...ids, runId: run.id, questions: ask.questions, context: ask.context, attachments: ask.attachments, askSeq: requested.seq, askRequestId: requestId, now: new Date().toISOString(),
    });
    const latest = this.context.store.getRun(run.id) ?? run;
    const cards = pruneClosedCards([...(latest.cards ?? []), card], barrierReferencedCardIds(latest)).map((entry) => supervisorCardSchema.parse(entry));
    this.context.store.updateRun(run.id, { cards });
    return card;
  }

  /** Archive does not cancel a blocking question, but archived rows skip startup recovery.
   * Reconcile just the explicitly addressed attempt, even if the user has since restored it. */
  reconcileAnswerTarget(runId: string, askSeq: number): void {
    const store = this.context.store;
    if (this.context.disposed() || store.unavailable) return;
    const run = store.getRun(runId);
    const card = questionCardOfAsk(run, askSeq);
    if (!run || !card || !canReconcileMessage(run) || sendingMessage(card.submitToken)) return;
    if (card.phase === 'submitted') {
      if (card.outcomeData?.messageBinding && this.claimFamily(run)) repairMessageAnswer(store, runId, card, this.host.waitEngine);
      return;
    }
    if (card.phase !== 'submitting' || !card.submittedValues?.messageBinding || !card.submitToken || !this.claimFamily(run)) return;
    if (card.submittedValues.acceptedMessage === undefined) {
      this.reopenUnproven({ runId, cardId: card.id, token: card.submitToken, askSeq });
    } else {
      recoverMessage(store, this.host.waitEngine, runId, card);
    }
  }

  /**
   * Answer one open question card with text (spec R3, R4): `task_send {askSeq}`, `worker answer
   * --ask N`, an operator message bound to its `askSeq`, or the plain message that answers the one
   * open question. The answer joins the barrier's bundled wake. With `message`, the answer is a
   * message delivered as itself: it is delivered first and its card then leaves the barrier, so a
   * refused delivery leaves the question open.
   */
  answerQuestionCard(
    runId: string,
    cardId: string,
    text: string,
    actor: QuestionAnswerActor,
    message?: QuestionCardMessageDelivery,
    images?: readonly string[],
    retryId?: string,
  ): QuestionCardAnswer {
    const run = this.context.store.getRun(runId);
    if (!run || !this.claimFamily(run)) return { ok: false, code: 'incompatible_state', error: RUN_IN_USE_ELSEWHERE };
    const card = run.cards?.find((entry) => entry.id === cardId);
    if (card?.phase !== 'open') return { ok: false, code: 'stale_question', error: 'Question is no longer open' };
    const nativeAnswer = this.tryAnswerLiveNativeCard(run, card, text, actor, images);
    if (nativeAnswer) return nativeAnswer;
    const delivered = message ? this.deliverAnswerMessage(runId, card, message, text, retryId) : undefined;
    if (delivered && !delivered.ok) return { ok: false, code: 'incompatible_state', error: delivered.error };
    const barrierRefusal = !delivered ? this.ensureAnswerBarrier(runId, card) : undefined;
    if (barrierRefusal) return barrierRefusal;
    const closed = closeQuestionCard(this.context.store, this.host.waitEngine, runId, cardId, answerCloseOptions(actor, text, delivered));
    if (!closed && !delivered) return { ok: false, code: 'stale_question', error: 'Question is no longer open' };
    this.acceptAnswer(runId, card);
    if (actor === 'user') this.host.resetBudgetForHumanAnswer(runId);
    return { ok: true, askSeq: questionCardAskSeq(card), state: delivered?.state ?? (closed?.barrierResolved ? 'delivered' : 'queued') };
  }

  private ensureAnswerBarrier(runId: string, card: SupervisorCard): QuestionCardAnswer | undefined {
    if (!card.blocking || !this.host.waitEngine) return undefined;
    if (openCardBarrierWait(this.context.store.getRun(runId))?.cardIds.includes(card.id)) return undefined;
    const attached = attachBlockingCardToBarrier(this.context.store, this.host.waitEngine, runId, undefined, card.id);
    if (attached.ok) return undefined;
    return { ok: false, code: 'incompatible_state', error: attached.message };
  }

  private tryAnswerLiveNativeCard(
    run: RunRecord,
    card: SupervisorCard,
    text: string,
    actor: QuestionAnswerActor,
    images?: readonly string[],
  ): QuestionCardAnswer | undefined {
    const requestId = card.payload.askRequestId;
    if (!isNativeQuestionCard(card) || typeof requestId !== 'string' || !this.host.answerNativeQuestion) return undefined;
    if (!text.trim()) {
      if (this.host.isLiveNativeSession?.(run.id)) {
        return { ok: false, code: 'incompatible_state', error: 'Native questions require a text answer.' };
      }
      return undefined;
    }
    const delivery = this.host.answerNativeQuestion(run.id, requestId, text);
    if (delivery.status === 'no_live_session') return undefined;
    if (delivery.status === 'stale') return { ok: false, code: 'stale_question', error: 'Native question is no longer active on this session.' };
    if (delivery.status === 'refused') return { ok: false, code: 'incompatible_state', error: delivery.error };
    closeQuestionCard(this.context.store, this.host.waitEngine, run.id, card.id, {
      phase: 'submitted',
      resolvedBy: RESOLVED_BY[actor],
      answer: text,
      barrier: 'detach',
      recordUserMessage: true,
      ...(images?.length ? { images } : {}),
    });
    this.acceptAnswer(run.id, card);
    if (actor === 'user') this.host.resetBudgetForHumanAnswer(run.id);
    this.host.afterNativeQuestionAnswered?.(run.id);
    return { ok: true, askSeq: questionCardAskSeq(card), state: 'delivered' };
  }

  /** The message that answers a card goes while that card is `submitting`, so the open-waits
   *  footer the message or a launch carries leaves the card out. A refused or failed delivery
   *  leaves the card open. */
  private deliverAnswerMessage(runId: string, card: SupervisorCard, message: QuestionCardMessageDelivery, text: string, retryId?: string): ReturnType<QuestionCardMessageDelivery> {
    const store = this.context.store;
    const cards = store.getRun(runId)?.cards;
    const askSeq = questionCardAskSeq(card);
    if (!cards || askSeq === undefined) return { ok: false, error: 'Question is no longer open' };
    const attempt = { runId, cardId: card.id, askSeq, token: randomUUID(), text };
    const submittedValues = { messageBinding: messageBinding(attempt), ...(retryId ? { retryId } : {}) };
    return whileSendingMessage(attempt.token, () => {
      let accepted = false;
      try {
        store.updateRun(runId, { cards: cards.map(entry => entry.id === card.id
          ? supervisorCardSchema.parse({ ...entry, phase: 'submitting', submitToken: attempt.token, submittedValues }) : entry) });
        const result = message(attempt);
        accepted = result.ok;
        return result;
      } finally {
        if (!accepted) this.reopenUnproven(attempt);
      }
    });
  }

  /** A throw can follow a committed receipt. Re-read under the claim before allowing manual retry. */
  private reopenUnproven(attempt: Omit<CardMessageAttempt, 'text'>): void {
    const store = this.context.store;
    if (store.unavailable || store.claims.writeRefusal(attempt.runId)) return;
    const run = store.getRun(attempt.runId);
    if (!run?.cards || !canReconcileMessage(run)) return;
    const card = run.cards.find(entry => entry.id === attempt.cardId);
    if (card?.phase !== 'submitting' || card.submitToken !== attempt.token || card.submittedValues?.acceptedMessage !== undefined
      || card.submittedValues?.messageBinding !== messageBinding(attempt)) return;
    store.updateRun(run.id, { cards: run.cards.map(entry => entry === card ? reopenedCard(entry) : entry) });
  }

  /** `squawk_cancel_wait` on a question (spec R2): its card id, or the barrier wait while that
   *  question is the barrier's one card. Undefined when `id` names neither. */
  withdrawQuestion(runId: string, id: string): QuestionWithdrawal {
    const run = this.context.store.getRun(runId);
    const barrier = openCardBarrierWait(run);
    const liveNative = this.host.isLiveNativeSession?.(runId) === true;
    const questions = openQuestionCards(run).filter((card) => !(liveNative && isNativeQuestionCard(card)));
    const target = questions.find((card) => card.id === id)
      ?? (barrier?.id === id && barrier.cardIds.length === 1 ? questions.find((card) => card.id === barrier.cardIds[0]) : undefined);
    if (!target) return barrier?.id === id ? { cleared: false, code: 'blocking_card' } : undefined;
    if (!run || !this.claimFamily(run)) return { cleared: false, code: 'blocking_card' };
    return this.closeUnanswered(runId, target, 'withdrawn', 'agent') ? { cleared: true } : { cleared: false, code: 'blocking_card' };
  }

  /** Operator Finish (spec R7): open cards of a `closeOnFinish` kind close unanswered. */
  closeCardsOnFinish(runId: string): void {
    this.closeCards(runId, closesOnFinish, 'operator', 'finish');
  }

  /** A step's authored deadline bounds its questions too (hearsay-tools/cezarion#427 Q8): open question cards close unanswered. */
  closeQuestionsOnStepTimeout(runId: string): void {
    this.closeCards(runId, isAgentQuestionCard, 'auto-clear', 'step-timeout');
  }

  private closeCards(runId: string, closes: (card: SupervisorCard) => boolean, resolvedBy: 'operator' | 'auto-clear', reason: 'finish' | 'step-timeout'): void {
    const run = this.context.store.getRun(runId);
    if (!run?.cards?.length || this.context.store.claims.writeRefusal(runId)) return;
    for (const card of run.cards) {
      if (card.phase !== 'open' || !closes(card)) continue;
      this.closeUnanswered(runId, card, reason, resolvedBy);
    }
  }
}

import { randomUUID } from 'node:crypto';
import {
  CARD_OPEN_LIMIT,
  isOpenCardPhase,
  openCardCountOf,
  openCardsOf,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { SquawkAskRequest } from '@open-mercato/cezar-contract/wait-tools';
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
import { askCardKey, buildQuestionCard, closeQuestionCard, isAgentQuestionCard, openQuestionCards } from './question-cards.ts';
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

/** Who answered a question card: the human (`user`), the direct parent, or Squawk's notice that the
 *  question could not reach a live parent (`cezar`). */
export type QuestionAnswerActor = 'user' | 'parent' | 'cezar';
const RESOLVED_BY: Record<QuestionAnswerActor, NonNullable<SupervisorCard['resolvedBy']>> = { user: 'operator', parent: 'parent', cezar: 'auto-clear' };

/** `delivered`: the answer reached the agent, or its barrier's bundled wake was admitted.
 *  `queued`: it waits for that wake, or for the Continue that carries it. */
export type QuestionCardAnswer =
  | { ok: true; askSeq: number | undefined; state: 'delivered' | 'queued' }
  | { ok: false; code: 'stale_question' | 'incompatible_state'; error: string };

/** Delivers the person's message that answers a question card as itself (it carries images, or a
 *  Continue's runner, model or effort pick). */
export type QuestionCardMessageDelivery = () => { ok: true; state: 'delivered' | 'queued' } | { ok: false; error: string };

export type QuestionWithdrawal = { cleared: true } | { cleared: false; code: 'blocking_card' } | undefined;

export interface QuestionCardsHost {
  readonly waitEngine?: WaitEngine | undefined;
  /** A worker's question card notifies its parent with `--ask N` (`worker-questions.ts`). */
  routeWorkerQuestion(runId: string): void;
  retireQuestionNotice(runId: string, askSeq: number): void;
  /** A human answer restarts the automatic-wake budget (`WakeAdmission.resetBudgetForHumanAnswer`). */
  resetBudgetForHumanAnswer(runId: string): void;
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

  private retireNotice(runId: string, card: SupervisorCard): void {
    const askSeq = questionCardAskSeq(card);
    if (askSeq !== undefined) this.host.retireQuestionNotice(runId, askSeq);
  }

  /**
   * `squawk_ask` (spec R1): open one blocking `question` card on the run's card barrier. An open
   * card with the same context and questions is returned as it is, so an exact repeat is retry-safe;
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
    const repeated = (run.cards ?? []).find((card) => isOpenCardPhase(card.phase) && card.key === key && card.kind === 'question');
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
      ...(ask.context !== undefined ? { context: ask.context } : {}), ...(stepId ? { stepId } : {}),
    });
    const card = buildQuestionCard({
      ...ids, runId: run.id, questions: ask.questions, context: ask.context, askSeq: requested.seq, askRequestId: requestId, now: new Date().toISOString(),
    });
    const latest = this.context.store.getRun(run.id) ?? run;
    const cards = pruneClosedCards([...(latest.cards ?? []), card], barrierReferencedCardIds(latest)).map((entry) => supervisorCardSchema.parse(entry));
    this.context.store.updateRun(run.id, { cards });
    return card;
  }

  /**
   * Answer one open question card with text (spec R3, R4): `task_send {askSeq}`, `worker answer
   * --ask N`, an operator message bound to its `askSeq`, or the plain message that answers the one
   * open question. The answer joins the barrier's bundled wake. With `message`, the answer is a
   * message delivered as itself: it is delivered first and its card then leaves the barrier, so a
   * refused delivery leaves the question open.
   */
  answerQuestionCard(runId: string, cardId: string, text: string, actor: QuestionAnswerActor, message?: QuestionCardMessageDelivery): QuestionCardAnswer {
    const run = this.context.store.getRun(runId);
    if (!run || !this.claimFamily(run)) return { ok: false, code: 'incompatible_state', error: RUN_IN_USE_ELSEWHERE };
    const card = run.cards?.find((entry) => entry.id === cardId);
    if (card?.phase !== 'open') return { ok: false, code: 'stale_question', error: 'Question is no longer open' };
    const delivered = message ? this.deliverAnswerMessage(runId, cardId, message) : undefined;
    if (delivered && !delivered.ok) return { ok: false, code: 'incompatible_state', error: delivered.error };
    const closed = closeQuestionCard(this.context.store, this.host.waitEngine, runId, cardId, {
      phase: 'submitted',
      resolvedBy: RESOLVED_BY[actor],
      answer: text,
      ...(delivered
        ? { barrier: 'detach', from: 'submitting', ...(delivered.state === 'queued' ? { queueWake: false } : {}) }
        : { barrier: 'outcome' }),
    });
    if (!closed && !delivered) return { ok: false, code: 'stale_question', error: 'Question is no longer open' };
    this.retireNotice(runId, card);
    if (actor === 'user') this.host.resetBudgetForHumanAnswer(runId);
    return { ok: true, askSeq: questionCardAskSeq(card), state: delivered?.state ?? (closed?.barrierResolved ? 'delivered' : 'queued') };
  }

  /** The message that answers a card goes while that card is `submitting`, so the open-waits
   *  footer the message or a launch carries leaves the card out. A refused or failed delivery
   *  leaves the card open. */
  private deliverAnswerMessage(runId: string, cardId: string, message: QuestionCardMessageDelivery): ReturnType<QuestionCardMessageDelivery> {
    this.moveCardPhase(runId, cardId, 'open', 'submitting');
    let delivered: ReturnType<QuestionCardMessageDelivery> | undefined;
    try {
      delivered = message();
      return delivered;
    } finally {
      if (!delivered?.ok) this.moveCardPhase(runId, cardId, 'submitting', 'open');
    }
  }

  private moveCardPhase(runId: string, cardId: string, from: 'open' | 'submitting', to: 'open' | 'submitting'): void {
    const cards = this.context.store.getRun(runId)?.cards;
    if (!cards?.some((card) => card.id === cardId && card.phase === from)) return;
    const updatedAt = new Date().toISOString();
    this.context.store.updateRun(runId, {
      cards: cards.map((card) => (card.id === cardId ? supervisorCardSchema.parse({ ...card, phase: to, updatedAt }) : card)),
    });
  }

  /** `squawk_cancel_wait` on a question (spec R2): its card id, or the barrier wait while that
   *  question is the barrier's one card. Undefined when `id` names neither. */
  withdrawQuestion(runId: string, id: string): QuestionWithdrawal {
    const run = this.context.store.getRun(runId);
    const barrier = openCardBarrierWait(run);
    const questions = openQuestionCards(run).filter((card) => !isNativeQuestionCard(card));
    const target = questions.find((card) => card.id === id)
      ?? (barrier?.id === id && barrier.cardIds.length === 1 ? questions.find((card) => card.id === barrier.cardIds[0]) : undefined);
    if (!target) return barrier?.id === id ? { cleared: false, code: 'blocking_card' } : undefined;
    if (!run || !this.claimFamily(run)) return { cleared: false, code: 'blocking_card' };
    const closed = closeQuestionCard(this.context.store, this.host.waitEngine, runId, target.id, { phase: 'cleared', resolvedBy: 'agent', barrier: 'detach' });
    if (!closed) return { cleared: false, code: 'blocking_card' };
    this.retireNotice(runId, target);
    return { cleared: true };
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
      if (card.phase !== 'open' || !closes(card) || isNativeQuestionCard(card)) continue;
      closeQuestionCard(this.context.store, this.host.waitEngine, runId, card.id, { phase: 'cleared', resolvedBy, barrier: 'detach', askClosed: reason });
      this.retireNotice(runId, card);
    }
  }
}

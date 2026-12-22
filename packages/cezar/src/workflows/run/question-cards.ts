import { createHash } from 'node:crypto';
import type { AskQuestion } from '@open-mercato/cezar-contract/ask-schema';
import type { CardAttachment } from '@open-mercato/cezar-contract/card-attachments';
import type { HumanAskClosedEvent } from '@open-mercato/cezar-contract/events';
import {
  CARD_OUTCOME_SUMMARY_MAX,
  CARD_TITLE_MAX,
  isOpenCardPhase,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { isNativeQuestionCard, questionCardAskSeq } from '../../core/question-card.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import {
  barrierReferencedCardIds,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
  settleSubmittedBlockingCard,
} from './card-barrier.ts';
import { stripSubmitScratch } from './card-helpers.ts';
import type { WaitEngine } from './wait-engine.ts';

/**
 * Questions are ordinary Supervisor Cards (`.ai/specs/2026-12-10-questions-as-cards.md`,
 * hearsay-tools/squawk#5226): `squawk_ask` opens one blocking `question` card on the run's card
 * barrier, and the open questions are the open `question` cards in `run.cards`. A runner-native
 * ask keeps its live tool call until hearsay-tools/squawk#5233: its card carries `payload.native`.
 */

export { isNativeQuestionCard, questionCardAskSeq };

/** The dedup key of a `squawk_ask` card: an exact repeat (same context, questions and attachments)
 *  returns the open card instead of opening a second one. An ask without attachments keeps the key
 *  that saved cards hold. */
export function askCardKey(ask: { context?: string | undefined; questions: readonly AskQuestion[]; attachments?: readonly CardAttachment[] | undefined }): string {
  const content = [ask.context ?? null, ask.questions, ...(ask.attachments?.length ? [ask.attachments] : [])];
  const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return `ask:${digest.slice(0, 32)}`;
}

export function questionCardTitle(questions: readonly AskQuestion[]): string {
  if (questions.length === 1) return questions[0]!.header.slice(0, CARD_TITLE_MAX);
  return questions.map((question) => question.header).join(' · ').slice(0, CARD_TITLE_MAX);
}

/** Visible note recorded on a native question card cleared when a newer native ask takes the one slot (spec R5). */
export const NATIVE_ASK_SUPERSEDED_NOTE = 'replaced by a newer question';

/** A question the agent asked (`squawk_ask` or runner-native): a `question` card with an `askSeq`. */
export function isAgentQuestionCard(card: Pick<SupervisorCard, 'kind' | 'payload'>): boolean {
  return questionCardAskSeq(card) !== undefined;
}

/** The open questions, oldest first: open or submitting blocking `question` cards. */
export function openQuestionCards(run: Pick<RunRecord, 'cards'> | undefined): SupervisorCard[] {
  return (run?.cards ?? []).filter((card) => card.kind === 'question' && card.blocking && isOpenCardPhase(card.phase));
}

/** Whether the run has an open question card (`squawk_ask` or native): an unanswered question for
 *  the turn end, recovery and the completion gate (spec R5, R6, R9). */
export function hasOpenAgentQuestion(run: Pick<RunRecord, 'cards'> | undefined): boolean {
  return openQuestionCards(run).some(isAgentQuestionCard);
}

/** Whether the run has an open native question card on a live open session (spec R5, R6). */
export function hasLiveNativeQuestionCard(
  run: Pick<RunRecord, 'id' | 'cards'> | undefined,
  active: Pick<ReadonlyMap<string, ActiveRun>, 'get'> | undefined,
): boolean {
  if (!run || !openQuestionCards(run).some(isNativeQuestionCard)) return false;
  const state = active?.get(run.id);
  return !!state?.liveSession.session?.open && !state.liveSession.cancelled && !state.boundary.idleClosed;
}

/** The card of the agent's question `askSeq`, in any phase. */
export function questionCardOfAsk(run: Pick<RunRecord, 'cards'> | undefined, askSeq: number): SupervisorCard | undefined {
  return (run?.cards ?? []).find((card) => isAgentQuestionCard(card) && questionCardAskSeq(card) === askSeq);
}

/** R4: a plain message answers a question only when that question is the run's one open blocking
 *  card. With any other blocking card open it is a plain message. */
export function soleOpenQuestionCard(run: Pick<RunRecord, 'cards'> | undefined): SupervisorCard | undefined {
  const blocking = (run?.cards ?? []).filter((card) => card.blocking && isOpenCardPhase(card.phase));
  const only = blocking.length === 1 ? blocking[0]! : undefined;
  return only && only.phase === 'open' && only.kind === 'question' ? only : undefined;
}

export interface QuestionCardDraft {
  readonly id: string;
  readonly key: string;
  readonly runId: string;
  readonly questions: readonly AskQuestion[];
  readonly context?: string | undefined;
  readonly attachments?: readonly CardAttachment[] | undefined;
  readonly askSeq: number;
  readonly askRequestId?: string | undefined;
  readonly native?: boolean | undefined;
  readonly waitId?: string | undefined;
  readonly now: string;
}

export function buildQuestionCard(draft: QuestionCardDraft): SupervisorCard {
  return supervisorCardSchema.parse({
    id: draft.id,
    key: draft.key,
    kind: 'question',
    authority: 'supervisor',
    blocking: true,
    notify: 'while-open',
    phase: 'open',
    title: questionCardTitle(draft.questions),
    ...(draft.context !== undefined ? { context: draft.context } : {}),
    ...(draft.attachments?.length ? { attachments: draft.attachments } : {}),
    payload: {
      questions: draft.questions,
      askSeq: draft.askSeq,
      ...(draft.askRequestId ? { askRequestId: draft.askRequestId } : {}),
      ...(draft.native ? { native: true } : {}),
    },
    ...(draft.waitId ? { waitId: draft.waitId } : {}),
    createdAt: draft.now,
    updatedAt: draft.now,
    createdByRunId: draft.runId,
  });
}

export interface QuestionCardClose {
  readonly phase: 'submitted' | 'cleared';
  readonly resolvedBy: NonNullable<SupervisorCard['resolvedBy']>;
  readonly answer?: string | undefined;
  /** Visible summary on a cleared card (e.g. a superseded native question, spec R5). */
  readonly outcomeSummary?: string | undefined;
  /** `outcome`: the answer joins the barrier's bundled wake. `detach`: the card leaves the barrier
   *  without an outcome (a plain message that answered it is delivered as itself). */
  readonly barrier: 'outcome' | 'detach';
  /** Why Squawk closed the question unanswered, recorded as `human-ask-closed` as it was for an
   *  ask: the thread and the parent's ledger read it. */
  readonly askClosed?: HumanAskClosedEvent['reason'] | undefined;
  /** The phase the card closes from: `open`, or `submitting` while the message that answers it
   *  is delivered. */
  readonly from?: 'submitting' | undefined;
  /** `false` when detaching while a Continue is starting so prior barrier outcomes resolve durably
   *  without queuing a wake before the opening turn runs. */
  readonly queueWake?: boolean | undefined;
  /** Override whether `recordQuestionAnswer` appends a `user-message` event (default: `barrier === 'outcome'`). */
  readonly recordUserMessage?: boolean | undefined;
  /** Persisted attachment URLs to include on the recorded `user-message` event. */
  readonly images?: readonly string[] | undefined;
}

function answerOutcome(card: SupervisorCard, answer: string): Pick<SupervisorCard, 'outcomeSummary' | 'outcomeData'> {
  const text = answer.trim() || 'Answered';
  const askSeq = questionCardAskSeq(card);
  return {
    outcomeSummary: text.slice(0, CARD_OUTCOME_SUMMARY_MAX),
    outcomeData: {
      ...(text.length > CARD_OUTCOME_SUMMARY_MAX ? { formattedAnswer: text } : {}),
      ...(askSeq !== undefined ? { askSeq } : {}),
    },
  };
}

const RECEIPT_SOURCE: Partial<Record<NonNullable<SupervisorCard['resolvedBy']>, 'human' | 'parent' | 'cezar'>> = { operator: 'human', parent: 'parent', 'auto-clear': 'cezar' };

/** The transcript keeps who answered a submitted question card, and what, as it kept a routed
 *  answer (`human-input-delivered`, hearsay-tools/squawk#4779): the thread shows the answer under
 *  its question. A person's answer is also their message (`user-message`), as an answered ask's
 *  was: it names the ask it answers (`askSeq`), since several questions can be open. `asMessage`
 *  false: the answer is a message delivered as itself, which records its own. The `pendingAsk`
 *  fold does not read either, since the card's ask is not in the fold. */
export function recordQuestionAnswer(
  store: RunStore,
  runId: string,
  card: SupervisorCard,
  asMessage = true,
  images?: readonly string[],
): void {
  const askSeq = questionCardAskSeq(card);
  if (card.kind !== 'question' || card.phase !== 'submitted' || askSeq === undefined) return;
  const formatted = card.outcomeData?.formattedAnswer;
  const answer = typeof formatted === 'string' ? formatted : card.outcomeSummary;
  const source = card.resolvedBy === undefined ? undefined : RECEIPT_SOURCE[card.resolvedBy];
  if (source === 'human' && asMessage) {
    const stepId = store.getRun(runId)?.currentStepId;
    const savedImages = images ? [...images] : [];
    store.eventLog.appendEvent(runId, { type: 'user-message', ...(stepId ? { stepId } : {}), text: answer ?? '', askSeq, imageCount: savedImages.length, images: savedImages });
  }
  store.eventLog.appendEvent(runId, { type: 'human-input-delivered', askSeq, ...(source ? { source } : {}), ...(answer ? { answer } : {}) });
}

function closedCardOutcome(
  target: SupervisorCard,
  close: QuestionCardClose,
): Pick<SupervisorCard, 'outcomeSummary' | 'outcomeData'> | Record<string, never> {
  if (close.phase === 'submitted') return answerOutcome(target, close.answer ?? '');
  return close.outcomeSummary !== undefined
    ? { outcomeSummary: close.outcomeSummary.slice(0, CARD_OUTCOME_SUMMARY_MAX) }
    : {};
}

/** Close one open `question` card with a text answer or unanswered, and record it on the barrier.
 *  Returns undefined when the card is not in the phase it closes from (`close.from`). */
export function closeQuestionCard(
  store: RunStore,
  waitEngine: WaitEngine | undefined,
  runId: string,
  cardId: string,
  close: QuestionCardClose,
): { card: SupervisorCard; barrierResolved: boolean } | undefined {
  const run = store.getRun(runId);
  const target = run?.cards?.find((card) => card.id === cardId);
  if (!run || !target || target.phase !== (close.from ?? 'open')) return undefined;
  const now = new Date().toISOString();
  const base = stripSubmitScratch(target);
  const { waitId: _waitId, ...detachedBase } = base;
  const closed: SupervisorCard = supervisorCardSchema.parse({
    ...(close.barrier === 'detach' ? detachedBase : base),
    phase: close.phase,
    resolvedAt: now,
    resolvedBy: close.resolvedBy,
    ...closedCardOutcome(target, close),
    updatedAt: now,
  });
  store.updateRun(runId, {
    cards: pruneClosedCards(run.cards!.map((card) => (card.id === cardId ? closed : card)), barrierReferencedCardIds(run)),
  });
  store.eventLog.appendEvent(runId, close.phase === 'submitted'
    ? { type: 'card.submitted', cardId, kind: closed.kind, resolvedBy: close.resolvedBy, outcomeSummary: closed.outcomeSummary }
    : { type: 'card.cleared', cardId, kind: closed.kind, resolvedBy: close.resolvedBy, ...(closed.outcomeSummary !== undefined ? { outcomeSummary: closed.outcomeSummary } : {}) });
  recordQuestionAnswer(store, runId, closed, close.recordUserMessage ?? close.barrier === 'outcome', close.images);
  const askSeq = questionCardAskSeq(closed);
  if (close.askClosed !== undefined && askSeq !== undefined) store.eventLog.appendEvent(runId, { type: 'human-ask-closed', askSeq, reason: close.askClosed });
  const inBarrier = openCardBarrierWait(store.getRun(runId))?.cardIds.includes(cardId) === true;
  if (!waitEngine || !inBarrier) return { card: closed, barrierResolved: false };
  if (close.phase === 'submitted' && close.barrier === 'outcome') {
    return { card: closed, barrierResolved: settleSubmittedBlockingCard(store, waitEngine, runId, closed).barrierResolved };
  }
  detachBlockingCardFromBarrier(store, waitEngine, runId, cardId, close.queueWake === false ? { queueWake: false } : undefined);
  return { card: closed, barrierResolved: false };
}

/** The question card an answer addresses (spec R3): the card of `askSeq` when given, else the one
 *  open question. `stale`: that card is closed. `several`: no `askSeq` and more than one question is
 *  open. Undefined: no question card is addressed (a native ask's fold answers it). */
export type QuestionCardTarget = { card: SupervisorCard } | { stale: true } | { several: true };

export function questionCardTarget(run: Pick<RunRecord, 'cards'> | undefined, askSeq: number | undefined): QuestionCardTarget | undefined {
  if (askSeq !== undefined) {
    const card = questionCardOfAsk(run, askSeq);
    if (!card) return undefined;
    return card.phase === 'open' ? { card } : { stale: true };
  }
  const open = openQuestionCards(run).filter(isAgentQuestionCard);
  if (open.length > 1) return { several: true };
  return open.length === 1 && open[0]!.phase === 'open' ? { card: open[0]! } : undefined;
}

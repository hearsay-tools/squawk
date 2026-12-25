import { isOpenCardPhase, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { HumanAskClosedEvent } from '@open-mercato/cezar-contract/events';
import type { RunStore } from '../../runs/store.ts';
import { pendingHumanAskSeq } from './pending-ask-facts.ts';
import { closeAsk, isAskClosed, type AskCloseEvent } from './pending-question-answer.ts';
import { settleQuestionCardOnAcceptedAnswer, settleQuestionCardOnAskClose } from './question-card-bridge.ts';
import { closeQuestionCard, NATIVE_ASK_SUPERSEDED_NOTE, questionCardOfAsk } from './question-cards.ts';
import type { WaitEngine } from './wait-engine.ts';

/** The input that answers a question. `closingInputId`: its id, so a replay of that input is never
 *  a stale answer. `answer`: its text, when the caller has it. */
export type QuestionAnswerInput = Pick<Extract<AskCloseEvent, { type: 'human-input-delivered' }>, 'source' | 'closingInputId' | 'answer'>;

/** Why a question ends unanswered: a reason the transcript records, `withdrawn` (the agent took it
 *  back, which writes no close event) or `replaced` (a newer native question took its place). */
export type QuestionEndReason = Exclude<HumanAskClosedEvent['reason'], 'converted'> | 'withdrawn' | 'replaced';

interface QuestionEnd {
  readonly resolvedBy: NonNullable<SupervisorCard['resolvedBy']>;
  /** The reason on the `human-ask-closed` event. Absent: no event. */
  readonly event?: Exclude<HumanAskClosedEvent['reason'], 'converted'>;
  readonly outcomeSummary?: string;
  /** The card also closes while an answer to it is being submitted. */
  readonly whileSubmitting?: true;
  /** A refused notice write leaves the question open. Otherwise it is logged and the close goes on. */
  readonly needsNoticeGone?: true;
  /** A refused wait write is logged and the close goes on: a finished task has no next sweep. */
  readonly mayLeaveWait?: true;
}

const QUESTION_ENDS: Record<QuestionEndReason, QuestionEnd> = {
  finish: { resolvedBy: 'operator', event: 'finish', mayLeaveWait: true },
  superseded: { resolvedBy: 'auto-clear', event: 'superseded', needsNoticeGone: true },
  'parent-stopped': { resolvedBy: 'stop', event: 'parent-stopped' },
  'worker-stopped': { resolvedBy: 'stop', event: 'worker-stopped' },
  undeliverable: { resolvedBy: 'auto-clear', event: 'undeliverable' },
  'step-timeout': { resolvedBy: 'auto-clear', event: 'step-timeout' },
  withdrawn: { resolvedBy: 'agent' },
  replaced: { resolvedBy: 'agent', event: 'superseded', outcomeSummary: NATIVE_ASK_SUPERSEDED_NOTE, whileSubmitting: true },
};

export interface QuestionSettlementHost {
  readonly waitEngine?: WaitEngine | undefined;
  /** Retire the supervisor's unread notice of the question. `strict`: a refused write throws. */
  retireQuestionNotice(runId: string, askSeq: number, options?: { readonly strict?: boolean }): void;
  /** Take an input its run no longer owes off the queue. */
  retireInput(runId: string, inputId: string): void;
  /** Cancel the human waits shown for the question, Squawk's own included. A refused write throws. */
  withdrawQuestionWaits(runId: string, askSeq: number): void;
  /** Tell the live turn, if there is one, whether a question is still pending. */
  refreshPendingQuestion(runId: string, by: 'input-submitted' | 'human-wait-opened', pending: boolean): void;
}

/**
 * The one place that settles a question (hearsay-tools/squawk#5876, ADR 0064). A question leaves up
 * to five records: the ask in the transcript, its `question` card, the human wait shown for it, the
 * supervisor's unread notice and the answers queued to it. A caller names what happened to the
 * question. The verb writes every record that is left, in the one order its comment states. After a
 * crash between two writes, recovery completes the records, except in the cases that
 * `question-settlement-crash.test.ts` and `question-settlement-close-crash.test.ts` name.
 *
 * A question of `squawk_ask` or of a runner lives on its card and is not in the transcript's pending
 * ask. Its card barrier takes the place of the human wait, and the live turn's pending-question flag
 * is not refreshed for it: the flag is read from the transcript, so a refresh would drop it while
 * another native card is open.
 */
export class QuestionSettlement {
  constructor(private readonly store: RunStore, private readonly host: QuestionSettlementHost) {}

  /**
   * An input that answers the question was delivered. Order: the card, the close record in the
   * transcript, the other queued answers, the card barrier, the notice, `commit`, the live turn.
   *
   * `commit` is the caller's own delivery commit, which settles the wait. The close record goes
   * before it: a crash before `commit` replays the input as the one that closed the question, and
   * recovery settles the wait. The opening turn passes no `commit`: its answer and its handled
   * opening input are one commit that must be saved first, and its turn end reads the flag.
   */
  answered(runId: string, askSeq: number, input: QuestionAnswerInput, commit?: () => void): void {
    const onCardOnly = !this.inTranscript(runId, askSeq) && this.cardOf(runId, askSeq) !== undefined;
    this.closeRecords(runId, { type: 'human-input-delivered', askSeq, ...input });
    this.host.retireQuestionNotice(runId, askSeq);
    if (!commit) return;
    commit();
    if (!onCardOnly) this.refresh(runId, 'input-submitted');
  }

  /**
   * An answer is on its way: it is queued, a Continue that carries it was accepted, or it was given
   * on the card. Order: the notice, then the card. The ask stays open until `answered`.
   *
   * Without `input` the card is not touched: an answer given on the card has closed it already.
   */
  accepted(runId: string, askSeq: number, input?: QuestionAnswerInput): void {
    this.host.retireQuestionNotice(runId, askSeq);
    if (!input) return;
    const close = { type: 'human-input-delivered' as const, askSeq, ...input };
    settleQuestionCardOnAcceptedAnswer(this.store, this.host.waitEngine, runId, close, this.answerText(runId, close));
  }

  /**
   * The question ends unanswered. Returns whether it closed. Order: the waits, the card, the close
   * record, the queued answers, the card barrier, the live turn. A refused wait write leaves the
   * question open for the next sweep, except for `finish`. `detail` is noted in the transcript
   * before the close. A question that lives on its card has no wait and no queued answer.
   *
   * The supervisor's notice: with an open card, the card goes first and the notice last; without a
   * card, the notice goes first. Recovery retires the notice of a closed card, but it never tells a
   * supervisor twice, so a question that a crash leaves open on its card must still have its notice.
   * `superseded` needs the notice gone before anything else, with a card too.
   */
  closed(runId: string, askSeq: number, reason: QuestionEndReason, detail?: string): boolean {
    const end = QUESTION_ENDS[reason];
    const card = this.cardOf(runId, askSeq);
    if (!end.event || !this.inTranscript(runId, askSeq)) return this.closeCard(runId, askSeq, card, end, detail);
    const noticeLast = card !== undefined && isOpenCardPhase(card.phase) && !end.needsNoticeGone;
    try {
      if (!noticeLast) this.host.retireQuestionNotice(runId, askSeq, { strict: end.needsNoticeGone === true });
      this.host.withdrawQuestionWaits(runId, askSeq);
    } catch (error) {
      console.warn(`[hsq] question notice or wait not settled: ${error instanceof Error ? error.message : String(error)}`);
      if (!end.mayLeaveWait) return false;
    }
    this.noteUndelivered(runId, detail);
    this.closeRecords(runId, { type: 'human-ask-closed', askSeq, reason: end.event });
    if (noticeLast) this.host.retireQuestionNotice(runId, askSeq);
    this.refresh(runId, 'human-wait-opened');
    return true;
  }

  private closeCard(runId: string, askSeq: number, card: SupervisorCard | undefined, end: QuestionEnd, detail: string | undefined): boolean {
    if (!card || !(card.phase === 'open' || (end.whileSubmitting && card.phase === 'submitting'))) return false;
    this.noteUndelivered(runId, detail);
    const closed = closeQuestionCard(this.store, this.host.waitEngine, runId, card.id, {
      phase: 'cleared', resolvedBy: end.resolvedBy, barrier: 'detach', askClosed: end.event, outcomeSummary: end.outcomeSummary,
      ...(card.phase === 'submitting' ? { from: 'submitting' as const } : {}),
    }) !== undefined;
    if (closed) this.host.retireQuestionNotice(runId, askSeq);
    return closed;
  }

  /** The card of an ask in the transcript, the close record, the other queued answers, then the card
   *  barrier. The card goes first: recovery completes an open ask whose card is settled, and leaves
   *  the open card of a closed ask as it is, because a converted ask looks the same. The barrier goes
   *  last: when it resolves, its wake can start work at once, and that work reads the ask.
   *
   *  Only a refused close record holds the barrier. A queued answer is retired in two writes, the
   *  input and then its `question-answer-retired` event. When either is refused, the ask is closed
   *  already, so the failure is logged and the close goes on. The stale-answer guard
   *  (`retireStaleQueuedAnswers`) retires the answers that are still queued before the next delivery.
   *  An answer whose event was refused is off the queue; only its line in the transcript is missing. */
  private closeRecords(runId: string, close: AskCloseEvent): void {
    const answerText = close.type === 'human-input-delivered' ? this.answerText(runId, close) : undefined;
    let recorded = false;
    const recordClose = () => {
      recorded = true;
      try { closeAsk(this.store, (id, input) => { this.host.retireInput(id, input); }, runId, close); }
      catch (error) {
        if (!isAskClosed(this.store.transcriptFacts.transcriptFacts(runId).projectionIds, close.askSeq)) throw error;
        console.warn(`[hsq] queued question answer not retired: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    settleQuestionCardOnAskClose(this.store, this.host.waitEngine, runId, close, answerText, { beforeBarrier: recordClose });
    if (!recorded) recordClose();
  }

  private answerText(runId: string, input: QuestionAnswerInput): string | undefined {
    if (input.answer?.trim()) return input.answer;
    if (input.source !== 'parent' || input.closingInputId === undefined) return undefined;
    return this.store.getRun(runId)?.agentInputs?.find((entry) => entry.id === input.closingInputId)?.text;
  }

  private cardOf(runId: string, askSeq: number): SupervisorCard | undefined {
    return questionCardOfAsk(this.store.getRun(runId), askSeq);
  }

  private inTranscript(runId: string, askSeq: number): boolean {
    const facts = this.store.transcriptFacts.transcriptFacts(runId);
    return facts.pendingGateSeq === askSeq || facts.pendingAsk?.seq === askSeq;
  }

  private noteUndelivered(runId: string, detail: string | undefined): void {
    if (detail) this.store.eventLog.appendEvent(runId, { type: 'note', tone: 'warning', message: `Question not delivered to the parent: ${detail}.` });
  }

  private refresh(runId: string, by: 'input-submitted' | 'human-wait-opened'): void {
    this.host.refreshPendingQuestion(runId, by, pendingHumanAskSeq(this.store.transcriptFacts, runId) !== undefined);
  }
}

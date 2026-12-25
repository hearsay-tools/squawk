import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import { budgetSpentNote } from './wake-budget.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { retireNudge } from './turn-nudges.ts';
import { randomUUID } from 'node:crypto';
import { type HumanWaitEntry, type WaitVia } from '@open-mercato/cezar-contract/waits';
import { askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import type { AskRequest } from '../../core/ask.ts';
import { PROSE_HUMAN_GATE } from '../../runs/transcript-facts.ts';
import type { ActiveRun } from '../active-run.ts';
import { NO_WAIT_NOTE } from '../turn-end.ts';
import { isSquawkHumanWait, openWaits } from '../waits.ts';
import { clearHeldHumanInputTimer, clearUnreadInputTimer } from './input-timers.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { isAskClosed, questionAnswerState } from './pending-question-answer.ts';
import { askCardFields, humanWaitCard } from './turn-markers.ts';
import type { RunModuleContext } from './types.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { RunLookup, RunWrites } from '../../runs/ports.ts';

/** Open Squawk-owned human wait IDs on `run` (e.g. `no-wait`, `budget`, `completion`). */
export function squawkHumanWaitIds(run: Pick<RunRecord, 'waits'> | undefined): string[] {
  return openWaits(run ?? {}).filter(isSquawkHumanWait).map(wait => wait.id);
}

/** The question the user still owes an answer: an open human wait the agent raised, other than the
 *  one whose answer is in flight (`answering`, its `askSeq`). Squawk's own human waits ask nothing. */
export function pendingQuestion(run: Pick<RunRecord, 'waits'> | undefined, answering?: number): HumanWaitEntry | undefined {
  return WAIT_KINDS.human.selectOpen(run?.waits ?? []).find(wait => wait.source !== 'cezar' && (answering === undefined || wait.askSeq !== answering));
}

/** Whether a question is pending, read from the open human wait rows. */
export function isQuestionPending(run: Pick<RunRecord, 'waits'> | undefined, answering?: number): boolean {
  return pendingQuestion(run, answering) !== undefined;
}

/** At the wait limit, the wait of the question this turn's opening answer answers (`answering`) gives
 *  its slot to the agent's next question: the answer settles it now instead of at the turn's
 *  acknowledgement, so the new question still gets its own wait (hearsay-tools/squawk#1293).
 *  Returns the run as it stands after. */
export function yieldAnsweredSlot(store: RunLookup & RunWrites, runId: string, answering: number | undefined,
  hasRoom: (run: RunRecord) => boolean): RunRecord | undefined {
  const run = store.getRun(runId);
  if (!run || answering === undefined || hasRoom(run)) return run;
  const answered = WAIT_KINDS.human.selectOpen(run.waits ?? []).find(wait => !isSquawkHumanWait(wait) && wait.askSeq === answering);
  if (!answered) return run;
  try { store.commitOutcome(runId, { kind: 'answered', waitIds: [answered.id], askSeq: answering }); }
  catch (error) { console.warn(`[hsq] human wait checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
  return store.getRun(runId);
}

/** The question the opening answer of this live turn answers, while that answer is in flight. */
export function answeringAskSeq(state: ActiveRun | undefined): number | undefined {
  return state?.liveSession.session?.open ? state.inputState.openingAnswerAskSeq : undefined;
}

export interface HumanWaitsHost {
  waitEngine: WaitEngine;
  routeWorkerQuestion(runId: string): void;
}

/** Opens, surfaces and withdraws human waits without owning a live session. */
export class HumanWaits {
  constructor(
    private readonly context: RunModuleContext,
    private readonly host: HumanWaitsHost,
    private readonly maxAutoContinues: number,
  ) {}

  /** Ask precedence: the question is pending, and no autonomous nudge goes beside it. Durable
   *  input and waits stay queued until an actual human answer. */
  prepareHumanAsk(state: ActiveRun): void {
    retireNudge(state);
    transitionTurnBoundary(state, { kind: 'human-wait-opened', phase: 'prepare', session: state.liveSession.session });
  }

  /** The human gate a human wait without a card raises (live workers with re-checks off):
   * `PROSE_HUMAN_GATE` names it in the transcript. Keep the checkpoint through idle closure/restart
   * and hold worker input until a successful human delivery, just as for a structured ask. */
  raiseHumanGate(runId: string, state: ActiveRun): void {
    this.context.store.eventLog.appendEvent(runId, { type: 'note', stepId: state.liveSession.currentStepId,
      code: PROSE_HUMAN_GATE, message: 'waiting for a human response to the assistant’s request' });
    this.prepareHumanAsk(state);
    clearUnreadInputTimer(state);
    clearHeldHumanInputTimer(state);
  }

  /** The open human wait nobody has shown the user yet (hearsay-tools/cezarion#1234): one this
   *  turn registered, or one a failure, close or crash caught before its turn end. */
  unsurfacedHumanWait(runId: string): HumanWaitEntry | undefined {
    return WAIT_KINDS.human.select(openWaits(this.context.store.getRun(runId) ?? {})).find(wait => wait.askSeq === undefined);
  }

  /** The human wait this turn end raises: one nobody has seen yet. One registered while a question
   *  is pending waits on that question instead, and raises nothing. */
  turnEndHumanWait(runId: string): HumanWaitEntry | undefined {
    const wait = this.unsurfacedHumanWait(runId);
    if (!wait || !hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id))) return wait;
    this.markHumanWaitSurfaced(runId, wait);
    return undefined;
  }

  /** An alias's human wait, or the open one it shares with the same owner (hearsay-tools/squawk#1293).
   *  Squawk's alias shares Squawk's wait. An agent's question shares an agent wait not shown yet or
   *  shown for the current question, never one shown for an answered question, whose answer settles
   *  it. A full list opens none. */
  openHumanAlias(runId: string, state: ActiveRun | undefined, via: WaitVia, card?: AskRequest): HumanWaitEntry | undefined {
    const run = this.context.store.getRun(runId);
    if (!run) return undefined;
    const source = WAIT_KINDS.human.aliasSource(via);
    if (source === 'agent') this.withdrawSquawkHumanWaits(runId);
    const question = this.currentQuestionSeq(runId, state);
    const existing = WAIT_KINDS.human.select(openWaits(this.context.store.getRun(runId) ?? run)).find(wait => wait.source === source
      && (source === 'cezar' || wait.askSeq === undefined || wait.askSeq === question));
    if (existing) return existing;
    const latest = source === 'agent'
      ? yieldAnsweredSlot(this.context.store, runId, answeringAskSeq(state), candidate => this.host.waitEngine.hasRoom(candidate))
      : this.context.store.getRun(runId);
    if (!this.host.waitEngine.hasRoom(latest ?? {})) return undefined;
    const wait = WAIT_KINDS.human.aliasEntry(source, via, state?.waitIdentity.ciTurnId ?? via, card ? askCardFields(card) : undefined);
    return this.host.waitEngine.open(runId, state, wait, { withdraw: false, onCommitFailure: { log: `[hsq] human wait checkpoint failed` }, park: false }).wait;
  }

  /** The pending question's `askSeq`, unless the answer this turn opened with answers it. */
  private currentQuestionSeq(runId: string, state: ActiveRun | undefined): number | undefined {
    const pending = pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
    return answeringAskSeq(state) === pending ? undefined : pending;
  }

  /** Record which question a human wait is shown as: the pending card or gate, whose answer settles
   *  it. A card shown in place of the wait's own replaces it; a wait without a card takes the pending
   *  ask's (hearsay-tools/squawk#4798). A wait already shown is left alone. */
  markHumanWaitSurfaced(runId: string, wait: HumanWaitEntry, shownCard?: AskRequest): void {
    const askSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
    const latest = WAIT_KINDS.human.select(this.context.store.getRun(runId)?.waits ?? []).find(entry => entry.id === wait.id);
    if (askSeq === undefined || !latest || latest.phase !== 'open' || latest.askSeq !== undefined) return;
    const { questions: _questions, context: _context, ...kept } = latest;
    const card = shownCard ?? humanWaitCard(latest) ?? this.pendingAskCard(runId, askSeq);
    try { this.context.store.commitWait(runId, { ...kept, ...(card ? askCardFields(card) : {}), askSeq }); }
    catch (error) { console.warn(`[hsq] human wait checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** The card of the pending structured ask `askSeq` names, as its `ask.requested` stored it. None
   *  for a prose human gate, or for an ask whose card fails the schema a live card passes. */
  pendingAskCard(runId: string, askSeq: number): AskRequest | undefined {
    const ask = this.context.store.transcriptFacts.transcriptFacts(runId).pendingAsk;
    return ask?.seq === askSeq ? askRequestOf(ask) : undefined;
  }

  /**
   * Show a human wait outside its turn end (hearsay-tools/cezarion#1234): at a boundary, at the
   * budget, or from the failure, close and recovery paths, where no turn end will. A card raises
   * `ask.requested` and goes to a worker's parent; a wait without one raises the human gate. A
   * question already pending is the one it waits on. A wait already shown is left alone. Squawk's
   * own wait is shown as its note instead (`showSquawkHumanWait`).
   */
  surfaceHumanWait(runId: string, state: ActiveRun | undefined, wait = this.unsurfacedHumanWait(runId)): void {
    if (!wait || wait.askSeq !== undefined) return;
    if (wait.source === 'cezar') { this.showSquawkHumanWait(runId, state, wait); return; }
    if (pendingHumanAskSeq(this.context.store.transcriptFacts, runId) === undefined) {
      const run = this.context.store.getRun(runId);
      const stepId = state?.liveSession.currentStepId ?? run?.currentStepId ?? run?.steps.at(-1)?.id;
      if (wait.questions) {
        this.context.store.eventLog.appendEvent(runId, { type: 'ask.requested', requestId: randomUUID(), ...askCardFields({ questions: wait.questions, context: wait.context }), ...(stepId ? { stepId } : {}) });
        if (state) this.prepareHumanAsk(state);
      } else if (state) this.raiseHumanGate(runId, state);
      else {
        this.context.store.eventLog.appendEvent(runId, { type: 'note', ...(stepId ? { stepId } : {}), code: PROSE_HUMAN_GATE, message: 'waiting for a human response to the assistant’s request' });
      }
    } else if (state) transitionTurnBoundary(state, { kind: 'human-wait-opened', phase: 'refresh-question', session: state.liveSession.session, pending: true });
    this.markHumanWaitSurfaced(runId, wait);
    this.host.routeWorkerQuestion(runId);
  }

  /**
   * Squawk's own human wait (`no-wait`, `budget`) is shown as a note, recorded as its `askSeq`, and
   * raises no human gate (hearsay-tools/cezarion#1234). The agent asked nothing: the run waits for
   * the user as the plain park did before these waits, so worker messages still wake it and its
   * wait registrations, `squawk_done` and the user's Finish are not refused. The user's message
   * settles it, and the agent's own wait or question replaces it (`withdrawSquawkHumanWaits`).
   */
  showSquawkHumanWait(runId: string, state: ActiveRun | undefined, wait: HumanWaitEntry, note?: string): void {
    const run = this.context.store.getRun(runId);
    const stepId = state?.liveSession.currentStepId ?? run?.currentStepId ?? run?.steps.at(-1)?.id;
    const shown = this.context.store.eventLog.appendEvent(runId, { type: 'note', ...(stepId ? { stepId } : {}),
      message: note ?? (wait.via === 'no-wait' ? NO_WAIT_NOTE : wait.via === 'completion' ? 'completion blocked; waiting for you'
        : budgetSpentNote(run, this.maxAutoContinues)) });
    const latest = WAIT_KINDS.human.select(run?.waits ?? []).find(entry => entry.id === wait.id);
    if (!latest || latest.phase !== 'open' || latest.askSeq !== undefined) return;
    try { this.context.store.commitWait(runId, { ...latest, askSeq: shown.seq }); }
    catch (error) { console.warn(`[hsq] human wait checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Squawk waited on the user only because the agent had nothing to wait on: the agent's own wait
   *  or question replaces that wait (hearsay-tools/cezarion#1234). It also ends with the session
   *  that opened it, so a close, an idle close or a failure settles as the plain park did. */
  withdrawSquawkHumanWaits(runId: string): void {
    const ids = squawkHumanWaitIds(this.context.store.getRun(runId));
    if (!ids.length) return;
    this.host.waitEngine.cancel(runId, ids, { onCommitFailure: 'skip', log: `[hsq] human wait checkpoint failed` });
  }

  /** A question that closes unanswered leaves no wait shown for it (hearsay-tools/squawk#4797): the
   *  human wait shown as its `askSeq` and Squawk's own waits settle `cancelled` in one commit, so no
   *  card or Question tab stays on a closed question. A refused write throws. */
  withdrawQuestionWaits(runId: string, askSeq: number): void {
    const ids = WAIT_KINDS.human.selectOpen(this.context.store.getRun(runId)?.waits ?? [])
      .filter(wait => isSquawkHumanWait(wait) || wait.askSeq === askSeq).map(wait => wait.id);
    if (ids.length) this.host.waitEngine.cancel(runId, ids);
  }

  /** A crash or a refused write can leave the wait shown for a closed question open
   *  (hearsay-tools/squawk#5876). Recovery settles it, before a saved wait can open its question
   *  again: as answered when the transcript closed the question with a delivered input, as cancelled
   *  when the question closed unanswered. While an answer is still queued to a waiting run, the wait
   *  stays: only a run with a wait takes the Continue that delivers it. A refused write leaves the
   *  wait open. */
  settleClosedQuestionWaits(runId: string): boolean {
    const { store } = this.context;
    const run = store.getRun(runId);
    const { projectionIds } = store.transcriptFacts.transcriptFacts(runId);
    const waits = WAIT_KINDS.human.selectOpen(run?.waits ?? [])
      .filter(wait => wait.askSeq !== undefined && isAskClosed(projectionIds, wait.askSeq));
    if (!run || !waits.length) return false;
    if (run.status === 'waiting' && run.agentInputs?.some(input => !input.deliveredAt && questionAnswerState(store, runId, input) === 'closed')) return false;
    const events = store.eventLog.readEvents(runId);
    const closedBy = (askSeq: number) => events.find(event => typeof event.projectionId === 'string' && isAskClosed([event.projectionId], askSeq))?.type;
    const ids = (answered: boolean) => waits.filter(wait => (closedBy(wait.askSeq!) === 'human-input-delivered') === answered).map(wait => wait.id);
    try { return store.commitOutcome(runId, [{ kind: 'answered', waitIds: ids(true) }, { kind: 'cancelled', waitIds: ids(false) }]).settled.length > 0; }
    catch (error) { console.warn(`[hsq] human wait checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); return false; }
  }

  /** Whether a closing session leaves the run waits to park on. Squawk's own human waits end with the
   *  session, even when the store refused their cancellation (`withdrawSquawkHumanWaits`). */
  holdsAgentWaits(runId: string): boolean {
    return (this.context.store.getRun(runId)?.waits ?? []).some(wait => !isSquawkHumanWait(wait));
  }

  /** Read fresh: another entry that settled this boundary may have shown the wait already, and its
   *  card stands. */
  humanWaitShown(runId: string, wait: HumanWaitEntry | undefined): boolean {
    return !!wait && WAIT_KINDS.human.select(this.context.store.getRun(runId)?.waits ?? []).some(entry => entry.id === wait.id && entry.askSeq !== undefined) === true;
  }

  /** The turn end raised a card or the gate: record the human wait it shows. */
  recordTurnEndQuestion(runId: string, wait: HumanWaitEntry | undefined, ask: AskRequest | null): void {
    if (wait) this.markHumanWaitSurfaced(runId, wait, ask ?? undefined);
  }
}

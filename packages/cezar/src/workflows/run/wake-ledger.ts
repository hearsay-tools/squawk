import { WAIT_KINDS } from './wait-kinds.ts';
import type { AgentInput } from '@open-mercato/cezar-contract';
import type { RunRecord } from '../../runs/store.ts';
import type { RunLookup, RunWrites } from '../../runs/ports.ts';
import { applyOutcomes, type RunOutcome } from '../../runs/outcome-commit.ts';
import { hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import type { ActiveRun } from '../active-run.ts';
import { chargesBudgetMessage, openWaits, resolvedWaits, waitInputId, waitNamedInputIds } from '../waits.ts';
import { isQuestionPending } from './human-waits.ts';
import type { HumanAnswerBudget } from './input-delivery-decisions.ts';
import { batchWakeSource, turnsAtStart, wakeBudgetSpent, type WakeSource } from './wake-budget.ts';

interface ConversationWakeReads {
  routedAnswer(runId: string): AgentInput | undefined;
  countAutomaticWakes(runId: string, beforeHumanReset?: HumanAnswerBudget): number;
  providerOwnsInboxInput(runId: string, inputId: string): boolean;
  questionAnswerState?: (runId: string, input: AgentInput) => 'open' | 'closed' | undefined;
}

interface WakeReads {
  routedAnswer(runId: string): AgentInput | undefined;
  pendingConversationWakes(run: RunRecord, beforeHumanReset?: HumanAnswerBudget): AgentInput[];
  hasLiveNativeAsk?(run: RunRecord): boolean;
}

/** The closing session leaves something undelivered: a resolved wait, or a wake of messages
 *  alone (`owesWake`), which reopens the run as a resolved wait does and so counts against the
 *  same bound (hearsay-tools/cezarion#1235). */
export function owesDelivery(store: RunLookup, runId: string, owesWake: (run: RunRecord) => boolean): boolean {
  const run = store.getRun(runId);
  return !!run && (resolvedWaits(run).length > 0 || owesWake(run));
}

/** `outcomes`, clearing the failure count when they deliver a wait result (`cleared`) or leave one
 *  of `ids` a message the agent received (hearsay-tools/cezarion#1235). The opening prompt of a wake
 *  continuation is not one: a session that reads it and fails has delivered nothing it owed, nor
 *  has a read reported for a message whose submission was never acknowledged. While one of `others`,
 *  the batches of other deliveries, awaits its acknowledgement, the count stays: a session that
 *  closes now fails that delivery again (hearsay-tools/squawk#188). */
export function withFailuresCleared(store: RunLookup, runId: string, outcomes: RunOutcome[], ids: readonly string[],
  others: readonly ({ readonly inputIds: readonly string[] } | undefined)[], cleared = false): RunOutcome[] {
  if (others.some(batch => batch?.inputIds.length)) return outcomes;
  const run = store.getRun(runId);
  const next = run && applyOutcomes(run, outcomes).next;
  const received = !!next?.agentInputs?.some(input => ids.includes(input.id) && !!input.deliveredAt && !input.awaitingRead && (!!input.conversation || isUnnamedLifecycleInput(next, input)));
  return cleared || received ? [...outcomes, { kind: 'counted', waitDeliveryFailures: undefined }] : outcomes;
}

/** A lifecycle input no wait names is a wake of its own, a queued refusal among them
 *  (hearsay-tools/cezarion#1301): `owesDelivery` counts it as owed, so its delivery ends the run
 *  of failed deliveries, as a message's does. */
export function isUnnamedLifecycleInput(run: RunRecord, input: AgentInput): boolean {
  return input.source === 'lifecycle' && !waitNamedInputIds(run).has(input.id);
}

/** The counts that the batches still awaiting their acknowledgement will charge, one for each unit
 *  they reserved. */
function reservedWakeSources(run: RunRecord | undefined, inputState: ActiveRun['inputState'] | undefined): WakeSource[] {
  const carriers = [inputState?.agentInputFlight, inputState?.openingWake].filter(batch => !!batch?.wakeReserved);
  if (run?.wakeLimit === undefined) return carriers.length ? ['turn'] : [];
  return carriers.map(carrier => carriedWakeSource(run, carrier?.inputIds ?? []));
}

function carriedWakeSource(run: RunRecord, inputIds: readonly string[]): WakeSource {
  return batchWakeSource(resolvedWaits(run).filter(wait => inputIds.includes(waitInputId(wait))));
}

/** A batch that reserved its unit starts a turn: commit the count it starts with (`turnsAtStart`). */
export function commitTurnStart(store: RunLookup & Pick<RunWrites, 'commitOutcome'>, runId: string, inputIds: readonly string[]): void {
  const run = store.getRun(runId);
  if (!run?.automaticWakes) return;
  // Best-effort: a refused write never stops the turn that starts.
  store.commitOutcome(runId, { kind: 'charged', automaticWakes: turnsAtStart(run, carriedWakeSource(run, inputIds)) }, {}, { bestEffort: true });
}

/** Timer wakes of a run that counts them apart, with each unit a batch in flight reserved. */
export function timerWakes(run: RunRecord | undefined, inputState: ActiveRun['inputState'] | undefined): number {
  return (run?.timerWakes ?? 0) + reservedWakeSources(run, inputState).filter(source => source === 'timer').length;
}

/**
 * Automatic wakes spent since the user last wrote: timer wakes and autonomous nudges, against
 * one budget of `MAX_AUTO_CONTINUES` (hearsay-tools/cezarion#1234). The count is on the run
 * record, so a restart, a scheduler continuation and a usage-limit resume keep it. A batch still
 * awaiting its acknowledgement counts the unit it reserved, unless that is a timer's unit and the
 * run counts timers apart (`timerWakes`).
 */
export function automaticWakes(store: RunLookup, active: Pick<Map<string, ActiveRun>, 'get'>, runId: string, beforeHumanReset?: HumanAnswerBudget): number {
  const run = store.getRun(runId);
  const reserved = reservedWakeSources(run, active.get(runId)?.inputState);
  return (beforeHumanReset?.spent ?? run?.automaticWakes ?? 0) + reserved.filter(source => source === 'turn').length;
}

/**
 * Messages are not waits (hearsay-tools/cezarion#1235): every conversation input the run has not
 * received is an owed wake in its own right, beside its waits and beside a pending question. Not
 * one claimed by an inbox read, one a provider flight or opening already carries, one a resolved
 * wait carries as its wake, or the parent's answer to a routed question, which goes through the
 * answer seam (`answerRoutedQuestion`). A lifecycle input no wait carries any more counts as one:
 * the wake a legacy cancelled worker wait queued before the upgrade, which the wait list keeps as
 * a cancelled entry and delivers as ordinary input, and a refusal queued for a closed session
 * (hearsay-tools/cezarion#1301). One a listed wait or a delivered one names is that wait's, never
 * owed again.
 */
export function pendingConversationWakes(run: RunRecord, reads: ConversationWakeReads, MAX_AUTO_CONTINUES: number, beforeHumanReset?: HumanAnswerBudget): AgentInput[] {
  const owed = new Set(resolvedWaits(run).map(waitInputId));
  const named = waitNamedInputIds(run);
  const answer = reads.routedAnswer(run.id);
  // Past the automatic-wake budget a peer message wakes nothing: it stays queued for the next
  // turn (spec 2026-10-27-task-communication-protocol § 8, `holdPeerWakesAtCap`).
  const spent = wakeBudgetSpent(run, 'turn', reads.countAutomaticWakes(run.id, beforeHumanReset), MAX_AUTO_CONTINUES, beforeHumanReset?.timersSpent);
  return (run.agentInputs ?? []).filter(input => {
    if (input.deliveredAt || owed.has(input.id) || input.id === answer?.id || hasLiveInboxClaim(input) || (spent && chargesBudgetMessage(input))) return false;
    // An answer to the open ask goes through the answer seam; one to a closed ask (replayed after
    // a restart before its read) is an ordinary message (hearsay-tools/squawk#4779).
    const answerState = reads.questionAnswerState?.(run.id, input);
    return answerState !== 'open' && (!!input.conversation || answerState === 'closed' || (input.source === 'lifecycle' && !named.has(input.id))) &&
      !reads.providerOwnsInboxInput(run.id, input.id);
  });
}

/** The sources of an owed wake, in delivery order, each read only when called: each resolved
 *  wait's result, each message, and a parent's answer the run has not received. A pending native
 *  question takes nothing but its answer: results and messages wait for the answer's turn end,
 *  and a run with no session is not reopened for them, where its provider would ask again
 *  (hearsay-tools/cezarion#1235, parent spec § Wakes beside questions). */
function owedWakeSources(run: RunRecord, reads: WakeReads, beforeHumanReset?: HumanAnswerBudget): (() => string[])[] {
  const answer = () => { const id = reads.routedAnswer(run.id)?.id; return id === undefined ? [] : [id]; };
  if (reads.hasLiveNativeAsk?.(run) || WAIT_KINDS.human.select(openWaits(run)).some(wait => wait.via === 'native-ask')) return [answer];
  // Open blocking cards hold nothing: results and messages are delivered beside them, and the
  // cards stay open (hearsay-tools/squawk#5226).
  const questionOpen = isQuestionPending(run);
  return [
    () => resolvedWaits(run).filter(wait => !questionOpen || !WAIT_KINDS.card.is(wait)).map(waitInputId),
    () => reads.pendingConversationWakes(run, beforeHumanReset).map(input => input.id),
    answer,
  ];
}

/** The inputs a wake owes, from every owed-wake source. A wake's opening prompt is an attempt to
 *  deliver exactly these (hearsay-tools/squawk#1289). */
export function owedWakeInputIds(run: RunRecord, reads: WakeReads, beforeHumanReset?: HumanAnswerBudget): string[] {
  return owedWakeSources(run, reads, beforeHumanReset).flatMap(source => source());
}

/** A wake is owed: some owed-wake source lists an input. It reads the sources `owedWakeInputIds`
 *  lists, and stops at the first one that owes. */
export function owesWake(run: RunRecord, reads: WakeReads, beforeHumanReset?: HumanAnswerBudget): boolean {
  return owedWakeSources(run, reads, beforeHumanReset).some(source => source().length > 0);
}

/** A live session takes a wake at its turn boundary. A native question is mid-turn and takes one
 *  input there: the parent's answer to it, through the answer seam (hearsay-tools/cezarion#505). */
export function takesWake(runId: string, state: ActiveRun, routedAnswer: (runId: string) => AgentInput | undefined): boolean {
  return state.boundary.atTurnBoundary === state.liveSession.session || (!!state.boundary.pendingHumanAsk && routedAnswer(runId) !== undefined);
}

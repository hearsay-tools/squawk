import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { hasOpenCardWait } from '@open-mercato/cezar-contract/waiting-on';
import type { Wait } from '@open-mercato/cezar-contract/waits';
import type { AgentSession } from '../../core/agent-runner.ts';
import { agentInputBatch, hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import { startCompletionCycle } from '../completion-policy.ts';
import { analyseAcknowledgedInput, type AcknowledgedInput } from '../input-acknowledgement.ts';
import { acknowledgedBatch } from '../outcome-batches.ts';
import { DONE_KEPT_NOTE, DONE_RECONSIDERED_NOTE } from '../turn-end.ts';
import { chargesBudget, chargesBudgetMessage, resolvedWaits, waitInputId } from '../waits.ts';
import { acceptedDoneDelivery } from './done-accepted.ts';
import { formatAgentInput, reservesAutomaticWake } from './input-batch.ts';
import { resolvedWaitInputBatch } from './resolved-wait-input-batch.ts';
import type { RunLine } from './run-line.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { RunModuleContext } from './types.ts';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, waitDeliveryLabel } from './wait-kinds.ts';
import { withFailuresCleared } from './wake-ledger.ts';

/** Owed wake payload carried directly on a sessionless continuation's opening turn
 *  (hearsay-tools/squawk#4689). Committed once that opening turn ends; until then a
 *  clean close or failure counts as a failed wake delivery and leaves every input owed. */
export interface OpeningWake {
  readonly inputIds: readonly string[];
  readonly wakeReserved: boolean;
  readonly refusal: boolean;
}

export type PreparedOpeningWake =
  | { readonly kind: 'none' }
  | { readonly kind: 'empty'; readonly capped: boolean; readonly blocked: boolean }
  | { readonly kind: 'wake'; readonly text: string };

export interface OpeningWakeHost {
  line: RunLine;
  waitEngine: WaitEngine;
  countAutomaticWakes(id: string): number;
  cancelAutomaticAtCap(id: string, waits: readonly Wait[]): void;
  restoreWorkerWaitInputs(id: string): void;
  pendingConversationWakes(run: RunRecord): AgentInput[];
  routedAnswer(id: string): AgentInput | undefined;
  owesWake(run: RunRecord): boolean;
  awaitCompletionNudgeReply(id: string, state: ActiveRun, session: AgentSession, armTimer?: boolean): void;
  armNoWaitNudgeReplyTimer(id: string, state: ActiveRun): void;
  spendWakeAdmission(id: string, state: ActiveRun, owed: boolean, turnRuns: boolean): void;
  reconcileWorkerWaits(): void;
}

export interface OpeningWakeOps {
  maxAutoContinues: number;
  supersedeFallbackBeforeFlush(id: string, state: ActiveRun, run: RunRecord): RunRecord;
  questionPending(id: string, state: ActiveRun, run: RunRecord | undefined): boolean;
  noteAcceptedDone(id: string, inputIds: readonly string[]): ReturnType<typeof acceptedDoneDelivery>;
  latchAgentInputError(id: string, state: ActiveRun, session: AgentSession, message: string): void;
  setOpeningWake(state: ActiveRun, wake: OpeningWake): void;
  clearOpeningWake(state: ActiveRun): void;
  settleAttempt(state: ActiveRun, session: AgentSession, inputIds: readonly string[]): void;
}

/** Assemble a sessionless wake's payload directly into its reopening turn
 *  (hearsay-tools/squawk#4689). Returns `none` when the continuation is not a sessionless wake,
 *  `empty` when nothing remains to deliver before launch, or `wake` with the opening prompt text. */
export function prepareOpeningWake(
  context: RunModuleContext,
  host: OpeningWakeHost,
  ops: OpeningWakeOps,
  runId: string,
  state: ActiveRun,
  checkpoint: RunRecord['continuationMessage'],
  prompt: string,
): PreparedOpeningWake {
  if (checkpoint?.origin !== 'lifecycle' || !checkpoint.waitWake) return { kind: 'none' };
  host.restoreWorkerWaitInputs(runId);
  let run = context.store.getRun(runId);
  if (!run) return { kind: 'empty', capped: false, blocked: false };
  if (hasOpenCardWait(run)) return prompt.trim() ? { kind: 'none' } : { kind: 'empty', capped: false, blocked: false };
  run = ops.supersedeFallbackBeforeFlush(runId, state, run);
  const cappedWaits = cancelCappedOpeningWaits(host, ops.maxAutoContinues, runId, run);
  if (cappedWaits) run = context.store.getRun(runId)!;
  const selected = selectOpeningWakeBatch(context, host, ops, runId, state, run);
  if (!selected.batch) {
    if (prompt.trim()) return { kind: 'none' };
    const askPending = ops.questionPending(runId, state, run);
    const eligibleResolved = resolvedWaits(run).filter(wait => !askPending || !WAIT_KINDS.card.is(wait));
    const blocked = eligibleResolved.length > 0 || host.pendingConversationWakes(run).length > 0;
    return { kind: 'empty', capped: cappedWaits || selected.cappedMessage, blocked };
  }
  const done = ops.noteAcceptedDone(runId, selected.batch.inputIds);
  const doneNote = done === undefined ? undefined : done === 'withdrawn' ? DONE_RECONSIDERED_NOTE : DONE_KEPT_NOTE;
  const text = doneNote ? `${selected.batch.text}\n\n${doneNote}` : selected.batch.text;
  const refusal = (run.agentInputs ?? []).some(input => input.purpose === 'completion-refusal' && selected.batch!.inputIds.includes(input.id));
  const wakeReserved = done !== 'free' && reservesAutomaticWake(run, { admittedWake: true }, selected.batch.inputIds, () => host.countAutomaticWakes(runId), ops.maxAutoContinues);
  ops.setOpeningWake(state, { inputIds: selected.batch.inputIds, wakeReserved, refusal });
  return { kind: 'wake', text };
}

function cancelCappedOpeningWaits(host: OpeningWakeHost, maxAutoContinues: number, runId: string, run: RunRecord): boolean {
  if (host.countAutomaticWakes(runId) < maxAutoContinues) return false;
  const owedTimers = resolvedWaits(run).filter(chargesBudget);
  if (!owedTimers.length) return false;
  host.cancelAutomaticAtCap(runId, owedTimers);
  return true;
}

function selectOpeningWakeBatch(
  context: RunModuleContext,
  host: OpeningWakeHost,
  ops: OpeningWakeOps,
  runId: string,
  state: ActiveRun,
  run: RunRecord,
): { batch?: { text: string; inputIds: string[] } | undefined; cappedMessage: boolean } {
  const allResolved = resolvedWaits(run);
  const askPending = ops.questionPending(runId, state, run);
  const resolved = allResolved.filter(wait => !askPending || !WAIT_KINDS.card.is(wait));
  const owed = new Set(allResolved.map(waitInputId));
  const routedId = host.routedAnswer(runId)?.id;
  const beside = new Set(host.pendingConversationWakes(run).map(input => input.id));
  const atCap = host.countAutomaticWakes(runId) >= ops.maxAutoContinues;
  const format = (input: AgentInput) => formatAgentInput(input, context.store.conversations);
  const queue = (run.agentInputs ?? []).filter(input => !owed.has(input.id) && input.id !== routedId &&
    (!askPending || beside.has(input.id)) && (resolved.length > 0 || !atCap || !chargesBudgetMessage(input)));
  if (resolved.length) {
    const waitBatch = resolvedWaitInputBatch(run, resolved, queue, format, { workerStatus: host.waitEngine.workerStatus });
    if (waitBatch) return { batch: waitBatch, cappedMessage: false };
  }
  const batch = agentInputBatch(queue, format);
  if (batch) {
    return { batch: { text: batch.inputs.map(format).join('\n\n'), inputIds: batch.inputs.map(input => input.id) }, cappedMessage: false };
  }
  const cappedMessage = !askPending && atCap &&
    (run.agentInputs ?? []).some(input => !input.deliveredAt && !hasLiveInboxClaim(input) && chargesBudgetMessage(input));
  return { cappedMessage };
}

/** Record opening-turn boundary state for a sessionless wake right after its session attaches.
 *  When a runner exposes `openingReady` (async startup before opening acceptance), arm the
 *  silent-refusal reply bound only after that promise resolves so a stalled startup never
 *  commits receipts before the provider accepted the prompt. */
export function recordOpeningWakeTurn(host: OpeningWakeHost, runId: string, state: ActiveRun, session: AgentSession): void {
  const wake = state.inputState.openingWake;
  if (!wake) return;
  transitionTurnBoundary(state, { kind: 'input-ack', phase: 'wake-turn', session });
  if (!wake.refusal) {
    startCompletionCycle(state);
    return;
  }
  host.awaitCompletionNudgeReply(runId, state, session, !session.openingReady);
  if (session.openingReady) {
    void session.openingReady.then(() => {
      if (state.liveSession.session !== session || !session.open || !state.inputState.openingWake?.refusal) return;
      host.armNoWaitNudgeReplyTimer(runId, state);
    }, () => {});
  }
}

/** Commit an opening wake once its opening turn finishes (`turn-end`). Uses the same atomic
 *  outcome commit as `sendAgentInput` (messages, wait results, automatic-wake charge, cleared
 *  delivery failures) together with clearing `continuationMessage`. Returns false when the
 *  checkpoint failed and latched an input error. */
export function acknowledgeOpeningWake(
  context: RunModuleContext,
  host: OpeningWakeHost,
  ops: OpeningWakeOps,
  runId: string,
  state: ActiveRun,
  session: AgentSession,
): boolean {
  const wake = state.inputState.openingWake;
  if (!wake) return true;
  const batch = analyseAcknowledgedInput(runId, state, { admittedWake: true, wakeReserved: wake.wakeReserved },
    wake.inputIds, context.store, host.line.admissions(), run => host.owesWake(run));
  const outcomes = batch
    ? withFailuresCleared(context.store, runId,
      acknowledgedBatch({ accepted: batch.accepted, resolvedIds: batch.resolvedIds, early: batch.accepted, spent: batch.spent, observable: false, at: batch.at }),
      batch.accepted, batch.resolvedIds.length > 0)
    : [];
  try {
    context.store.commitOutcome(runId, outcomes, { patch: { continuationMessage: undefined } });
  } catch (error) {
    ops.latchAgentInputError(runId, state, session, `agent input delivery checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  ops.clearOpeningWake(state);
  ops.settleAttempt(state, session, wake.inputIds);
  applyAcknowledgedOpeningWake(context, host, ops.maxAutoContinues, runId, state, batch);
  return true;
}

function applyAcknowledgedOpeningWake(
  context: RunModuleContext,
  host: OpeningWakeHost,
  maxAutoContinues: number,
  runId: string,
  state: ActiveRun,
  batch: AcknowledgedInput | undefined,
): void {
  if (batch?.spent !== undefined) {
    const kind = !batch.timers.length && batch.peers.length ? 'peer message' : waitDeliveryLabel(batch.timers);
    context.store.eventLog.appendEvent(runId, { type: 'note', message: `automatic ${kind} wake-up (${batch.spent}/${maxAutoContinues})` });
  }
  host.line.removeWake(runId, false);
  host.line.retireAdmission(runId);
  const current = context.store.getRun(runId);
  host.spendWakeAdmission(runId, state, !!current && host.owesWake(current), false);
  host.reconcileWorkerWaits();
}

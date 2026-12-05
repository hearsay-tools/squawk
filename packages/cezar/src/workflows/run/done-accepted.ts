import type { AgentInput, RunEvent, Wait } from '@open-mercato/cezar-contract';
import type { DoneDeliveredInput, DoneOwedInput } from '@open-mercato/cezar-contract/waits';
import type { RunRecord } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import { chargesBudget, resolvedWaits, waitInputId, waitResultText } from '../waits.ts';
import { waitPolicyForWait } from './wait-kinds.ts';
import { acceptedDoneHolds } from './turn-settler.ts';
import { isSupervisorQuestionNotice } from './worker-questions.ts';

/**
 * Reads of the accepted-done record (`RunRecord.doneAccepted`, ADR 0064,
 * hearsay-tools/squawk#2587). `run-finish.ts` records it and `turn-settler.ts` decides at each
 * turn end whether it still holds; this module only reads: what the run still owes the agent when
 * it calls `squawk_done`, and the facts recorded after it.
 */

/** An agent input that asks something of the agent: a request or follow-up from a peer or the
 *  family, or the parent's instruction to its worker. A progress note, a reply and a lifecycle
 *  observation ask nothing. */
function instruction(input: AgentInput): string | undefined {
  if (isSupervisorQuestionNotice(input)) return 'a supervised task question';
  if (input.source !== 'agent') return undefined;
  if (!input.conversation) return 'a new instruction from the parent';
  // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
  if (input.conversation.kind !== 'request' && input.conversation.kind !== 'follow-up') return undefined;
  return input.conversation.relationship === 'peer' ? 'a new peer request' : 'a new agent request';
}

/** Why the input `inputIds` names withdraws an accepted done, or undefined when it keeps the done:
 *  a failed wait result or a new instruction. */
export function reconsideredBy(run: RunRecord, inputIds: readonly string[]): string | undefined {
  const ids = new Set(inputIds);
  const failed = resolvedWaits(run).find(wait => ids.has(waitInputId(wait)) && waitPolicyForWait(wait).failedResult(wait));
  if (failed) return `a failed ${failed.kind} wait result`;
  for (const input of run.agentInputs ?? []) {
    const reason = ids.has(input.id) ? instruction(input) : undefined;
    if (reason) return reason;
  }
  return undefined;
}

/** What the run still owes the agent when it calls `squawk_done` (`input_pending`): resolved wait
 *  results not yet delivered, input queued for it, a submission still waiting for its
 *  acknowledgement, and input its harness acknowledged but the
 *  model has not read: an acknowledgement is not a read. Input the harness reported read is this
 *  turn's own, as are the input submitted at the boundary that opened this turn (a harness may
 *  report its read only when the turn completes), the messages bundled behind the answer that
 *  opened it, and a continuation's opening input. A harness
 *  that cannot report reads takes input only at a turn boundary, so what it holds opened this turn.
 *  A message the agent read through its inbox (an inbox claim) is its own too. A human follow-up the harness holds is not owed: harnesses report it held until the turn it
 *  opens completes, so it cannot be told from the message that opened this turn. It runs as the
 *  next turn before any done, and one sent after the done withdraws it (`acceptedDoneHolds`). */
/** Inputs already being delivered by the active session (an in-flight submission or Turn 1's
 *  opening wake): never re-selected, re-delivered, or cancelled at cap by `squawk_done`. */
export function activeDeliveryIds(state: ActiveRun): Set<string> {
  return new Set([
    ...state.inputState.agentInputFlight?.inputIds ?? [],
    ...state.inputState.openingWake?.inputIds ?? [],
  ]);
}

export function owedAtDone(run: RunRecord, state: ActiveRun): DoneOwedInput[] {
  const input = state.inputState;
  const flight = new Set(input.agentInputFlight?.inputIds ?? []);
  const active = activeDeliveryIds(state);
  const unread = notReadYet(state);
  const results = resolvedWaits(run);
  const owed: DoneOwedInput[] = results
    .filter(wait => !active.has(waitInputId(wait)))
    .map(wait => ({ kind: 'wait_result', wait_id: wait.id, wait_kind: wait.kind }));
  for (const id of flight) if (unread(id)) owed.push({ kind: 'in_flight', input_id: id });
  for (const id of awaitingReadIds(run, input)) if (!flight.has(id) && unread(id)) owed.push({ kind: 'unread', input_id: id });
  const excluded = new Set([...results.map(waitInputId), ...active, ...(input.openingAgentInputId ? [input.openingAgentInputId] : [])]);
  for (const queued of run.agentInputs ?? []) {
    if (queued.deliveredAt || queued.inboxClaim || excluded.has(queued.id)) continue;
    owed.push({ kind: 'queued', input_id: queued.id, source: queued.conversation?.relationship === 'peer' ? 'peer' : queued.source });
  }
  return owed.slice(0, 64);
}

const DONE_DELIVERY_CHAR_LIMIT = 100_000;
const DONE_DELIVERY_QUEUED_LIMIT = 32;
const DONE_DELIVERY_ITEM_LIMIT = 64;

export interface DeliverableAtDone {
  items: DoneDeliveredInput[];
  inputIds: string[];
  resolvedIds: string[];
  chargingWaits: Wait[];
  hasCycleResetInput: boolean;
}

function formatResolvedWaitForDone(
  run: RunRecord,
  wait: Wait,
  formatInput: (input: AgentInput) => string,
  waitResultOptions: Parameters<typeof waitResultText>[1],
): string {
  const input = run.agentInputs?.find(entry => entry.id === waitInputId(wait) && !entry.deliveredAt);
  const result = waitResultText(wait, waitResultOptions);
  if (!input || input.source === 'lifecycle') return result;
  return `${formatInput(input)}\n\n${result}`;
}

/** Deliverable `wait_result` and `queued` items ready to return directly inside a `squawk_done`
 *  `input_pending` refusal (hearsay-tools/squawk#4697). Never selects `in_flight` or `unread`
 *  inputs, preserves wait-first FIFO order, and enforces the 100,000-char / 32-queued-item cap
 *  without splitting a single valid entry. */
export function selectDeliverableAtDone(
  run: RunRecord,
  state: ActiveRun,
  formatInput: (input: AgentInput) => string,
  waitResultOptions: Parameters<typeof waitResultText>[1],
): DeliverableAtDone {
  const active = activeDeliveryIds(state);
  const results = resolvedWaits(run);
  const excluded = new Set([...results.map(waitInputId), ...active, ...(state.inputState.openingAgentInputId ? [state.inputState.openingAgentInputId] : [])]);
  const items: DoneDeliveredInput[] = [];
  const inputIds: string[] = [];
  const resolvedIds: string[] = [];
  const chargingWaits: Wait[] = [];
  let chars = 0;
  let queuedCount = 0;
  let hasCycleResetInput = false;
  let capped = false;

  const fits = (text: string) => items.length < DONE_DELIVERY_ITEM_LIMIT && (!items.length || chars + 2 + text.length <= DONE_DELIVERY_CHAR_LIMIT);
  const recordChars = (text: string) => { chars += text.length + (items.length > 1 ? 2 : 0); };

  for (const wait of results) {
    const id = waitInputId(wait);
    if (active.has(id)) continue;
    const text = formatResolvedWaitForDone(run, wait, formatInput, waitResultOptions);
    if (!fits(text)) { capped = true; break; }
    items.push({ kind: 'wait_result', wait_id: wait.id, wait_kind: wait.kind, text });
    recordChars(text);
    inputIds.push(id);
    resolvedIds.push(id);
    if (chargesBudget(wait)) chargingWaits.push(wait);
    hasCycleResetInput = true;
  }

  if (!capped) {
    for (const queued of run.agentInputs ?? []) {
      if (queued.deliveredAt || queued.inboxClaim || excluded.has(queued.id)) continue;
      if (queuedCount >= DONE_DELIVERY_QUEUED_LIMIT) break;
      const text = formatInput(queued);
      if (!fits(text)) break;
      const source = queued.conversation?.relationship === 'peer' ? 'peer' : queued.source;
      items.push({ kind: 'queued', input_id: queued.id, source, text });
      recordChars(text);
      inputIds.push(queued.id);
      queuedCount += 1;
      if (queued.purpose !== 'completion-refusal') hasCycleResetInput = true;
    }
  }

  return { items, inputIds, resolvedIds, chargingWaits, hasCycleResetInput };
}

function awaitingReadIds(run: RunRecord, input: ActiveRun['inputState']): Set<string> {
  return new Set([...input.unreadInputIds ?? [], ...(run.agentInputs ?? []).filter(entry => entry.awaitingRead).map(entry => entry.id)]);
}

/** Whether input handed to the harness is still unread by the model (`owedAtDone`). */
function notReadYet(state: ActiveRun): (id: string) => boolean {
  const input = state.inputState;
  if (input.inputDelivery?.consumption !== 'observable') return () => false;
  const thisTurn = new Set([...input.turnOpenerIds ?? [], ...input.bundledInputIds ?? [], ...input.consumedBeforeAck ?? [], ...(input.openingAgentInputId ? [input.openingAgentInputId] : []), ...(input.openingWake?.inputIds ?? [])]);
  return id => !thisTurn.has(id);
}

type DoneAccepted = NonNullable<RunRecord['doneAccepted']>;

/** What the run held when the done was accepted, by identity (hearsay-tools/squawk#2587): the
 *  waits open then, the waits settled then, and its last agent input. "After the done" is read
 *  against these, never against clock time, which cannot order two facts of one millisecond. */
export function factsAtDone(run: RunRecord): Pick<DoneAccepted, 'openWaits' | 'settledWaits' | 'lastInput'> {
  const waits = [...run.waits ?? [], ...run.lastWaits ?? []];
  const last = run.agentInputs?.at(-1)?.id;
  return {
    openWaits: waits.filter(wait => wait.phase === 'open').map(wait => wait.id).slice(-32),
    settledWaits: waits.filter(wait => wait.phase !== 'open').map(wait => wait.id).slice(-32),
    ...(last === undefined ? {} : { lastInput: last }),
  };
}

/** The agent inputs added after the done: those after its last input then. An input then is
 *  never removed (the call refused undelivered input, and only undelivered input is withdrawn). */
function inputsAfter(run: RunRecord, done: DoneAccepted): AgentInput[] {
  const inputs = run.agentInputs ?? [];
  return done.lastInput === undefined ? inputs : inputs.slice(inputs.findIndex(entry => entry.id === done.lastInput) + 1);
}

/** The first instruction among the agent inputs added after the done, on any path (a steer, an
 *  inbox read, a continuation's opening input). */
export function instructionAfter(run: RunRecord, done: DoneAccepted): string | undefined {
  for (const entry of inputsAfter(run, done)) {
    const reason = instruction(entry);
    if (reason) return reason;
  }
  return undefined;
}

/** Every wait the run holds or settled, but cancelled ones. */
function liveAndSettledWaits(run: RunRecord) {
  return [...run.waits ?? [], ...run.lastWaits ?? []].filter(wait => wait.phase !== 'cancelled');
}

/** A wait result that failed and was not settled when the done was accepted. */
export function failedResultAfter(run: RunRecord, done: DoneAccepted): string | undefined {
  const failed = liveAndSettledWaits(run).find(wait => wait.phase !== 'open' && !done.settledWaits.includes(wait.id) && waitPolicyForWait(wait).failedResult(wait));
  return failed && `a failed ${failed.kind} wait result`;
}

/** A wait or a question the agent registered after the done, by any path: the tool, the CLI, a
 *  native ask; one the done did not know. A replayed registration keeps its wait, and Squawk's own
 *  waits and its live-workers timer are not the agent's. */
export function registeredAfter(run: RunRecord, done: DoneAccepted): string | undefined {
  const known = new Set([...done.openWaits, ...done.settledWaits]);
  const wait = liveAndSettledWaits(run).find(entry => !known.has(entry.id) && entry.source === 'agent' && entry.via !== 'monitoring-line');
  if (!wait) return undefined;
  return waitPolicyForWait(wait).userAnswers ? 'the agent asked the user' : 'the agent registered a wait';
}

/** A human message recorded after the done: its `user-message` event. */
export function humanMessageAfter(events: readonly RunEvent[], seq: number): string | undefined {
  return events.some(event => event.seq > seq && event.type === 'user-message') ? 'a new human message' : undefined;
}

/** A turn started after the done: the turn end that reads it is not the done's own. */
export function laterTurn(events: readonly RunEvent[], seq: number): boolean {
  return events.some(event => event.seq > seq && event.type === 'turn.started');
}

/** How input delivered while a done is on record goes (hearsay-tools/squawk#2587): `free`, the
 *  done's one delivery turn that costs no wake; `kept`, the done holds but that turn is spent;
 *  `withdrawn`, the input or a fact recorded since withdraws it. Undefined with no done or no input. */
export function acceptedDoneDelivery(run: RunRecord, events: readonly RunEvent[], inputIds: readonly string[]): 'free' | 'kept' | 'withdrawn' | undefined {
  if (!run.doneAccepted || !inputIds.length) return undefined;
  if (!acceptedDoneHolds(run, events).holds || reconsideredBy(run, inputIds)) return 'withdrawn';
  return run.doneAccepted.freeTurn ? 'kept' : 'free';
}

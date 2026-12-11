import { isSquawkHumanWait, waitInputId } from '../runs/wait-helpers.ts';
import { WAIT_KINDS, waitPolicyForWait } from './run/wait-kinds.ts';
import { prWaitEndsAt } from '@open-mercato/cezar-contract/waiting-on';
import type { ProcessWaitResult, SubagentWaitResult } from '@open-mercato/cezar-contract/waits';
import type { PeerWaitResult } from '@open-mercato/cezar-contract/delegation';
import type { CiWaitResult } from '@open-mercato/cezar-contract/ci-wait';
import type { AgentInput, CiWait, OpenWait, PrWaitEntry, RequestWaitEntry, RunRecord, TaskWaitEntry, Wait } from '@open-mercato/cezar-contract';

/**
 * Pure wait-list readers and agent-facing text. RunManager owns registration, resolution and
 * delivery.
 */

/** `squawk_cancel_wait` answers that cancel nothing (hearsay-tools/cezarion#1233). */
export const CANCEL_MESSAGES = {
  not_found: 'No open wait has this wait_id. open_waits lists the waits still open.',
  already_resolved: 'This wait already resolved; its result arrives with your next wake. Cancelling it changed nothing.',
  human_question: 'The user already sees this question, so only their answer closes it. End your turn to wait for the answer.',
  blocking_card: 'This barrier waits on several blocking supervisor cards. Pass the card_id of a question card to withdraw it, or clear a card with squawk_action.',
} as const;

/** A run that failed while it still owed wait results keeps them, and its open waits, until a human
 *  acts: Continue delivers them, Stop discards them (hearsay-tools/cezarion#1233). */
export const holdsOwedResults = (run: RunRecord): boolean => run.status === 'failed' && resolvedWaits(run).length > 0;

/** The inputs a listed wait, or a delivered one, names: that wait's own, never a wake of their own
 *  (hearsay-tools/cezarion#1301). */
export function waitNamedInputIds(run: RunRecord): Set<string> {
  return new Set([...run.waits ?? [], ...(run.lastWaits ?? []).filter(wait => wait.phase === 'delivered')].flatMap(wait => [wait.id, waitInputId(wait)]));
}

/** The kind a `squawk_wait` answer names: the kind the call asked for. A request wait is stored as a
 *  `worker` entry with `requestIds` (hearsay-tools/cezarion#1995). */
export function waitAnswerKind(wait: Wait): string {
  const kind = waitPolicyForWait(wait).answerKind(wait);
  if (kind === undefined) throw new Error(`a ${wait.kind} wait is not a squawk_wait answer`);
  return kind;
}

/** Waits still waiting for their event, in list order. */
export function openWaits(run: Pick<RunRecord, 'waits'>): Wait[] {
  return (run.waits ?? []).filter((wait) => wait.phase === 'open');
}

/** Waits whose event fired and whose result is not delivered yet, oldest `resolvedAt` first:
 *  the order a wake delivers them in. */
export function resolvedWaits(run: Pick<RunRecord, 'waits'>): Wait[] {
  const at = (wait: Wait) => Date.parse(wait.resolvedAt ?? wait.registeredAt);
  return (run.waits ?? []).filter((wait) => wait.phase === 'resolved').sort((a, b) => at(a) - at(b));
}

/** The kind row decides charging from the durable result. Empty dependency deadlines are
 * free; explicit timers, safety deadlines and substantive outcomes keep their own policy. */
export function chargesBudget(wait: Wait): boolean {
  const charge = waitPolicyForWait(wait).chargesWake;
  return typeof charge === 'function' ? charge(wait) : charge;
}

/**
 * A peer message counts against the same budget when it starts a turn: two root tasks have no
 * parent to stop a loop between them. Family messages never count (spec
 * 2026-10-27-task-communication-protocol § 8).
 */
export function chargesBudgetMessage(input: Pick<AgentInput, 'conversation'>): boolean {
  return input.conversation?.relationship === 'peer';
}

/** The deadline the agent and the cockpit see: when the wait ends if nothing fires. */
export function reportedDeadline(wait: Wait): string | undefined {
  if (WAIT_KINDS.pr.is(wait)) return prWaitEndsAt(wait);
  return 'deadline' in wait ? wait.deadline : undefined;
}

/** The open waits as both tools list them back to the agent. A human wait has no deadline, and
 *  Squawk's own deadline-less worker wait is not the agent's to list (hearsay-tools/cezarion#1301). */
export function openWaitList(waits: readonly Wait[]): OpenWait[] {
  return waits.filter((wait) => wait.phase === 'open' && !isSquawkHumanWait(wait) && (waitPolicyForWait(wait).deadline === 'none' || waitPolicyForWait(wait).hasDeadline(wait))).map((wait): OpenWait => WAIT_KINDS.plugin.is(wait)
    ? { wait_id: wait.id, kind: 'plugin', pluginKind: wait.pluginKind, summary: wait.summary, ...(wait.deadline === undefined ? {} : { deadline: wait.deadline }) }
    : waitPolicyForWait(wait).deadline === 'none'
    ? { wait_id: wait.id, kind: wait.kind as 'human' | 'card', summary: waitPolicyForWait(wait).summary(wait) }
    : { wait_id: wait.id, kind: wait.kind as Exclude<Wait['kind'], 'human' | 'card' | 'plugin'>, deadline: reportedDeadline(wait)!, summary: waitPolicyForWait(wait).summary(wait) });
}

export { identicalWait, identicalTaskWait, identicalRequestWait, timerWaitEntry, processWaitEntry } from './run/wait-kinds.ts';



export { waitInputId };

/** The CI watcher still speaks the schema-3 `CiWait`; an open entry is a parked one to it. */
export function ciWatchRequest(wait: PrWaitEntry): CiWait {
  const { id, prUrl, repository, prNumber, headSha, generation, turnId, timeoutSeconds, until, wakeOnConflict, checks, callerHead, registeredAt, deadline } = wait;
  return { id, prUrl, repository, prNumber, headSha, generation, turnId, timeoutSeconds, until, wakeOnConflict, ...(checks ? { checks } : {}), ...(callerHead ? { callerHead } : {}), registeredAt, deadline, phase: 'parked' };
}

/** Whether this wait holds queued conversation input until its own admitted wake. */
export function waitHoldsConversationInput(wait: Wait): boolean {
  const holds = waitPolicyForWait(wait).holdsConversationInput;
  return typeof holds === 'function' ? holds(wait) : holds;
}

/** Whether parking on this wait keeps a monitoring-pool agent slot. */
export function waitKeepsSlot(wait: Wait): boolean {
  const keeps = waitPolicyForWait(wait).keepsSlot;
  return typeof keeps === 'function' ? keeps(wait) : keeps;
}

/** An open or resolved PR wait that holds conversation input for its own wake (#476).
 *  Standing PR watches return false so peer/parent/card inputs admit immediately (spec §3). */
export function hasPrWait(run: Pick<RunRecord, 'waits'>): boolean {
  return (run.waits ?? []).some((wait) => waitHoldsConversationInput(wait) && (wait.phase === 'open' || wait.phase === 'resolved'));
}





export type WaitResult = CiWaitResult | ProcessWaitResult | PeerWaitResult | SubagentWaitResult | Record<string, unknown>;

export function settledWaitEntry(latest: Wait, result: WaitResult | undefined, observed: TaskWaitEntry | RequestWaitEntry | undefined, resolvedAt: string): Wait {
  return waitPolicyForWait(latest).resolve(latest, result, observed, resolvedAt);
}

export { isSquawkHumanWait };
export { isMonitoringTimer, MONITORING_WAKE_NUDGE, waitResultText, subagentWaitResultText, describeWait, openWaitsFooter, runOpenWaitsFooter } from './run/wait-kinds.ts';

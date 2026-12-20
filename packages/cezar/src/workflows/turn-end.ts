/**
 * Shared turn-end decision for initial sessions, Continue and late input ACKs. Owed input
 * defers; done and waits take precedence. Every agent step completes only on a done
 * (hearsay-tools/cezarion#1620): a no-wait turn gets bounded nudges, then a human wait; never
 * classify prose.
 *
 * A nudge has a cause. No wait: the turn named neither a wait nor a done. Completion: the agent's
 * done was refused by the completion gate (hearsay-tools/cezarion#1301). Each cause keeps its own
 * order: the completion cause takes its second step before it checks the budget, the no-wait cause
 * checks the budget first, and a nudge the wire refuses ends differently for each (`ifRefused`).
 */

import { advertisedWaitInputs, waitKindsSealed } from './run/wait-kind-registry.ts';

/** What a turn end knows when it decides. */
export type TurnEndFacts = {
  /** The session is still open. A closed one settles elsewhere. */
  sessionOpen: boolean;
  /** An accepted `squawk_done` is on record (`doneAccepted`, hearsay-tools/squawk#2587): accepted
   *  this turn, or before the input this turn received. It ranks above the budget human wait. */
  done: boolean;
  /** The completion gate refused that done. `liveWorkers`: live workers block it. */
  doneRefused?: { liveWorkers: boolean };
  /** A submission still awaits its acknowledgement. */
  inputInFlight: boolean;
  /** Input the harness has not taken, beside any flight: queued, or delivered and still unread. */
  inputQueued: boolean;
  /** The result of delivering owed input at this turn end. Undefined: not tried yet, and the rule
   *  answers `take-input` when it needs it. False when the entry delivers nothing of its own. */
  inputTaken?: boolean | undefined;
  /** An autonomous nudge the wire refused waits for input readiness at this boundary. */
  nudgePending: boolean;
  /** This turn's ask: the card of a human wait it registered. Owed input waits behind it. */
  turnAsk: boolean;
  /** A native ask still pending in the live session. A done waits behind it. */
  nativeAsk: boolean;
  /** Any question: this turn's ask or human gate, a pending ask, an open human wait. */
  question: boolean;
  /** The agent's own waits: every wait but Squawk's human waits. */
  agentWaits: boolean;
  /** Squawk's own human wait is open (`no-wait`, `budget`, `completion`). */
  squawkHumanWait: boolean;
  /** The session's done completes a workflow step that is not the last, not the task
   *  (hearsay-tools/cezarion#1620). Only the nudge wording reads it. */
  stepScope: boolean;
  /** The turn that just ended answered Squawk's no-wait nudge. */
  noWaitNudgedLastTurn: boolean;
  /** The turn that just ended answered Squawk's completion nudge. */
  completionNudgedLastTurn: boolean;
  autonomous: boolean;
  /** `automaticWakes` reached `MAX_AUTO_CONTINUES`. */
  budgetSpent: boolean;
};

export type NudgeCause = 'no-wait' | 'completion';

/** `refused`: the decision follows a refused done, whose refusal the turn end records as a note. */
export type TurnEndDecision =
  | { kind: 'closed' }
  | { kind: 'take-input'; refused?: true }
  | { kind: 'input'; refused?: true }
  | { kind: 'defer'; keepDone?: true; refused?: true }
  | { kind: 'done' }
  | { kind: 'park'; refused?: true }
  | { kind: 'completion-wait' }
  /** `text` is absent for the completion cause: the refusal message is the nudge. A refused
   *  submission waits for input readiness (autonomous), opens Squawk's no-wait human wait, or parks
   *  for the user (completion). */
  | { kind: 'nudge'; cause: NudgeCause; text?: string; ifRefused: 'readiness' | 'human-wait' | 'park-for-user'; refused?: true }
  | { kind: 'human-wait'; via: 'no-wait' | 'budget' | 'completion'; refused?: true };

export const AUTONOMOUS_NUDGE =
  'Continue working autonomously until the task is fully complete. Do not ask me for confirmation or clarification — make reasonable assumptions and proceed. When everything is done, end the session with your done signal.';

function formatWaitKindList(kinds: readonly string[]): string {
  if (kinds.length <= 1) return kinds[0] ?? '';
  return `${kinds.slice(0, -1).join(', ')} or ${kinds.at(-1)}`;
}

/** The `squawk_wait` kinds advertised by this process's sealed wait-kind registry. */
export function advertisedWaitKinds(): string[] {
  if (!waitKindsSealed()) return ['pr', 'timer', 'process'];
  return advertisedWaitInputs().map(input => input.kind);
}

/** Build the no-wait nudge naming every wait kind `squawk_wait` currently accepts. */
export function noWaitNudge(): string {
  const kinds = advertisedWaitKinds();
  const list = kinds.length > 0 ? ` (${formatWaitKindList(kinds)})` : '';
  return `Your turn ended without a wait or done. Call squawk_ask if you need the user, squawk_wait${list} if you are waiting on something, or squawk_done if the task is complete. If you owe the user a reply, write it in the same turn.`;
}

/** Appended to a nudge in a session whose done completes a workflow step, not the task
 *  (hearsay-tools/cezarion#1620). Appended, so the nudge keeps its opening words. */
/** A nudge as an earlier workflow step receives it: with the step suffix when `stepScope` holds. */
export function stepScopedNudge(text: string, stepScope: boolean): string {
  return stepScope ? `${text} ${STEP_NUDGE_SUFFIX}` : text;
}

export const STEP_NUDGE_SUFFIX =
  `In this workflow step, the done signal completes this step's own work, and Squawk then starts the next step.`;

export function decideTurnEnd(facts: TurnEndFacts): TurnEndDecision {
  if (!facts.sessionOpen) return { kind: 'closed' };
  if (facts.doneRefused) {
    // An input still in flight may be the one this turn answered, acknowledged after the turn end
    // (OpenCode HTTP/SSE): the done stays at the boundary, and the acknowledgement decides it.
    if (facts.inputInFlight && !facts.inputQueued && !facts.agentWaits) return { kind: 'defer', keepDone: true };
    // The agent's open waits and owed input come first: the refusal is a note, and the turn end
    // goes on as one without a done.
    if (facts.agentWaits || facts.inputInFlight || facts.inputQueued) return { ...decideWithoutDone({ ...facts, done: false }) as Extract<TurnEndDecision, { refused?: true }>, refused: true };
    // One nudge per cycle: the turn that answered it ended on a refused done again. Squawk waits on
    // the live workers, else on the user; an autonomous run is nudged again instead.
    if (facts.completionNudgedLastTurn && !facts.autonomous) {
      return facts.doneRefused.liveWorkers ? { kind: 'completion-wait' } : { kind: 'human-wait', via: 'completion' };
    }
    if (facts.budgetSpent) return { kind: 'human-wait', via: 'budget' };
    return { kind: 'nudge', cause: 'completion', ifRefused: 'park-for-user' };
  }
  return decideWithoutDone(facts);
}

function decideWithoutDone(facts: TurnEndFacts): TurnEndDecision {
  if (!facts.turnAsk && facts.inputTaken === undefined) return { kind: 'take-input' };
  if (facts.inputTaken) return { kind: 'input' };
  if (facts.done && !facts.nativeAsk && !facts.inputInFlight && !facts.inputQueued) return { kind: 'done' };
  if (facts.nudgePending) return { kind: 'defer' };
  if (facts.question || facts.agentWaits || facts.squawkHumanWait) return { kind: 'park' };
  if (facts.budgetSpent) return { kind: 'human-wait', via: 'budget' };
  // An autonomous run is nudged on every such turn end until the budget is spent.
  const scoped = (text: string) => stepScopedNudge(text, facts.stepScope);
  if (facts.autonomous) return { kind: 'nudge', cause: 'no-wait', text: scoped(AUTONOMOUS_NUDGE), ifRefused: 'readiness' };
  if (facts.noWaitNudgedLastTurn) return { kind: 'human-wait', via: 'no-wait' };
  return { kind: 'nudge', cause: 'no-wait', text: scoped(noWaitNudge()), ifRefused: 'human-wait' };
}

/** Appended to input delivered after an accepted `squawk_done` that the input keeps
 *  (hearsay-tools/squawk#2587): a wait result or a message that asks nothing of the agent. */
export const DONE_KEPT_NOTE =
  'Your squawk_done is accepted; the task finishes when this turn ends unless you register a wait or ask.';
/** Appended to input that withdraws an accepted `squawk_done` (hearsay-tools/squawk#2587): a human
 *  message, a peer's or the parent's instruction, or a failed wait result. */
export const DONE_RECONSIDERED_NOTE =
  'Your earlier squawk_done is withdrawn because this input needs your attention. Call squawk_done again when the task is complete.';

/** How a settled turn end left the run. */
export type TurnEndOutcome =
  | { kind: 'nudge'; cause: NudgeCause; autonomous: boolean }
  | { kind: 'readiness' }
  | { kind: 'running' }
  | { kind: 'park'; keepsSlot: boolean }
  | { kind: 'done' };

/** The outcome a settled turn reached, for the parity cells that prove which path ran
 *  (hearsay-tools/cezarion#1809, which removed the handoff heartbeat line that recorded it). No
 *  outcome for the completion gate's refusal outside a turn end, nor while input readiness waits. */
export function settledTurnOutcome(
  _runId: string,
  entry: 'turn-end' | 'ack' | 'ready' | 'gate' | 'reply-timer',
  outcome: TurnEndOutcome,
): TurnEndOutcome | undefined {
  return entry === 'gate' || (entry === 'ready' && outcome.kind === 'readiness') ? undefined : outcome;
}
/** The turn-end rule's notes (hearsay-tools/cezarion#1234). */
export const NO_WAIT_NUDGE_NOTE = 'no wait or done — reminding the agent once';
export const NO_WAIT_NOTE = 'waiting for you: the agent ended its turn without a wait or done';
export const NO_WAIT_NO_REPLY_NOTE = 'no reply to the no-wait nudge — waiting for you';
export const COMPLETION_NO_REPLY_NOTE = 'no reply to the completion nudge — waiting for you';
export const AUTONOMOUS_NO_ACK_NOTE = 'no acknowledgement or reply to the autonomous nudge — session closed';
export const AUTONOMOUS_NO_REPLY_NOTE = 'autonomous nudge acknowledged but never answered — session closed';
export const WORKER_FALLBACK_NOTE = 'no wait or done after the nudge — asking the parent';
export const WORKER_FALLBACK_REPLY_NOTE = 'parent answered the idle worker';
export const COMPLETION_NUDGE_NOTE = 'completion blocked — refusal sent to the agent';

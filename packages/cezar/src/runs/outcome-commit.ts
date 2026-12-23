import type { AgentInput, Wait } from '@open-mercato/cezar-contract';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { CiWaitResult, PrWatchTrigger } from '@open-mercato/cezar-contract/ci-wait';
import { LAST_WAITS_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import { waitSchema } from '@open-mercato/cezar-contract/waits';
import { silentAutoClearPrCardsForPendingFinish } from './pr-card-clear.ts';
import { assertWaitCapacity } from './wait-capacity.ts';
import { isHumanWait, isPrWait, isSquawkHumanWait, isUserAnsweredWait, supersededResult, waitInputId } from './wait-helpers.ts';
import { applyExit, RUN_EXITS, type RunExitId } from './run-exits.ts';
import type { RunRecord } from './store.ts';
import { checkWaitWrite } from './wait-phases.ts';

/**
 * Outcome writes (hearsay-tools/cezarion#1805). A write that records an outcome — an input or a
 * wait `delivered`, a wake `charged`, a wait `settled`, a question `answered` — is staged here, with
 * what it depends on, and committed by `RunStore.commitOutcome` in one transaction. Nothing outside
 * this module writes those fields: the `outcome-write-outside-commit-outcome` oxlint AST rule refuses
 * one. A conversation request outcome is the one exception: `RunStore.commitConversation` commits
 * it with the recipient's reply input, in one transaction of its own.
 *
 * hearsay-tools/cezarion#1250 shipped three orderings this closes: a wake delivered before its
 * charge was saved, a counter write that threw past Finish, and a Continue that settled its human
 * wait before saving the answer. `outcome-crash.testkit.ts` reads the committed row after every
 * write, so a split commit fails the parity cells that use it.
 */
export type RunOutcome =
  /** Each named undelivered input is delivered at `at` (an observable harness still owes its read:
   *  `awaitingRead`); each resolved wait among them (input id = wait id) settles `delivered`. An input
   *  already delivered keeps its time. Open waits stay open. */
  | { kind: 'delivered'; inputIds: readonly string[]; at: string; awaitingRead?: true }
  /** The model read each named delivered input (#505). Never un-sets `deliveredAt`. */
  | { kind: 'consumed'; inputIds: readonly string[]; at: string }
  /** The opening turn handled its instruction: delivered and read. The continuation must name it. */
  | { kind: 'opening-handled'; inputId: string; at: string }
  /** Accepted input the harness never read returns to the queue (#505): its receipts go. */
  | { kind: 'requeued'; inputIds: readonly string[] }
  /** An inbox read's receipt: every member is delivered, and the receipt acknowledged, at `at`. */
  | { kind: 'inbox-acknowledged'; receiptId: string; at: string }
  /** The user answered: each open human wait (or only those named) settles `delivered`. With
   *  `askSeq`, the question answered, a wait shown for a later question stays open
   *  (hearsay-tools/squawk#1293). */
  | { kind: 'answered'; waitIds?: readonly string[]; askSeq?: number }
  /** Each named open or resolved wait settles `cancelled`, and its undelivered wake input goes.
   *  `superseded`: the runner resumed the parent itself, which a subagent wait records as its result
   *  (hearsay-tools/cezarion#2431). `successor`: an open wait that takes a freed slot in the same
   *  commit; it is added only when a named wait settles. `clearPendingFinishWatchId`: also clear
   *  `pendingFinish` for this Standing PR Watch chain even if no matching open/resolved entry remains. */
  | { kind: 'cancelled'; waitIds: readonly string[]; superseded?: true; successor?: Wait; clearPendingFinishWatchId?: string }
  /** A deferred human message reached the session: its persisted queue entry goes. */
  | { kind: 'message-delivered'; messageId: string }
  /** The automatic-wake budget spent so far: a charge, or 0 when the user restarts it. `timerWakes`
   *  is the separate count of a run with a `wakeLimit` (`workflows/run/wake-budget.ts`). */
  | { kind: 'charged'; automaticWakes: number; timerWakes?: number }
  /** The failed wake-delivery count; `undefined` clears it. */
  | { kind: 'counted'; waitDeliveryFailures: number | undefined }
  /** An accepted `squawk_done` (ADR 0064, hearsay-tools/squawk#2587): only `recordDoneAccepted` in
   *  `workflows/run/run-finish.ts` stages it. It replaces an earlier record. */
  | { kind: 'done-accepted'; done: NonNullable<RunRecord['doneAccepted']> }
  /** The accepted done's one free delivery turn is spent: later deliveries charge as wakes do.
   *  Only `spendDoneFreeTurn` in `workflows/run/turn-settler.ts` stages it. */
  | { kind: 'done-free-turn' }
  /** Resolve an open wait with its lifecycle input and optionally insert a chained successor open entry
   *  in the same atomic transaction (Standing PR Watch, spec `.ai/specs/2026-12-09-standing-pr-watch.md` §1). */
  | { kind: 'wait-resolved'; wait: Wait; successor?: Wait; input: AgentInput }
  /** Atomically complete a Pending Finish run when its watched PR merges (spec §6–§7): verifies the
   *  `succeed-merged` guard and matching `watchId`, silently clears matching open PR cards (no
   *  `deliveryPending`), marks moot undelivered PR-card notices consumed, cancels open/resolved waits,
   *  retires `pendingFinish`, and transitions `waiting -> done`. Writes nothing when the guard fails. */
  | { kind: 'pending-finish-merged'; exit: 'succeed-merged'; watchId: string; prKey: string; waitId: string; result?: CiWaitResult | undefined; at: string }
  /** Atomically enter Pending Finish on merge (spec §6): retires `doneAccepted`, writes
   *  `pendingFinish`, upgrades the open standing PR watch's `wakeOn` if needed, and parks the run
   *  (`park` / `park-release`) in one durable commit. If the commit fails, `doneAccepted` stays
   *  durable and `pendingFinish` is not written. */
  | {
      kind: 'pending-finish-parked';
      exit: 'park' | 'park-release';
      pendingFinish: NonNullable<RunRecord['pendingFinish']>;
      watchWaitId: string;
      upgradedWakeOn?: readonly PrWatchTrigger[] | undefined;
      stepId?: string | undefined;
    }
  /** The accepted done retires: `completed` when the run or step finishes on it, `reconsidered`
   *  with the reason when new input, a wait, a question or a completion refusal withdrew it. Only
   *  `retireDoneAccepted` in `workflows/run/turn-settler.ts` stages it. */
  | { kind: 'done-retired'; as: 'completed' | 'reconsidered'; reason: string };

/** The record fields only an outcome writes. */
type OutcomeField = 'agentInputs' | 'waits' | 'lastWaits' | 'queuedMessages' | 'automaticWakes' | 'timerWakes' | 'waitDeliveryFailures' | 'doneAccepted';

/** What an outcome depends on, committed with it. */
export interface OutcomeDependencies {
  /** Fields that are not outcomes, already normalized by the caller (activity, the continuation,
   *  …). Never the status: only `exit` writes it. */
  patch?: Partial<Omit<RunRecord, OutcomeField | 'id' | 'steps' | 'delegation' | 'status'>> & { status?: never };
  /** The run exit the commit applies: its status, checked against the record's (ADR 0056). */
  exit?: RunExitId;
  /** The step that resumes with the outcome: a `waiting` one reads `running`. */
  resumeStepId?: string | undefined;
  /** Inputs accepted with the outcome, appended to the queue (an input whose id is queued stays). */
  enqueue?: readonly AgentInput[];
}

export interface StagedOutcome {
  next: RunRecord;
  /** False when nothing would change: the store then writes nothing. */
  changed: boolean;
  /** The human waits an `answered` outcome settled. */
  answered: string[];
  /** Every wait the outcomes settled, as committed to `lastWaits`, in the order they settled. */
  settled: Wait[];
  /** The exit `next` applied, for the store's `run.status-changed` (runs/lifecycle.ts). */
  exit?: RunExitId;
  /** PR-linked supervisor cards silently auto-cleared during `pending-finish-merged`. */
  clearedCards?: SupervisorCard[];
}

/** An answer to the question at `askSeq` settles the agent's wait of that question only, the waits
 *  not shown yet, and Squawk's own wait, which no question binds: an older open question keeps its
 *  wait (hearsay-tools/squawk#5226). */
function answeredBy(wait: Wait, askSeq: number | undefined): boolean {
  return askSeq === undefined || !isHumanWait(wait) || isSquawkHumanWait(wait) || wait.askSeq === undefined || wait.askSeq === askSeq;
}

/** `waits` with `successor` appended: an open wait that fits the wait list. */
function withSuccessor(run: Pick<RunRecord, 'lastWaits'>, waits: readonly Wait[], next: Wait, kind: RunOutcome['kind']): Wait[] {
  const successor = waitSchema.parse(next);
  if (successor.phase !== 'open') throw new Error(`${kind} successor requires an open wait`);
  assertWaitCapacity({ waits: [...waits] }, successor.id);
  checkWaitWrite({ waits: [...waits], lastWaits: run.lastWaits }, successor);
  return [...waits, successor];
}

/** What the outcomes settled so far: `StagedOutcome.answered`, `settled`, optional `exit` and `clearedCards`. */
type Settlement = Pick<StagedOutcome, 'answered' | 'settled' | 'exit' | 'clearedCards'>;

/** What `RunStore.commitOutcome` answers: whether it committed, and what the outcomes settled, so
 *  a caller answers from the committed entry (empty when nothing changed or the run is missing). */
export type OutcomeReceipt = Pick<StagedOutcome, 'answered' | 'settled' | 'clearedCards'> & { committed: boolean };

/** The receipt fields a `conversation-message` event carries for one delivery step of `input`:
 *  its delivery time, and its read time on the `consumed` step only. */
export function deliveryReceipts(input: AgentInput | undefined, step: 'queued' | 'delivered' | 'consumed' | 'not-delivered'): Pick<AgentInput, 'deliveredAt' | 'consumedAt'> {
  return { ...(input?.deliveredAt ? { deliveredAt: input.deliveredAt } : {}),
    ...(step === 'consumed' && input?.consumedAt ? { consumedAt: input.consumedAt } : {}) };
}

/** A wait list as the record stores it: absent when empty. */
function nonEmpty(waits: Wait[]): Wait[] | undefined {
  return waits.length ? waits : undefined;
}

/** Append settled waits to the history, newest last, dropping the oldest past `LAST_WAITS_LIMIT`,
 *  and report them in `out`. */
function settle(run: RunRecord, settled: readonly Wait[], out: Settlement): RunRecord {
  for (const entry of settled) checkWaitWrite(run, entry);
  out.settled.push(...settled);
  const ids = new Set(settled.map((wait) => wait.id));
  return { ...run, waits: nonEmpty((run.waits ?? []).filter((wait) => !ids.has(wait.id))),
    lastWaits: nonEmpty([...(run.lastWaits ?? []), ...settled].slice(-LAST_WAITS_LIMIT)) };
}

/** `run.agentInputs` with `change` applied to each input it returns a new object for. */
function mapInputs(run: RunRecord, change: (input: AgentInput) => AgentInput): { run: RunRecord; changed: boolean } {
  if (!run.agentInputs) return { run, changed: false };
  let changed = false;
  const agentInputs = run.agentInputs.map((input) => {
    const next = change(input);
    if (next !== input) changed = true;
    return next;
  });
  return changed ? { run: { ...run, agentInputs }, changed } : { run, changed };
}

type Step = { run: RunRecord; changed: boolean };
type Handler<K extends RunOutcome['kind']> = (run: RunRecord, outcome: Extract<RunOutcome, { kind: K }>, out: Settlement) => Step;
const unchanged = (run: RunRecord): Step => ({ run, changed: false });

/** One handler per outcome kind: each stages its own fields and says whether anything changed. */
/** Upgrade an open standing PR watch's `wakeOn` for Pending Finish; when `'feedback'` is newly
 *  added, clear any stale feedback baseline on `seenCursor` so the re-armed watcher seeds fresh
 *  PR feedback instead of firing false wakes on pre-Pending-Finish reviews. */
function upgradeStandingWatchForPendingFinish(
  wait: Wait,
  watchWaitId: string,
  upgradedWakeOn: readonly PrWatchTrigger[],
): Wait {
  if (wait.id !== watchWaitId || !isPrWait(wait) || wait.phase !== 'open') return wait;
  const addedFeedback = !(wait.wakeOn ?? []).includes('feedback') && upgradedWakeOn.includes('feedback');
  let nextCursor = wait.seenCursor;
  if (addedFeedback && nextCursor) {
    const { digest: _d, reviewDecision: _rd, ...rest } = nextCursor;
    nextCursor = { ...rest, reviews: [], threads: [], commentIds: [] };
  }
  return waitSchema.parse({
    ...wait,
    until: upgradedWakeOn.includes('checks_settled') ? 'checks' : 'merge',
    wakeOn: [...upgradedWakeOn],
    wakeOnConflict: upgradedWakeOn.includes('conflict') || upgradedWakeOn.includes('merge_blocked'),
    ...(nextCursor ? { seenCursor: nextCursor } : {}),
  });
}

const APPLY: { [K in RunOutcome['kind']]: Handler<K> } = {
  delivered(run, outcome, out) {
    const ids = new Set(outcome.inputIds);
    const waits = (run.waits ?? []).filter((wait) => wait.phase === 'resolved' && ids.has(waitInputId(wait)));
    const awaiting = outcome.awaitingRead ? { awaitingRead: true as const } : {};
    const inputs = mapInputs(run, (input) => ids.has(input.id) && !input.deliveredAt ? { ...input, deliveredAt: outcome.at, ...awaiting } : input);
    if (!waits.length) return inputs;
    return { run: settle(inputs.run, waits.map((wait) => ({ ...wait, phase: 'delivered' as const, deliveredAt: outcome.at })), out), changed: true };
  },
  consumed(run, outcome) {
    return mapInputs(run, (input) => {
      if (!outcome.inputIds.includes(input.id) || !input.deliveredAt || input.consumedAt) return input;
      const { awaitingRead: _awaiting, ...read } = input;
      return { ...read, consumedAt: outcome.at };
    });
  },
  'opening-handled'(run, outcome) {
    if (run.continuationMessage?.agentInputId !== outcome.inputId || !run.agentInputs?.some((input) => input.id === outcome.inputId)) {
      throw new Error('opening agent input checkpoint changed');
    }
    const handled = mapInputs(run, (input) => {
      if (input.id !== outcome.inputId) return input;
      const { awaitingRead: _awaiting, ...rest } = input;
      return { ...rest, deliveredAt: input.deliveredAt ?? outcome.at, consumedAt: input.consumedAt ?? outcome.at };
    });
    return { run: { ...handled.run, continuationMessage: undefined }, changed: true };
  },
  requeued(run, outcome) {
    return mapInputs(run, (input) => {
      if (!outcome.inputIds.includes(input.id)) return input;
      const { deliveredAt: _delivered, consumedAt: _consumed, awaitingRead: _awaiting, ...queued } = input;
      return queued;
    });
  },
  'inbox-acknowledged'(run, outcome) {
    return mapInputs(run, (input) => input.inboxClaim?.receiptId === outcome.receiptId
      ? agentInputSchema.parse({ ...input, deliveredAt: outcome.at, inboxClaim: { ...input.inboxClaim, acknowledgedAt: outcome.at } }) : input);
  },
  answered(run, outcome, out) {
    const waits = (run.waits ?? []).filter((wait) => isUserAnsweredWait(wait) && wait.phase === 'open'
      && (!outcome.waitIds || outcome.waitIds.includes(wait.id)) && answeredBy(wait, outcome.askSeq));
    if (!waits.length) return unchanged(run);
    const deliveredAt = new Date().toISOString();
    out.answered.push(...waits.map((wait) => wait.id));
    return { run: settle(run, waits.map((wait) => ({ ...wait, phase: 'delivered' as const, deliveredAt })), out), changed: true };
  },
  cancelled(run, outcome, out) {
    const waits = (run.waits ?? []).filter((wait) => outcome.waitIds.includes(wait.id) && (wait.phase === 'open' || wait.phase === 'resolved'));
    const dropPendingFinish = run.pendingFinish !== undefined && (
      (outcome.clearPendingFinishWatchId !== undefined && run.pendingFinish.watchId === outcome.clearPendingFinishWatchId)
      || waits.some((wait) => isPrWait(wait) && wait.watchId === run.pendingFinish?.watchId)
    );
    if (!waits.length && !dropPendingFinish) return unchanged(run);
    const cancelledAt = new Date().toISOString();
    const inputs = new Set(waits.map(waitInputId));
    const next = waits.length ? settle(run, waits.map((wait): Wait => {
      const superseded = supersededResult(wait);
      return superseded && outcome.superseded
        ? { ...wait, phase: 'cancelled', cancelledAt, result: superseded } as Wait
        : { ...wait, phase: 'cancelled', cancelledAt };
    }), out) : run;
    return {
      run: {
        ...next,
        ...(outcome.successor && waits.length ? { waits: withSuccessor(next, next.waits ?? [], outcome.successor, 'cancelled') } : {}),
        ...(dropPendingFinish ? { pendingFinish: undefined } : {}),
        ...(run.agentInputs && inputs.size > 0 ? { agentInputs: run.agentInputs.filter((input) => !inputs.has(input.id) || input.deliveredAt) } : {}),
      },
      changed: true,
    };
  },
  'message-delivered'(run, outcome) {
    const queuedMessages = (run.queuedMessages ?? []).filter((message) => message.id !== outcome.messageId);
    return queuedMessages.length === (run.queuedMessages ?? []).length ? unchanged(run) : { run: { ...run, queuedMessages }, changed: true };
  },
  charged(run, outcome) {
    const { automaticWakes, timerWakes = run.timerWakes } = outcome;
    return run.automaticWakes === automaticWakes && run.timerWakes === timerWakes ? unchanged(run)
      : { run: { ...run, automaticWakes, ...(timerWakes === undefined ? {} : { timerWakes }) }, changed: true };
  },
  counted(run, outcome) {
    return run.waitDeliveryFailures === outcome.waitDeliveryFailures ? unchanged(run)
      : { run: { ...run, waitDeliveryFailures: outcome.waitDeliveryFailures }, changed: true };
  },
  'done-accepted'(run, outcome) {
    return { run: { ...run, doneAccepted: { ...outcome.done } }, changed: true };
  },
  'done-free-turn'(run) {
    if (!run.doneAccepted || run.doneAccepted.freeTurn) return unchanged(run);
    return { run: { ...run, doneAccepted: { ...run.doneAccepted, freeTurn: true } }, changed: true };
  },
  'wait-resolved'(run, outcome) {
    const existing = run.waits ?? [];
    const prior = existing.find((wait) => wait.id === outcome.wait.id);
    if (!prior || prior.phase !== 'open') return unchanged(run);
    const settled = waitSchema.parse(outcome.wait);
    if (settled.phase !== 'resolved') throw new Error('wait-resolved outcome requires a resolved wait');
    checkWaitWrite(run, settled);
    const resolved = existing.map((wait) => wait.id === settled.id ? settled : wait);
    const waits = outcome.successor ? withSuccessor(run, resolved, outcome.successor, 'wait-resolved') : resolved;
    const input = agentInputSchema.parse(outcome.input);
    const agentInputs = run.agentInputs?.some((row) => row.id === input.id)
      ? run.agentInputs
      : [...(run.agentInputs ?? []), input];
    const dropPendingFinish = run.pendingFinish !== undefined
      && !(isPrWait(settled) && settled.result?.outcome === 'merged' && settled.watchId === run.pendingFinish.watchId);
    return {
      run: {
        ...run,
        waits,
        agentInputs,
        lastWaitsError: undefined,
        ...(dropPendingFinish ? { pendingFinish: undefined } : {}),
      },
      changed: true,
    };
  },
  'pending-finish-merged'(run, outcome, out) {
    if (run.status !== 'waiting' || RUN_EXITS['succeed-merged'].guard(run) === false || run.pendingFinish?.watchId !== outcome.watchId) {
      return unchanged(run);
    }
    const openOrResolved = (run.waits ?? []).filter((wait) => wait.phase === 'open' || wait.phase === 'resolved');
    const cancelledInputs = new Set(openOrResolved.map(waitInputId));
    let next = openOrResolved.length
      ? settle(run, openOrResolved.map((wait): Wait => (
        wait.id === outcome.waitId && isPrWait(wait) && outcome.result
          ? { ...wait, phase: 'cancelled', cancelledAt: outcome.at, result: outcome.result }
          : { ...wait, phase: 'cancelled', cancelledAt: outcome.at }
      )), out)
      : run;
    const cardClear = silentAutoClearPrCardsForPendingFinish(next, outcome.prKey, outcome.at);
    if (cardClear.changed) {
      next = { ...next, cards: cardClear.cards };
      if (cardClear.clearedCards.length) out.clearedCards = [...(out.clearedCards ?? []), ...cardClear.clearedCards];
    }
    if (next.agentInputs?.length) {
      const agentInputs = next.agentInputs
        .filter((input) => !cancelledInputs.has(input.id) || input.deliveredAt)
        .map((input) => {
          if (!cardClear.mootNoticeIds.has(input.id) || input.consumedAt) return input;
          const { awaitingRead: _awaiting, ...rest } = input;
          return { ...rest, deliveredAt: input.deliveredAt ?? outcome.at, consumedAt: outcome.at };
        });
      next = { ...next, agentInputs };
    }
    const exitPatch = applyExit(next, outcome.exit, { finishedAt: outcome.at });
    out.exit = outcome.exit;
    return { run: { ...next, ...exitPatch }, changed: true };
  },
  'pending-finish-parked'(run, outcome, out) {
    const { doneAccepted: _retired, ...withoutDone } = run;
    const waits = outcome.upgradedWakeOn && withoutDone.waits?.length
      ? withoutDone.waits.map((wait) => upgradeStandingWatchForPendingFinish(wait, outcome.watchWaitId, outcome.upgradedWakeOn!))
      : withoutDone.waits;
    const nextBase: RunRecord = {
      ...withoutDone,
      ...(waits !== withoutDone.waits ? { waits } : {}),
      pendingFinish: outcome.pendingFinish,
    };
    const exitPatch = applyExit(nextBase, outcome.exit, {}, { stepId: outcome.stepId });
    const spec = RUN_EXITS[outcome.exit];
    const settled = 'settle' in spec ? spec.settle({ ...nextBase, ...exitPatch }) : { ...nextBase, ...exitPatch };
    out.exit = outcome.exit;
    return { run: settled, changed: true };
  },
  'done-retired'(run) {
    if (!run.doneAccepted) return unchanged(run);
    const { doneAccepted: _retired, ...rest } = run;
    return { run: rest, changed: true };
  },
};

function applyOne(run: RunRecord, outcome: RunOutcome, out: Settlement): Step {
  return (APPLY[outcome.kind] as Handler<RunOutcome['kind']>)(run, outcome, out);
}

/**
 * `run` with every outcome applied in order, then what they depend on: the queued inputs, the
 * patch, the exit's status and the resumed step. The store commits `next`, or writes nothing when
 * nothing changed. Pure but for the exit's from-check, which reports an undeclared transition.
 */
export function applyOutcomes(run: RunRecord, outcomes: readonly RunOutcome[], deps: OutcomeDependencies = {}): StagedOutcome {
  const out: Settlement = { answered: [], settled: [] };
  let next = run;
  let changed = false;
  for (const outcome of outcomes) {
    const step = applyOne(next, outcome, out);
    next = step.run;
    changed ||= step.changed;
  }
  const queued = (deps.enqueue ?? []).map((input) => agentInputSchema.parse(input)).filter((input) => !next.agentInputs?.some((row) => row.id === input.id));
  if (queued.length) { next = { ...next, agentInputs: [...(next.agentInputs ?? []), ...queued] }; changed = true; }
  if (deps.patch && Object.keys(deps.patch).length) { next = { ...next, ...deps.patch }; changed = true; }
  if (deps.exit) { next = { ...next, ...applyExit(run, deps.exit) }; changed = true; }
  const resumeStepId = deps.resumeStepId;
  if (resumeStepId && next.steps.some((step) => step.id === resumeStepId && step.status === 'waiting')) {
    next = { ...next, steps: next.steps.map((step) => step.id === resumeStepId && step.status === 'waiting' ? { ...step, status: 'running' as const } : step) };
    changed = true;
  }
  const finalExit = out.exit ?? deps.exit;
  return {
    next,
    changed,
    answered: out.answered,
    settled: out.settled,
    ...(finalExit ? { exit: finalExit } : {}),
    ...(out.clearedCards?.length ? { clearedCards: out.clearedCards } : {}),
  };
}

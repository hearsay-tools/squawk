import type { OutcomeDependencies, RunOutcome } from '../runs/outcome-commit.ts';
import type { RunWrites } from '../runs/ports.ts';
import { restartWakeBudget, type WakeCharge, type WakeCounts } from './run/wake-budget.ts';

/**
 * The outcome lists `workflows/run.ts` commits through `RunStore.commitOutcome`
 * (hearsay-tools/cezarion#1805), built here so each delivery path names what it commits in one call.
 */

/** A spent automatic wake, when there is one. */
export function chargedIf(charge: WakeCharge | undefined): RunOutcome[] {
  return charge === undefined ? [] : [charge.outcome];
}

/** An acknowledged input batch: its messages first, so a message a wait carries keeps its read
 *  receipt (`awaitingRead` on an observable harness, #505); then each resolved wait's delivery; the
 *  charge; and the reads the harness reported before the acknowledgement. */
export function acknowledgedBatch(batch: { accepted: readonly string[]; resolvedIds: readonly string[]; early: readonly string[];
  charge: WakeCharge | undefined; observable: boolean; at: string }): RunOutcome[] {
  const { accepted, resolvedIds, early, at } = batch;
  return [
    ...(accepted.length ? [{ kind: 'delivered' as const, inputIds: accepted, at, ...(batch.observable ? { awaitingRead: true as const } : {}) }] : []),
    ...(resolvedIds.length ? [{ kind: 'delivered' as const, inputIds: resolvedIds, at }] : []),
    ...chargedIf(batch.charge),
    ...(early.length ? [{ kind: 'consumed' as const, inputIds: early, at }] : []),
  ];
}

/** A human message: its answered waits, deferred queue entry and restarted wake accounting. It
 *  answers the question pending at `askSeq`, when one is. */
export function answerOutcomes(messageId: string | undefined, spent: WakeCounts | undefined, askSeq: number | undefined): RunOutcome[] {
  return [{ kind: 'answered', ...(askSeq === undefined ? {} : { askSeq }) }, ...(messageId ? [{ kind: 'message-delivered' as const, messageId }] : []),
    ...restartWakeBudget(spent), { kind: 'counted', waitDeliveryFailures: undefined }];
}

/** A refused charged delivery retries atomically. Without an old charge, a deferred answer
 * keeps its replay ID and open question: only its failure clear retries. Live answers can
 * retry the whole batch because no queue entry needs conservative recovery. */
export function retryDeliveryOutcomes(outcomes: readonly RunOutcome[]): readonly RunOutcome[] | undefined {
  if (outcomes.some(outcome => outcome.kind === 'charged')) return outcomes;
  const accounting = outcomes.filter(outcome => outcome.kind === 'counted');
  if (!accounting.length) return undefined;
  return outcomes.some(outcome => outcome.kind === 'message-delivered') ? accounting : outcomes;
}

/** Deferred delivery must commit before its queue entry disappears from memory. If the second
 * write also fails, keep the question and replay ID and restart only the wake accounting.
 * Other deliveries retain their existing best-effort recovery after the transport accepted them. */
export function retryDeliveryCheckpoint(store: RunWrites, runId: string, outcomes: readonly RunOutcome[], deps: OutcomeDependencies = {}):
  { outcomes?: readonly RunOutcome[]; committed: boolean } {
  const retry = retryDeliveryOutcomes(outcomes);
  if (!retry) return { committed: false };
  try {
    const bestEffort = !retry.some(outcome => outcome.kind === 'message-delivered');
    const retryDeps = retry === outcomes ? deps : {};
    const { committed } = store.commitOutcome(runId, retry, retryDeps, { bestEffort });
    return { outcomes: retry, committed };
  } catch {
    const accounting = retry.filter(outcome => outcome.kind === 'charged' || outcome.kind === 'counted');
    store.commitOutcome(runId, accounting, {}, { bestEffort: true });
    return { committed: false };
  }
}

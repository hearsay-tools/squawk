import type { Wait } from '@open-mercato/cezar-contract/waits';
import { SessionEndedBeforeAcknowledgement } from '../../core/agent-runner-values.ts';
import type { OutcomeDependencies } from '../../runs/outcome-commit.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { AcknowledgedInput } from '../input-acknowledgement.ts';
import { chargesBudget, resolvedWaits } from '../waits.ts';
import { wakeBudgetSpent, wakeSourceOf } from './wake-budget.ts';

/** The budget a human answer resets, as its flush saw it before the answer. `atTurnBoundary` is
 *  the turn boundary before Squawk wrote the answer: a runner may report the answer's turn inside
 *  that write (`RunnerFacts.turnStart`), and the cap decision must not depend on it. */
export type HumanAnswerBudget = { spent: number; timersSpent?: number | undefined; atTurnBoundary?: boolean };

/** Charging results cancelled by this flush, before a human answer resets its budget. */
export function cappedTimersBeforeFlush(run: RunRecord, beforeHumanReset: HumanAnswerBudget | undefined, reads: {
  countAutomaticWakes(before?: HumanAnswerBudget): number;
  isAdmitted(): boolean;
  atTurnBoundary(): boolean;
}, maxAutoContinues: number): Wait[] {
  const turns = reads.countAutomaticWakes(beforeHumanReset);
  const capped = (wait: Wait) => chargesBudget(wait) && wakeBudgetSpent(run, wakeSourceOf(wait), turns, maxAutoContinues, beforeHumanReset?.timersSpent);
  return reads.isAdmitted() && reads.atTurnBoundary() ? resolvedWaits(run).filter(capped) : [];
}

export type InputFaultReads = { current(): boolean; sessionFault(): string | undefined; inputFault(): string | undefined };

export function latchInputFault(reads: InputFaultReads): boolean {
  return !(!reads.current() || reads.sessionFault() || reads.inputFault());
}

/** The exit an acknowledged batch commits with its checkpoint. A wake shows `running` while its
 *  turn runs. One acknowledged after its turn ended (`turnEnded`) checkpoints in the park the run is
 *  in: no turn runs, and the boundary settles the park next (hearsay-tools/squawk#1239). */
export function acknowledgedExit(batch: Pick<AcknowledgedInput, 'resumes' | 'resolvedIds'>, turnEnded: boolean,
  stepId: string | undefined): Pick<OutcomeDependencies, 'exit' | 'resumeStepId'> {
  if (!batch.resumes || turnEnded) return {};
  return { exit: 'resume', resumeStepId: batch.resolvedIds.length ? stepId : undefined };
}

/** What a rejected acknowledgement means (hearsay-tools/squawk#3508), read from the rejection
 *  itself. The session's own `end()` cut it off (`SessionEndedBeforeAcknowledgement`): a retryable
 *  closed-session delivery failure, which leaves the input owed and charges the close (`closed`).
 *  Any other rejection, also a provider error whose body the close cut off, fails the step
 *  (`failed`). A fault already recorded, or a session that is no longer the run's, takes nothing
 *  from it (`ignored`). */
export function rejectedAcknowledgement(reads: InputFaultReads, error: unknown): 'closed' | 'failed' | 'ignored' {
  if (!latchInputFault(reads)) return 'ignored';
  return error instanceof SessionEndedBeforeAcknowledgement ? 'closed' : 'failed';
}

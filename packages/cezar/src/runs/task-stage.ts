import { derivedStage } from '@open-mercato/cezar-contract/run-predicates';
import type { RunRecord } from './run-decode.ts';

export type StageHistory = NonNullable<RunRecord['stageHistory']>;
export type StagePr = NonNullable<StageHistory['prs']>[string];

/** A logical millisecond breaks ties and survives a backwards clock step or a restart. */
function nextTime(history: StageHistory | undefined): number {
  return Math.max(Date.now(), (history?.derived?.at ?? 0) + 1, (history?.declared?.at ?? 0) + 1);
}

/** Fold facts into the writer's existing transaction, never a second write from a subscriber.
 *  An old record's initial stage has unknown age. An unstaged report replaces only the text. */
export function stageChange(run: RunRecord, before: Readonly<RunRecord> | undefined): StageHistory | undefined {
  try {
    const value = derivedStage(run);
    let history = run.stageHistory;
    if (value !== (before && derivedStage(before))) {
      history = { ...history, derived: { value, at: nextTime(history) } };
    }
    if (run.report?.stage && run.report.updatedAt !== before?.report?.updatedAt) {
      history = { ...history, declared: { value: run.report.stage, at: nextTime(history) } };
    }
    return history === run.stageHistory ? undefined : history;
  } catch {
    // Progress is best effort. It cannot refuse a run write.
    return undefined;
  }
}

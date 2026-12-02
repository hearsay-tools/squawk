import { z } from 'zod';
import { deriveAttention, needsYou, type AttentionInput } from './attention.ts';
import { isUnread, type ReadStateInput } from './run-predicates.ts';

/**
 * The four project rail / drawer counts shared by the server and the cockpit:
 * - `needsYou`: top-level runs that need permission, input, or review.
 * - `failedUnread`: top-level runs that failed and have not been opened since.
 * - `inMotion`: top-level runs that are running, monitoring, or waiting on workers/subagents.
 * - `finishedUnread`: top-level runs that finished (`done`) and have not been opened since.
 */
export const projectSignalSchema = z.object({
  needsYou: z.number().int().nonnegative(),
  failedUnread: z.number().int().nonnegative(),
  inMotion: z.number().int().nonnegative(),
  finishedUnread: z.number().int().nonnegative(),
});
export type ProjectSignal = z.infer<typeof projectSignalSchema>;

/** Which of the four `ProjectSignal` counters one run contributes to, if any. */
export type SignalCategory = keyof ProjectSignal;

/** Narrow run shape needed to classify a run into a project signal category. */
export type ProjectSignalRunInput = AttentionInput & ReadStateInput;

/** Zero-count `ProjectSignal`. */
export function emptyProjectSignal(): ProjectSignal {
  return { needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0 };
}

/** True when all four counters are zero. */
export function isZeroProjectSignal(signal: ProjectSignal): boolean {
  return signal.needsYou === 0
    && signal.failedUnread === 0
    && signal.inMotion === 0
    && signal.finishedUnread === 0;
}

/** True when two `ProjectSignal` objects carry identical counts. */
export function projectSignalsEqual(a: ProjectSignal | undefined, b: ProjectSignal | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.needsYou === b.needsYou
    && a.failedUnread === b.failedUnread
    && a.inMotion === b.inMotion
    && a.finishedUnread === b.finishedUnread;
}

/** Classify a single run into the rail signal counter it increments, or `null` when ignored. */
export function runSignalCategory(run: ProjectSignalRunInput): SignalCategory | null {
  if (run.archived || run.delegation?.role === 'worker') return null;
  if (needsYou(run)) return 'needsYou';
  // Violet is the running family: running, monitoring, and a parent parked on its workers.
  if (deriveAttention(run).tone === 'running') return 'inMotion';
  if (isUnread(run)) {
    if (run.status === 'failed') return 'failedUnread';
    if (run.status === 'done') return 'finishedUnread';
  }
  return null;
}

/** Aggregate the four signal counts for one project's runs. */
export function projectSignal(runs: readonly ProjectSignalRunInput[]): ProjectSignal {
  const signal = emptyProjectSignal();
  for (const run of runs) {
    const category = runSignalCategory(run);
    if (category) signal[category] += 1;
  }
  return signal;
}

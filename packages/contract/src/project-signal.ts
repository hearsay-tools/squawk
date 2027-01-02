import { z } from 'zod';
import { deriveAttention, needsYou, rungNeedsYou, type AttentionInput, type AttentionRung } from './attention.ts';
import { hasBlockingOpenCard, attentionCardsOf } from './cards.ts';
import { isLiveStatus, isOpenWorkerStatus, isUnread, type ReadStateInput } from './run-predicates.ts';
import type { RunSummary } from './runs.ts';

/**
 * The four project rail / drawer counts shared by the server and the cockpit:
 * - `needsYou`: top-level runs that need permission, input, or review.
 * - `failedUnread`: top-level runs that failed and have not been opened since.
 * - `inMotion`: top-level runs that are running, monitoring, or waiting on workers/subagents.
 * - `finishedUnread`: top-level runs that finished (`done`) and have not been opened since.
 *
 * Two optional times (ISO-8601) name the oldest run behind a count. Each is absent when its count
 * is zero, when no counted run carries a time, or when an older host sent the signal:
 * - `needsYouSince`: the start of the longest wait in `needsYou`.
 * - `failedUnreadSince`: when the oldest result in `failedUnread` failed.
 */
export const projectSignalSchema = z.object({
  needsYou: z.number().int().nonnegative(),
  failedUnread: z.number().int().nonnegative(),
  inMotion: z.number().int().nonnegative(),
  finishedUnread: z.number().int().nonnegative(),
  needsYouSince: z.string().optional(),
  failedUnreadSince: z.string().optional(),
});
export type ProjectSignal = z.infer<typeof projectSignalSchema>;

/** Which of the four `ProjectSignal` counters one run contributes to, if any. */
export type SignalCategory = 'needsYou' | 'failedUnread' | 'inMotion' | 'finishedUnread';

/** What `needsYouSince` reads: attention's facts, and the times the waits behind them began. */
type NeedsYouSinceInput = AttentionInput
  & Partial<Pick<RunSummary, 'permissionSince' | 'humanWaitSince' | 'replySince' | 'finishedAt'>>;

/** Narrow run shape needed to classify a run into a project signal category. */
export type ProjectSignalRunInput = NeedsYouSinceInput & ReadStateInput;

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

/** True when two `ProjectSignal` objects carry identical counts and times. */
export function projectSignalsEqual(a: ProjectSignal | undefined, b: ProjectSignal | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.needsYou === b.needsYou
    && a.failedUnread === b.failedUnread
    && a.inMotion === b.inMotion
    && a.finishedUnread === b.finishedUnread
    && a.needsYouSince === b.needsYouSince
    && a.failedUnreadSince === b.failedUnreadSince;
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

/** The earliest of some ISO-8601 UTC times, ignoring the absent ones. */
function earliestIso(times: Iterable<string | undefined>): string | undefined {
  let earliest: string | undefined;
  for (const time of times) if (time !== undefined && (earliest === undefined || time < earliest)) earliest = time;
  return earliest;
}

/**
 * When the wait that puts a run under Needs you began, or `undefined` when nothing recorded it (a
 * record or a host older than the field). A run with several waits answers the one that sets its
 * place: permission, then a question, a blocking card or a plain reply, then review, then an operator card, then
 * any other card. Only for a run `needsYou` counts.
 */
export function needsYouSince(run: NeedsYouSinceInput): string | undefined {
  const { rung } = deriveAttention(run);
  if (rung === 'needs-permission') return run.permissionSince;
  const cards = attentionCardsOf(run);
  if (rung === 'needs-you' || hasBlockingOpenCard(run)) {
    return run.humanWaitSince ?? earliestIso(cards.filter((card) => card.blocking).map((card) => card.createdAt)) ?? run.replySince;
  }
  // A run enters review by settling, and leaves it by losing `finishedAt` (`settledRun`).
  if (rung === 'needs-review') return run.finishedAt;
  const operator = cards.filter((card) => card.authority === 'operator');
  return earliestIso((operator.length > 0 ? operator : cards).map((card) => card.createdAt));
}

/** The `ProjectSignal` time of each category that has one. */
const SINCE_KEY: Partial<Record<SignalCategory, 'needsYouSince' | 'failedUnreadSince'>> = {
  needsYou: 'needsYouSince',
  failedUnread: 'failedUnreadSince',
};

interface SignalEntry {
  category: SignalCategory;
  since?: string | undefined;
}

/** What one run adds to its project's signal: a count, and the time behind that count. */
function signalEntry(run: ProjectSignalRunInput | undefined): SignalEntry | null {
  const category = run ? runSignalCategory(run) : null;
  if (!run || !category) return null;
  if (category === 'needsYou') return { category, since: needsYouSince(run) };
  return { category, since: category === 'failedUnread' ? run.finishedAt : undefined };
}

function addEntry(signal: ProjectSignal, { category, since }: SignalEntry): void {
  signal[category] += 1;
  const key = SINCE_KEY[category];
  const oldest = key && earliestIso([signal[key], since]);
  if (key && oldest !== undefined) signal[key] = oldest;
}

/** Aggregate one project's runs into its signal. */
export function projectSignal(runs: Iterable<ProjectSignalRunInput>): ProjectSignal {
  const signal = emptyProjectSignal();
  for (const run of runs) {
    const entry = signalEntry(run);
    if (entry) addEntry(signal, entry);
  }
  return signal;
}

/**
 * The project's signal after one of its runs changed from `previous` to `next`; an absent side is
 * an added or a removed run. Answers a new object, the same object when the run adds the same as
 * before, or `undefined` when no run counts any more. A run that leaves can take the oldest time
 * with it: only then does it read `projectRuns`, the project's runs AFTER the change.
 */
export function changeProjectSignal(
  signal: ProjectSignal | undefined,
  previous: ProjectSignalRunInput | undefined,
  next: ProjectSignalRunInput | undefined,
  projectRuns: () => Iterable<ProjectSignalRunInput>,
): ProjectSignal | undefined {
  const before = signalEntry(previous);
  const after = signalEntry(next);
  if (before?.category === after?.category && before?.since === after?.since) return signal;
  const updated = signal ? { ...signal } : emptyProjectSignal();
  if (before) {
    const key = SINCE_KEY[before.category];
    if (key && before.since !== undefined && updated[key] === before.since) {
      const recounted = projectSignal(projectRuns());
      return isZeroProjectSignal(recounted) ? undefined : recounted;
    }
    updated[before.category] = Math.max(0, updated[before.category] - 1);
  }
  if (after) addEntry(updated, after);
  return isZeroProjectSignal(updated) ? undefined : updated;
}

/**
 * Which root tasks are Working: the one rule behind the Working pages and the Working counts in
 * the navigation. A root is Working when it needs no person, and is live or still owns an open
 * worker. A finished parent with an open worker is on Finished too.
 */

type PersonGate = Pick<RunSummary, 'status' | 'openCards'> & { rung: AttentionRung };

/** The task needs a person before it can go on, so it is not Working: needs you, needs permission,
 *  review, failed or an open blocking card. Optional cards alone do not count. */
export function needsPerson(task: PersonGate): boolean {
  return task.status === 'failed' || task.status === 'review' || task.rung === 'failed'
    || rungNeedsYou(task.rung) || hasBlockingOpenCard(task);
}

/** The rule for one run summary. `ownsOpenWorker` is a fact the caller supplies: a run list or an
 *  Activity snapshot shows an open worker of this run. */
export function isWorkingRoot(run: RunSummary, ownsOpenWorker = false): boolean {
  if (run.archived || run.delegation?.role === 'worker') return false;
  if (!isLiveStatus(run.status) && !ownsOpenWorker) return false;
  return !needsPerson({ ...run, rung: deriveAttention(run).rung });
}

/** The Working roots of a project's run list. The list holds the workers; `ownsOpenWorker` adds what
 *  an Activity snapshot knows about a run whose worker the list does not show. */
export function workingRoots(
  runs: readonly RunSummary[],
  ownsOpenWorker: (run: RunSummary) => boolean = () => false,
): RunSummary[] {
  const parents = new Set<string>();
  for (const run of runs) {
    if (run.delegation?.role === 'worker' && !run.archived && isOpenWorkerStatus(run.status)) parents.add(run.delegation.parentRunId);
  }
  return runs.filter((run) => isWorkingRoot(run, parents.has(run.id) || ownsOpenWorker(run)));
}

/** Host indexes contain only roots. Keep their overlapping In flight count apart from the four exclusive signals. */
export function inFlightDelta(previous: RunSummary | undefined, next: RunSummary | undefined): number {
  return Number(next !== undefined && isWorkingRoot(next)) - Number(previous !== undefined && isWorkingRoot(previous));
}

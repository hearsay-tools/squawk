import type { ActivityCheckBucket, ActivityPrProgress, PrWatchChecksSummary, PrWatchSummary } from '@open-mercato/cezar-contract';
import { ACTIVITY_CHECK_NAME_MAX, ACTIVITY_CHECKS_MAX } from '@open-mercato/cezar-contract/activity';
import { clampText } from '../core/clamp-text.ts';
import type { ForgeCheck } from '../core/forge-pr-wait.ts';
import { stripTerminal } from './text.ts';

type CheckRead = { at: number; headSha: string };
type ReadListener = (read: CheckRead & { checks: 'passing' | 'pending' | 'failing' | null }) => void;

const BUCKETS: readonly ActivityCheckBucket[] = ['pass', 'fail', 'pending', 'skipping', 'cancel'];
const EMPTY_COUNTS: ActivityPrProgress['counts'] = { pass: 0, fail: 0, pending: 0, skipping: 0, cancel: 0 };
const byName = (a: ForgeCheck, b: ForgeCheck) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Map a persisted `PrWatchChecksSummary` into `ActivityPrProgress` bucket counts. */
export function watchCountsFromSummary(summary: PrWatchChecksSummary): ActivityPrProgress['counts'] {
  return {
    pass: summary.passed,
    fail: summary.failed,
    pending: summary.pending,
    skipping: summary.skipped,
    cancel: summary.cancelled,
  };
}

/** Extract bounded Standing PR Watch snapshot fields from a `PrWatchSummary`. */
export function watchSnapshotFields(summary: PrWatchSummary): Pick<
  ActivityPrProgress,
  'reviewDecision' | 'unresolvedThreads' | 'outdatedThreads' | 'answeredThreads' | 'isInMergeQueue' | 'autoMergeEnabled' | 'mergeStateStatus'
> {
  return {
    reviewDecision: summary.reviewDecision,
    unresolvedThreads: summary.unresolvedThreads,
    outdatedThreads: summary.outdatedThreads,
    answeredThreads: summary.answeredThreads,
    isInMergeQueue: summary.isInMergeQueue,
    autoMergeEnabled: summary.autoMergeEnabled,
    ...(summary.mergeStateStatus !== undefined ? { mergeStateStatus: summary.mergeStateStatus } : {}),
  };
}

function preservedWatchFields(progress: ActivityPrProgress | undefined): Partial<ActivityPrProgress> {
  if (!progress) return {};
  return {
    ...(progress.reviewDecision !== undefined ? { reviewDecision: progress.reviewDecision } : {}),
    ...(progress.unresolvedThreads !== undefined ? { unresolvedThreads: progress.unresolvedThreads } : {}),
    ...(progress.outdatedThreads !== undefined ? { outdatedThreads: progress.outdatedThreads } : {}),
    ...(progress.answeredThreads !== undefined ? { answeredThreads: progress.answeredThreads } : {}),
    ...(progress.isInMergeQueue !== undefined ? { isInMergeQueue: progress.isInMergeQueue } : {}),
    ...(progress.autoMergeEnabled !== undefined ? { autoMergeEnabled: progress.autoMergeEnabled } : {}),
    ...(progress.mergeStateStatus !== undefined ? { mergeStateStatus: progress.mergeStateStatus } : {}),
    ...(progress.pendingFinish !== undefined ? { pendingFinish: progress.pendingFinish } : {}),
  };
}

/**
 * The bucket count of one checks read (spec 2026-11-05-live-activity-view, Data): `counts` covers
 * every row; `checks` lists the first `ACTIVITY_CHECKS_MAX` in name order, each name cleaned and
 * clamped, and `truncated` says the list was cut.
 */
export function checkProgress(rows: readonly ForgeCheck[]): ActivityPrProgress {
  const counts = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0])) as ActivityPrProgress['counts'];
  for (const row of rows) counts[row.bucket]++;
  const checks = [...rows].sort(byName).slice(0, ACTIVITY_CHECKS_MAX)
    .map((row) => ({ name: clampText(stripTerminal(row.name), ACTIVITY_CHECK_NAME_MAX), bucket: row.bucket }));
  return { checks, counts, ...(rows.length > checks.length ? { truncated: true as const } : {}) };
}

/**
 * The live progress of open PR waits a workspace watches, in memory: keyed by `wait.id` for
 * one-shot PR waits and by stable `watchId` for Standing PR Watch chains so live progress persists
 * across chain links without resetting on every wake (spec 2026-12-09-standing-pr-watch §8).
 * Never written to a run; after a restart, Activity falls back to `lastObservationSummary`.
 */
export class CiProgressRegistry {
  private readonly entries = new Map<string, { progress: ActivityPrProgress }>();
  private readonly reads = new Map<string, ReadListener>();
  private readonly listeners = new Set<() => void>();

  /** Call `listener` after a wait's progress changes or its entry is removed. The activity topics
   *  listen while they have subscribers. Returns the release. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private setProgress(key: string, progress: ActivityPrProgress): void {
    const entry = this.entries.get(key);
    if (entry && JSON.stringify(entry.progress) === JSON.stringify(progress)) return;
    if (entry) entry.progress = progress;
    else this.entries.set(key, { progress });
    this.changed();
  }

  /** One active owner per wait. A standing watch can hand the same key to its successor. */
  onRead(key: string, listener: ReadListener): () => void {
    this.reads.set(key, listener);
    return () => { if (this.reads.get(key) === listener) this.reads.delete(key); };
  }

  /** A checks read of an open wait (keyed by `wait.id` for one-shot waits, `watchId` for standing watches). */
  publish(key: string, rows: readonly ForgeCheck[], read?: CheckRead & { allRows?: readonly ForgeCheck[] }): void {
    if (read) {
      // A watch can wait on a subset. Its label stays scoped; the task stage never is.
      const { at, headSha, allRows = rows } = read;
      const failed = allRows.some(row => row.bucket === 'fail' || row.bucket === 'cancel');
      const checks = !allRows.length ? null : failed ? 'failing' : allRows.some(row => row.bucket === 'pending') ? 'pending' : 'passing';
      try { this.reads.get(key)?.({ at, headSha, checks }); } catch { /* Stage is best effort, never part of wait settlement. */ }
    }
    const existing = this.entries.get(key)?.progress;
    this.setProgress(key, { ...preservedWatchFields(existing), ...checkProgress(rows) });
  }

  /** A standing-watch observation summary keyed by stable `watchId` (zero extra GitHub API calls). */
  publishSummary(watchId: string, summary: PrWatchSummary, opts: { clearChecks?: boolean; pendingFinish?: boolean } = {}): void {
    const existing = opts.clearChecks ? undefined : this.entries.get(watchId)?.progress;
    const checks = existing?.checks ?? [];
    const counts = existing && existing.checks.length > 0
      ? existing.counts
      : (summary.checks ? watchCountsFromSummary(summary.checks) : existing?.counts ?? { ...EMPTY_COUNTS });
    const progress: ActivityPrProgress = {
      checks,
      counts,
      ...(existing?.truncated ? { truncated: true as const } : {}),
      ...watchSnapshotFields(summary),
      ...(opts.pendingFinish ? { pendingFinish: true as const } : existing?.pendingFinish ? { pendingFinish: true as const } : {}),
    };
    this.setProgress(watchId, progress);
  }

  /** The wait resolved, ended, or was cancelled. */
  remove(key: string): void {
    if (this.entries.delete(key)) this.changed();
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** The progress of a wait or standing watch chain this process watches. */
  read(key: string): ActivityPrProgress | undefined {
    return this.entries.get(key)?.progress;
  }
}

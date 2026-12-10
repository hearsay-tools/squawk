import type {
  ActivityPrProgress,
  ApiRun,
  PrWaitEntry,
  PrWatchReviewDecision,
  PrWatchSummary,
  RunSummary,
} from '@open-mercato/cezar-api-client'
import { resolveWaitingOn } from '@open-mercato/cezar-api-client/contract/waits'

/** Canonical copy for Pending Finish and active-turn standing PR watch indicators (spec §8). */
export const PENDING_FINISH_LABEL = 'Will finish on merge'

export function watchingPrLabel(prNumber: number): string {
  return `Watching PR #${prNumber}`
}

const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'waiting'])

/** Active Standing PR Watch entry on a live run record, or undefined. */
export function activeStandingPrWatch(
  run: Pick<ApiRun, 'status' | 'waits'>,
): (PrWaitEntry & { watchId: string }) | undefined {
  if (!LIVE_RUN_STATUSES.has(run.status) || !Array.isArray(run.waits)) return undefined
  return run.waits.find(
    (wait): wait is PrWaitEntry & { watchId: string } =>
      wait?.kind === 'pr' && wait.phase === 'open' && typeof wait.watchId === 'string' && wait.watchId.length > 0,
  )
}

/** PR number of an active Standing PR Watch while a task is `running`, for quiet `Watching PR #N` pills. */
export function runningWatchingPrNumber(
  run: Pick<RunSummary, 'status' | 'waitingOn' | 'watchingPrNumber'> & Partial<Pick<ApiRun, 'waits'>>,
): number | undefined {
  if (run.status !== 'running') return undefined
  const active = activeStandingPrWatch({ status: run.status, waits: run.waits })
  if (active) return active.prNumber
  if (run.watchingPrNumber !== undefined) return run.watchingPrNumber
  const waitingOn = resolveWaitingOn(run)
  if (waitingOn?.kind === 'pr' && waitingOn.wakeOn && waitingOn.wakeOn.length > 0) {
    return waitingOn.prNumber
  }
  return undefined
}

const REVIEW_DECISION_LABEL: Record<PrWatchReviewDecision, string | undefined> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Review required',
  NONE: undefined,
}

export interface PrWatchSnapshotFactsInput {
  counts?: ActivityPrProgress['counts'] | undefined
  reviewDecision?: PrWatchReviewDecision | undefined
  unresolvedThreads?: number | undefined
  outdatedThreads?: number | undefined
  answeredThreads?: number | undefined
  isInMergeQueue?: boolean | undefined
  autoMergeEnabled?: boolean | undefined
  mergeStateStatus?: string | undefined
}

function formatChecksFact(counts: ActivityPrProgress['counts'] | undefined): string | undefined {
  if (!counts) return undefined
  const active = counts.pass + counts.fail + counts.pending + counts.cancel
  if (active === 0) return undefined
  const issues: string[] = []
  if (counts.fail > 0) issues.push(`${counts.fail} failing`)
  if (counts.cancel > 0) issues.push(`${counts.cancel} cancelled`)
  if (issues.length > 0) return `${counts.pass}/${active} checks (${issues.join(', ')})`
  if (counts.pending > 0) return `${counts.pass}/${active} checks`
  return `${counts.pass}/${active} checks passed`
}

/** Concise plain-English facts for a Standing PR Watch snapshot (zero extra API calls). */
export function formatPrWatchSnapshotFacts(
  snapshot: PrWatchSnapshotFactsInput,
  opts: { includeChecks?: boolean } = {},
): string[] {
  const facts: string[] = []
  if (snapshot.isInMergeQueue) facts.push('In merge queue')
  else if (snapshot.autoMergeEnabled) facts.push('Auto-merge armed')
  if (opts.includeChecks !== false) {
    const checks = formatChecksFact(snapshot.counts)
    if (checks) facts.push(checks)
  }
  const decision = snapshot.reviewDecision ? REVIEW_DECISION_LABEL[snapshot.reviewDecision] : undefined
  if (decision) facts.push(decision)
  if ((snapshot.unresolvedThreads ?? 0) > 0) facts.push(`${snapshot.unresolvedThreads} unresolved`)
  if ((snapshot.answeredThreads ?? 0) > 0) facts.push(`${snapshot.answeredThreads} answered`)
  return facts
}

/** Format persisted `PrWatchSummary` on a `PrWaitEntry` into the same plain-English fact list. */
export function formatPrWatchSummaryFacts(
  summary: PrWatchSummary | undefined,
  opts: { includeChecks?: boolean } = {},
): string[] {
  if (!summary) return []
  return formatPrWatchSnapshotFacts(
    {
      reviewDecision: summary.reviewDecision,
      unresolvedThreads: summary.unresolvedThreads,
      outdatedThreads: summary.outdatedThreads,
      answeredThreads: summary.answeredThreads,
      isInMergeQueue: summary.isInMergeQueue,
      autoMergeEnabled: summary.autoMergeEnabled,
      mergeStateStatus: summary.mergeStateStatus,
      ...(summary.checks
        ? {
            counts: {
              pass: summary.checks.passed,
              fail: summary.checks.failed,
              pending: summary.checks.pending,
              skipping: summary.checks.skipped,
              cancel: summary.checks.cancelled,
            },
          }
        : {}),
    },
    opts,
  )
}

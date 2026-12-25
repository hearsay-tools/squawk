import type { RunSummary } from '@open-mercato/cezar-api-client'
import type { ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { hasBlockingOpenCard } from '@open-mercato/cezar-api-client/contract/cards'
import { isLiveStatus, isOpenWorkerStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { deriveAttention, rungNeedsYou, type AttentionRung } from './attention'
import { isOwnedWorker } from './task-groups'

/**
 * Which root tasks are Working: the one rule behind the Working pages and the Working counts in
 * the navigation. A root is Working when it needs no person, and is live or still owns an open
 * worker. A finished parent with an open worker is on Finished too.
 */

type PersonGate = Pick<RunSummary, 'status' | 'openCards'> & { rung: AttentionRung }

/** The task needs a person before it can go on, so it is not Working: needs you, needs permission,
 *  review, failed or an open blocking card. Optional cards alone do not count. */
export function needsPerson(task: PersonGate): boolean {
  return task.status === 'failed' || task.status === 'review' || task.rung === 'failed'
    || rungNeedsYou(task.rung) || hasBlockingOpenCard(task)
}

/** The rule for one run summary. `ownsOpenWorker` is a fact the caller supplies: a run list or an
 *  Activity snapshot shows an open worker of this run. */
export function isWorkingRoot(run: RunSummary, ownsOpenWorker = false): boolean {
  if (run.archived || isOwnedWorker(run)) return false
  if (!isLiveStatus(run.status) && !ownsOpenWorker) return false
  return !needsPerson({ ...run, rung: deriveAttention(run).rung })
}

/** The same rule for a root in the Activity snapshot, which carries its workers. */
export function isActivityWorkingRoot(task: ActivityRun): boolean {
  return (isLiveStatus(task.status) || task.workers.some((worker) => isOpenWorkerStatus(worker.status))) && !needsPerson(task)
}

/** The Working roots of a project's run list. The list holds the workers; `ownsOpenWorker` adds what
 *  an Activity snapshot knows about a run whose worker the list does not show. */
export function workingRoots(
  runs: readonly RunSummary[],
  ownsOpenWorker: (run: RunSummary) => boolean = () => false,
): RunSummary[] {
  const parents = new Set<string>()
  for (const run of runs) {
    if (run.delegation?.role === 'worker' && !run.archived && isOpenWorkerStatus(run.status)) parents.add(run.delegation.parentRunId)
  }
  return runs.filter((run) => isWorkingRoot(run, parents.has(run.id) || ownsOpenWorker(run)))
}

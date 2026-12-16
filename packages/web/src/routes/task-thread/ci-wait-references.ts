import type { ApiRun, PrWaitEntry } from '@open-mercato/cezar-api-client'

import type { TaskReference } from '@/lib/tasks-table'

/** Only these statuses can have a wait in flight; a finished run's leftovers are history. */
const IN_FLIGHT_STATUSES: readonly ApiRun['status'][] = ['running', 'queued', 'waiting']

/**
 * The pull requests of the run's current CI waits, for the chips beside its live status. An open
 * wait counts while the run is in flight; a resolved wait whose result is still owed also counts
 * on a failed run. A settled observation stays in the wait list and has no chip.
 */
export function ciWaitReferences(run: ApiRun): TaskReference[] {
  const inFlight = IN_FLIGHT_STATUSES.includes(run.status)
  const current = (wait: PrWaitEntry) => wait.phase === 'open' ? inFlight : wait.phase === 'resolved' && (inFlight || run.status === 'failed')
  return (Array.isArray(run.waits) ? run.waits : [])
    .filter((wait): wait is PrWaitEntry => wait?.kind === 'pr' && current(wait))
    .map(wait => ({ kind: 'PR', number: wait.prNumber, url: wait.prUrl }))
}

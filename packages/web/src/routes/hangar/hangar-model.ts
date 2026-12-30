import type { ApiRun, RunSummary } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { projectAddress, type ProjectAddress } from '@/api/run-address'
import { runSignalCategory } from '@/lib/project-signal'
import { isDoneItem } from '@/lib/read-state'
import type { TaskRowModel } from '@/lib/task-model'

type ResultPlace = 'tower' | 'unread' | 'read' | 'archive' | 'other'

/**
 * The one place of a task in the case table "A result" of the Hangar spec. The unread rule is the
 * rule of the count in the bar, so the page and the bar cannot disagree. The unread and read
 * columns both ask here: a task cannot be on the page twice, also while a write is on its way.
 */
export function resultPlace(run: RunSummary): ResultPlace {
  if (run.archived) return 'archive'
  const category = runSignalCategory(run)
  if (category === 'needsYou') return 'tower'
  if (category === 'failedUnread' || category === 'finishedUnread') return 'unread'
  return isDoneItem(run.status) ? 'read' : 'other'
}

/** One finish of one task: a second finish is another result. */
export interface Result extends TaskRowModel {
  address: ProjectAddress
  /** The finish that the user saw (`observedResult`). Every action names it. */
  version: string
  identity: string[]
}

function toResult(row: TaskRowModel): Result {
  const version = observedResult(row.run)
  const address = projectAddress(row)
  const identity = [address.hostId ?? '', address.projectId, row.runId, version]
  return { ...row, address, version, identity, key: JSON.stringify(identity) }
}

/** The unread results in the order of the page: this host first, in each part failed results
 *  first, then the newest finish. A pin does not lift one. */
export function unreadResults(rows: readonly TaskRowModel[]): Result[] {
  return rows
    .flatMap((row) => resultPlace(row.run) === 'unread' && row.run.finishedAt ? [toResult(row)] : [])
    .sort((a, b) => Number(a.hostId !== undefined) - Number(b.hostId !== undefined)
      || Number(b.run.status === 'failed') - Number(a.run.status === 'failed')
      || Date.parse(b.run.finishedAt ?? '') - Date.parse(a.run.finishedAt ?? ''))
}

/** The read list, already filtered by the page. A saved task without a finish stays last. */
export function readResults(rows: readonly TaskRowModel[]): TaskRowModel[] {
  return [...rows]
    .sort((a, b) => Number(a.hostId !== undefined) - Number(b.hostId !== undefined)
      || Number(b.pinned) - Number(a.pinned)
      || (Date.parse(b.run.finishedAt ?? '') || 0) - (Date.parse(a.run.finishedAt ?? '') || 0))
}

/** The owning host cannot take an action now. */
export function hostIsOffline({ hostId, hostState, hostStale }: Pick<TaskRowModel, 'hostId' | 'hostState' | 'hostStale'>): boolean {
  return hostId !== undefined && (hostStale === true || hostState !== 'connected')
}

/** The name of the workflow step that failed last. A task of one step does not name it. */
export function failedStepName({ status, steps }: Pick<ApiRun, 'status' | 'steps'>): string | undefined {
  const workflow = steps.filter((step) => step.synthetic === undefined)
  if (status !== 'failed' || workflow.length < 2) return undefined
  const failed = steps
    .filter((step) => step.status === 'failed')
    .reduce<(typeof steps)[number] | undefined>((latest, step) => (step.startedAt ?? '') >= (latest?.startedAt ?? '') ? step : latest, undefined)
  if (failed?.synthetic === undefined) return failed?.name
  return workflow.find((step) => step.id === failed.continuesStepId)?.name
}

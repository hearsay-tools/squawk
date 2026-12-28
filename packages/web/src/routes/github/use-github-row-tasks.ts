import { useMemo, useState } from 'react'
import type { GithubItem, RunSummary } from '@open-mercato/cezar-api-client'

import { useQueryScope } from '@/api/project-scope-context'
import { useProjectRuns } from '@/api/queries'
import { newTaskContentKey, useNewTaskContent, type StartedTask } from '@/lib/new-task-content'
import { newTaskDraftId } from '@/lib/new-task-item'
import { runStatusPresentation, type StatusPresentation } from '@/lib/status-semantics'
import { isFinishedOrArchived, isOwnedWorker } from '@/lib/task-groups'

import { newestItemTasks, preferredTask } from './github-sidebar-model'

/** The task of an item: the newest live one that names it, or the one that just started from it. */
export interface GithubRowTask {
  runId: string
  /** As the task lists present it. Null: the list of tasks does not have it yet. */
  status: StatusPresentation | null
  /** Done, failed or cancelled: the item can start the next one. */
  finished: boolean
  /** A later read failed. The link still works but we cannot rule out newer tasks. */
  readFailed?: boolean
}

/** Null: the item has no task. `unknown`: nobody read the list of tasks yet, or it did not load. */
export type ItemTaskState = GithubRowTask | null | 'unknown'

/** The item can start a task: it has none, or its task is over. */
export const canStartTask = (task: ItemTaskState): boolean => task === null || (task !== 'unknown' && task.finished && !task.readFailed)

export interface GithubTasks {
  runs: readonly RunSummary[] | undefined
  newest: ReturnType<typeof newestItemTasks>
  retry: (() => void) | null
  retrying: boolean
}

/**
 * The tasks of the items of a list or a page. It reads the project's runs, the cache the sidebar and
 * the detail page's linked tasks already fill, so the list makes no request of its own for it.
 * `except` is the task whose own page shows the item.
 */
export function useGithubTasks(repo: string | undefined, except?: string): GithubTasks {
  const scope = useQueryScope()
  const { data, isError, failureReason, fetchStatus, refetch } = useProjectRuns(scope, true, undefined, true)
  // A stream patch clears isError but keeps failureReason. Starting Retry clears that too,
  // so keep the failed project until its read finishes, not just until it starts.
  const [failedScope, setFailedScope] = useState<string>()
  const retrying = fetchStatus !== 'idle'
  const failed = isError || failureReason !== null || (retrying && failedScope === scope)
  const next = failed ? scope : undefined
  if (next !== failedScope) setFailedScope(next)
  const runs = useMemo(() => data?.filter(run => run.id !== except && !isOwnedWorker(run)), [data, except])
  const newest = useMemo(() => newestItemTasks(runs ?? [], repo, scope), [runs, repo, scope])
  return { runs, newest, retry: failed ? () => void refetch() : null, retrying }
}

/** What a row, a page or a tab shows for an item. One rule for every place that offers Start task. */
export function useItemTask(item: Pick<GithubItem, 'kind' | 'number' | 'title' | 'url'>, tasks: GithubTasks): ItemTaskState {
  const projectId = useQueryScope()
  const { started } = useNewTaskContent(newTaskContentKey(newTaskDraftId(projectId, item)))
  return itemTask(item, tasks, started)
}

function itemTask({ kind, number }: Pick<GithubItem, 'kind' | 'number'>, { runs, newest, retry }: GithubTasks, started: StartedTask | null): ItemTaskState {
  const mine = started ? runs?.find(({ id }) => id === started.runId) : undefined
  if (started && !mine && !started.listed) return { runId: started.runId, status: null, finished: false }
  if (!runs) return 'unknown'
  const linked = newest[kind].get(number)
  // The started task can reach the list before its reference. It competes on the same terms.
  const run = mine && !mine.archived ? preferredTask(linked, mine) : linked
  if (!run) return retry ? 'unknown' : null
  return { runId: run.id, status: runStatusPresentation(run), finished: isFinishedOrArchived(run), readFailed: !!retry }
}

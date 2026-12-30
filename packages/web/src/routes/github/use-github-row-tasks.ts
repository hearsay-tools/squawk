import { useMemo } from 'react'
import type { GithubItem, RunSummary } from '@open-mercato/cezar-api-client'

import { isProjectListUnavailable, useProjectRepoAddress } from '@/api/queries-workspace'
import { useQueryScope } from '@/api/project-scope-context'
import { useProjectRunsForStart } from '@/api/project-runs'
import { withCurrentRepoName } from '@/lib/github-repo-base'
import { newTaskContentKey, useNewTaskContent, type StartedTask } from '@/lib/new-task-content'
import { newTaskDraftId } from '@/lib/new-task-item'
import { runStatusPresentation, type StatusPresentation } from '@/lib/status-semantics'
import { isFinishedOrArchived, isOwnedWorker } from '@/lib/task-groups'

import { newestItemTasks, preferredTask, type GithubTaskRepo } from './github-sidebar-model'

/** The task of an item: the newest live one that names it, or the one that just started from it. */
export interface GithubRowTask {
  runId: string
  /** As the task lists present it. Null: the list of tasks does not have it yet. */
  status: StatusPresentation | null
  /** Done, failed or cancelled: the item can start the next one. */
  finished: boolean
  /** A read failed or the repository is unknown. The link still works but we cannot rule out newer tasks. */
  readFailed?: boolean
}

/** Null: the item has no task. `unknown`: the task list or project address is missing or could not be read. */
export type ItemTaskState = GithubRowTask | null | 'unknown'

/** The item can start a task: it has none, or its task is over. */
export const canStartTask = (task: ItemTaskState): boolean => task === null || (task !== 'unknown' && task.finished && !task.readFailed)

export interface GithubTasks {
  runs: readonly RunSummary[] | undefined
  newest: ReturnType<typeof newestItemTasks>
  retry: (() => void) | null
  retrying: boolean
  addressUnknown?: boolean
  /** `retry` reads the project address too. Absent while only the tasks are read again. */
  retriesAddress?: boolean
}

/** Intake observes the shell's reads. Never infer the project host from a row or a task URL. */
export function useGithubPageTasks(currentRepo: string | undefined): { repo: GithubTaskRepo; tasks: GithubTasks } {
  const { base, registered, healthQuery, registry } = useProjectRepoAddress(undefined, { enabled: false })
  // An empty registry can mean a failed workspace read. Only a complete entry can rule out an address.
  const absent = !base && !!registered && !registered.detailsPending && registry.isSuccess && healthQuery.isSuccess
  const repo = useMemo(() => {
    if (absent && currentRepo) return { nameOnly: currentRepo.toLowerCase() }
    return withCurrentRepoName(base, currentRepo)
  }, [absent, base, currentRepo])
  const tasks = useGithubTasks(repo)
  if (base || absent) return { repo, tasks }
  // The shell's banner has the Retry of an unavailable project list.
  const listUnavailable = isProjectListUnavailable(registry)
  const waitingForAddress = (healthQuery.isLoading || registry.isLoading) && !healthQuery.isError && !registry.isError
  const retry = () => {
    tasks.retry?.()
    void healthQuery.refetch()
    void registry.refetch()
  }
  if (waitingForAddress || listUnavailable) return { repo, tasks: { ...tasks, addressUnknown: true } }
  return { repo, tasks: {
    ...tasks,
    addressUnknown: true,
    retriesAddress: true,
    retry,
    retrying: tasks.retrying || healthQuery.fetchStatus !== 'idle' || registry.fetchStatus !== 'idle',
  } }
}

/**
 * The tasks of the items of a list or a page. It reads the project's runs, the cache the sidebar and
 * the detail page's linked tasks already fill, so the list makes no request of its own for it.
 * `except` is the task whose own page shows the item.
 */
export function useGithubTasks(repo: GithubTaskRepo, except?: string): GithubTasks {
  const scope = useQueryScope()
  const { data, retry, retrying } = useProjectRunsForStart(scope)
  const runs = useMemo(() => data?.filter(run => run.id !== except && !isOwnedWorker(run)), [data, except])
  const newest = useMemo(() => newestItemTasks(runs ?? [], repo, scope), [runs, repo, scope])
  return { runs, newest, retry, retrying }
}

/** What a row, a page or a tab shows for an item. One rule for every place that offers Start task. */
export function useItemTask(item: Pick<GithubItem, 'kind' | 'number' | 'title' | 'url'>, tasks: GithubTasks): ItemTaskState {
  const projectId = useQueryScope()
  const { started } = useNewTaskContent(newTaskContentKey(newTaskDraftId(projectId, item)))
  return itemTask(item, tasks, started)
}

function itemTask({ kind, number }: Pick<GithubItem, 'kind' | 'number'>, { runs, newest, retry, addressUnknown }: GithubTasks, started: StartedTask | null): ItemTaskState {
  const mine = started ? runs?.find(({ id }) => id === started.runId) : undefined
  if (started && !mine && !started.listed) return { runId: started.runId, status: null, finished: false }
  if (!runs) return 'unknown'
  const linked = newest[kind].get(number)
  // The started task can reach the list before its reference. It competes on the same terms.
  const run = mine && !mine.archived ? preferredTask(linked, mine) : linked
  const incomplete = !!retry || !!addressUnknown
  if (!run) return incomplete ? 'unknown' : null
  return { runId: run.id, status: runStatusPresentation(run), finished: isFinishedOrArchived(run), readFailed: incomplete }
}

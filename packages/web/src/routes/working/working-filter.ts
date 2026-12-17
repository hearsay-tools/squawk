import type { ProjectListEntry, RunSummary } from '@open-mercato/cezar-api-client'
import type { ActivityProject, ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { hasBlockingOpenCard } from '@open-mercato/cezar-api-client/contract/cards'
import { isLiveStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'

import { deriveAttention, rungNeedsYou } from '@/lib/attention'
import {
  LOCAL_HOST_FILTER,
  UNTAGGED,
  hasActiveFilters,
  projectFilterValue,
  type GlobalTask,
  type GlobalTaskFilters,
} from '@/lib/global-tasks'
import { isOwnedWorker } from '@/lib/task-groups'
import { matchesOrigin, type TaskOrigin } from '@/lib/task-origin'
import { filterRuns } from '@/lib/tasks-table'
import { projectNotice } from '@/routes/activity/activity-model'

/**
 * Pure filtering and run-joining rules for the Working pages (`/p/:projectId/working` and
 * `/working`).
 *
 * A run belongs on Working when it is an unarchived root task in a live status (`running`,
 * `queued`, `waiting`) and does not require a blocking human decision (`needs-you`,
 * `needs-permission`, `review`, `failed`, or an open blocking card). A live task with only
 * non-blocking cards stays on Working (with its actions badge), matching `hiddenFromActivity`.
 */
export function isWorkingRun(run: RunSummary): boolean {
  if (run.archived || isOwnedWorker(run)) return false
  if (!isLiveStatus(run.status)) return false
  if (hasBlockingOpenCard(run)) return false
  const { rung } = deriveAttention(run)
  return !rungNeedsYou(rung) && rung !== 'needs-review' && rung !== 'failed'
}

/** Fallback text match against an `ActivityRun` when its run summary has not arrived yet. */
function matchesActivityRunQuery(task: ActivityRun, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = [
    task.title,
    task.squawkCode ? `@${task.squawkCode}` : '',
    task.runId,
    task.tool?.title ?? '',
    task.tool?.toolKind ?? '',
  ]
    .join(' ')
    .toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

function filterRequestsForTasks(
  project: ActivityProject,
  keptIds: ReadonlySet<string>,
): ActivityProject['requests'] {
  return project.requests.filter(
    (request) => keptIds.has(request.senderRunId) || keptIds.has(request.recipientRunId),
  )
}

/**
 * Narrow one project's `ActivityProject` snapshot by search text and origin filter using the
 * project's run summaries. Unfiltered calls return the project unchanged.
 */
export function filterProjectActivity(
  project: ActivityProject,
  runs: readonly RunSummary[] | undefined,
  query: string,
  origin: TaskOrigin,
): { project: ActivityProject; hasFilter: boolean } {
  const needle = query.trim()
  const hasFilter = needle !== '' || origin !== 'all'
  if (!hasFilter) return { project, hasFilter: false }

  const knownIds = runs ? new Set(runs.map((run) => run.id)) : null
  const matchedIds = runs
    ? new Set(
        filterRuns(runs, needle)
          .filter((run) => matchesOrigin(run, origin))
          .map((run) => run.id),
      )
    : null

  const tasks = project.tasks.filter((task) => {
    if (knownIds && matchedIds && knownIds.has(task.runId)) {
      return matchedIds.has(task.runId)
    }
    if (origin !== 'all') return false
    return matchesActivityRunQuery(task, needle)
  })
  const keptIds = new Set(tasks.map((task) => task.runId))
  return {
    hasFilter: true,
    project: {
      ...project,
      tasks,
      requests: filterRequestsForTasks(project, keptIds),
    },
  }
}

/** Local project IDs permitted by the active workspace project/tag filters, or `null` when unrestricted. */
export function allowedLocalProjectIds(
  registry: readonly ProjectListEntry[],
  filters: GlobalTaskFilters,
): ReadonlySet<string> | null {
  const selectedProjects = filters.projects ?? []
  const selectedTags = filters.tags
  if (selectedProjects.length === 0 && selectedTags.length === 0) return null

  const allowed = new Set<string>()
  for (const project of registry) {
    if (
      selectedProjects.length > 0 &&
      !selectedProjects.includes(projectFilterValue(project.id))
    ) {
      continue
    }
    if (selectedTags.length > 0) {
      const tags = project.tags ?? []
      const values = tags.length === 0 ? [UNTAGGED] : tags
      const lowered = values.map((tag) => tag.toLowerCase())
      if (!selectedTags.some((tag) => lowered.includes(tag.toLowerCase()))) continue
    }
    allowed.add(project.id)
  }
  return allowed
}

const localTaskKey = (projectId: string, runId: string) => `${projectId}\u0000${runId}`

function isQueryOnlyFilter(filters: GlobalTaskFilters, selectedHosts: readonly string[]): boolean {
  return (
    filters.query.trim() !== '' &&
    (filters.origin === undefined || filters.origin === 'all') &&
    filters.statuses.length === 0 &&
    filters.workflows.length === 0 &&
    filters.tags.length === 0 &&
    (filters.projects?.length ?? 0) === 0 &&
    selectedHosts.length === 0
  )
}

/**
 * Narrow workspace `ActivityProject[]` by the workspace filter bar (`GlobalTaskFilters`), joining
 * against the local working `GlobalTask` list. Notice projects (unloaded / unavailable) stay visible
 * unless excluded by an explicit host, project, or tag filter.
 */
export function filterWorkspaceActivity({
  projects,
  registry,
  allLocalWorking,
  visibleLocalWorking,
  filters,
}: {
  projects: readonly ActivityProject[]
  registry: readonly ProjectListEntry[]
  allLocalWorking: readonly GlobalTask[]
  visibleLocalWorking: readonly GlobalTask[]
  filters: GlobalTaskFilters
}): {
  projects: ActivityProject[]
  includeLocal: boolean
  hasFilter: boolean
} {
  const hasFilter = hasActiveFilters(filters)
  const selectedHosts = filters.hosts ?? []
  const includeLocal = selectedHosts.length === 0 || selectedHosts.includes(LOCAL_HOST_FILTER)

  if (!hasFilter) return { projects: [...projects], includeLocal: true, hasFilter: false }
  if (!includeLocal) return { projects: [], includeLocal: false, hasFilter: true }

  const allowedProjects = allowedLocalProjectIds(registry, filters)
  const knownKeys = new Set(allLocalWorking.map((task) => localTaskKey(task.run.projectId, task.run.id)))
  const matchedKeys = new Set(visibleLocalWorking.map((task) => localTaskKey(task.run.projectId, task.run.id)))
  const onlyQuery = isQueryOnlyFilter(filters, selectedHosts)

  const narrowed: ActivityProject[] = []
  for (const project of projects) {
    if (allowedProjects !== null && !allowedProjects.has(project.projectId)) continue
    if (projectNotice(project) !== undefined) {
      narrowed.push(project)
      continue
    }
    const tasks = project.tasks.filter((task) => {
      const key = localTaskKey(project.projectId, task.runId)
      if (knownKeys.has(key)) return matchedKeys.has(key)
      return onlyQuery && matchesActivityRunQuery(task, filters.query)
    })
    const keptIds = new Set(tasks.map((task) => task.runId))
    narrowed.push({
      ...project,
      tasks,
      requests: filterRequestsForTasks(project, keptIds),
    })
  }
  return { projects: narrowed, includeLocal: true, hasFilter: true }
}

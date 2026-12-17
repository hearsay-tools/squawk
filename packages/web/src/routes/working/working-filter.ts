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
import { awaitedRoots, hiddenFromActivity, workerRows } from '@/routes/activity/activity-flow-model'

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

/**
 * True when an `ActivityRun` in the live Activity snapshot is a visible Working root:
 * never hidden by Needs-you / review / failed / blocking cards, and either in a live status
 * or still owning active (`running`/`queued`/`waiting`/`review`) workers.
 */
export function isActivityWorkingRoot(task: ActivityRun): boolean {
  if (hiddenFromActivity(task)) return false
  return isLiveStatus(task.status) || workerRows(task).length > 0
}

/**
 * Canonical Working root membership for a `RunSummary`, optionally widened with the set of
 * run IDs/keys currently confirmed by `isActivityWorkingRoot` (e.g. a completed parent that
 * still owns live workers). Never admits archived, owned-worker, review, failed, Needs-you,
 * or blocking-card runs even when the raw Activity snapshot carries them for pulse/graph context.
 */
export function isWorkingMember(
  run: RunSummary,
  activeActivityRootKeys?: ReadonlySet<string>,
  key: string = run.id,
): boolean {
  if (isWorkingRun(run)) return true
  if (!activeActivityRootKeys || !activeActivityRootKeys.has(key)) return false
  if (run.archived || isOwnedWorker(run) || hasBlockingOpenCard(run)) return false
  if (run.status === 'failed' || run.status === 'review') return false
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
    ...task.workers.flatMap((worker) => [worker.title, worker.squawkCode ? `@${worker.squawkCode}` : '']),
  ]
    .join(' ')
    .toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

function collectMatchedIdsAndWorkers(
  project: ActivityProject,
  directMatchedIds: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>(directMatchedIds)
  for (const task of project.tasks) {
    if (!directMatchedIds.has(task.runId)) continue
    for (const worker of task.workers) ids.add(worker.runId)
  }
  return ids
}

function filterRequestsForTasks(
  project: ActivityProject,
  directMatchedIds: ReadonlySet<string>,
): ActivityProject['requests'] {
  if (directMatchedIds.size === 0) return []
  const scopeIds = collectMatchedIdsAndWorkers(project, directMatchedIds)
  return project.requests.filter(
    (request) => scopeIds.has(request.senderRunId) || scopeIds.has(request.recipientRunId),
  )
}

/**
 * Expand directly matched root IDs with every transitively awaited peer/recipient root and any
 * root named on a kept open request so `buildFlow` preserves wait chains under Agents at work and
 * `ActivitySupervisionView` resolves peer titles instead of falling back to "Unreadable task".
 */
function withDependencyContext(
  project: ActivityProject,
  directMatchedIds: ReadonlySet<string>,
  keptRequests: ActivityProject['requests'],
): Set<string> {
  const kept = new Set<string>(directMatchedIds)
  if (directMatchedIds.size === 0) return kept
  const roots = new Map(project.tasks.map((task) => [task.runId, task] as const))
  const queue = [...directMatchedIds]
  for (const request of keptRequests) {
    for (const participantId of [request.senderRunId, request.recipientRunId]) {
      if (roots.has(participantId) && !kept.has(participantId)) {
        kept.add(participantId)
        queue.push(participantId)
      }
    }
  }
  while (queue.length > 0) {
    const id = queue.shift()!
    const task = roots.get(id)
    if (!task) continue
    for (const awaited of awaitedRoots(task, roots)) {
      if (!kept.has(awaited.runId)) {
        kept.add(awaited.runId)
        queue.push(awaited.runId)
      }
    }
  }
  return kept
}

function narrowProjectByDirectMatches(
  project: ActivityProject,
  directMatchedIds: ReadonlySet<string>,
): ActivityProject {
  const requests = filterRequestsForTasks(project, directMatchedIds)
  const keptIds = withDependencyContext(project, directMatchedIds, requests)
  return {
    ...project,
    tasks: project.tasks.filter((task) => keptIds.has(task.runId)),
    requests,
  }
}

function filterWorkingProject(project: ActivityProject): ActivityProject {
  if (projectNotice(project) !== undefined) return project
  if (project.tasks.every(isActivityWorkingRoot)) return project
  const directMatchedIds = new Set(
    project.tasks.filter(isActivityWorkingRoot).map((task) => task.runId),
  )
  return narrowProjectByDirectMatches(project, directMatchedIds)
}

/**
 * Narrow one project's `ActivityProject` snapshot by search text and origin filter using all
 * unarchived root run summaries (including completed parents that still own live workers).
 * Enforces `isActivityWorkingRoot` both with and without filters so completed tasks with
 * non-blocking open cards never appear as Waiting outside while preserving transitive awaited-peer
 * context for every Working root.
 */
export function filterProjectActivity(
  project: ActivityProject,
  runs: readonly RunSummary[] | undefined,
  query: string,
  origin: TaskOrigin,
): { project: ActivityProject; hasFilter: boolean } {
  const needle = query.trim()
  const hasFilter = needle !== '' || origin !== 'all'
  if (!hasFilter) return { project: filterWorkingProject(project), hasFilter: false }

  const activeIds = new Set(project.tasks.filter(isActivityWorkingRoot).map((task) => task.runId))
  const rootRuns = runs?.filter((run) => !run.archived && !isOwnedWorker(run))
  const knownIds = rootRuns ? new Set(rootRuns.map((run) => run.id)) : null
  const workingRuns = rootRuns?.filter((run) => isWorkingMember(run, activeIds))
  const matchedIds = workingRuns
    ? new Set(
        filterRuns(workingRuns, needle)
          .filter((run) => matchesOrigin(run, origin))
          .map((run) => run.id),
      )
    : null

  const directMatchedIds = new Set<string>()
  for (const task of project.tasks) {
    if (!isActivityWorkingRoot(task)) continue
    const matched =
      knownIds && matchedIds && knownIds.has(task.runId)
        ? matchedIds.has(task.runId)
        : origin === 'all' && matchesActivityRunQuery(task, needle)
    if (matched) directMatchedIds.add(task.runId)
  }
  return {
    hasFilter: true,
    project: narrowProjectByDirectMatches(project, directMatchedIds),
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

export const localTaskKey = (projectId: string, runId: string) => `${projectId}\u0000${runId}`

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
 * against all unarchived local root `GlobalTask` summaries (including completed parents with live
 * workers) and preserving awaited-peer dependency context for every matched root. Notice projects
 * (unloaded / unavailable) stay visible unless excluded by an explicit host, project, or tag filter.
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

  if (!hasFilter) {
    return {
      projects: projects.map(filterWorkingProject),
      includeLocal: true,
      hasFilter: false,
    }
  }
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
    const directMatchedIds = new Set<string>()
    for (const task of project.tasks) {
      if (!isActivityWorkingRoot(task)) continue
      const key = localTaskKey(project.projectId, task.runId)
      const matched = knownKeys.has(key)
        ? matchedKeys.has(key)
        : onlyQuery && matchesActivityRunQuery(task, filters.query)
      if (matched) directMatchedIds.add(task.runId)
    }
    narrowed.push(narrowProjectByDirectMatches(project, directMatchedIds))
  }
  return { projects: narrowed, includeLocal: true, hasFilter: true }
}

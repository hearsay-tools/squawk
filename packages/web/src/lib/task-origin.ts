import { isAutomationTask } from '@open-mercato/cezar-api-client/contract/runs'
import type { RunIndexEntry, RunSummary } from '@open-mercato/cezar-api-client'

import { deriveAttention, type AttentionTone } from './attention'
import {
  ARCHIVED_WINDOW,
  BUCKET_ORDER,
  bucketOf,
  compareRuns,
  groupRuns,
  isOwnedWorker,
  listCounts,
  needsYouTier,
  queuePositions,
  statusWeight,
  type BucketLabel,
  type ListView,
} from './task-groups'

/**
 * The Tasks pages' origin filter and status groups (hearsay-tools/cezarion#1616): the pure half
 * shared by Project tasks and All tasks.
 *
 * Origin is the RECORDED provenance (`automationId`, from `automation` or `automationTrigger`), the
 * rule the sidebar's origin filter and zap mark use through `isAutomationTask`. An autonomous task a
 * person started is still a direct task: the flag says how it runs, not who started it.
 *
 * Grouping is the sidebar's own `groupRuns`, called directly so the two surfaces cannot disagree
 * about which task needs you. What this module adds is the part the sidebar never needed: the
 * cross-project index has run ids that are only unique per project, so its rows are namespaced
 * before grouping and mapped back after.
 */

export type TaskOrigin = 'all' | 'direct' | 'automations'

const TASK_ORIGINS: readonly { value: TaskOrigin; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'direct', label: 'Direct' },
  { value: 'automations', label: 'Automations' },
]

/** The origin chips a Tasks page offers: no Automations while automations are off
 *  (`automationsAvailable`, hearsay-tools/squawk#1401). */
export function taskOrigins(automations: boolean): readonly { value: TaskOrigin; label: string }[] {
  return automations ? TASK_ORIGINS : TASK_ORIGINS.filter((option) => option.value !== 'automations')
}

/** The origin a page lists: a picked or linked Automations origin reads as All while automations
 *  are off, so the list shows what the chips say. */
export function availableOrigin(origin: TaskOrigin, automations: boolean): TaskOrigin {
  return origin === 'automations' && !automations ? 'all' : origin
}

/** The URL spelling: `origin=direct|automations`, absent for All. Anything else reads as All. */
export function parseOrigin(value: string | null | undefined): TaskOrigin {
  return value === 'direct' || value === 'automations' ? value : 'all'
}

export function matchesOrigin(run: { automationId?: string | undefined }, origin: TaskOrigin): boolean {
  if (origin === 'all') return true
  return isAutomationTask(run) === (origin === 'automations')
}

/** The `automation` flag the bulk routes take (`archive-finished`, `read-all`): absent for All. */
export function originAutomationFlag(origin: TaskOrigin): boolean | undefined {
  return origin === 'all' ? undefined : origin === 'automations'
}

/** The origin chips' counts, for the archive view in front of the reader. Owned workers are not
 *  rows, so they are not counted. */
export function originCounts(
  runs: readonly (Pick<RunSummary, 'archived' | 'automationId'> & { delegation?: { role?: string } | null | undefined })[],
  view: ListView,
): Record<TaskOrigin, number> {
  const counts = { all: 0, direct: 0, automations: 0 }
  for (const run of runs) {
    if (isOwnedWorker(run) || run.archived !== (view === 'archived')) continue
    counts.all += 1
    if (isAutomationTask(run)) counts.automations += 1
    else counts.direct += 1
  }
  return counts
}

/**
 * The Archived tab's count. For All it is the server's total, or the window with a `+` while
 * none is known; for one origin it is what has loaded, with a `+` while the plain archive has
 * older pages (`plainHasMore`), or while that is unknown.
 */
export function archivedTabCount(
  all: readonly RunSummary[],
  withPages: readonly RunSummary[],
  origin: TaskOrigin,
  plainHasMore: boolean | undefined,
  archivedTotal: number | undefined,
): number | string {
  const archived = listCounts(all).archived
  const full = archived >= ARCHIVED_WINDOW
  if (origin === 'all') return archivedTotal ?? (full ? `${ARCHIVED_WINDOW}+` : archived)
  const loaded = originCounts(withPages, 'archived')[origin]
  // Whether the plain archive has older pages; a search's own paging says nothing about that.
  return full && plainHasMore !== false ? `${loaded}+` : loaded
}

/** One row of a status group, over any row type: a project's `RunSummary` or a global task. */
export type TaskGroupRow<R> = { kind: 'run'; run: R; queuePosition: number | null }

export interface TaskStatusGroup<R> {
  label: BucketLabel
  rows: TaskGroupRow<R>[]
}

/** Every task in a group: what its heading counts. */
export function groupMembers<R>(group: TaskStatusGroup<R>): R[] {
  return group.rows.map((row) => row.run)
}

/**
 * The heading dot. Needs you is yellow, Working violet, Archived neutral (history does not wait
 * for anyone). Finished is green, and red when any member failed, a variant member included: a
 * failure must not hide inside a green group.
 */
export function groupTone(label: BucketLabel, members: readonly RunSummary[]): AttentionTone {
  switch (label) {
    case 'Needs you':
      return 'pending'
    case 'Working':
      return 'running'
    case 'Archived':
      return 'neutral'
    case 'Finished':
      // oxlint-disable-next-line cez/attention-bucket-compare-outside-owner -- the Finished heading reports a failed member
      return members.some((run) => deriveAttention(run).bucket === 'error') ? 'danger' : 'success'
  }
}

/** The project tasks' groups: filter first, then group, with queue numbers from the full list. */
export function groupProjectRuns(
  visible: readonly RunSummary[],
  view: ListView,
  all: readonly RunSummary[],
): TaskStatusGroup<RunSummary>[] {
  return groupRuns(visible, view, queuePositions(all))
}

/** A host+project-qualified key. Local rows leave hostId empty; remote rows prefix it. */
const qualified = (projectId: string, id: string, hostId?: string | undefined) =>
  hostId === undefined ? `\u0000${projectId}\u0000${id}` : `${hostId}\u0000${projectId}\u0000${id}`

const scopeOf = (projectId: string, hostId?: string | undefined) =>
  hostId === undefined ? `\u0000${projectId}` : `${hostId}\u0000${projectId}`

function scopedQueuePositions(
  all: readonly (RunIndexEntry & { hostId?: string | undefined })[],
): Map<string, number> {
  const queuedByScope = new Map<string, { projectId: string; hostId: string | undefined; runs: RunIndexEntry[] }>()
  for (const run of all) {
    if (run.archived || run.status !== 'queued') continue
    const key = scopeOf(run.projectId, run.hostId)
    let bucket = queuedByScope.get(key)
    if (!bucket) {
      bucket = { projectId: run.projectId, hostId: run.hostId, runs: [] }
      queuedByScope.set(key, bucket)
    }
    bucket.runs.push(run)
  }
  const positions = new Map<string, number>()
  for (const { projectId, hostId, runs } of queuedByScope.values()) {
    for (const [id, position] of queuePositions(runs)) positions.set(qualified(projectId, id, hostId), position)
  }
  return positions
}

function orderPreSortedActive<T extends { run: RunIndexEntry }>(filtered: readonly T[]): T[] {
  // 5 needs-you tiers (0..4) + 10 non-needs-you status weights (5..14) = 15 ranks × 2 pin partitions.
  const RANKS = 15
  const buckets: T[][] = Array.from({ length: RANKS * 2 }, () => [])
  for (const task of filtered) {
    const tier = needsYouTier(task.run)
    const rank = tier !== null ? tier : 5 + statusWeight(task.run)
    buckets[(task.run.pinned ? 0 : RANKS) + rank]!.push(task)
  }
  const out: T[] = []
  for (let i = 0; i < buckets.length; i += 1) {
    const bucket = buckets[i]!
    if (bucket.length === 0) continue
    const rank = i % RANKS
    if ((rank === 8 || rank === 9) && bucket.length > 1) {
      // Scheduled holds (rank 8) sort by autoResumeAt and queued runs (rank 9) sort FIFO;
      // stable sort keeps equal-timestamp ties in the exact same order as `compareRuns`.
      bucket.sort((a, b) => compareRuns(a.run, b.run, 'active'))
    }
    for (const item of bucket) out.push(item)
  }
  return out
}

function orderIndexedTasks<T extends { run: RunIndexEntry }>(tasks: readonly T[], view: ListView): T[] {
  const wantArchived = view === 'archived'
  const filtered: T[] = []
  let prevCreatedAt: string | undefined
  let descSorted = true
  for (const task of tasks) {
    if (task.run.archived !== wantArchived || isOwnedWorker(task.run)) continue
    if (descSorted && prevCreatedAt !== undefined && task.run.createdAt > prevCreatedAt) descSorted = false
    prevCreatedAt = task.run.createdAt
    filtered.push(task)
  }
  if (wantArchived || !descSorted) return filtered.sort((a, b) => compareRuns(a.run, b.run, view))
  return orderPreSortedActive(filtered)
}

/**
 * The global tasks' groups. Shares `compareRuns`, `bucketOf` and `queuePositions` with the
 * sidebar's `groupRuns` without allocating namespaced clones per row. Queue numbers come from
 * each `(host, project)`'s FULL queue in `all`, computed only for scopes that hold at least one
 * queued run.
 */
export function groupIndexedTasks<T extends { run: RunIndexEntry; hostId?: string | undefined }>(
  tasks: readonly T[],
  view: ListView,
  all: readonly (RunIndexEntry & { hostId?: string | undefined })[],
): TaskStatusGroup<T>[] {
  const sorted = orderIndexedTasks(tasks, view)
  const positions = scopedQueuePositions(all)
  const byBucket = new Map<BucketLabel, TaskGroupRow<T>[]>()
  for (const task of sorted) {
    const label = bucketOf(task.run, view)
    const queuePosition =
      task.run.status === 'queued'
        ? positions.get(qualified(task.run.projectId, task.run.id, task.hostId)) ?? null
        : null
    const row: TaskGroupRow<T> = { kind: 'run', run: task, queuePosition }
    const rows = byBucket.get(label)
    if (rows) rows.push(row)
    else byBucket.set(label, [row])
  }
  return BUCKET_ORDER.filter((label) => byBucket.has(label)).map((label) => ({
    label,
    rows: byBucket.get(label) as TaskGroupRow<T>[],
  }))
}

/** A row's tasks in display order: its one run. */
export function rowTasks<R>(row: TaskGroupRow<R>): R[] {
  return [row.run]
}

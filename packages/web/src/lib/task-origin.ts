import { cockpitTaskFilterIdSchema } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import type { CockpitTaskFilterItem, RunIndexEntry, RunSummary } from '@open-mercato/cezar-api-client'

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
  statusWeight,
  type BucketLabel,
  type ListView,
} from './task-groups'

/**
 * The Tasks pages' origin filter and status groups (hearsay-tools/cezarion#1616,
 * hearsay-tools/squawk#5459): the pure half shared by both Finished pages, the
 * Working pages and the sidebar.
 *
 * Filtering operates purely on server-published `health.cockpitTaskFilters` and server-projected
 * `run.cockpitFilters` / `run.cockpitFilterUnknown`. Built-in origins are `'all'` and `'direct'`;
 * plugin-registered filter IDs extend the strip in `(order, id)` order.
 *
 * Grouping is the sidebar's own `groupRuns`, called directly so the two surfaces cannot disagree
 * about which task needs you. What this module adds is the part the sidebar never needed: the
 * cross-project index has run ids that are only unique per project, so its rows are namespaced
 * before grouping and mapped back after.
 */

export type TaskOrigin = 'all' | 'direct' | (string & {})

export interface TaskOriginOption {
  value: TaskOrigin
  label: string
}

const BUILTIN_TASK_ORIGINS: readonly TaskOriginOption[] = [
  { value: 'all', label: 'All' },
  { value: 'direct', label: 'Direct' },
]

/** Sort plugin task filters deterministically by `(order, id)`. */
export function sortTaskFilters(filters: readonly CockpitTaskFilterItem[]): CockpitTaskFilterItem[] {
  return [...filters].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

/** Union plugin task filters across one or more hosts by `id`, sorted by `(order, id)`. */
export function mergeTaskFilters(
  lists: readonly (readonly CockpitTaskFilterItem[] | undefined)[],
): CockpitTaskFilterItem[] {
  const byId = new Map<string, CockpitTaskFilterItem>()
  for (const list of lists) {
    if (!list) continue
    for (const item of list) {
      if (!byId.has(item.id)) byId.set(item.id, item)
    }
  }
  return sortTaskFilters([...byId.values()])
}

/** The origin chips a Tasks page offers: hidden (`[]`) when no plugin filters are registered. */
export function taskOrigins(
  filters: readonly CockpitTaskFilterItem[] | undefined,
): readonly TaskOriginOption[] {
  if (!filters || filters.length === 0) return []
  return [
    ...BUILTIN_TASK_ORIGINS,
    ...sortTaskFilters(filters).map((filter) => ({ value: filter.id, label: filter.label })),
  ]
}

/** The origin a page lists: while `filters` is unknown (`undefined`), keeps `origin` without
 *  coercing; once settled, coerces to `'all'` when no filters exist or the ID is unregistered. */
export function availableOrigin(
  origin: TaskOrigin,
  filters: readonly CockpitTaskFilterItem[] | undefined,
): TaskOrigin {
  if (filters === undefined) return origin
  if (filters.length === 0) return 'all'
  if (origin === 'all' || origin === 'direct') return origin
  return filters.some((filter) => filter.id === origin) ? origin : 'all'
}

/** The URL/storage spelling: `origin=direct|<pluginFilterId>`, absent for All. Invalid IDs read as All. */
export function parseOrigin(value: string | null | undefined): TaskOrigin {
  if (value === 'direct') return 'direct'
  if (value && cockpitTaskFilterIdSchema.safeParse(value).success) return value
  return 'all'
}

export function matchesOrigin(
  run: Pick<RunSummary, 'cockpitFilters' | 'cockpitFilterUnknown'>,
  origin: TaskOrigin,
): boolean {
  if (origin === 'all') return true
  if (origin === 'direct') return (run.cockpitFilters?.length ?? 0) === 0 && run.cockpitFilterUnknown !== true
  return run.cockpitFilters?.includes(origin) === true
}

/** The `filter` parameter the bulk routes take (`archive-finished`, `read-all`): absent for All. */
export function originFilterParam(origin: TaskOrigin): string | undefined {
  return origin === 'all' ? undefined : origin
}

/** Empty-state text for an active origin filter, falling back to a generic sentence. */
export function originEmptyText(
  origin: TaskOrigin,
  filters: readonly CockpitTaskFilterItem[] | undefined,
  fallback = 'No tasks match this filter.',
): string {
  if (origin === 'direct') return 'No task here was started directly.'
  const matched = filters?.find((filter) => filter.id === origin)?.emptyText
  return matched && matched.length > 0 ? matched : fallback
}

/** The origin chips' counts, for the archive view in front of the reader. Owned workers are not
 *  rows, so they are not counted. */
export function originCounts(
  runs: readonly (Pick<RunSummary, 'archived' | 'cockpitFilters' | 'cockpitFilterUnknown'> & {
    delegation?: { role?: string } | null | undefined
  })[],
  view: ListView,
  filters?: readonly CockpitTaskFilterItem[],
): Record<string, number> {
  const counts: Record<string, number> = { all: 0, direct: 0 }
  for (const filter of filters ?? []) counts[filter.id] = 0
  for (const run of runs) {
    if (isOwnedWorker(run) || run.archived !== (view === 'archived')) continue
    counts.all = (counts.all ?? 0) + 1
    const matched = run.cockpitFilters ?? []
    if (matched.length === 0 && run.cockpitFilterUnknown !== true) {
      counts.direct = (counts.direct ?? 0) + 1
    }
    for (const id of matched) {
      counts[id] = (counts[id] ?? 0) + 1
    }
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
  filters?: readonly CockpitTaskFilterItem[],
): number | string {
  const archived = listCounts(all).archived
  const full = archived >= ARCHIVED_WINDOW
  if (origin === 'all') return archivedTotal ?? (full ? `${ARCHIVED_WINDOW}+` : archived)
  const loaded = originCounts(withPages, 'archived', filters)[origin] ?? 0
  // Whether the plain archive has older pages; a search's own paging says nothing about that.
  return full && plainHasMore !== false ? `${loaded}+` : loaded
}

/** One status group in display order, over any row type: a project's `RunSummary` or a global task. */
export interface TaskStatusGroup<R> {
  label: BucketLabel
  rows: R[]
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

/** The project tasks' groups, in the sidebar's own order. */
export function groupProjectRuns(visible: readonly RunSummary[], view: ListView): TaskStatusGroup<RunSummary>[] {
  return groupRuns(visible, view).map(({ label, rows }) => ({ label, rows: rows.map((row) => row.run) }))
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
 * The global tasks' groups. Shares `compareRuns` and `bucketOf` with the sidebar's `groupRuns`
 * without allocating namespaced clones per row.
 */
export function groupIndexedTasks<T extends { run: RunIndexEntry }>(
  tasks: readonly T[],
  view: ListView,
): TaskStatusGroup<T>[] {
  const byBucket = new Map<BucketLabel, T[]>()
  for (const task of orderIndexedTasks(tasks, view)) {
    const label = bucketOf(task.run, view)
    const rows = byBucket.get(label)
    if (rows) rows.push(task)
    else byBucket.set(label, [task])
  }
  return BUCKET_ORDER.filter((label) => byBucket.has(label)).map((label) => ({
    label,
    rows: byBucket.get(label) as T[],
  }))
}

import type { RunSummary } from '@open-mercato/cezar-api-client'

import { hostStorageKey } from './host-storage'
import { groupRuns, sectionTasksPath, SIDEBAR_BUCKET_ORDER, type QuickListBucket, type SidebarSection } from './task-groups'
import { matchesOrigin, parseOrigin, type TaskOrigin } from './task-origin'

/**
 * The sidebar task list's origin filter: the pure half.
 *
 * The sidebar lists every unarchived task in one list. The filter is the Tasks pages' origin
 * filter (`TaskOrigin`), and it removes rows from Working and Finished only. Needs you always
 * lists every origin: a task that waits on the user must not sit behind a filter.
 */

/** The status sections the sidebar lists for `origin`, before the row budget (`capBuckets`). */
export function sidebarBuckets(runs: readonly RunSummary[], origin: TaskOrigin): QuickListBucket[] {
  const buckets = groupRuns(runs.filter((run) => !run.archived), 'active', undefined, SIDEBAR_BUCKET_ORDER)
  if (origin === 'all') return buckets
  return buckets
    .map((bucket) => (bucket.label === 'Needs you' ? bucket : { ...bucket, rows: bucket.rows.filter((row) => matchesOrigin(row.run, origin)) }))
    .filter((bucket) => bucket.rows.length > 0)
}

/** The runs a Finished sweep takes under `origin`: the origin the section lists. */
export function sidebarSweepRuns(runs: readonly RunSummary[], origin: TaskOrigin): RunSummary[] {
  return runs.filter((run) => !run.archived && matchesOrigin(run, origin))
}

/**
 * True when the origin filter is what keeps an unarchived task out of the list. Asked for a row
 * that just left the list, so the task is not in Needs you, which the filter never hides.
 */
export function sidebarHidesRun(runs: readonly RunSummary[], origin: TaskOrigin, id: string): boolean {
  return origin !== 'all' && runs.some((run) => run.id === id && !run.archived && !matchesOrigin(run, origin))
}

/** Where a cut section's "3 of 24" goes: the Tasks page on the origin that section lists. */
export function sidebarSectionPath(section: SidebarSection, origin: TaskOrigin): string {
  return sectionTasksPath(section, section === 'Needs you' || origin === 'all' ? undefined : origin)
}

export const SIDEBAR_ORIGIN_STORAGE_KEY = 'cez-sidebar-origin'

/** The stored filter, or All when storage is empty, unreadable (private mode) or junk. */
export function readStoredSidebarOrigin(): TaskOrigin {
  try {
    return parseOrigin(localStorage.getItem(hostStorageKey(SIDEBAR_ORIGIN_STORAGE_KEY)))
  } catch {
    return 'all'
  }
}

export function writeStoredSidebarOrigin(origin: TaskOrigin): void {
  try {
    if (origin === 'all') localStorage.removeItem(hostStorageKey(SIDEBAR_ORIGIN_STORAGE_KEY))
    else localStorage.setItem(hostStorageKey(SIDEBAR_ORIGIN_STORAGE_KEY), origin)
  } catch {
    // Private mode / storage disabled: the filter lasts until the next reload.
  }
}

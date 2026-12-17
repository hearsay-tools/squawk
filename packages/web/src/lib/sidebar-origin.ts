import type { RunSummary } from '@open-mercato/cezar-api-client'

import { hostStorageKey } from './host-storage'
import { groupRuns, SIDEBAR_BUCKET_ORDER, type QuickListBucket } from './task-groups'
import { matchesOrigin, parseOrigin, type TaskOrigin } from './task-origin'

/**
 * The sidebar task list's membership and origin filter: the pure half.
 *
 * Needs you lists every unarchived root task that needs the user, pinned or unpinned, across every
 * origin. Working and Finished list only pinned tasks (`run.pinned === true`), narrowed by the
 * origin filter (`TaskOrigin`) when active. Unpinned Working and Finished tasks live on their own
 * pages (`/working` and `/finished`).
 */

/** The status sections the sidebar lists for `origin`. */
export function sidebarBuckets(runs: readonly RunSummary[], origin: TaskOrigin): QuickListBucket[] {
  const buckets = groupRuns(runs.filter((run) => !run.archived), 'active', undefined, SIDEBAR_BUCKET_ORDER)
  return buckets
    .map((bucket) => {
      if (bucket.label === 'Needs you') return bucket
      return {
        ...bucket,
        rows: bucket.rows.filter((row) => row.run.pinned === true && (origin === 'all' || matchesOrigin(row.run, origin))),
      }
    })
    .filter((bucket) => bucket.rows.length > 0)
}

/**
 * True when the origin filter is what keeps an unarchived pinned task out of the sidebar. Asked for
 * a row that just left the list, so the task is not in Needs you, which the filter never hides.
 */
export function sidebarHidesRun(runs: readonly RunSummary[], origin: TaskOrigin, id: string): boolean {
  return origin !== 'all' && runs.some((run) => run.id === id && !run.archived && run.pinned === true && !matchesOrigin(run, origin))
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

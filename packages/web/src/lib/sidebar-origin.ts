import type { RunSummary } from '@open-mercato/cezar-api-client'

import { hostStorageKey } from './host-storage'
import { bucketOf, groupRuns, isOwnedWorker, SIDEBAR_BUCKET_ORDER, type QuickListBucket } from './task-groups'
import { matchesOrigin, parseOrigin, type TaskOrigin } from './task-origin'

/** The status sections the sidebar lists for `origin`: every unarchived task. A finished task
 *  stays until it is archived; opening it does not remove it. Needs you ignores the filter. */
export function sidebarBuckets(runs: readonly RunSummary[], origin: TaskOrigin): QuickListBucket[] {
  const buckets = groupRuns(runs.filter((run) => !run.archived), 'active', undefined, SIDEBAR_BUCKET_ORDER)
  if (origin === 'all') return buckets
  return buckets
    .map((bucket) => {
      if (bucket.label === 'Needs you') return bucket
      return {
        ...bucket,
        rows: bucket.rows.filter((row) => matchesOrigin(row.run, origin)),
      }
    })
    .filter((bucket) => bucket.rows.length > 0)
}

/**
 * True when the origin filter is what keeps an unarchived task out of the sidebar. Asked for
 * a row that just left the list, so the task is not in Needs you, which the filter never hides.
 */
export function sidebarHidesRun(runs: readonly RunSummary[], origin: TaskOrigin, id: string): boolean {
  return origin !== 'all' && runs.some((run) => run.id === id && !run.archived && !isOwnedWorker(run) && bucketOf(run, 'active') !== 'Needs you' && !matchesOrigin(run, origin))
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

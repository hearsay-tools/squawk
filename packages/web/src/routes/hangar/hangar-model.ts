import type { RunSummary } from '@open-mercato/cezar-api-client'
import { isUsageLimitHold } from '@open-mercato/cezar-api-client/contract/waits'

import { isUnread } from '@/lib/read-state'
import type { TaskRowModel } from '@/lib/task-model'

export type HangarPlacement = 'tower' | 'unread' | 'read' | 'archive' | 'other'

/**
 * The single placement rule for finished results. A row is assigned exactly once, in priority
 * order, so optimistic cache updates cannot render the same result in both the unread column and
 * the table.
 */
export function placeFinishedTask(run: Pick<TaskRowModel, 'run' | 'openCardCount'>): HangarPlacement {
  const task = run.run
  if (task.archived) return 'archive'
  if (isUsageLimitHold(task)) return 'other'
  if (run.openCardCount > 0) return 'tower'
  if (isUnread(task)) return 'unread'
  if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') return 'read'
  return 'other'
}

export interface HangarPartition {
  tower: TaskRowModel[]
  unread: TaskRowModel[]
  read: TaskRowModel[]
  archive: TaskRowModel[]
  other: TaskRowModel[]
}

export function partitionFinishedTasks(rows: readonly TaskRowModel[]): HangarPartition {
  const partition: HangarPartition = { tower: [], unread: [], read: [], archive: [], other: [] }
  for (const row of rows) partition[placeFinishedTask(row)].push(row)
  partition.unread.sort((a, b) => Number(b.run.status === 'failed') - Number(a.run.status === 'failed')
    || Date.parse(resultFinishedAt(b.run)) - Date.parse(resultFinishedAt(a.run)))
  return partition
}

export function resultIdentity(row: Pick<TaskRowModel, 'runId' | 'projectId' | 'hostId'>): string {
  return JSON.stringify([row.hostId ?? null, row.projectId ?? null, row.runId])
}

export function resultFinishedAt(run: Pick<RunSummary, 'finishedAt' | 'createdAt'>): string {
  return run.finishedAt ?? run.createdAt
}

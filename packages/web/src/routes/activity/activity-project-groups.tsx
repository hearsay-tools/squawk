import type { ReactNode } from 'react'
import type { ActivityRequest } from '@open-mercato/cezar-api-client/contract/activity'

import type { PeerWait, RunEntry } from './activity-model'
import type { MotionState } from './activity-motion'

export const EMPTY_REQUESTS: readonly ActivityRequest[] = []
export const EMPTY_WAITS: readonly PeerWait[] = []
export const EMPTY_INDEX: ReadonlyMap<string, RunEntry> = new Map()

export interface ActivityListSharedProps {
  requestsByProject: ReadonlyMap<string, readonly ActivityRequest[]>
  waitsByProject: ReadonlyMap<string, readonly PeerWait[]>
  indexByProject: ReadonlyMap<string, ReadonlyMap<string, RunEntry>>
  now: number
  /** Global `/activity` uses explicit `/p/:projectId/tasks/:runId` links; project scope uses relative `/tasks/:runId`. */
  global: boolean
  grouped: boolean
  projectOrder: readonly string[]
  motion?: MotionState
}

interface ProjectGroup<T> {
  projectId: string
  projectName: string
  items: T[]
}

function groupByProject<T extends { projectId: string; projectName: string }>(
  items: readonly T[],
  projectOrder: readonly string[],
): ProjectGroup<T>[] {
  const buckets = new Map<string, ProjectGroup<T>>()
  for (const item of items) {
    const existing = buckets.get(item.projectId)
    if (existing) existing.items.push(item)
    else buckets.set(item.projectId, { projectId: item.projectId, projectName: item.projectName, items: [item] })
  }
  const rank = new Map(projectOrder.map((id, index) => [id, index]))
  return [...buckets.values()].sort((a, b) => {
    const rankA = rank.get(a.projectId) ?? Number.MAX_SAFE_INTEGER
    const rankB = rank.get(b.projectId) ?? Number.MAX_SAFE_INTEGER
    return rankA - rankB || a.projectName.localeCompare(b.projectName)
  })
}

export function ActivityProjectGroups<T extends { projectId: string; projectName: string }>({
  items,
  grouped,
  projectOrder,
  countSuffix,
  renderItems,
}: {
  items: readonly T[]
  grouped: boolean
  projectOrder: readonly string[]
  countSuffix: (count: number) => string
  renderItems: (records: readonly T[]) => ReactNode
}) {
  if (!grouped) return <>{renderItems(items)}</>
  return (
    <div className="flex flex-col gap-3">
      {groupByProject(items, projectOrder).map((group) => (
        <div key={group.projectId} data-slot="activity-project-group" data-project={group.projectId} className="flex flex-col gap-2">
          <h3 className="flex items-center gap-2 text-[12.5px] font-semibold text-foreground">
            <span>{group.projectName}</span>
            <span className="text-xs font-normal text-muted-foreground tabular-nums">{group.items.length} {countSuffix(group.items.length)}</span>
          </h3>
          {renderItems(group.items)}
        </div>
      ))}
    </div>
  )
}

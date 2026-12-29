import { useServerOffline } from '@/api/server-connection'
import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { onlineManager } from '@tanstack/react-query'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import type { TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { useActivityLive } from '@/api/activity-live'
import { useProjectScope } from '@/api/project-scope-context'
import { useActivityAvailability } from '@/lib/capabilities'
import { ThreadRightContext } from './preview/thread-right'
import { canShowStage, stageFor } from './thread-facts'

export const ThreadStageContext = createContext<TaskStage | 'pending' | undefined>(undefined)

/** Subscribe above the keyed rows. Keep the project's subscription across a task switch, even
 *  while its new record loads. Never start one until there is an eligible task to show. */
export function ThreadStageScope({ run, children }: { run: ApiRun | undefined; children: ReactNode }) {
  const { facts } = useContext(ThreadRightContext)
  const { projectId } = useProjectScope()
  const available = useActivityAvailability()
  // The host online manager combines browser connectivity and the remote host's state.
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline())
  const watching = useRef<string | null>(null)
  const eligible = run ? canShowStage(run) : watching.current === projectId
  const serverOffline = useServerOffline()
  const enabled = facts && !serverOffline && online && Boolean(projectId) && available === 'available' && eligible
  const feed = useActivityLive({ kind: 'project', projectId: projectId ?? '' }, enabled)
  // The infinite-lived query may have a snapshot from before a disconnect or a closed column. Wait for this
  // subscription's first answer, not for a re-render of a cached answer from the last one.
  const pausedAt = useRef<number | null>(null)
  useLayoutEffect(() => {
    watching.current = enabled ? projectId : null
    if (!enabled) pausedAt.current = feed.dataUpdatedAt
  }, [enabled, projectId, feed.dataUpdatedAt])
  const pending = !feed.isFetchedAfterMount || pausedAt.current === feed.dataUpdatedAt
  const project = feed.data?.projects.find(entry => entry.projectId === projectId)
  const stage = enabled && run && !feed.isError
    ? pending ? 'pending' : project && !project.unavailable ? stageFor(run, project.tasks) : undefined
    : undefined
  return <ThreadStageContext.Provider value={stage}>{children}</ThreadStageContext.Provider>
}

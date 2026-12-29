import { useContext, useLayoutEffect, useRef } from 'react'
import { useServerOffline } from '@/api/server-connection'
import { useActivityLive } from '@/api/activity-live'
import { useActivityAvailability } from '@/lib/capabilities'
import { WorkspaceFlightCountContext } from '@/components/shell-contexts'
import { workspaceFlights } from './flight-model'

export function useFlightData(scope: Parameters<typeof useActivityLive>[0]) {
  const availability = useActivityAvailability()
  const enabled = availability === 'available'
  const activity = useActivityLive(scope, enabled)
  const offline = useServerOffline()
  // Reopening a stream can precede its answer. Unlike the thread, we stay subscribed:
  // an answer during the outage also counts, so remember only the timestamp at loss.
  const pausedAt = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (offline) pausedAt.current ??= activity.dataUpdatedAt
    else if (pausedAt.current !== activity.dataUpdatedAt) pausedAt.current = null
  }, [offline, activity.dataUpdatedAt])
  const awaitingAnswer = !activity.isError && pausedAt.current === activity.dataUpdatedAt
  const loading = enabled && (activity.isPending || awaitingAnswer)
  // Only the workspace index needs cached membership: it omits workers. No view
  // receives the cached projects (including requests) as a live snapshot.
  const membership = enabled && (offline || !activity.isError) ? activity.data : undefined
  const snapshot = offline || loading ? undefined : membership
  const dial = Boolean(snapshot && (!snapshot.projects.length || snapshot.projects.some(p => p.loaded && !p.unavailable)))
  const workspace = (tasks: Parameters<typeof workspaceFlights>[0]) => workspaceFlights(tasks, membership?.projects, { membershipOnly: !snapshot })
  return { dial, availability, activity, snapshot, workspace, hasMembership: Boolean(membership), offline, loading }
}

export function useWorkspaceCount(count: number | undefined) {
  const publish = useContext(WorkspaceFlightCountContext)
  useLayoutEffect(() => {
    if (count === undefined || !publish) return
    publish(count)
    return () => publish(undefined)
  }, [count, publish])
}

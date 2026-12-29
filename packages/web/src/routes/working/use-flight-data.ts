import { useContext, useLayoutEffect } from 'react'
import { ServerLostAtContext, useServerOffline } from '@/api/server-connection'
import { useActivityLive } from '@/api/activity-live'
import { useActivityAvailability } from '@/lib/capabilities'
import { WorkspaceFlightCountContext } from '@/components/shell-contexts'
import { workspaceFlights } from './flight-model'

export function useFlightData(scope: Parameters<typeof useActivityLive>[0]) {
  const availability = useActivityAvailability()
  const enabled = availability === 'available'
  const activity = useActivityLive(scope, enabled)
  const offline = useServerOffline()
  // The stream can reopen before this query gets an answer. Compare client times,
  // even when the loss happened on another page. Card writes also invalidate activity.
  const lostAt = useContext(ServerLostAtContext)
  const awaitingAnswer = !activity.isError && lostAt > 0 && activity.dataUpdatedAt <= lostAt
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

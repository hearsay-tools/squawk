import { useContext, useLayoutEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useServerOffline } from '@/api/server-connection'
import { activityAwaitingAnswer, useActivityLive } from '@/api/activity-live'
import { useActivityAvailability } from '@/lib/capabilities'
import { WorkspaceFlightCountContext } from '@/components/shell-contexts'
import { workspaceFlights } from './flight-model'

export function useFlightData(scope: Parameters<typeof useActivityLive>[0]) {
  const availability = useActivityAvailability()
  const enabled = availability === 'available'
  const activity = useActivityLive(scope, enabled)
  const offline = useServerOffline()
  const client = useQueryClient()
  // Both pages read activity.dataUpdatedAt for useServerNow, so even an answer
  // with unchanged content renders the view again.
  const awaitingAnswer = !activity.isError && activityAwaitingAnswer(client, scope)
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

import { useContext, useLayoutEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { useRunsIndex } from '@/api/queries'
import { useServerOffline } from '@/api/server-connection'
import { activityAwaitingAnswer, useActivityLive } from '@/api/activity-live'
import { useActivityAvailability } from '@/lib/capabilities'
import { WorkspaceFlightCountContext } from '@/components/shell-contexts'
import { workspaceFlights } from './flight-model'

const selectOpenWorkers = (index: RunsIndexResponse) => index.openWorkers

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
  const openWorkers = useRunsIndex(scope.kind === 'workspace', undefined, selectOpenWorkers).data
  // Only where the workspace index does not say who owns an open worker does it need cached
  // membership. No view receives the cached projects (including requests) as a live snapshot.
  const membership = enabled ? activity.data : undefined
  const snapshot = offline || loading || activity.isError ? undefined : membership
  const dial = Boolean(snapshot && (!snapshot.projects.length || snapshot.projects.some(p => p.loaded && !p.unavailable)))
  const workspace = (tasks: Parameters<typeof workspaceFlights>[0]) => workspaceFlights(tasks, membership?.projects, { membershipOnly: !snapshot, openWorkers })
  return { dial, availability, activity, snapshot, workspace, hasMembership: Boolean(openWorkers ?? membership), offline, loading }
}

export function useWorkspaceCount(count: number | undefined) {
  const publish = useContext(WorkspaceFlightCountContext)
  useLayoutEffect(() => {
    if (count === undefined || !publish) return
    publish(count)
    return () => publish(undefined)
  }, [count, publish])
}

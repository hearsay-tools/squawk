import { useContext, useLayoutEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { useRunsIndex } from '@/api/queries'
import { useServerOffline } from '@/api/server-connection'
import { activityAwaitingAnswer, useActivityLive } from '@/api/activity-live'
import { useActivityAvailability } from '@/lib/capabilities'
import { WorkspaceFlightCountContext } from '@/components/shell-contexts'
import type { GlobalTask, RemoteHostsTaskInput } from '@/lib/global-tasks'
import { isHostPrefixed } from '@/lib/host-context'
import { useFlightHosts } from './flight-hosts'
import { needsYouFlights, workspaceFlights } from './flight-model'

const selectOpenWorkers = (index: RunsIndexResponse) => index.openWorkers

export function useFlightData(scope: Parameters<typeof useActivityLive>[0], hosts?: RemoteHostsTaskInput) {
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
  const localOffset = membership && activity.dataUpdatedAt ? Date.parse(membership.generatedAt) - activity.dataUpdatedAt : 0
  const remote = useFlightHosts(hosts, offline, localOffset)
  const workspace = (tasks: readonly GlobalTask[]) => workspaceFlights(tasks, membership?.projects, { membershipOnly: !snapshot, openWorkers, remote })
  const waiting = (tasks: readonly GlobalTask[]) => needsYouFlights(tasks.map(global => ({ projectId: global.run.projectId, run: global.run, global })), snapshot?.projects, remote)
  const summaryDial = scope.kind === 'workspace' && !isHostPrefixed() && !offline
  return { dial, summaryDial, availability, activity, snapshot, workspace, waiting, hosts, hasMembership: Boolean(openWorkers ?? membership ?? hosts), offline, loading }
}

export function useWorkspaceCount(count: number | undefined) {
  const publish = useContext(WorkspaceFlightCountContext)
  useLayoutEffect(() => {
    if (count === undefined || !publish) return
    publish(count)
    return () => publish(undefined)
  }, [count, publish])
}

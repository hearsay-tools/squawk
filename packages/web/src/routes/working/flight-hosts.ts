import { useQueries } from '@tanstack/react-query'
import type { HostsRunsIndexResponse, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { ACTIVITY_READ_MS, activityQueryKey, getActivity } from '@/api/activity-live'
import { usePageActive } from '@/api/live-visibility'
import { hostScopedKey } from '@/api/query-keys'
import { isHostPrefixed } from '@/lib/host-context'
import { liveRefetchInterval } from '@/lib/live-refetch'
import type { RemoteHostsTaskInput } from '@/lib/global-tasks'

/** A removed host can still be in the index. Never treat a missing state as a live host. */
export function flightHosts(index: HostsRunsIndexResponse | undefined, saved: readonly { id: string; projects: readonly ProjectListEntry[] | null }[]): RemoteHostsTaskInput | undefined {
  if (!index || !saved.length || isHostPrefixed()) return undefined
  const projectsByHost = new Map(saved.map(host => [host.id, host.projects ?? []]))
  const hosts = index.hosts.filter(host => projectsByHost.has(host.id)).map(host => ({
    ...host, stale: host.stale || !host.loaded || host.state !== 'connected',
  }))
  const known = new Set(hosts.map(host => host.id))
  return { hosts, projectsByHost, runs: index.runs.filter(run => known.has(run.hostId)) }
}

const scope = { kind: 'workspace' } as const

/** One finite read per current host, never a topic on the local server. An error drops the
 * details but the index still supplies the task. Reconnecting requires a new answer. */
export function useFlightHosts(remote: RemoteHostsTaskInput | undefined, offline: boolean, localOffset: number) {
  const visible = usePageActive()
  const hosts = offline ? [] : remote?.hosts.filter(host => !host.stale) ?? []
  const results = useQueries({ queries: hosts.map(({ id }) => ({
    queryKey: hostScopedKey(id, activityQueryKey(scope)),
    queryFn: ({ signal }: { signal: AbortSignal }) => getActivity(scope, { hostId: id, signal }),
    enabled: visible,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchInterval: liveRefetchInterval(ACTIVITY_READ_MS),
  })) })
  return new Map(hosts.map(({ id }, i) => {
    const result = results[i]!
    const snapshot = result.isSuccess && result.isFetchedAfterMount ? result.data : undefined
    return [id, snapshot && { projects: snapshot.projects, offset: Date.parse(snapshot.generatedAt) - result.dataUpdatedAt - localOffset }]
  }))
}

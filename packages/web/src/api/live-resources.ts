import { onlineManager, useQuery } from '@tanstack/react-query'
import { useEffect, useReducer, useSyncExternalStore } from 'react'
import type { ApiRun, QueueStatus, WorkspaceResourceStatus } from '@open-mercato/cezar-api-client'
import { getActiveHostId } from '@/lib/host-context'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { getQueueStatus, getWorkspaceResources } from './client'
import { onLiveReconcile } from './live-coordinator'
import { pageIsActive, subscribePageActivity } from './live-visibility'
import { workspaceQueryKeys } from './query-keys'
import { useQueryScope } from './project-scope-context'
import { runAddress } from './run-address'

// Header and panel share a request. A resumed page or connection must not inherit a late answer.
let generation = 0
const readers = new Set<() => void>()
function reset() {
  generation++
  for (const notify of readers) notify()
}
function watch() {
  const stopPage = subscribePageActivity(reset)
  const stopNetwork = onlineManager.subscribe(reset)
  const stopLive = onLiveReconcile((_signal, periodic) => { if (!periodic) reset() })
  return () => { stopPage(); stopNetwork(); stopLive() }
}
let stop: (() => void) | undefined
function subscribe(notify: () => void) {
  readers.add(notify)
  stop ??= watch()
  return () => {
    readers.delete(notify)
    if (!readers.size) {
      stop?.()
      stop = undefined
      generation++
    }
  }
}

function useDiagnostic<T extends QueueStatus | WorkspaceResourceStatus>(
  key: readonly unknown[], enabled: boolean, read: (signal: AbortSignal) => Promise<T>,
) {
  const epoch = useSyncExternalStore(subscribe, () => generation)
  const active = enabled && pageIsActive() && onlineManager.isOnline()
  const query = useQuery({
    queryKey: [...key, epoch],
    enabled: active,
    gcTime: 0,
    retry: false,
    refetchInterval: liveRefetchInterval(2000),
    queryFn: async ({ signal }) => {
      // Charge the full round trip against the remaining sample lifetime. No clock sync needed.
      const start = performance.now()
      const value = await read(signal)
      return { value, expires: start + ('freshForMs' in value ? value.freshForMs : 6000) }
    },
  })
  const expires = query.data?.expires
  const [, expire] = useReducer(n => n + 1, 0)
  useEffect(() => {
    if (expires === undefined) return
    const timer = setTimeout(expire, Math.ceil(expires - performance.now()))
    return () => clearTimeout(timer)
  }, [expires])
  if (!active || query.isError || !query.data || performance.now() >= query.data.expires) return
  return query.data.value
}

export function useWorkspaceResources() {
  return useDiagnostic([...workspaceQueryKeys.resources, getActiveHostId()], true, signal => getWorkspaceResources({ signal }))
}

export function useQueueReason(run: ApiRun) {
  const address = runAddress(run.id, { projectId: useQueryScope(), hostId: getActiveHostId() ?? undefined })
  const key = [address.projectId, 'runs', 'queue-reason', address.hostId, run.id, run.status]
  return useDiagnostic(key, ['queued', 'running', 'waiting'].includes(run.status), signal => getQueueStatus(address, { signal }))?.reason
}

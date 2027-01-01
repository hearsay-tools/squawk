import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { WorkspaceCapacity } from '@open-mercato/cezar-api-client/contract/workspace'
import { getCapacity } from '@/api/client-hosts'
import { usePageActive } from '@/api/live-visibility'
import { liveRefetchInterval } from '@/lib/live-refetch'

const MAX_AGE = 6000
const pair = (state: 'measuring' | 'stale' | 'unavailable') => ({ cpu: state, memory: state })

// Start aging at dispatch, not delivery. A slow reply cannot buy an older sample more time.
async function sample(hostId: string | undefined, signal: AbortSignal) {
  const start = performance.now()
  const value = await getCapacity(hostId, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
  const expires = start + MAX_AGE - (value.ageMs ?? 0)
  return { value, expires }
}

function display(metric: WorkspaceCapacity['cpu'], age: number | null, expired: boolean) {
  if (typeof metric === 'object' && age === null) return 'unavailable'
  if (expired && metric !== 'unavailable') return 'stale'
  return metric
}

export function useCapacity(hostId?: string, connection?: string) {
  const active = usePageActive()
  const { data, isError } = useQuery({
    queryKey: ['capacity', hostId, connection, active],
    queryFn: ({ signal }) => sample(hostId, signal),
    enabled: active,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: liveRefetchInterval(active ? 3000 : false),
  })
  const [, tick] = useState(0)
  useEffect(() => {
    if (!data) return
    const timer = setTimeout(() => tick(n => n + 1), Math.max(0, Math.ceil(data.expires - performance.now())))
    return () => clearTimeout(timer)
  }, [data])
  if (!data) return pair(isError ? 'unavailable' : 'measuring')
  const expired = performance.now() >= data.expires
  const { cpu, memory, ageMs } = data.value
  return { cpu: display(cpu, ageMs, expired), memory: display(memory, ageMs, expired) }
}

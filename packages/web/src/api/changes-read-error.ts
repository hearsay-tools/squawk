import { hashKey, useQueryClient, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { changesPayloadSchema } from '@open-mercato/cezar-api-client/contract/repo'
import { useSyncExternalStore } from 'react'
import { ApiError } from './client'
import { isHostGatewayOfflineError } from './host-connection'

// A review card can read Changes while the tab is closed. Query retains the old
// payload after a refusal and a subsequent outage can replace the error. Only a
// successful read (not a stream patch, host reset or retry) restores that payload.
type Read = Pick<Query, 'queryKey'>
const refusals = new WeakMap<Read, ApiError>()
const listeners = new WeakMap<Read, Set<() => void>>()

function isReadOutage(error: ApiError) {
  const { status } = error
  // readBody retains the HTTP status when the stream breaks after headers.
  // A complete but malformed response has no transport cause.
  if (status >= 200 && status < 300) return error.cause !== undefined
  if (status === 409) return isHostGatewayOfflineError(error)
  return status === 0 || status >= 500
}

export function settleChangesRead(error: Error | null, query: Read) {
  const key = query.queryKey
  if (key.length !== 4 || key[1] !== 'runs' || (key[2] !== 'changes' && key[2] !== 'detail')) return
  if (!error) {
    if (!refusals.delete(query)) return
  } else if (error instanceof ApiError && error.status >= 400 && error.status < 500 && !isReadOutage(error)) {
    refusals.set(query, error)
  } else return
  for (const notify of listeners.get(query) ?? []) notify()
}

// Live polls write directly to the cache, bypassing QueryCache.onSettled.
// A partial patch or a synthetic cache update must not lift a refusal.
export function settleLiveChanges(client: QueryClient, key: QueryKey, written: unknown) {
  if (key.length !== 4 || key[1] !== 'runs' || key[2] !== 'changes' || written === undefined) return
  const query = client.getQueryCache().get(hashKey(key))
  if (query && refusals.has(query) && changesPayloadSchema.safeParse(written).success) {
    settleChangesRead(null, query)
  }
}

export function useChangesReadError(key: QueryKey, error: Error | null, hasData: boolean) {
  const query = useQueryClient().getQueryCache().get(hashKey(key))
  const refusal = useSyncExternalStore(notify => {
    if (!query) return () => {}
    const readers = listeners.get(query) ?? new Set<() => void>()
    readers.add(notify)
    listeners.set(query, readers)
    return () => { readers.delete(notify) }
  }, () => query && refusals.get(query))
  if (refusal) return refusal
  if (hasData && error instanceof ApiError && isReadOutage(error)) return null
  return error
}

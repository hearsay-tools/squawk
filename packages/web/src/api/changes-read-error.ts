import { hashKey, useQueryClient, type Query, type QueryKey } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { ApiError } from './client'

// A review card can read Changes while the tab is closed. Query retains the old
// payload after a refusal and a subsequent outage can replace the error. Only a
// successful read (not a stream patch, host reset or retry) restores that payload.
type Read = Pick<Query, 'queryKey'>
const refusals = new WeakMap<Read, ApiError>()
const listeners = new WeakMap<Read, Set<() => void>>()

export function settleChangesRead(error: Error | null, query: Read) {
  const key = query.queryKey
  if (key.length !== 4 || key[1] !== 'runs' || (key[2] !== 'changes' && key[2] !== 'detail')) return
  if (!error) {
    if (!refusals.delete(query)) return
  } else if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
    refusals.set(query, error)
  } else return
  for (const notify of listeners.get(query) ?? []) notify()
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
  if (hasData && error instanceof ApiError && (error.status === 0 || error.status >= 500)) return null
  return error
}

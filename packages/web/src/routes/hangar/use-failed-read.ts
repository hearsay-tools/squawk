import { hashKey, notifyManager, useQueryClient, type QueryClient, type QueryKey, type QueryState } from '@tanstack/react-query'
import { useEffect, useSyncExternalStore } from 'react'
import { subscribeLiveRead } from '@/api/live-reads'
import { liveRefetchInterval } from '@/lib/live-refetch'

/**
 * Whether the last full read of a cached list failed. The error of the query does not say it: live
 * task frames and optimistic edits write into the same cache, and each write clears that error.
 *
 * | Event | Failure |
 * | --- | --- |
 * | a request of the query fails | kept, with the new reason |
 * | a request of the query succeeds, or its shared poll writes an answer | cleared |
 * | the cache is written, a request starts or is cancelled, the page closes | unchanged |
 * | the query leaves the cache | cleared, there is no list |
 */
interface FailedRead {
  get: () => Error | null
  subscribe: (listener: () => void) => () => void
  clear: () => void
}

/** What the query still knows about the time before the first look. Its next request starts without
 *  the reason of the last one, so an earlier failure stays in doubt until that request ends. */
function earlierFailure(state: QueryState<unknown, Error> | undefined): Error | null {
  if (!state) return null
  if (state.error) return state.error
  if (state.fetchStatus === 'idle') return state.fetchFailureReason
  return state.data !== undefined && state.errorUpdateCount > 0 ? new Error('An earlier read failed.') : null
}

function createFailedRead(client: QueryClient, hash: string): FailedRead {
  const cache = client.getQueryCache()
  const listeners = new Set<() => void>()
  let failure = earlierFailure(cache.get<unknown, Error>(hash)?.state)
  const set = (next: Error | null) => {
    if (next === failure) return
    failure = next
    notifyManager.schedule(() => { for (const listener of listeners) listener() })
  }
  cache.subscribe(event => {
    if (event.query.queryHash !== hash) return
    if (event.type === 'removed') set(null)
    if (event.type !== 'updated') return
    const { action } = event
    if (action.type === 'error') set(action.error as Error)
    else if (action.type === 'success' && !action.manual) set(null)
  })
  return {
    get: () => failure,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    clear: () => set(null),
  }
}

/** They live as long as the client: a page that opens again must not forget a failure. */
const failedReads = new WeakMap<QueryClient, Map<string, FailedRead>>()

function failedRead(client: QueryClient, hash: string): FailedRead {
  let reads = failedReads.get(client)
  if (!reads) failedReads.set(client, reads = new Map())
  let read = reads.get(hash)
  if (!read) reads.set(hash, read = createFailedRead(client, hash))
  return read
}

/** The shared poll that also writes this query. Keep the object stable. */
export interface SharedPoll {
  path: string
  intervalMs: number
  /** The cache holds this answer. A late or broken one is not written. */
  isWritten: (answer: unknown, cached: unknown) => boolean
}

/** Why the last full read of a cached list failed, or `null`. */
export function useFailedRead(queryKey: QueryKey, poll?: SharedPoll): Error | null {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const read = failedRead(client, hash)
  const failure = useSyncExternalStore(read.subscribe, read.get)
  useEffect(() => {
    // The shared poll can have read the list while no page listened, so ask again.
    const query = client.getQueryCache().get<unknown, Error>(hash)
    if (query && query.state.error === null && read.get()) {
      void client.refetchQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false })
    }
  }, [client, hash, read])
  const failed = failure !== null
  useEffect(() => {
    // The gate of the reader: where it does not poll, no answer reaches the cache.
    const intervalMs: number | false = liveRefetchInterval<number | false>(poll?.intervalMs ?? false)
    if (!failed || !poll || intervalMs === false) return
    let active = true
    const release = subscribeLiveRead({ path: poll.path, intervalMs }, (answer, error) => {
      if (error !== undefined) return
      const answered = read.get()
      // The reader of the poll writes the cache after this call, and not when the page is closed.
      notifyManager.schedule(() => {
        const cached = client.getQueryCache().get(hash)?.state.data
        if (active && read.get() === answered && poll.isWritten(answer, cached)) read.clear()
      })
    })
    return () => { active = false; release() }
  }, [client, hash, failed, poll, read])
  return failure
}

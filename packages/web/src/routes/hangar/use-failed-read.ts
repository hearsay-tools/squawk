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
 * | a request of the query succeeds | cleared |
 * | the cache is written, the shared poll answers, a request starts or is cancelled, the page closes | unchanged |
 * | the query leaves the cache | cleared, there is no list |
 */
interface FailedRead {
  get: () => Error | null
  subscribe: (listener: () => void) => () => void
  /** When the page last asked again by itself. */
  askedAt: number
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
    askedAt: -Infinity,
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
}

/** The page asks again by itself at most once in this time. */
const ASK_AGAIN_MS = 15_000
/** Each reader of the poll gets its own message and cancels the request that runs. Wait for them all. */
const AFTER_ANSWER_MS = 1_000

/** Asks again while the failure stands: once for many calls, and together with a request that runs. */
function createAskAgain(client: QueryClient, queryKey: QueryKey, read: FailedRead) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    after(delay: number) {
      timer ??= setTimeout(() => {
        timer = undefined
        if (!read.get()) return
        read.askedAt = Date.now()
        void client.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false })
      }, Math.max(delay, read.askedAt + ASK_AGAIN_MS - Date.now()))
    },
    stop: () => clearTimeout(timer),
  }
}

/** Why the last full read of a cached list failed, or `null`. Keep the key stable. */
export function useFailedRead(queryKey: QueryKey, poll?: SharedPoll): Error | null {
  const client = useQueryClient()
  const read = failedRead(client, hashKey(queryKey))
  const failure = useSyncExternalStore(read.subscribe, read.get)
  const failed = failure !== null
  useEffect(() => {
    if (!failed) return
    const askAgain = createAskAgain(client, queryKey, read)
    // The query itself reports no error, so its reader does not ask when the page opens.
    if (client.getQueryState(queryKey)?.error === null) askAgain.after(0)
    // The gate of the reader: where it does not poll, this page does not listen.
    const intervalMs: number | false = liveRefetchInterval<number | false>(poll?.intervalMs ?? false)
    const release = poll && intervalMs !== false
      ? subscribeLiveRead({ path: poll.path, intervalMs }, (_answer, error) => {
          // The server answers again. The order against a failed request is not known, so only ask.
          if (error === undefined) askAgain.after(AFTER_ANSWER_MS)
        })
      : undefined
    return () => { askAgain.stop(); release?.() }
  }, [client, queryKey, failed, poll, read])
  return failure
}

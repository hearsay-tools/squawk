import { hashKey, notifyManager, useQueryClient, type QueryKey, type QueryState } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { subscribeLiveRead } from '@/api/live-reads'

/** A cache write clears `error` but keeps the reason of the last request, until the next one starts. */
function failureOf({ error, fetchStatus, fetchFailureReason }: QueryState<unknown, Error>): Error | null {
  return error ?? (fetchStatus === 'idle' ? fetchFailureReason : null)
}

/**
 * Why the last full read of a cached list failed, or `null`. The error of the query is not enough:
 * live task frames and optimistic edits write into the same cache, and each write clears it. Here
 * only a full read clears the failure: a request of the query, or an answer of its shared poll.
 */
export function useFailedRead(queryKey: QueryKey, poll?: { path: string; intervalMs: number }): Error | null {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const current = () => client.getQueryCache().get<unknown, Error>(hash)?.state
  const [failure, setFailure] = useState(() => {
    const state = current()
    return state ? failureOf(state) : null
  })
  useEffect(() => client.getQueryCache().subscribe(event => {
    if (event.type !== 'updated' || event.query.queryHash !== hash) return
    const { action } = event
    // In the same batch as the new data of the query, so no render has one without the other.
    if (action.type === 'error') notifyManager.schedule(() => setFailure(action.error as Error))
    else if (action.type === 'success' && !action.manual) notifyManager.schedule(() => setFailure(null))
  }), [client, hash])
  useEffect(() => {
    // Written since the failure: the shared poll can have read the list meanwhile, so ask again.
    const query = client.getQueryCache().get<unknown, Error>(hash)
    if (query && query.state.error === null && failureOf(query.state)) {
      void client.refetchQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false })
    }
  }, [client, hash])
  const failed = failure !== null
  const { path, intervalMs } = poll ?? {}
  useEffect(() => {
    if (!failed || path === undefined || intervalMs === undefined) return
    return subscribeLiveRead({ path, intervalMs }, (_value, error) => {
      if (error === undefined) setFailure(null)
    })
  }, [failed, path, intervalMs])
  return current()?.error ?? failure
}

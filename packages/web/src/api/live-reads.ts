import { useEffect, useMemo } from 'react'
import { hashKey, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { changesPayloadSchema } from '@open-mercato/cezar-api-client/contract/repo'
import { settleChangesRead } from './changes-read-error'
import { subscribeLive } from './live-coordinator'
import { allowedLiveRead } from './live-protocol'

export function subscribeLiveRead(input: { path: string; intervalMs: number }, onResult: (value: unknown, error?: string) => void) {
  if (!allowedLiveRead(input.path)) throw new Error('unsupported shared read')
  const url = new URL(input.path, 'http://cezar.invalid')
  url.searchParams.sort()
  return subscribeLive({ kind: 'read', path: `${url.pathname}${url.search}`, intervalMs: input.intervalMs }, { value: onResult })
}

// A shared poll cannot establish whether it ran before or after a concurrent
// local read. Close delivery during that read (including pauses), then give
// the idle query a new subscription. Never cancel it in favour of a poll.
function subscribeChanges(client: QueryClient, key: QueryKey, input: { path: string; intervalMs: number }) {
  const cache = client.getQueryCache()
  const hash = hashKey(key)
  const idleQuery = () => {
    const query = cache.get(hash)
    return query?.state.fetchStatus === 'idle' ? query : undefined
  }
  let eligible = idleQuery()
  let generation = 0
  const receiver = (token: number) => (value: unknown, error?: string) => {
    const query = eligible
    if (error !== undefined || !query || token !== generation || query !== idleQuery()) return
    if (!changesPayloadSchema.safeParse(value).success) return
    client.setQueryData(key, value)
    // Live writes bypass QueryCache.onSettled. A synchronous cache listener
    // may itself have replaced the query or started another local fetch.
    if (token === generation && query === idleQuery()) settleChangesRead(null, query)
  }
  const release = subscribeLiveRead(input, receiver(generation))
  const unsubscribe = cache.subscribe(event => {
    if (event.query.queryHash !== hash) return
    const next = idleQuery()
    if (next === eligible) return
    eligible = next
    ++generation
    if (next) release.rotateChanges(receiver(generation))
  })
  return () => { ++generation; unsubscribe(); release() }
}

/**
 * Initial reads/mutations stay in QueryClient; only explicitly recurring demand is shared.
 *
 * `merge` is the hook for a cache whose snapshots must pass a fence before they are written (the
 * runs index, `runs-index-sync.ts`): it turns the shared read's value into the value to cache.
 * Pass a stable function: a new one resubscribes the read.
 */
export function useLiveRead(
  path: string | undefined,
  key: readonly unknown[],
  intervalMs: number | false,
  merge?: (value: unknown, client: QueryClient) => unknown,
): void {
  const client = useQueryClient()
  const signature = JSON.stringify(key)
  const stableKey = useMemo(() => JSON.parse(signature) as unknown[], [signature])
  useEffect(() => {
    if (!path || intervalMs === false) return
    if (!merge && stableKey.length === 4 && stableKey[1] === 'runs' && stableKey[2] === 'changes') {
      return subscribeChanges(client, stableKey, { path, intervalMs })
    }
    let active = true
    const release = subscribeLiveRead({ path, intervalMs }, (value, error) => {
      if (error) return
      // A stale document-local request must not overwrite the owner's newer snapshot.
      void client.cancelQueries({ queryKey: stableKey, exact: true }).then(() => {
        if (!active) return
        client.setQueryData(stableKey, merge ? merge(value, client) : value)
      })
    })
    return () => { active = false; release() }
  }, [client, path, stableKey, intervalMs, merge])
}

import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'

import { isHostPrefixed } from '@/lib/host-context'
import { settleChangesRead } from './changes-read-error'
import { ApiError } from './client'
import {
  getHostConnectionSnapshot,
  installHostOnlineManager,
  isHostGatewayOfflineError,
  subscribeHostConnection,
} from './host-connection'
import { settleProjectRuns } from './project-runs'
import { hostsRunsIndexSync } from './runs-index-sync'

/**
 * Query defaults for stream-patched local state. Reconcile from authoritative HTTP snapshots;
 * external forge state and cold indexes use their explicit recheck policies.
 */
export function createQueryClient(): QueryClient {
  installHostOnlineManager()
  const client = new QueryClient({
    queryCache: new QueryCache({
      onSettled(data, error, query) {
        settleProjectRuns(data, error, query)
        settleChangesRead(error, query)
      },
    }),
    mutationCache: new MutationCache({
      onError(error) {
        // Every failed remote-host mutation passes through here: queue one held slice read of that
        // host so any authoritative change made elsewhere while the action was in flight wins.
        if (!isHostPrefixed() && error instanceof ApiError && error.hostId) {
          void hostsRunsIndexSync(client).reconcileHosts([error.hostId], { hold: true })
        }
      },
    }),
    defaultOptions: {
      queries: {
        // No polling. The stream says when something changed.
        refetchInterval: false,
        // Long, not Infinity: a tab focus or a mount after five minutes of a dead stream should
        // still land on the truth. Step 3.2 replaces "eventually" with "on reconnect".
        staleTime: 5 * 60_000,
        gcTime: 30 * 60_000,
        // The reconnect/refetch path is Step 3.2's, and it is explicit. These would fire it at
        // arbitrary moments instead.
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        // The server is a process on this machine: a request either answers or the server is
        // down, and three silent retries only delay saying so. A 4xx is never worth retrying —
        // it is the server's considered answer.
        retry: (failureCount, error) => {
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false
          return failureCount < 1
        },
      },
      mutations: {
        // Mutations act (cancel, delete, start). Replaying one that may have landed is worse
        // than reporting the failure. Under a host prefix, `networkMode: 'always'` fails at
        // once with the host's error state instead of queueing silently while the remote host
        // is offline; at the local root TanStack Query's default `'online'` mode stays unchanged.
        ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
        retry: false,
      },
    },
  })

  // Keep host-scoped queries out of error states across remote-host offline transitions and
  // refresh them once on recovery without per-component offline logic.
  const baseMount = client.mount.bind(client)
  const baseUnmount = client.unmount.bind(client)
  let mountCount = 0
  let unsubscribeHost: (() => void) | null = null

  client.mount = () => {
    baseMount()
    mountCount += 1
    if (mountCount !== 1) return
    let wasOffline = getHostConnectionSnapshot().offline
    unsubscribeHost = subscribeHostConnection(() => {
      const { hostId, offline } = getHostConnectionSnapshot()
      if (hostId === null) {
        wasOffline = false
        return
      }
      if (!wasOffline && offline) {
        for (const query of client.getQueryCache().getAll()) {
          if (query.options.networkMode === 'always') continue
          if (query.state.fetchStatus === 'fetching') {
            void query.cancel({ revert: true })
          } else if (
            query.state.status === 'error' &&
            query.state.data !== undefined &&
            isHostGatewayOfflineError(query.state.error)
          ) {
            query.setState({ status: 'success', error: null, fetchStatus: 'idle' })
          }
        }
      } else if (wasOffline && !offline) {
        // Paused queries already resumed via `onlineManager.setOnline(true)`; `cancelRefetch: false`
        // deduplicates onto them while refetching idle active host-scoped queries once.
        void client.invalidateQueries(
          { predicate: (query) => query.options.networkMode !== 'always' },
          { cancelRefetch: false },
        )
      }
      wasOffline = offline
    })
  }

  client.unmount = () => {
    mountCount = Math.max(0, mountCount - 1)
    if (mountCount === 0) {
      unsubscribeHost?.()
      unsubscribeHost = null
    }
    baseUnmount()
  }

  return client
}

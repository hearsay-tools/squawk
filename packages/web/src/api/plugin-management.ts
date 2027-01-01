import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PluginOperation, PluginOperationRequest } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { readOperation, startOperation, usePackageTarget } from './package-target'
import { cez, init, unwrap } from './client-core'

/** The installed plugins of this server and the operation that changes them (spec 2026-12-25-plugin-marketplace § HTTP routes). */

const INSTALLED_KEY = ['workspace', 'plugins', 'installed'] as const
const OPERATION_KEY = ['workspace', 'plugins', 'operation'] as const

const INSTALLED_POLL_MS = 30_000
/** How soon the page has the list again after a server that restarts. */
const FAILED_POLL_MS = 5_000
const RUNNING_POLL_MS = 1_000
/** How soon the page sees an operation that another tab started. */
const IDLE_POLL_MS = 5_000

/** The installed list. A command on the host can change it at any time, so it is read again while `watch` is on, and after a read that failed. */
export function usePluginsInstalled(watch: boolean) {
  return useQuery({
    queryKey: INSTALLED_KEY,
    queryFn: async ({ signal }) => unwrap(await cez.api.v1.plugins.installed.$get({}, init({ signal })), '/plugins/installed'),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: liveRefetchInterval(({ state }: { state: { status: string } }) => state.status === 'error' ? FAILED_POLL_MS : watch && INSTALLED_POLL_MS),
  })
}

/** The running or last operation of the server, null when there is none. No event carries it. */
export function usePluginOperation(enabled: boolean) {
  const target = usePackageTarget()
  return useQuery({
    queryKey: target ? [...target.key, 'operation'] : OPERATION_KEY,
    ...(target && { gcTime: 0 }),
    queryFn: async ({ signal }): Promise<PluginOperation | null> =>
      target ? readOperation(target, signal) : unwrap(await cez.api.v1.plugins.operations.current.$get({}, init({ signal })), '/plugins/operations/current'),
    enabled,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: ({ state }) => state.data?.state === 'running' ? RUNNING_POLL_MS : IDLE_POLL_MS,
  })
}

/** Starts an operation. An older read of the operation never lands after its answer. */
export function useStartPluginOperation({ onStarted, onRefused }: {
  onStarted: (operation: PluginOperation) => void
  onRefused: (error: Error) => void
}) {
  const client = useQueryClient()
  const target = usePackageTarget()
  const key = target ? [...target.key, 'operation'] : OPERATION_KEY
  const dropReads = () => client.cancelQueries({ queryKey: key })
  return useMutation({
    mutationFn: async (request: PluginOperationRequest): Promise<PluginOperation> =>
      target ? startOperation(target, request) : unwrap(await cez.api.v1.plugins.operations.$post({ json: request }), '/plugins/operations'),
    // A request that waits for the network would run later, unseen.
    networkMode: 'always',
    retry: false,
    ...(target && { gcTime: 0 }),
    onMutate: dropReads,
    onSuccess: async operation => {
      await dropReads()
      onStarted(operation)
      if (!target || client.getQueryState(key)) client.setQueryData(key, operation)
    },
    onError: error => {
      onRefused(error)
      void client.invalidateQueries({ queryKey: key })
    },
  })
}

/** Reads the installed list again. A read from before the change never lands after it. */
export function useRefreshPluginsInstalled(): () => void {
  const client = useQueryClient()
  const target = usePackageTarget()
  if (target) return target.refresh
  return () => { void client.cancelQueries({ queryKey: INSTALLED_KEY }).then(() => client.invalidateQueries({ queryKey: INSTALLED_KEY })) }
}

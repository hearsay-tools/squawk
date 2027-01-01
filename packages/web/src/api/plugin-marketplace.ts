import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PluginMarketplaceResponse } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { mainOptions, packages, remoteBinding, usePackageTarget, type PackageTarget } from './package-target'
import { mainCez, cez, init, unwrap, type ReadOptions } from './client-core'

/** The plugin list of this server (spec 2026-12-25-plugin-marketplace § HTTP routes). */
async function getPluginMarketplace(query: string, refresh: boolean, target: PackageTarget | null, opts?: ReadOptions): Promise<PluginMarketplaceResponse> {
  const search = { ...(query === '' ? {} : { q: query }), ...(refresh ? { refresh: '1' as const } : {}) }
  if (target?.host.id === 'local') return unwrap(await mainCez.api.v1.plugins.marketplace.$get({ query: search }, mainOptions(target.generation, opts?.signal)), '/plugins/marketplace')
  if (target) {
    const { param, query: binding } = remoteBinding(target)
    return unwrap(await packages.marketplace.$get({ param, query: { ...binding, ...search } }, init(opts)), '/packages/marketplace')
  }
  return unwrap(await cez.api.v1.plugins.marketplace.$get({ query: search }, init(opts)), '/plugins/marketplace')
}

const REFRESH_POLL_MS = 2_000
/** The shortest wait for a source's next try, also when this clock is ahead of the server's. */
const RETRY_POLL_MIN_MS = 5_000

/**
 * When the page asks again: soon while the server still reads a source, and at the next try of a
 * source that gave no answer, because the server tries only on a request.
 */
export function marketplacePollDelay(answer: PluginMarketplaceResponse | undefined, now: number): number | false {
  if (!answer) return false
  const sources = Object.values(answer.sources)
  if (sources.some(source => source.refreshing)) return REFRESH_POLL_MS
  const tries = sources.flatMap(({ retryAt }) => retryAt === null ? [] : [Date.parse(retryAt) - now])
  return tries.length === 0 ? false : Math.max(RETRY_POLL_MIN_MS, Math.min(...tries))
}

const marketplaceKey = (query: string, target: PackageTarget | null) => [...(target?.key ?? ['workspace', 'plugins']), 'marketplace', query] as const

/** The list for one query. The list of the query before it stays until the answer arrives. */
export function usePluginMarketplace(query: string) {
  const target = usePackageTarget()
  return useQuery({
    ...(target && { gcTime: 0, retry: false }),
    queryKey: marketplaceKey(query, target),
    queryFn: ({ signal }) => getPluginMarketplace(query, false, target, { signal }),
    // The server holds the saved answers and knows their age.
    staleTime: 0,
    placeholderData: keepPreviousData,
    refetchInterval: liveRefetchInterval(({ state }: { state: { data?: PluginMarketplaceResponse | undefined } }) => marketplacePollDelay(state.data, Date.now())),
  })
}

/** Read both sources again now. A source with a rate limit stays paused. */
export function useRetryPluginMarketplace() {
  const client = useQueryClient()
  const target = usePackageTarget()
  return useMutation({
    ...(target && { gcTime: 0, networkMode: 'always' }),
    mutationFn: (query: string) => getPluginMarketplace(query, true, target),
    onSuccess: (answer, query) => {
      const key = marketplaceKey(query, target)
      if (!target || client.getQueryState(key)) client.setQueryData(key, answer)
    },
  })
}

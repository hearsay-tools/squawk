import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PluginMarketplaceResponse } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { cez, init, unwrap, type ReadOptions } from './client-core'

/** The plugin list of this server (spec 2026-12-25-plugin-marketplace § HTTP routes). */
async function getPluginMarketplace(query: string, refresh: boolean, opts?: ReadOptions): Promise<PluginMarketplaceResponse> {
  const search = { ...(query === '' ? {} : { q: query }), ...(refresh ? { refresh: '1' } : {}) }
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

const marketplaceKey = (query: string) => ['workspace', 'plugins', 'marketplace', query] as const

/** The list for one query. The list of the query before it stays until the answer arrives. */
export function usePluginMarketplace(query: string) {
  return useQuery({
    queryKey: marketplaceKey(query),
    queryFn: ({ signal }) => getPluginMarketplace(query, false, { signal }),
    // The server holds the saved answers and knows their age.
    staleTime: 0,
    placeholderData: keepPreviousData,
    refetchInterval: liveRefetchInterval(({ state }: { state: { data?: PluginMarketplaceResponse | undefined } }) => marketplacePollDelay(state.data, Date.now())),
  })
}

/** Read both sources again now. A source with a rate limit stays paused. */
export function useRetryPluginMarketplace() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (query: string) => getPluginMarketplace(query, true),
    onSuccess: (answer, query) => { client.setQueryData(marketplaceKey(query), answer) },
  })
}

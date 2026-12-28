import { githubAccessLost, githubPoll, githubPagesPoll, githubSync } from './github-sync'
import { useEffect, useMemo } from 'react'
import { queryOptions, useInfiniteQuery, useQueries, useQuery, useQueryClient, type InfiniteData, type QueryClient, type QueryFilters, type QueryFunctionContext } from '@tanstack/react-query'
import { REFERENCE_STATUS_MAX } from '@open-mercato/cezar-api-client/contract/github'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { GithubChecksData, GithubData, GithubRefStatusData } from '@open-mercato/cezar-api-client'
import { isCockpitE2e } from '@/lib/e2e-mode'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { subscribeLiveRead, useLiveRead } from './live-reads'
import { useProjectScope } from './project-scope-context'
import {
  refStatusKey,
  useReferenceLookup,
  type ReferenceStatusLookup,
  type ReferenceStatusRequest,
} from './reference-status'
import {
  flattenGithubPages,
  GITHUB_PAGE_SIZE,
  nextGithubPageParam,
  reconcileGithubHead,
  type GithubPageParam,
} from './github-pages'
import { queryKeys } from './query-keys'
import { useHealth } from './queries-workspace'
import {
  ApiError,
  getGithub,
  getGithubChecks,
  getGithubCommentCounts,
  getGithubComments,
  getGithubItem,
  getGithubPrChanges,
  getCardThreads,
  getGithubPrFacts,
  getGithubRefStatus,
  getGithubSearch,
} from './client'

/** GitHub edits produce no Squawk events (#152). The owner-approved polling exception
 * refreshes mounted, foreground lists every minute; unmounted queries have no timer.
 * Revisit after the server cooldown asks for a stored answer and its refresh status.
 * Explicit Refresh remains the only list-cache bypass. */
export function useGithub(params: { limit?: number | undefined } = {}, enabled = true) {
  const key = queryKeys.github(params)
  useLiveRead(`/api/v1/p/${queryScope()}/github${params.limit === undefined ? '' : `?limit=${params.limit}`}`, key, liveRefetchInterval(enabled ? 60_000 : false))
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => getGithub({ limit: params.limit }, { signal }),
    enabled,
    staleTime: 20_000,
    refetchInterval: githubPoll,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  })
}

/**
 * The GitHub list for an EXPLICIT project scope — the sidebar's and the filter screen's read of
 * the very cache entry `useGithub` fills for the routed view.
 */
export function useProjectGithub(scope: string, params: { limit?: number | undefined } = {}, enabled = true) {
  return useQuery({
    queryKey: [scope, 'github', params.limit ?? null] as const,
    queryFn: ({ signal }) => getGithub({ limit: params.limit, projectId: scope }, { signal }),
    enabled,
    staleTime: 20_000,
    refetchInterval: githubPoll,
    refetchOnWindowFocus: true,
  })
}

type GithubPages = InfiniteData<GithubData, GithubPageParam>

/** A later page GitHub could not serve. The server degrades in the payload (`available: false`,
 *  HTTP 200), which as a page would end the list with no way on: thrown instead, it surfaces as
 *  the failed page whose Retry asks for the same cursor again. */
class GithubPageUnavailableError extends Error {}

/** The options both readers of one paged list share, so either can start the query. */
function githubPagesOptions(key: readonly unknown[], pageSize: number, projectId?: string) {
  return {
    queryKey: key,
    initialPageParam: {} as GithubPageParam,
    queryFn: async ({ pageParam, signal }: { pageParam: GithubPageParam; signal: AbortSignal }) => {
      const page = await getGithub({ limit: pageSize, ...pageParam, ...(projectId ? { projectId } : {}) }, { signal })
      // Page 1 keeps its payload: the tab's own unavailable state explains it.
      if (!page.available && !githubAccessLost(page.reason) && Object.keys(pageParam).length > 0) throw new GithubPageUnavailableError(page.reason ?? 'GitHub is unavailable.')
      return page
    },
    getNextPageParam: (last: GithubData) => nextGithubPageParam(last),
    // GitHub's own answer is not retried behind the user's back: Retry is theirs to press.
    retry: (failureCount: number, error: Error) => !(error instanceof GithubPageUnavailableError)
      && !(error instanceof ApiError && error.status >= 400 && error.status < 500) && failureCount < 1,
    staleTime: 20_000,
    refetchInterval: githubPagesPoll,
    refetchOnWindowFocus: true,
  }
}

/**
 * The GitHub tab's list, a page at a time (hearsay-tools/cezarion#1183). `pages` is the infinite
 * query (`fetchNextPage`, `hasNextPage`, errors); `data` flattens every loaded page into the
 * single-list shape the tab rendered before paging.
 */
export function useGithubPages(pageSize = GITHUB_PAGE_SIZE, enabled = true) {
  const client = useQueryClient()
  const key = queryKeys.githubPages(pageSize)
  const headKey = queryKeys.githubPagesHead(pageSize)
  useLiveRead(`/api/v1/p/${queryScope()}/github?limit=${pageSize}`, headKey, liveRefetchInterval(enabled ? 60_000 : false))
  const pages = useInfiniteQuery({ ...githubPagesOptions(key, pageSize), enabled, refetchIntervalInBackground: false })
  // Observes what the live read writes; never fetches on its own.
  const head = useQuery({
    queryKey: headKey,
    queryFn: ({ signal }) => getGithub({ limit: pageSize }, { signal }),
    enabled: false,
    staleTime: Infinity,
  })
  const { refetch } = pages
  useEffect(() => {
    // A cached live head predating a poll or explicit refresh is not a new observation.
    const snapshot = client.getQueryState<GithubPages>(key)
    if (!head.data || !head.isFetchedAfterMount || head.dataUpdatedAt <= (snapshot?.dataUpdatedAt ?? 0)) return
    const current = snapshot?.data
    if (!current || current.pages.length === 0) return
    const next = reconcileGithubHead(current.pages, head.data)
    if (next === 'refetch') void refetch()
    else client.setQueryData<GithubPages>(key, { ...current, pages: next })
    // `head.dataUpdatedAt` alone decides when a new head arrived.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, head.dataUpdatedAt, refetch])

  const data = useMemo(() => flattenGithubPages(pages.data?.pages ?? []), [pages.data])
  return { pages, data }
}

/**
 * The paged list for an EXPLICIT project scope: the sidebar's and the filter screen's read of the
 * cache entry `useGithubPages` fills for the routed view.
 */
export function useProjectGithubPages(scope: string, pageSize = GITHUB_PAGE_SIZE, enabled = true) {
  const pages = useInfiniteQuery({ ...githubPagesOptions([scope, 'github', 'pages', pageSize] as const, pageSize, scope), enabled })
  const data = useMemo(() => flattenGithubPages(pages.data?.pages ?? []), [pages.data])
  return { pages, data }
}

/**
 * Deferred comment counts (hearsay-tools/cezarion#1183), one request per group of row numbers.
 */
export function useGithubCommentCounts(kind: 'issue' | 'pr', groups: readonly (readonly number[])[], enabled = true) {
  return useGithubCountBatches(kind, groups, enabled).counts
}

export function useGithubCountBatches(kind: 'issue' | 'pr', groups: readonly (readonly number[])[], enabled = true) {
  const results = useQueries({
    queries: groups.filter((numbers) => numbers.length > 0).map((numbers) => ({
      queryKey: queryKeys.githubCommentCounts(kind, numbers),
      queryFn: ({ signal, client, queryKey }: QueryFunctionContext) => getGithubCommentCounts(kind, numbers, { refresh: client.getQueryState(queryKey)?.isInvalidated === true }, { signal }),
      enabled,
      staleTime: 20_000,
      refetchInterval: githubPoll,
    })),
  })
  const signature = results.map((result) => result.dataUpdatedAt).join(',')
  const merged = useMemo(() => {
    const counts: Record<number, number> = {}
    for (const result of results) if (result.data?.available) Object.assign(counts, result.data.counts)
    return counts
    // `signature` changes exactly when an answer does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])
  return { counts: merged, sync: enabled ? githubSync(...results.map(result => result.data)) : undefined }
}

/** `useGithubSearch` for an explicit scope (see `useProjectGithub`); shares its cache entry. */
export function useProjectGithubSearch(scope: string, kind: 'issue' | 'pr', query: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.githubSearch(kind, query, scope),
    queryFn: ({ signal, client, queryKey }) => getGithubSearch(kind, query, { refresh: client.getQueryState(queryKey)?.isInvalidated === true, projectId: scope }, { signal }),
    enabled: enabled && query.trim() !== '',
    staleTime: 20_000,
    refetchInterval: githubPoll,
  })
}

/** Lazy PR checks glyphs (`/api/github/checks`, #664). */
export function useGithubChecks(prNumbers: number[], enabled = true) {
  return useQuery(githubChecksOptions(prNumbers, enabled))
}

type ChecksSeed = { data: GithubChecksData; updatedAt: number; refresh: boolean; revalidate: boolean }

export function githubChecksOptions(prNumbers: number[], enabled = true, seed?: ChecksSeed) {
  const key = queryKeys.githubChecks(prNumbers)
  return queryOptions({
    // An older cached subset must not mask the answer from the batch we just split.
    queryKey: seed ? [...key, seed.updatedAt] as const : key,
    initialData: () => seed?.data,
    initialDataUpdatedAt: () => seed?.updatedAt,
    refetchOnMount: seed ? (seed.refresh || seed.revalidate) && 'always' : true,
    queryFn: ({ signal, client, queryKey }) => {
      const state = client.getQueryState(queryKey)
      const refresh = state?.isInvalidated === true || (seed?.refresh === true && state?.dataUpdateCount === 0)
      return getGithubChecks(prNumbers, { signal, refresh })
    },
    enabled: enabled && prNumbers.length > 0,
    staleTime: 20_000,
    refetchInterval: githubPoll,
  })
}

/** Cross-state search (`/api/github/search`, #730). */
export function useGithubSearch(kind: 'issue' | 'pr', query: string, enabled = true) {
  return useProjectGithubSearch(queryScope(), kind, query, enabled)
}

type ReferenceBucket = { hostId?: string | undefined; projectId: string; prs: Set<number>; issues: Set<number> }

function groupReferences(refs: readonly ReferenceStatusRequest[]) {
  const byOwner = new Map<string, ReferenceBucket>()
  for (const ref of refs) {
    const ownerKey = ref.hostId === undefined ? ref.projectId : `host:${ref.hostId}\u0000${ref.projectId}`
    const bucket = byOwner.get(ownerKey) ?? {
      ...(ref.hostId === undefined ? {} : { hostId: ref.hostId }),
      projectId: ref.projectId,
      prs: new Set<number>(),
      issues: new Set<number>(),
    }
    bucket[ref.kind === 'PR' ? 'prs' : 'issues'].add(ref.number)
    byOwner.set(ownerKey, bucket)
  }
  return [...byOwner.values()]
}

/** A long history contributes only its newest numbers, before other surfaces add theirs. */
export function newestReferences(refs: readonly ReferenceStatusRequest[]): readonly ReferenceStatusRequest[] {
  if (refs.length <= REFERENCE_STATUS_MAX) return refs
  const newest = (numbers: Set<number>) => [...numbers].sort((a, b) => b - a).slice(0, REFERENCE_STATUS_MAX)
  return groupReferences(refs).flatMap(({ prs, issues, ...owner }) => [
    ...newest(prs).map(number => ({ ...owner, kind: 'PR' as const, number })),
    ...newest(issues).map(number => ({ ...owner, kind: 'Issue' as const, number })),
  ])
}

/** Each kind has its own cap. Fill the newest batch first so paging in older items keeps full
 *  batches and their query keys. Within each batch the API gets the numbers in ascending order. */
function referenceBatches({ prs, issues, ...owner }: ReferenceBucket) {
  const descending = (numbers: Set<number>) => [...numbers].sort((a, b) => b - a)
  const pulls = descending(prs)
  const tickets = descending(issues)
  const batches = []
  for (let i = 0; i < Math.max(prs.size, issues.size); i += REFERENCE_STATUS_MAX) {
    const end = i + REFERENCE_STATUS_MAX
    batches.push({ ...owner, prs: pulls.slice(i, end).reverse(), issues: tickets.slice(i, end).reverse() })
  }
  return batches
}

/**
 * The project a surface's references belong to, named the way the REST of the cockpit names it.
 */
export function useReferenceProjectId(): string | undefined {
  const scope = useProjectScope()
  const health = useHealth()
  return scope.projectId ?? health.data?.bootProject ?? undefined
}

const REF_STATUS_FALLBACK_MS = 5 * 60_000

export function refStatusRecheckAfter(data: GithubRefStatusData | undefined): number | null {
  if (!data) return REF_STATUS_FALLBACK_MS
  return data.recheckAfterMs
}

// A failed fetch also sets isInvalidated. Mark only the active batches that Refresh
// starts now, not a later retry, poll, focus read or mount of the same query.
const forcedBatches = new WeakSet<readonly unknown[]>()

export function refreshGithubReaders(client: QueryClient, filters: QueryFilters) {
  const active = { ...filters, type: 'active' as const }
  const batches = client.getQueryCache().findAll(active).filter(query => query.queryKey[2] === 'ref-status')
  for (const batch of batches) forcedBatches.add(batch.queryKey)
  try {
    return client.invalidateQueries(active)
  } finally {
    // Invalidation starts the readers synchronously. A paused reader must not keep the flag.
    for (const batch of batches) forcedBatches.delete(batch.queryKey)
  }
}

/**
 * Status for every PR/issue chip on screen, in bounded batches per project.
 */
export function useReferenceStatuses(
  refs: readonly ReferenceStatusRequest[],
  enabled = true,
): ReferenceStatusLookup {
  const signature = refs
    .map(refStatusKey)
    .sort()
    .join('|')
  const groups = useMemo(() => {
    return groupReferences(refs).flatMap(referenceBatches)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `signature` IS the content of `refs`
  }, [signature])

  const results = useQueries({
    combine: answers => answers.map(({ data, error }) => ({ data, error })),
    queries: groups.map((group) => ({
      queryKey: queryKeys.githubRefStatus(group.projectId, group.prs, group.issues, group.hostId),
      queryFn: ({ signal, queryKey }: QueryFunctionContext) =>
        getGithubRefStatus(
          group.projectId,
          { prs: group.prs, issues: group.issues, refresh: forcedBatches.delete(queryKey) },
          { signal, ...(group.hostId === undefined ? {} : { hostId: group.hostId }) },
        ),
      // A retired batch must not mask a newer answer when the visible set changes back.
      gcTime: 0,
      enabled: enabled && group.prs.length + group.issues.length > 0,
      staleTime: (query: { state: { data?: GithubRefStatusData | undefined } }) =>
        refStatusRecheckAfter(query.state.data) ?? Infinity,
      refetchInterval: (query: { state: { data?: GithubRefStatusData | undefined } }) =>
        githubPoll(query) || (group.hostId !== undefined && enabled && !isCockpitE2e()
          ? liveRefetchInterval(refStatusRecheckAfter(query.state.data) ?? false) : false),
      refetchOnWindowFocus: true,
    })),
  })

  const referenceClient = useQueryClient()
  const readsSignature = JSON.stringify(
    groups.flatMap((group, index) =>
      group.hostId === undefined
        ? [{ projectId: group.projectId, prs: group.prs, issues: group.issues, interval: refStatusRecheckAfter(results[index]?.data) ?? false }]
        : []),
  )
  useEffect(() => {
    if (!enabled || isCockpitE2e()) return
    let active = true
    const demands = JSON.parse(readsSignature) as Array<{ projectId: string; prs: number[]; issues: number[]; interval: number | false }>
    const releases = demands.filter(group => group.interval !== false).map(group => {
      const params = new URLSearchParams()
      if (group.prs.length) params.set('prs', group.prs.join(','))
      if (group.issues.length) params.set('issues', group.issues.join(','))
      const key = queryKeys.githubRefStatus(group.projectId, group.prs, group.issues)
      return subscribeLiveRead({ path: `/api/v1/p/${group.projectId}/github/ref-status?${params}`, intervalMs: group.interval as number }, (value, error) => {
        if (error) return
        // A document-local refetch must not overwrite the newer shared snapshot.
        void referenceClient.cancelQueries({ queryKey: key, exact: true }).then(() => {
          if (active) referenceClient.setQueryData(key, value)
        })
      })
    })
    return () => { active = false; for (const release of releases) release() }
  }, [enabled, readsSignature, referenceClient])

  return useReferenceLookup(groups, results)
}

/** The comment thread for one issue/PR (`/api/github/comments/…`, #499). */
export function useGithubComments(kind: 'issue' | 'pr', number: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.githubComments(kind, number),
    queryFn: ({ signal, client, queryKey }) => getGithubComments(kind, number, { refresh: client.getQueryState(queryKey)?.isInvalidated === true }, { signal }),
    enabled,
    staleTime: 20_000,
    refetchInterval: githubPoll,
  })
}

/** One issue/PR for a task's item tab (#692). */
export function useGithubItem(kind: 'issue' | 'pr', number: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.githubItem(kind, number),
    queryFn: ({ signal }) => getGithubItem(kind, number, {}, { signal }),
    enabled,
    staleTime: 20_000,
    refetchInterval: githubPoll,
  })
}

export function useGithubPrChanges(number: number | undefined) {
  return useQuery({
    queryKey: queryKeys.githubPrChanges(number ?? 0),
    queryFn: ({ signal }) => getGithubPrChanges(number as number, {}, { signal }),
    enabled: number !== undefined,
    staleTime: 20_000,
    refetchInterval: githubPoll,
    retry: false,
  })
}

/** The live facts of a merge card. A read after an invalidation bypasses the server's cache. */
export function useGithubPrFacts(number: number | undefined, projectId?: string | undefined) {
  return useQuery({
    queryKey: queryKeys.githubPrFacts(number ?? 0, projectId),
    queryFn: ({ signal, client, queryKey }) => getGithubPrFacts(number!, { projectId, refresh: client.getQueryState(queryKey)?.isInvalidated === true }, { signal }),
    enabled: number !== undefined,
    staleTime: 20_000,
    refetchInterval: githubPoll,
    retry: false,
  })
}

/** The live threads of a `review_threads` card. A read after an invalidation bypasses the server's cache. */
export function useCardThreads(
  address: { projectId?: string | undefined; runId: string; hostId?: string | undefined },
  { id, updatedAt }: { id: string; updatedAt: string },
) {
  return useQuery({
    queryKey: queryKeys.cardThreads(address, id, updatedAt),
    queryFn: ({ signal, client, queryKey }) => getCardThreads(address, id, { refresh: client.getQueryState(queryKey)?.isInvalidated === true }, { signal }),
    staleTime: 20_000,
    refetchInterval: githubPoll,
    retry: false,
  })
}

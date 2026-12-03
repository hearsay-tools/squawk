import { useReportsLive } from './reports-live'
import { useEffect, useMemo, useState } from 'react'
import { hashKey, useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { reportsResponseSchema, REPORTS_QUERY_MAX, type Report } from '@open-mercato/cezar-api-client/contract/reports'
import { useReportsAvailability } from '@/lib/capabilities'
import { cez, unwrap, init } from './client'

export async function getReports(projectId: string, q: string, before?: string, signal?: AbortSignal, runId?: string) {
  const response = await cez.api.v1.p[':projectId'].reports.$get({
    param: { projectId }, query: { q: q.slice(0, REPORTS_QUERY_MAX), ...(before ? { before } : {}), ...(runId ? { runId } : {}) },
  }, init(signal ? { signal } : undefined))
  return reportsResponseSchema.parse(await unwrap(response, '/reports'))
}

/** Narrows the shelf to one task's reports. `enabled: false` sends no request and demands no topic. */
export interface ReportsFilter { runId?: string; enabled?: boolean }

const reportsQueryKey = (scope: string, q: string, runId: string | undefined) =>
  runId ? [scope, 'reports', q, { runId }] : [scope, 'reports', q]

/**
 * One report shelf. The key is `[scope, 'reports', q]`, and a task filter appends `{ runId }`:
 * index 2 stays the search text, which the live fence in `reports-live.ts` reads.
 */
export function useReports(q: string, filter: ReportsFilter = {}) {
  const { runId, enabled = true } = filter
  const scope = queryScope()
  const fence = useReportsLive(scope, enabled)
  return useInfiniteQuery({
    queryKey: reportsQueryKey(scope, q, runId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fence.read(q, () => getReports(scope, q, pageParam, signal, runId)),
    getNextPageParam: page => page.nextCursor ?? undefined,
    staleTime: 0,
    refetchOnWindowFocus: true,
    enabled,
  })
}

/** `success` only when the last read from the server since this hook mounted succeeded, every page
 *  is read and no read is in flight or paused offline: a cached list, or one a live update patched
 *  by hand after a failed read, can miss a report published since. A failed read is `error`, never
 *  a loaded list. */
export interface TaskReports { reports: Report[]; status: 'pending' | 'success' | 'error' }

const NO_REPORTS: Report[] = []

/**
 * Every report one task published, from the Reports list and its live updates. It waits while
 * reports availability is unknown, and reads nothing when the Reports feature is absent.
 */
export function useTaskReports(runId: string): TaskReports {
  const availability = useReportsAvailability()
  const enabled = availability === 'available'
  // Before `useReports`, so it listens before the query's first read starts.
  const read = useLastReadSucceeded(reportsQueryKey(queryScope(), '', runId))
  const result = useReports('', { runId, enabled })
  const { data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = result
  useEffect(() => {
    // `fetchNextPage` ignores `enabled`: a page that lands after Reports turned absent must not page on.
    // It waits for any running read and never cancels one: a stale cached page would stay.
    if (enabled && hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage({ cancelRefetch: false })
  }, [enabled, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage])
  const reports = useMemo(() => data?.pages.flatMap(page => page.reports) ?? NO_REPORTS, [data])
  if (availability === 'absent') return { reports: NO_REPORTS, status: 'success' }
  if (availability === 'unknown') return { reports: NO_REPORTS, status: 'pending' }
  if (result.isError) return { reports, status: 'error' }
  if (result.isPending || result.fetchStatus !== 'idle' || !read || hasNextPage) return { reports, status: 'pending' }
  return { reports, status: 'success' }
}

/** Whether the last read of the whole list `queryKey` names, from its first page, succeeded since
 *  mount. A read of a further page appends to what is there, so it proves nothing on its own; a cache
 *  write by hand (`setQueryData`, as the live fence's metadata patch) is no read at all. */
function useLastReadSucceeded(queryKey: readonly unknown[]): boolean {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const [last, setLast] = useState<{ hash: string; ok: boolean } | null>(null)
  useEffect(() => {
    let whole = false
    return client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.query.queryHash !== hash) return
      const { action } = event
      if (action.type === 'fetch') {
        whole = !action.meta?.fetchMore
        if (whole) setLast({ hash, ok: false })
      } else if (action.type === 'success' && !action.manual && whole) setLast({ hash, ok: true })
      // A further page's failure leaves the whole-list read standing: the query's error holds the
      // list until that page's retry succeeds.
      else if (action.type === 'error' && whole) setLast({ hash, ok: false })
    })
  }, [client, hash])
  return last?.hash === hash && last.ok
}

import { useReportsLive } from './reports-live'
import { useEffect, useMemo } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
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

/**
 * One report shelf. The key is `[scope, 'reports', q]`, and a task filter appends `{ runId }`:
 * index 2 stays the search text, which the live fence in `reports-live.ts` reads.
 */
export function useReports(q: string, filter: ReportsFilter = {}) {
  const { runId, enabled = true } = filter
  const scope = queryScope()
  const fence = useReportsLive(scope, enabled)
  return useInfiniteQuery({
    queryKey: runId ? [scope, 'reports', q, { runId }] : [scope, 'reports', q],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fence.read(q, () => getReports(scope, q, pageParam, signal, runId)),
    getNextPageParam: page => page.nextCursor ?? undefined,
    staleTime: 0,
    refetchOnWindowFocus: true,
    enabled,
  })
}

/** `success` only after a read answered since this hook mounted, with every page read and no read
 *  in flight or paused offline: a cached list can miss a report published after it was cached. A
 *  failed read is `error`, never a loaded list. */
export interface TaskReports { reports: Report[]; status: 'pending' | 'success' | 'error' }

const NO_REPORTS: Report[] = []

/**
 * Every report one task published, from the Reports list and its live updates. It waits while
 * reports availability is unknown, and reads nothing when the Reports feature is absent.
 */
export function useTaskReports(runId: string): TaskReports {
  const availability = useReportsAvailability()
  const enabled = availability === 'available'
  const result = useReports('', { runId, enabled })
  const { data, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = result
  useEffect(() => {
    // `fetchNextPage` ignores `enabled`: a page that lands after Reports turned absent must not page on.
    if (enabled && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage()
  }, [enabled, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage])
  const reports = useMemo(() => data?.pages.flatMap(page => page.reports) ?? NO_REPORTS, [data])
  if (availability === 'absent') return { reports: NO_REPORTS, status: 'success' }
  if (availability === 'unknown') return { reports: NO_REPORTS, status: 'pending' }
  if (result.isError) return { reports, status: 'error' }
  if (result.isPending || result.fetchStatus !== 'idle' || !result.isFetchedAfterMount || hasNextPage) return { reports, status: 'pending' }
  return { reports, status: 'success' }
}

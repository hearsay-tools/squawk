import { useReportsLive } from './reports-live'
import { useEffect, useMemo, useRef, useState } from 'react'
import { hashKey, useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { findReportById, reportsResponseSchema, REPORTS_QUERY_MAX, type Report } from '@open-mercato/cezar-api-client/contract/reports'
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
    // Keep the previous search's pages on screen while the next query loads within the same
    // project and task filter so typing never tears down the list or preview iframe.
    placeholderData: (previous, previousQuery) => {
      if (!previousQuery) return undefined
      const [prevScope, prevResource, , prevFilter] = previousQuery.queryKey as [
        unknown,
        unknown,
        unknown,
        { runId?: string } | undefined,
      ]
      return prevScope === scope && prevResource === 'reports' && prevFilter?.runId === runId ? previous : undefined
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
    enabled,
  })
}

/**
 * One task's reports. `status` is `success` only when the last read of the whole list from the
 * server since mount succeeded, every page is read and no read is in flight or paused offline; a
 * failed read is `error`, never a loaded list. `has` answers for the report a route names: `true`
 * when the list has it, `false` only when a whole-list read that started after the route named it
 * answered without it, and `undefined` until then (hearsay-tools/squawk#4744). A cached list, a
 * refresh, an offline wait, a live patch or a later page never answers on its own.
 */
export interface TaskReports { reports: Report[]; status: 'pending' | 'success' | 'error'; has?: boolean | undefined }

const NO_REPORTS: Report[] = []

/**
 * Every report one task published, from the Reports list and its live updates. It waits while
 * reports availability is unknown, and reads nothing when the Reports feature is absent. For a
 * `reportId` the list lacks, it reads the whole list once more and answers from that read.
 */
export function useTaskReports(runId: string, reportId?: string): TaskReports {
  const availability = useReportsAvailability()
  const enabled = availability === 'available'
  // Before `useReports`, so it counts the query's first read.
  const reads = useWholeReads(reportsQueryKey(queryScope(), '', runId))
  const named = useNamedSince(reads, reportId)
  const result = useReports('', { runId, enabled })
  const { data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, refetch } = result
  useEffect(() => {
    // `fetchNextPage` ignores `enabled`: a page that lands after Reports turned absent must not page on.
    // It waits for any running read and never cancels one: a stale cached page would stay.
    if (enabled && hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage({ cancelRefetch: false })
  }, [enabled, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage])
  const reports = useMemo(() => data?.pages.flatMap(page => page.reports) ?? NO_REPORTS, [data])
  const missing = enabled && reportId !== undefined && findReportById(reports, reportId) === undefined
  useEffect(() => {
    // A miss asks the server once: a read from before the route named the report cannot know it.
    if (missing && !isFetching && reads.started.current.count <= named) void refetch()
  }, [missing, isFetching, named, reads.started, refetch])
  if (availability === 'absent') return { reports: NO_REPORTS, status: 'success' }
  if (availability === 'unknown') return { reports: NO_REPORTS, status: 'pending' }
  if (result.isError) return { reports, status: 'error' }
  if (result.isPending || result.fetchStatus !== 'idle' || !reads.ok || hasNextPage) return { reports, status: 'pending' }
  return { reports, status: 'success', has: reportId === undefined ? undefined : !missing || (reads.answered > named ? false : undefined) }
}

/** The whole-list reads of one query since mount, numbered from 1 as they start (`started`), and
 *  the number of the last one that answered (`answered`, 0 for none) and whether the last one
 *  succeeded (`ok`). A read of a further page appends to what is there, so it is no whole read; a
 *  cache write by hand (`setQueryData`, as the live fence's metadata patch) is no read at all. */
interface WholeReads { started: { readonly current: { hash: string; count: number } }; answered: number; ok: boolean; hash: string }

function useWholeReads(queryKey: readonly unknown[]): WholeReads {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const started = useRef({ hash, count: 0 })
  const [last, setLast] = useState<{ hash: string; read: number; ok: boolean } | null>(null)
  useEffect(() => {
    const counter = started.current = { hash, count: 0 }
    let whole = false
    return client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.query.queryHash !== hash) return
      const { action } = event
      if (action.type === 'fetch') {
        whole = !action.meta?.fetchMore
        if (whole) setLast({ hash, read: ++counter.count, ok: false })
      } else if (action.type === 'success' && !action.manual && whole) setLast({ hash, read: counter.count, ok: true })
      // A further page's failure leaves the whole-list read standing: the query's error holds the
      // list until that page's retry succeeds.
      else if (action.type === 'error' && whole) setLast({ hash, read: counter.count, ok: false })
    })
  }, [client, hash])
  const current = last?.hash === hash ? last : null
  return { started, answered: current?.ok ? current.read : 0, ok: current?.ok ?? false, hash }
}

/** How many whole-list reads had started when the route named `reportId`: 0 when it named it before
 *  this query's reads began (a first visit), else the count at the change. */
function useNamedSince(reads: WholeReads, reportId: string | undefined): number {
  const [named, setNamed] = useState({ hash: reads.hash, reportId, since: 0 })
  if (named.hash !== reads.hash || named.reportId !== reportId) {
    const since = named.hash === reads.hash && reads.started.current.hash === reads.hash ? reads.started.current.count : 0
    setNamed({ hash: reads.hash, reportId, since })
  }
  return named.since
}

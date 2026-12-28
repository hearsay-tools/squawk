import { hashKey, useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { liveRefetchInterval } from '@/lib/live-refetch'
import { ApiError, getRuns } from './client'
import { projectCacheScopes } from './project-cache'
import { queryKeys } from './query-keys'
import { projectAddress } from './run-address'

const FAILED_READ_MS = 5_000

// A stream patch clears the query error, and starting Retry clears its failure reason.
// Cache settlement runs only for full reads. Keep their verdict for the query's lifetime,
// including readers that mount halfway through recovery.
type RunListQuery = Pick<Query, 'queryKey'>
const failedLists = new WeakSet<RunListQuery>()

export function settleProjectRuns(_data: unknown, error: Error | null, query: RunListQuery) {
  const key = query.queryKey
  if (key[1] !== 'runs' || key[2] !== 'list' || key.length !== 3) return
  if (error !== null) failedLists.add(query)
  else failedLists.delete(query)
}

/** A start needs a successful list read, not just a cached task. */
export function useProjectRunsForStart(projectId: string) {
  const client = useQueryClient()
  const { data, isError, failureReason, fetchStatus, refetch } = useProjectRuns(projectId, true, undefined, true)
  const query = client.getQueryCache().get(hashKey(queryKeys.runs.list(projectId)))
  const failed = isError || failureReason !== null || (query && failedLists.has(query))
  return { data, retry: failed ? () => void refetch() : null, retrying: fetchStatus !== 'idle' }
}

/** A list that could not be read is read again. The server's own no (4xx) stays, as in the query client. */
const failedRunsInterval = ({ state: { fetchFailureReason: error } }: { state: { fetchFailureReason: Error | null } }): number | false =>
  error !== null && !(error instanceof ApiError && error.status >= 400 && error.status < 500) && FAILED_READ_MS

/**
 * One project's run list by EXPLICIT id — the sidebar's per-group task lists (step 3.3), which
 * must read projects the mounted scope cannot reach. Keyed `[projectId, 'runs', 'list']`: for
 * the ACTIVE project that is the very entry `useRuns()` fills and the stream patches, so the
 * two views share one cache; for any other project it is that project's own entry, kept fresh
 * by refetch-on-expand rather than by the stream (the stream filter applies only the active
 * scope's events). `enabled: false` parks the fetch — a COLLAPSED group costs one registry
 * row, never a runs request (spec, "40 registered projects" row) — while still reading any
 * cached answer, which is what lets a collapsed group keep its attention badge.
 * `recover` is for the page that cannot work without the list: only that reader reads a failed list
 * again. The others wait for the stream and the host recovery.
 */
export function useProjectRuns<T = RunSummary[]>(projectId: string, enabled = true, select?: (runs: RunSummary[]) => T, recover = false) {
  return useQuery<RunSummary[], Error, T>({
    queryKey: queryKeys.runs.list(projectId),
    queryFn: ({ signal }) => getRuns(projectAddress({ projectId }), { signal }),
    enabled,
    ...(recover ? { refetchInterval: liveRefetchInterval(failedRunsInterval) } : {}),
    ...(select ? { select } : {}),
  })
}

/**
 * Does the project's run list have the task that just started? True as soon as a read or a live event
 * brings it. False when a read that began after this call does not have it: an answer that is on its
 * way now can be older than the task. A read that fails says nothing, and without a reader of the list
 * on the page the next one decides. The page and the caller can have the list under two names of the
 * project (`projectCacheScopes`).
 */
export async function isRunListed(client: QueryClient, projectId: string, runId: string): Promise<boolean> {
  const keys = [...new Set([projectId, ...projectCacheScopes(client, projectId)])].map((scope) => [scope, 'runs', 'list'] as const)
  const has = (runs: unknown) => (runs as RunSummary[] | undefined)?.some(({ id }) => id === runId) ?? false
  if (keys.some((queryKey) => has(client.getQueryData(queryKey)))) return true
  // `invalidateQueries` replaces a read of a list that the page shows. It lets a first read go on, so
  // that one is cancelled here. A cancel puts back the list from before the read, without the live
  // events since then: it is not for a list that has data.
  for (const queryKey of keys) if (client.getQueryData(queryKey) === undefined) await client.cancelQueries({ queryKey, exact: true })
  const hashes = new Set(keys.map((queryKey) => hashKey(queryKey)))
  const answer = new Promise<boolean>((resolve) => {
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || !hashes.has(event.query.queryHash)) return
      const listed = has(event.query.state.data)
      if (event.action.manual && !listed) return
      stop()
      resolve(listed)
    })
  })
  for (const queryKey of keys) void client.invalidateQueries({ queryKey, exact: true })
  return answer
}

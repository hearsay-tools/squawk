import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { GithubRefStatusData, HostsRunsIndexResponse, ReferenceStatus, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { ApiError } from './client-core'
import { githubAccessLost } from './github-sync'
import { HOSTS_RUNS_INDEX_QUERY_KEY, RUNS_INDEX_QUERY_KEY } from './runs-index-sync'

export interface ReferenceStatusRequest {
  hostId?: string | undefined
  projectId: string
  kind: 'PR' | 'Issue'
  number: number
}

export interface ReferenceStatusEntry {
  state: 'idle' | 'loading' | 'ready' | 'unknown' | 'unavailable'
  status?: ReferenceStatus | undefined
  reason?: string | undefined
  conflicting?: boolean | undefined
}

export type ReferenceStatusLookup = (ref: ReferenceStatusRequest) => ReferenceStatusEntry

type Group = { hostId?: string | undefined; projectId: string; prs: number[]; issues: number[] }
type Result = { data: GithubRefStatusData | undefined; error: Error | null; dataUpdatedAt: number; status: string }

export const refStatusKey = ({ hostId, projectId, kind, number }: ReferenceStatusRequest) =>
  JSON.stringify([hostId, projectId, kind, number])

// Read through the existing query, even on the first render before a surface registers.
export function indexedReference(client: QueryClient, { hostId, projectId, number }: ReferenceStatusRequest): ReferenceStatusEntry {
  const index = hostId === undefined
    ? client.getQueryData<RunsIndexResponse>(RUNS_INDEX_QUERY_KEY)
    : client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.hosts.find(host => host.id === hostId)
  const data = index?.referenceStatuses?.[projectId]
  return { state: 'idle', status: data?.prs[number] ?? data?.issues[number], conflicting: data?.conflicts?.includes(number) }
}

function accessLost(error: Error | null, reason: string | undefined) {
  if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return true
  // A missing executable is not a missing repository, even if the hint says to log in.
  return !reason?.startsWith('gh CLI not found') && githubAccessLost(reason)
}

type Paint = { entry: ReferenceStatusEntry; answered: boolean }

function chip(result: Result, number: number, previous: Paint | undefined, index: ReferenceStatusEntry): Paint {
  const { data, error } = result
  const reason = error?.message ?? (data?.available === false ? data.reason : undefined)
  if (accessLost(error, reason)) return { entry: { state: 'unavailable', reason }, answered: true }
  const fallback = previous?.answered ? previous.entry : {
    status: index.status,
    conflicting: index.conflicting ?? previous?.entry.conflicting,
  }
  if (!data?.available) {
    return { entry: { ...fallback, state: data || error ? 'unavailable' : 'loading', reason }, answered: previous?.answered ?? false }
  }
  return { entry: answeredChip(data, number, fallback, error), answered: true }
}

function answeredChip(
  data: Extract<GithubRefStatusData, { available: true }>, number: number,
  previous: Pick<ReferenceStatusEntry, 'status' | 'conflicting'>, error: Error | null,
): ReferenceStatusEntry {
  // The surface can guess the wrong kind. The repository has one number sequence.
  const status = data.prs[number] ?? data.issues[number]
  const stale = error || data.sync?.status === 'stale' || data.sync?.status === 'rate-limited'
  if (!status && !stale) return { state: 'unknown' }
  return {
    state: stale ? 'unavailable' : 'ready',
    reason: error?.message ?? data.sync?.error,
    status: status ?? previous.status,
    conflicting: data.conflicts?.includes(number) ?? previous.conflicting,
  }
}

/** Only the previous committed paint of still-mounted chips bridges a pending or failed
 * rekey. An authoritative miss is itself a paint: do not fall back to the older index. */
export function useReferenceLookup(groups: readonly Group[], results: readonly Result[]): ReferenceStatusLookup {
  const client = useQueryClient()
  const last = useRef(new Map<string, Paint>())
  const subscribe = useMemo(() => (notify: () => void) => client.getQueryCache().subscribe(notify), [client])
  const local = useSyncExternalStore(subscribe, () => groups.length ? client.getQueryData<RunsIndexResponse>(RUNS_INDEX_QUERY_KEY)?.referenceStatuses : undefined)
  const remote = useSyncExternalStore(subscribe, () => groups.length ? client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.hosts : undefined)
  const revision = results.map(result => `${result.dataUpdatedAt}:${result.status}`).join(',')
  const visible = useMemo(() => {
    const entries = new Map<string, Paint>()
    groups.forEach(({ hostId, projectId, prs, issues }, index) => {
      const add = (kind: ReferenceStatusRequest['kind'], number: number) => {
        const ref = { hostId, projectId, kind, number }
        const key = refStatusKey(ref)
        entries.set(key, chip(results[index]!, number, last.current.get(key), indexedReference(client, ref)))
      }
      for (const number of prs) add('PR', number)
      for (const number of issues) add('Issue', number)
    })
    return entries
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision tracks the query results, not the array identity
  }, [client, groups, revision, local, remote])
  useLayoutEffect(() => { last.current = visible }, [visible])
  return useMemo(() => ref => visible.get(refStatusKey(ref))?.entry ?? indexedReference(client, ref), [client, visible])
}

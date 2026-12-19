import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { replaceEqualDeep, useQueryClient, type QueryClient } from '@tanstack/react-query'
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
type Result = { data: GithubRefStatusData | undefined; error: Error | null }

export const refStatusKey = ({ hostId, projectId, kind, number }: ReferenceStatusRequest) =>
  JSON.stringify([hostId, projectId, kind, number])

// Read through the existing query, even on the first render before a surface registers.
export function indexedReference(
  client: QueryClient, { hostId, projectId, number }: ReferenceStatusRequest, previousConflict?: boolean,
): ReferenceStatusEntry {
  const index = hostId === undefined
    ? client.getQueryData<RunsIndexResponse>(RUNS_INDEX_QUERY_KEY)
    : client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.hosts.find(host => host.id === hostId)
  const data = index?.referenceStatuses?.[projectId]
  const pr = data?.prs[number]
  // Only a continuing PR can inherit an omitted conflict observation. A missing
  // row can mean the server switched accounts, not just a cold cache.
  const conflicting = pr ? data?.conflicts?.includes(number) ?? previousConflict : undefined
  return { state: 'idle', status: pr ?? data?.issues[number], conflicting }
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
  const fallback = previous?.answered ? previous.entry : index
  if (error || !data?.available) {
    return { entry: { ...fallback, state: data || error ? 'unavailable' : 'loading', reason }, answered: previous?.answered ?? false }
  }
  return { entry: answeredChip(data, number, fallback), answered: true }
}

function answeredChip(
  data: Extract<GithubRefStatusData, { available: true }>, number: number,
  previous: Pick<ReferenceStatusEntry, 'status' | 'conflicting'>,
): ReferenceStatusEntry {
  // The surface can guess the wrong kind. The repository has one number sequence.
  const status = data.prs[number] ?? data.issues[number]
  const stale = data.sync?.status === 'stale' || data.sync?.status === 'rate-limited'
  if (!status && !stale) return { state: 'unknown' }
  return {
    state: stale ? 'unavailable' : 'ready',
    reason: data.sync?.error,
    status: status ?? previous.status,
    conflicting: data.issues[number] ? undefined : data.conflicts?.includes(number) ?? previous.conflicting,
  }
}

type Index = Pick<RunsIndexResponse, 'referenceStatuses'>

// Correct only rows already in the runs index. Otherwise a chip hidden and shown
// again could restore a removed status or conflict before its next read.
function reconcileIndex<T extends Index>(index: T, group: Group, result: Result): T {
  const { projectId, prs, issues } = group
  const bucket = index.referenceStatuses?.[projectId]
  if (!bucket) return index
  const { data, error } = result
  const referenceStatuses = { ...index.referenceStatuses }
  if (accessLost(error, error?.message ?? (data?.available === false ? data.reason : undefined))) {
    delete referenceStatuses[projectId]
  } else {
    if (error || !data?.available) return index
    referenceStatuses[projectId] = correctedBucket(bucket, [...prs, ...issues], data)
  }
  return { ...index, referenceStatuses }
}

function correctedBucket(
  bucket: Index['referenceStatuses'][string], numbers: number[], data: Extract<GithubRefStatusData, { available: true }>,
) {
  const prs = { ...bucket.prs }
  const issues = { ...bucket.issues }
  const conflicts = new Set(bucket.conflicts)
  const stale = data.sync?.status === 'stale' || data.sync?.status === 'rate-limited'
  for (const n of numbers) {
    if (!prs[n] && !issues[n] && !conflicts.has(n)) continue
    if (stale && !data.prs[n] && !data.issues[n]) continue
    delete prs[n]
    delete issues[n]
    if (data.prs[n]) prs[n] = data.prs[n]
    if (data.issues[n]) issues[n] = data.issues[n]
    if (data.conflicts?.includes(n)) conflicts.add(n)
    else if (data.conflicts || !prs[n]) conflicts.delete(n)
  }
  return { prs, issues, conflicts: data.conflicts || bucket.conflicts ? [...conflicts] : undefined }
}

// A chip is not a successful runs fetch: preserve freshness, errors and invalidation.
function patchIndex<T>(client: QueryClient, queryKey: readonly string[], update: (index: T) => T) {
  const query = client.getQueryCache().find<T>({ queryKey, exact: true })
  const current = query?.state.data
  if (!query || !current) return
  const data = replaceEqualDeep(current, update(current)) as T
  if (data !== current) query.setState({ data })
}

function reconcile(client: QueryClient, group: Group, result: Result) {
  if (!result.data && !result.error) return
  if (group.hostId === undefined) {
    patchIndex<RunsIndexResponse>(client, RUNS_INDEX_QUERY_KEY, index => reconcileIndex(index, group, result))
  } else {
    patchIndex<HostsRunsIndexResponse>(client, HOSTS_RUNS_INDEX_QUERY_KEY, index => ({
      ...index, hosts: index.hosts.map(host => host.id === group.hostId ? reconcileIndex(host, group, result) : host),
    }))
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
  useLayoutEffect(() => {
    groups.forEach((group, index) => reconcile(client, group, results[index]!))
  }, [client, groups, results, local, remote])
  const visible = useMemo(() => {
    const entries = new Map<string, Paint>()
    groups.forEach(({ hostId, projectId, prs, issues }, index) => {
      const add = (kind: ReferenceStatusRequest['kind'], number: number) => {
        const ref = { hostId, projectId, kind, number }
        const key = refStatusKey(ref)
        const previous = last.current.get(key)
        entries.set(key, chip(results[index]!, number, previous, indexedReference(client, ref, previous?.entry.conflicting)))
      }
      for (const number of prs) add('PR', number)
      for (const number of issues) add('Issue', number)
    })
    return entries
    // eslint-disable-next-line react-hooks/exhaustive-deps -- local and remote signal late index updates
  }, [client, groups, results, local, remote])
  useLayoutEffect(() => { last.current = visible }, [visible])
  return useMemo(() => ref => visible.get(refStatusKey(ref))?.entry ?? indexedReference(client, ref), [client, visible])
}

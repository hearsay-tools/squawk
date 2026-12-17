import { useEffect, useRef, useState } from 'react'
import { hashKey, useQueryClient } from '@tanstack/react-query'
import type { CockpitTaskTab, CockpitTaskTabGroup } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { queryKeys } from './query-keys'
import { useCockpitTaskItems } from './queries-runs'

const NO_TAB_GROUPS: CockpitTaskTabGroup[] = []

export interface CockpitTaskTabsState {
  tabGroups: CockpitTaskTabGroup[]
  /**
   * Whether the task has the artifact `artifactId` names:
   * - `true`: matched a returned tab (`tab.id`, `tab.matchIds`, or `tab.target.artifactId`);
   * - `false`: a post-navigation read succeeded with at least one `targetKind: 'artifact'` group,
   *   every `targetKind: 'artifact'` group complete and non-truncated, and still without a match;
   * - `undefined`: no `artifactId`, no artifact provider loaded, read pending/failed, or any
   *   `targetKind: 'artifact'` group is `truncated` or `incomplete`.
   */
  hasArtifact?: boolean | undefined
}

/** Whether `tab` represents `artifactId` via its own ID, a version `matchIds` entry, or an artifact target. */
export function matchesArtifactTab(tab: CockpitTaskTab, artifactId: string): boolean {
  if (tab.id === artifactId) return true
  if (tab.matchIds?.includes(artifactId)) return true
  return tab.target.kind === 'artifact' && tab.target.artifactId === artifactId
}

/** Find the first tab group and tab matching `artifactId`. */
export function findMatchingArtifactTab(
  tabGroups: readonly CockpitTaskTabGroup[],
  artifactId: string,
): { group: CockpitTaskTabGroup; tab: CockpitTaskTab } | undefined {
  for (const group of tabGroups) {
    for (const tab of group.tabs) {
      if (matchesArtifactTab(tab, artifactId)) return { group, tab }
    }
  }
  return undefined
}

interface FreshReads {
  started: { readonly current: { hash: string; count: number } }
  answered: number
  ok: boolean
  hash: string
}

/** Counts fresh HTTP reads of `queryKey` since mount; manual cache writes are never counted as reads. */
function useFreshReads(queryKey: readonly unknown[]): FreshReads {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const started = useRef({ hash, count: 0 })
  const [last, setLast] = useState<{ hash: string; read: number; ok: boolean } | null>(null)
  useEffect(() => {
    const counter = started.current = { hash, count: 0 }
    const existing = client.getQueryCache().find({ queryKey, exact: true })
    if (existing?.state.fetchStatus === 'fetching') {
      setLast({ hash, read: ++counter.count, ok: false })
    }
    return client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.query.queryHash !== hash) return
      const { action } = event
      if (action.type === 'fetch') {
        setLast({ hash, read: ++counter.count, ok: false })
      } else if (action.type === 'success' && !action.manual) {
        setLast({ hash, read: counter.count, ok: true })
      } else if (action.type === 'error') {
        setLast({ hash, read: counter.count, ok: false })
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by stable queryKey hash
  }, [client, hash])
  const current = last?.hash === hash ? last : null
  return { started, answered: current?.ok ? current.read : 0, ok: current?.ok ?? false, hash }
}

/** How many reads had started when `artifactId` became active: 0 on first visit, else the count at the change. */
function useArtifactNamedSince(reads: FreshReads, artifactId: string | undefined): number {
  const [named, setNamed] = useState({ hash: reads.hash, artifactId, since: 0 })
  if (named.hash !== reads.hash || named.artifactId !== artifactId) {
    const since = named.hash === reads.hash && reads.started.current.hash === reads.hash ? reads.started.current.count : 0
    setNamed({ hash: reads.hash, artifactId, since })
    return since
  }
  return named.since
}

/**
 * Plugin-contributed task tab groups from `GET /runs/:id/cockpit-items`, with the general
 * fresh-read missing-target check for `/tasks/:id/report/:artifactId` routes.
 */
export function useCockpitTaskTabs(runId: string, artifactId?: string): CockpitTaskTabsState {
  const key = queryKeys.runs.cockpitItems(runId)
  // Subscribe before `useCockpitTaskItems` so the query's mount fetch is counted.
  const reads = useFreshReads(key)
  const namedSince = useArtifactNamedSince(reads, artifactId)
  const result = useCockpitTaskItems(runId)
  const { refetch } = result

  const tabGroups = result.data?.tabGroups ?? NO_TAB_GROUPS
  const artifactGroups = tabGroups.filter(group => group.targetKind === 'artifact')
  const hasArtifactProvider = artifactGroups.length > 0
  const authoritative = hasArtifactProvider && artifactGroups.every(group => !group.truncated && !group.incomplete)
  const matched = artifactId !== undefined && findMatchingArtifactTab(tabGroups, artifactId) !== undefined
  const missing = artifactId !== undefined && !matched

  useEffect(() => {
    if (!runId || !missing || !result.isSuccess || result.isFetching || !authoritative) return
    if (reads.started.current.count <= namedSince) void refetch()
  }, [runId, missing, result.isSuccess, result.isFetching, authoritative, reads.started, namedSince, refetch])

  let hasArtifact: boolean | undefined
  if (artifactId !== undefined) {
    if (matched) {
      hasArtifact = true
    } else if (!result.isError && !result.isPending && result.fetchStatus === 'idle' && reads.ok && authoritative && reads.answered > namedSince) {
      hasArtifact = false
    }
  }
  return { tabGroups, hasArtifact }
}

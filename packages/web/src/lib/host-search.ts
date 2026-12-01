import type {
  HostRunIndexEntry,
  HostSearchUnanswered,
  HostTruncatedProject,
  ProjectListEntry,
} from '@open-mercato/cezar-api-client'

import { hostStatePresentation } from '@/lib/host-state'

/**
 * Pure formatting and selection helpers for multi-host task search (`GET /api/v1/hosts/runs-search`,
 * hearsay-tools/squawk#4541).
 */

/** Plain-word reason why one saved host did not contribute results to a search. */
export function formatUnansweredHostReason(entry: Pick<HostSearchUnanswered, 'reason' | 'state'>): string {
  if (entry.reason === 'deadline') return 'timed out'
  if (entry.reason === 'error') return 'search failed'
  if (entry.state === 'connected') return 'not connected'
  if (entry.state === 'unreachable') return 'offline'
  if (entry.state === 'paused') return 'paused'
  if (entry.state === 'connecting') return 'connecting'
  if (entry.state === 'needs-node') return 'needs Node.js'
  return hostStatePresentation(entry.state).label.toLowerCase()
}

/**
 * Single plain-English line naming every saved host that did not answer a search, sorted
 * alphabetically by label. Returns `null` when every host answered and no request error occurred.
 */
export function formatUnansweredHostsText(
  unanswered: readonly HostSearchUnanswered[],
  error = false,
): string | null {
  if (error) return 'Could not search remote hosts.'
  if (unanswered.length === 0) return null
  const ordered = [...unanswered].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) || a.hostId.localeCompare(b.hostId),
  )
  const parts = ordered.map((host) => `${host.label} (${formatUnansweredHostReason(host)})`)
  return `Not searched: ${parts.join(', ')}.`
}

/** Format remote host truncated project references as `"Project (Host)"`, deduped in order. */
export function formatRemoteTruncatedLabels(
  truncated: readonly HostTruncatedProject[],
  hostLabels: ReadonlyMap<string, string>,
  projectsByHost: ReadonlyMap<string, readonly ProjectListEntry[]>,
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of truncated) {
    const key = `${item.hostId}\u0000${item.projectId}`
    if (seen.has(key)) continue
    seen.add(key)
    const projectName = projectsByHost.get(item.hostId)?.find((project) => project.id === item.projectId)?.name ?? item.projectId
    const hostLabel = hostLabels.get(item.hostId) ?? item.hostId
    out.push(`${projectName} (${hostLabel})`)
  }
  return out
}

/**
 * Return read-only remote search hits that were NOT already present in the loaded index snapshot
 * when the search answer arrived (for example archived runs beyond a host's index window).
 *
 * Computed once per search answer — never re-run on row events or `host-usage` ticks — so deleted
 * or archived index rows can never reappear as live rows and event work stays O(1).
 */
export function selectExtraHostSearchHits(
  searchRuns: readonly HostRunIndexEntry[],
  indexedRunsSnapshot: readonly HostRunIndexEntry[],
  hostFilter: readonly string[] = [],
): HostRunIndexEntry[] {
  if (searchRuns.length === 0) return []
  const indexedKeys = new Set(indexedRunsSnapshot.map((run) => `${run.hostId}\u0000${run.projectId}\u0000${run.id}`))
  const selectedHosts = hostFilter.length > 0 ? new Set(hostFilter) : null
  const seen = new Set<string>()
  const extra: HostRunIndexEntry[] = []
  for (const run of searchRuns) {
    if (run.delegation?.role === 'worker') continue
    if (selectedHosts && !selectedHosts.has(run.hostId)) continue
    const key = `${run.hostId}\u0000${run.projectId}\u0000${run.id}`
    if (indexedKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    extra.push(run)
  }
  return extra.sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt) || a.hostId.localeCompare(b.hostId) || a.id.localeCompare(b.id),
  )
}

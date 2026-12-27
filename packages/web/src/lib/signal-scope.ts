import type { HostsData, MobileProjectNav } from '@/components/mobile-projects'
import { getActiveHostId } from '@/lib/host-context'
import { sumSignals, type ProjectSignal } from '@/lib/project-signal'

/**
 * Which projects a count covers. Every attention count in the shell reads `scopedSignal`, so a
 * badge never counts tasks its destination does not list:
 * - `workspaceNeedsYou`: the open server's runs index, including on the root host.
 * - `elsewhere`: every project the project switch lists (the open server's, This server's and each
 *   connected host's) except `except`. The elsewhere chip: it opens the switch, not a task list.
 * - `otherHosts`: every project beyond the open server.
 */
export type SignalScope =
  | { kind: 'workspaceNeedsYou' }
  | { kind: 'elsewhere'; except: string | null }
  | { kind: 'otherHosts' }

/** The summed signal of the projects `scope` covers. Null while activity is unknown. */
export function scopedSignal(nav: MobileProjectNav | null | undefined, scope: SignalScope): ProjectSignal | null {
  if (!nav?.signals) return null
  const signals = nav.signals
  if (scope.kind === 'workspaceNeedsYou') return sumSignals([...signals.values()])
  if (scope.kind === 'otherHosts') return sumSignals(otherHostSignals(nav.hostsData))
  const parts = nav.projects.filter(project => project.id !== scope.except).map(project => signals.get(project.id))
  parts.push(...otherHostSignals(nav.hostsData))
  return sumSignals(parts)
}

/** The known signals beyond the open server: This server's projects under `/h/<hostId>/`, and
 *  every other connected host whose activity is known (`knownHosts`: connected, loaded, not
 *  stale). */
function otherHostSignals(hostsData: HostsData | undefined, counts?: (number | undefined)[]): ProjectSignal[] {
  const parts: ProjectSignal[] = []
  const hostSignals = hostsData?.hostSignals
  if (!hostSignals) return parts
  const activeHostId = getActiveHostId()
  if (activeHostId !== null && hostSignals.local?.known) {
    parts.push(...hostSignals.local.byProject.values())
    counts?.push(hostSignals.local.inFlight)
  }
  for (const host of hostsData?.hosts ?? []) {
    if (host.id === activeHostId) continue
    if (host.state !== 'connected' || !hostSignals.knownHosts.has(host.id)) continue
    counts?.push(hostSignals.inFlight?.get(host.id))
    parts.push(...(hostSignals.byHost.get(host.id)?.values() ?? []))
  }
  return parts
}

/** A single older server makes the total unknown, not a smaller exact count. */
export function otherHostCounts(nav: MobileProjectNav | null | undefined, workspace: boolean) {
  if (!nav?.signals) return null
  const counts: (number | undefined)[] = []
  const parts = otherHostSignals(nav.hostsData, counts)
  const inFlight = counts.every(count => count !== undefined) ? counts.reduce((sum, count) => sum + count, 0) : undefined
  return { ...sumSignals(parts), workspace, inFlight }
}

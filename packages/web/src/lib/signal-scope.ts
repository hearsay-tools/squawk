import type { MobileProjectNav } from '@/components/mobile-projects'
import type { RailHostsData } from '@/components/rail-hosts'
import { getActiveHostId } from '@/lib/host-context'
import { sumSignals, type ProjectSignal } from '@/lib/project-signal'

/**
 * Which projects a count covers. Every attention count in the shell reads `scopedSignal`, so a
 * badge never counts tasks its destination does not list:
 * - `project`: one project of the open server: a rail mark, a drawer row, the phone Tasks tab on
 *   a project route (it opens that project's list).
 * - `server`: the open server's projects, the set `/tasks` (or `/h/<hostId>/tasks`) lists. It
 *   loads one server's runs, so other hosts never count. The phone Tasks tab on a global route.
 * - `drawer`: every project the drawer lists (the open server's, This server's and each
 *   connected host's) except `except`. The menu button: it opens the drawer, not a task list.
 */
export type SignalScope =
  | { kind: 'project'; projectId: string }
  | { kind: 'server' }
  | { kind: 'drawer'; except: string | null }

/** The summed signal of the projects `scope` covers. Null while activity is unknown. */
export function scopedSignal(nav: MobileProjectNav | null | undefined, scope: SignalScope): ProjectSignal | null {
  if (!nav?.signals) return null
  const signals = nav.signals
  if (scope.kind === 'project') return signals.get(scope.projectId) ?? null
  const parts: (ProjectSignal | undefined)[] = nav.projects
    .filter((project) => scope.kind === 'server' || project.id !== scope.except)
    .map((project) => signals.get(project.id))
  if (scope.kind === 'drawer') parts.push(...otherHostSignals(nav.hostsData))
  return sumSignals(parts)
}

/** The signals the drawer lists beyond the open server: This server's projects under
 *  `/h/<hostId>/`, and every other connected host whose activity is known. */
function otherHostSignals(hostsData: RailHostsData | undefined): ProjectSignal[] {
  const hostSignals = hostsData?.hostSignals
  if (!hostSignals) return []
  const activeHostId = getActiveHostId()
  const parts: ProjectSignal[] = []
  if (activeHostId !== null && hostSignals.local?.known) parts.push(...hostSignals.local.byProject.values())
  for (const host of hostsData?.hosts ?? []) {
    if (host.id === activeHostId) continue
    if (host.state !== 'connected' || !hostSignals.knownHosts.has(host.id)) continue
    parts.push(...(hostSignals.byHost.get(host.id)?.values() ?? []))
  }
  return parts
}

/** The phone Tasks tab's scope: its project on a project route, the open server on a global
 *  route (the tab opens All tasks there), none elsewhere. */
export function tasksTabScope(currentProjectId: string | null, globalRoute: boolean): SignalScope | null {
  if (globalRoute) return { kind: 'server' }
  return currentProjectId === null ? null : { kind: 'project', projectId: currentProjectId }
}

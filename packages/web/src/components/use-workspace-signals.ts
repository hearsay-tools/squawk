import * as React from 'react'

import { useQueryClient } from '@tanstack/react-query'

import { useHostsRunsIndex, useMainHostsProjects, useMainHostsSignals } from '@/api/hosts'
import { useProjects, useRunsIndex } from '@/api/queries'
import { runsIndexSync } from '@/api/runs-index-sync'
import type { HostsRunsIndexResponse, ProjectListEntry, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { isHostPrefixed } from '@/lib/host-context'
import { deriveHostSignals, hostSignalsEqual, type HostSignalsSnapshot } from '@/lib/host-signals'
import { canPersistProjectOrder, orderProjects } from '@/lib/project-order'
import { projectSignalsEqual, signalsByProject, type ProjectSignal } from '@/lib/project-signal'
import { workerParentsByProject } from '@/lib/station-data'
import { useProjectOrder } from '@/lib/use-project-order'

export type WorkspaceSignals = {
  /** The registry in the user's order (`lib/project-order.ts`): registry order until they drag. */
  projects: readonly ProjectListEntry[]
  /** Null while the runs index has not loaded: activity is then unknown, not idle. */
  signals: ReadonlyMap<string, ProjectSignal> | null
  /** `MobileProjectNav.workerParents`. */
  workerParents?: ReadonlyMap<string, number | null> | undefined
  /** The projects the server could not read for the index: their counts are unknown, not zero. */
  unread?: readonly string[] | undefined
  /**
   * Connected, loaded, non-stale remote host signals at the root cockpit.
   * `undefined` when zero hosts are saved or under a host prefix; `null` while the host index loads.
   */
  hostSignals?: HostSignalsSnapshot | null | undefined
  /** The workspace ui-state has loaded, so a reorder can be written without dropping its siblings,
   *  and the registry fits the stored order whole (`canPersistProjectOrder`). */
  canReorder: boolean
  /** Persist a full order (every id on screen, in its new order). */
  onReorder: (ids: readonly string[]) => void
}

const selectUnread = (index: RunsIndexResponse) => index.unread?.join('\n') ?? ''

/**
 * The registry plus every project's four counts, read once for the whole shell. The desktop rail
 * and the project switch with its elsewhere chip all render from this one result, so they cannot disagree,
 * and the registry-change refresh below runs once, not once per surface. The hand-picked project
 * order (hearsay-tools/cezarion#438) is applied here for the same reason: one place, every surface.
 *
 * Every mark reads the SSE-patched workspace runs index — the current project's too. No WebSocket
 * topic: a cockpit without a working shared socket (another API origin, or a proxy that refuses
 * the upgrade) would see a WS-driven signal go stale. The index is observed at every width: the
 * rail is `md`-up but the project switch and its elsewhere chip are the phone's answer to
 * "which project needs me".
 *
 * Null until the registry answers, so a shell without a QueryClient answer renders no project UI.
 */
export function useWorkspaceSignals(): WorkspaceSignals | null {
  const queryClient = useQueryClient()
  const hostPrefixed = isHostPrefixed()
  const registered = useProjects().data?.projects
  const { order, canReorder: uiStateLoaded, setOrder } = useProjectOrder()
  const canReorder = uiStateLoaded && registered !== undefined && canPersistProjectOrder(registered.length)
  const projects = React.useMemo(() => (registered ? orderProjects(registered, order) : undefined), [registered, order])
  const selectSignals = React.useMemo(() => {
    let previous: Map<string, ProjectSignal> | undefined
    return (index: RunsIndexResponse) => {
      const next = signalsByProject(index.runs)
      if (previous && previous.size === next.size && [...next].every(([id, signal]) => projectSignalsEqual(previous!.get(id), signal))) {
        return previous
      }
      previous = next
      return next
    }
  }, [])
  const signals = useRunsIndex(true, undefined, selectSignals).data ?? null
  const selectWorkerParents = React.useMemo(() => {
    let previous: Map<string, number | null> | undefined
    return (index: RunsIndexResponse) => {
      const next = workerParentsByProject(index)
      if (previous?.size !== next.size || [...next].some(([id, count]) => previous?.get(id) !== count)) previous = next
      return previous
    }
  }, [])
  const workerParents = useRunsIndex(true, undefined, selectWorkerParents).data
  // Joined, so an unrelated live event gives an equal value.
  const unreadIds = useRunsIndex(true, undefined, selectUnread).data

  const mainHostsProjects = useMainHostsProjects({ enabled: !hostPrefixed })
  const hasRemoteHosts = !hostPrefixed && (mainHostsProjects.data?.hosts.length ?? 0) > 0
  const selectHostSignals = React.useMemo(() => {
    let previous: HostSignalsSnapshot | undefined
    return (index: HostsRunsIndexResponse) => {
      const next = deriveHostSignals(index)
      if (hostSignalsEqual(previous, next)) return previous!
      previous = next
      return next
    }
  }, [])
  const hostSignalsQuery = useHostsRunsIndex(hasRemoteHosts, selectHostSignals)
  const prefixedHostSignalsQuery = useMainHostsSignals({ enabled: hostPrefixed })
  const hostSignals: HostSignalsSnapshot | null | undefined = hostPrefixed
    ? (prefixedHostSignalsQuery.data ?? null)
    : hasRemoteHosts
      ? (hostSignalsQuery.data ?? null)
      : undefined

  // The stream patches the index row by row, and none of its frames fire when the registry
  // changes. A project registered (or cloned) with runs already on disk would show no signal until
  // its next run event, so a NEW id asks for a fenced reconciliation. A removed id only drops its
  // rows: that needs no request (hearsay-tools/cezarion#2729). Keyed on the id set so a rename or
  // a `lastOpenedAt` bump does nothing; a reorder changes no membership either.
  const registry = registered?.map((project) => project.id).sort().join('\n')
  const seenRegistry = React.useRef<string | undefined>(undefined)
  React.useEffect(() => {
    if (registry === undefined) return
    const previous = seenRegistry.current
    seenRegistry.current = registry
    // The first sighting is the index's own initial fetch; only a later change needs work.
    if (previous === undefined || previous === registry) return
    const before = new Set(previous.split('\n'))
    const after = new Set(registry.split('\n'))
    const sync = runsIndexSync(queryClient)
    for (const id of before) if (!after.has(id)) sync.dropProject(id)
    const added = [...after].filter((id) => !before.has(id))
    for (const id of added) sync.restoreProject(id)
    if (added.length > 0) void sync.reconcile({ hold: true })
  }, [queryClient, registry])

  return React.useMemo(
    () => (projects ? { projects, signals, workerParents, ...(unreadIds ? { unread: unreadIds.split('\n') } : {}), ...(hostSignals !== undefined ? { hostSignals } : {}), canReorder, onReorder: setOrder } : null),
    [projects, signals, workerParents, unreadIds, hostSignals, canReorder, setOrder],
  )
}

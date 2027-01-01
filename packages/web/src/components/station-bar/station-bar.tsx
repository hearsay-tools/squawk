import { useRef, type MouseEvent, type ReactElement, type ReactNode } from 'react'

import type { NavCounts, NavItem } from '@/components/nav-items'
import { ArrivalNote } from '@/components/station-bar/arrival-note'
import { GroundButton, HostChip, NewTaskLink, ProjectSwitch, SearchField, type BarHost } from '@/components/station-bar/bar-controls'
import { StationLink } from '@/components/station-bar/station-link'
import { TowerEdge } from '@/components/station-bar/tower-edge'
import { useBarDrops } from '@/components/station-bar/use-bar-drops'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BARE_KEYS, useBareKeys, type BareKeyAction } from '@/lib/bare-keys'
import { useIsOpen, useNavigate } from '@/lib/project-router'
import type { OpenBarPanel } from '@/lib/use-bar-panels'
import { edgeLineShows, oldestDecisionSince, stationsOf, towerScope, type BarPlace, type ElsewhereSignal, type TowerDecision } from '@/lib/station-model'
import { useAgeNow } from '@/lib/use-now'
import { useTowerArrival } from '@/lib/use-tower-arrival'

/** What a control of the bar opens: the project switch panel, the same panel at its hosts, or the
 *  Ground menu. */
export type BarPanel = 'projects' | 'hosts' | 'ground'

export interface StationBarProps {
  /** The open project, or null for All projects. The counts, the line and the note follow it.
   *  Undefined while the address does not say which: the bar then has no switch. */
  project: { id: string; name: string } | null | undefined
  /** Null for the combined All hosts workspace. */
  scopeHost?: string | null | undefined
  /** The navigation of that scope: `visibleNavItems(…)`, or `workspaceNavItems(…)` for null. */
  items: readonly NavItem[]
  /** The part of the bar that is marked: `barPlace(…)`. */
  place: BarPlace
  /** `isTowerPage(…)`: no line and no arrival there. A thread that `place` puts on Tower has both. */
  onTower: boolean
  /** Counts of the scope. Undefined until they load. */
  counts: NavCounts | undefined
  /** `towerDecisions(…)` of the scope. Undefined until the tasks load. */
  decisions: readonly TowerDecision[] | undefined
  /** The other hosts whose decisions are in `decisions`. */
  liveHosts?: readonly string[] | undefined
  /** The tasks of the scope could not be read: the counts are unknown, not zero. */
  unread?: boolean | undefined
  /** `elsewhereSignal(…)`: null draws no chip. */
  elsewhere: ElsewhereSignal | null
  /** The one host the chip names, or null when no host is offline or degraded. */
  host?: BarHost | null | undefined
  /** The New task link. False while the server has no project. */
  canCreateTask?: boolean | undefined
  /** The page is the New task page. */
  creatingTask?: boolean | undefined
  /** The open panel. The caller owns it, and closes the panel on a navigation. */
  openPanel: BarPanel | null
  /** A control or its key asks for a panel, or closes the open one with null. */
  onOpenPanel: OpenBarPanel
  /**
   * Wraps the project switch, to anchor its panel:
   * `(anchor) => <Popover open={…}><PopoverAnchor asChild>{anchor}</PopoverAnchor>…</Popover>`.
   * The controls inside keep their own clicks, so the panel must not take a press on
   * `[data-slot="project-switch"]` as one outside it: that press would close it and open it again.
   */
  wrapSwitch?: ((anchor: ReactElement) => ReactNode) | undefined
  /**
   * Wraps the Ground button in the trigger of its menu:
   * `(button) => <DropdownMenu open={…} onOpenChange={…}><DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>…`.
   * The trigger then opens the menu, and the button's own click asks for nothing.
   */
  wrapGround?: ((button: ReactElement) => ReactNode) | undefined
}

/**
 * The one bar of the desktop shell: project switch, stations, host, search, New task and Ground,
 * with the edge line and the arrival note (`.ai/specs/2026-12-18-four-stations-shell.md` §1, §2).
 * It handles the bare keys `1` to `4` and `P`. It draws nothing below 768 px.
 */
export function StationBar({
  project, scopeHost, items, place, onTower, counts, decisions, liveHosts, unread, elsewhere, host, canCreateTask = true, creatingTask = false,
  openPanel, onOpenPanel, wrapSwitch, wrapGround,
}: StationBarProps) {
  const now = useAgeNow(oldestDecisionSince(decisions ?? []))
  const row = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const isOpen = useIsOpen()
  const { note, glowing } = useTowerArrival({ scope: towerScope(project?.id ?? null, liveHosts), decisions, onTower })
  const stations = stationsOf({ items, counts, decisions, unread, now })
  const toggle = (panel: BarPanel) => (event: MouseEvent<HTMLButtonElement>) => onOpenPanel(openPanel === panel ? null : panel, event.currentTarget)
  const goTo = (index: number) => {
    const station = stations[index]
    return station && !isOpen(station.to) ? () => void navigate(station.to) : undefined
  }
  useBareKeys({
    'station-1': goTo(0), 'station-2': goTo(1), 'station-3': goTo(2), 'station-4': goTo(3),
    'project-switch': () => onOpenPanel('projects'),
  })
  useBarDrops(row)
  const projectSwitch = project === undefined ? null : <ProjectSwitch project={project} scopeHost={scopeHost} elsewhere={elsewhere} open={openPanel === 'projects' || openPanel === 'hosts'} onClick={toggle('projects')} />
  const ground = <GroundButton current={place === 'ground'} open={openPanel === 'ground'} onClick={wrapGround ? undefined : toggle('ground')} />

  return (
    <TooltipProvider delayDuration={400}>
      <header data-slot="station-bar" className="relative z-30 hidden h-[calc(48px+env(safe-area-inset-top,0px))] shrink-0 pt-[env(safe-area-inset-top,0px)] border-b border-border bg-sidebar text-foreground md:block">
        <div ref={row} data-slot="station-bar-row" className="group/bar flex h-full items-center gap-2 px-3 data-[drop~=host]:gap-1">
          {wrapSwitch && projectSwitch ? wrapSwitch(projectSwitch) : projectSwitch}
          <nav aria-label="Stations" data-slot="stations" className="flex h-full shrink-0 items-stretch">
            {stations.map((station, index) => (
              <StationLink key={station.id} station={station} hint={stationKey(index)} current={place === station.id}>
                {station.id === 'needs-you' ? <ArrivalNote decision={note} count={decisions?.length ?? 0} to={station.to} /> : null}
              </StationLink>
            ))}
          </nav>
          <div className="min-w-0 flex-1" />
          {host ? <HostChip host={host} open={openPanel === 'hosts'} onClick={toggle('hosts')} /> : null}
          <SearchField />
          {canCreateTask ? <NewTaskLink current={creatingTask} /> : null}
          {wrapGround ? wrapGround(ground) : ground}
        </div>
      </header>
      <TowerEdge line={edgeLineShows(onTower, decisions)} glowing={glowing} />
    </TooltipProvider>
  )
}

function stationKey(index: number): string {
  const action = `station-${index + 1}` as BareKeyAction
  return BARE_KEYS.find((entry) => entry.action === action)?.key ?? ''
}

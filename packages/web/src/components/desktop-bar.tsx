import { GroundMenu } from '@/components/ground-menu/ground-menu'
import type { GroundListProps } from '@/components/ground-menu/ground-list'
import type { ProjectSwitchPanelProps } from '@/components/project-switch/project-switch-panel'
import { ProjectSwitchPopover } from '@/components/project-switch/project-switch-popover'
import { StationBar, type StationBarProps } from '@/components/station-bar/station-bar'
import { barHost } from '@/lib/project-switch-model'
import type { StationData } from '@/lib/station-data'
import { isStation, STATION_IDS } from '@/lib/station-model'
import type { useBarPanels } from '@/lib/use-bar-panels'
import { useGroundEscape } from '@/lib/use-ground-escape'

/** The bar of the desktop shell with its two panels, and Escape on a Ground page. The shell mounts
 *  it from `md` only: the phone has its own project switch, and no arrival note. */
export function DesktopBar({ panels: { openPanel, onOpenPanel, opener }, switchPanel, ground, data, ...bar }:
  Omit<StationBarProps, 'counts' | 'decisions' | 'liveHosts' | 'host' | 'openPanel' | 'onOpenPanel' | 'wrapSwitch' | 'wrapGround'> & {
    panels: ReturnType<typeof useBarPanels>
    /** Undefined until the tasks of the scope load. */
    data: StationData | undefined
    switchPanel: Omit<ProjectSwitchPanelProps, 'atHost' | 'onClose' | 'className'>
    ground: Omit<GroundListProps, 'Row'>
  }) {
  const stations = STATION_IDS.filter((id) => bar.items.some((item) => item.id === id && isStation(item)))
  useGroundEscape({ scope: switchPanel.currentProjectId, place: bar.place }, stations)
  return (
    <StationBar
      {...bar} counts={data?.counts} decisions={data?.decisions} liveHosts={data?.hosts?.live} openPanel={openPanel} onOpenPanel={onOpenPanel}
      host={barHost(switchPanel.nav?.hostsData?.hosts ?? [])}
      wrapSwitch={(anchor) => <ProjectSwitchPopover {...switchPanel} anchor={anchor} openPanel={openPanel} onOpenPanel={onOpenPanel} opener={opener} />}
      wrapGround={(button) => <GroundMenu {...ground} button={button} openPanel={openPanel} onOpenPanel={onOpenPanel} />}
    />
  )
}

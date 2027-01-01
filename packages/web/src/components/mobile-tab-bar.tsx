import type { MouseEvent, ReactNode } from 'react'
import { useLocation } from 'react-router'
import { LayoutGridIcon } from 'lucide-react'

import { CockpitLink } from '@/components/cockpit-link'
import type { NavItem } from '@/components/nav-items'
import { StationGlyph } from '@/components/station-bar/station-glyph'
import { StationCountMark } from '@/components/station-bar/station-link'
import { localWorkspace, workspaceStationPath } from '@/lib/host-context'
import { oldestDecisionSince, stationsOf, type Station } from '@/lib/station-model'
import type { StationData } from '@/lib/station-data'
import { useAgeNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

const TAB_CLASS = 'relative flex h-full min-h-tap min-w-tap flex-1 flex-col items-center justify-center gap-[3px] text-xs leading-none focus-visible:outline-2 focus-visible:outline-ring'

/**
 * The phone's tabs (`.ai/specs/2026-12-18-four-stations-shell.md` §7): the stations with one count
 * each at most, the plugin pages that got a slot, and Ground, which opens the sheet of every other
 * page. It is for LIST screens; the shell does not render it on a pushed screen (an opened task, a
 * GitHub issue or pull request) or while the keyboard is up.
 */
export function MobileTabBar({ tabs, activeTo, workspace, data, unread, groundCurrent, groundOpen, onOpenGround }: {
  /** `phoneTabs(…)` of the scope. */
  tabs: readonly NavItem[]
  activeTo: string | null
  /** A global route: the tabs open the pages of every project. */
  workspace: boolean
  /** Undefined until the tasks load: the tabs then have no counts. */
  data: StationData | undefined
  /** The tasks could not be read: the counts are unknown, not zero. */
  unread?: boolean | undefined
  /** The open page is a row of the Ground sheet. */
  groundCurrent: boolean
  groundOpen: boolean
  onOpenGround: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const { search } = useLocation()
  const local = workspace && localWorkspace(search)
  const now = useAgeNow(oldestDecisionSince(data?.decisions ?? []))
  const stations = stationsOf({ items: tabs, counts: data?.counts, decisions: data?.decisions, unread, now })
  return (
    <nav aria-label="Views" data-slot="mobile-tab-bar" data-drop="detail" className="group/bar flex h-[54px] items-stretch">
      {tabs.map((item) => {
        const station = stations.find(({ id, to }) => id === item.id && to === item.to)
        const active = item.to === activeTo
        const label = station?.name ?? item.label
        return (
          <CockpitLink external={item.external} workspace={workspace}
            key={`${item.id} ${item.to}`}
            to={workspaceStationPath(item.to, local && Boolean(station))}
            data-tab={item.to}
            aria-label={station?.count ? `${label}, ${station.count.words}` : undefined}
            aria-current={active ? 'page' : undefined}
            className={tabClass(active)}
          >
            <TabFace active={active} label={label}>{station ? <StationMark station={station} /> : <item.icon className="size-[18px]" />}</TabFace>
          </CockpitLink>
        )
      })}
      <button
        type="button"
        data-tab="ground"
        aria-haspopup="dialog"
        aria-expanded={groundOpen}
        aria-current={groundCurrent ? 'page' : undefined}
        onClick={onOpenGround}
        className={tabClass(groundCurrent)}
      >
        <TabFace active={groundCurrent} label="Ground"><LayoutGridIcon className="size-[18px]" /></TabFace>
      </button>
    </nav>
  )
}

const tabClass = (active: boolean) => cn(TAB_CLASS, active ? 'font-semibold text-foreground' : 'font-medium text-soft-foreground')

/** The active tab has an accent pill inset 2px below the bar's top border, over its mark
 *  (hearsay-tools/squawk#4945), not only brighter ink. The inset keeps it off the border seam, so
 *  it never merges with a card edge scrolled above the bar (hearsay-tools/squawk#5132). */
function TabFace({ active, label, children }: { active: boolean; label: string; children: ReactNode }) {
  return (
    <>
      {active ? <span aria-hidden="true" data-slot="mobile-tab-indicator" className="absolute top-[2px] left-1/2 h-[3px] w-[48px] -translate-x-1/2 rounded-full bg-accent-strong" /> : null}
      <span aria-hidden="true" data-slot="mobile-tab-icon" className="flex h-[24px] items-center justify-center gap-1.5">{children}</span>
      <span className="max-w-full truncate leading-[16px]">{label}</span>
    </>
  )
}

/** A count that asks for the user is a pill with its own glyph, so it takes the glyph's place. */
function StationMark({ station: { id, count } }: { station: Station }) {
  if (count?.tone) return <StationCountMark count={count} />
  return <><StationGlyph id={id} />{count ? <StationCountMark count={count} /> : null}</>
}

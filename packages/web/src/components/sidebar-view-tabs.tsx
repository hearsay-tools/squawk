import type { KeyboardEvent } from 'react'
import type { NavItem } from './nav-items'
import { CockpitLink } from './cockpit-link'
import { cn } from '@/lib/utils'
import { SIDEBAR_LIST_ICON_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, SIDEBAR_SELECTED_CLASS } from './nav-row-styles'

/** A compact view row: the Workspace list's row (15px icon, 13px label) at 28px on desktop, a touch target below md. */
const VIEW_ROW_CLASS = 'group flex h-7 items-center gap-[10px] rounded-[6px] px-[10px] text-[13px] text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap'

const PREVIOUS_KEYS: readonly string[] = ['ArrowUp', 'ArrowLeft']
const NEXT_KEYS: readonly string[] = ['ArrowDown', 'ArrowRight']

function nextFocusIndex(key: string, current: number, count: number): number | null {
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (PREVIOUS_KEYS.includes(key)) return (current - 1 + count) % count
  if (NEXT_KEYS.includes(key)) return (current + 1) % count
  return null
}

function moveViewFocus(event: KeyboardEvent<HTMLElement>) {
  const links = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-view-tab]'))
  const current = links.indexOf(document.activeElement as HTMLElement)
  if (current < 0) return
  const next = nextFocusIndex(event.key, current, links.length)
  if (next === null) return
  event.preventDefault()
  links[next]?.focus()
}

/** A global route has no project views; a project route shows them once they are known. */
export function sidebarViews(projectRoute: boolean, navPending: boolean | undefined): 'none' | 'pending' | 'shown' {
  if (!projectRoute) return 'none'
  return navPending ? 'pending' : 'shown'
}

/**
 * The project views as compact labeled rows (hearsay-tools/squawk#5162), the same shape as the
 * Workspace list on a global route. Every available view keeps its own visible row, so no view
 * hides behind an overflow menu. Arrow keys, Home and End move focus between the rows. On a short
 * window the list takes at most 40% of the column and scrolls, so the task list and footer stay.
 *
 * Health and the project registry choose the rows (GitHub, Automations, Reports). Until both have
 * answered, the shell renders no rows, no phone tab bar and no sidebar list below the rows
 * (`navPending`), so all of them commit together: a row that appears later moves every control
 * below it, and a click aimed before the move lands on the wrong control
 * (hearsay-tools/squawk#5177).
 */
export function SidebarViewTabs({ items, activeTo, needsYou = false, onNavigate }: {
  items: NavItem[]
  activeTo: string | null
  needsYou?: boolean | undefined
  onNavigate?: (() => void) | undefined
}) {
  return <nav aria-label="Main" data-slot="view-tabs" onKeyDown={moveViewFocus} className="flex max-h-[40%] min-h-0 flex-col gap-px overflow-y-auto overscroll-contain border-b border-border px-3 py-2">
    {items.map(item => {
      const active = item.to === activeTo
      const Icon = item.icon
      const dot = item.to === '/' && needsYou && !active
      return <CockpitLink external={item.external} key={item.to} to={item.to} onClick={onNavigate} data-view-tab aria-label={item.label} aria-current={active ? 'page' : undefined}
        className={cn(VIEW_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, active && SIDEBAR_SELECTED_CLASS)}>
        <Icon className={SIDEBAR_LIST_ICON_CLASS} aria-hidden="true" />
        <span className="truncate">{item.label}</span>
        {dot ? <span aria-label="Tasks need you" data-slot="nav-needs-you-dot" className="ml-auto size-[7px] shrink-0 rounded-full bg-pending-strong" /> : null}
      </CockpitLink>
    })}
  </nav>
}

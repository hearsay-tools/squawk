import { Count } from './data-primitives'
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
 * The registry determines the core rows. Health can add rows to that list, so the shell waits
 * for both answers before showing the task list underneath (hearsay-tools/squawk#5177).
 */
export function SidebarViewTabs({ items, activeTo, onNavigate }: {
  items: NavItem[]
  activeTo: string | null
  onNavigate?: (() => void) | undefined
}) {
  return <nav aria-label="Main" data-slot="view-tabs" onKeyDown={moveViewFocus} className="flex max-h-[40%] min-h-0 flex-col gap-px overflow-y-auto overscroll-contain border-b border-border px-3 py-2">
    {items.map(item => {
      const active = item.to === activeTo
      const Icon = item.icon
      return <CockpitLink external={item.external} key={item.to} to={item.to} onClick={onNavigate} data-view-tab aria-label={item.label} aria-description={item.badge?.toString()} aria-current={active ? 'page' : undefined}
        className={cn(VIEW_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, active && SIDEBAR_SELECTED_CLASS)}>
        <Icon className={SIDEBAR_LIST_ICON_CLASS} aria-hidden="true" />
        <span className="truncate">{item.label}</span>
        <NavCount badge={item.badge} />
      </CockpitLink>
    })}
  </nav>
}

export function NavCount({ badge }: { badge: number | undefined }) {
  return badge ? <Count value={badge} variant="badge" className="ms-auto shrink-0 bg-pending/15 text-pending-strong" /> : null
}

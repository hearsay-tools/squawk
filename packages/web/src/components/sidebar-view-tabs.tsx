import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { EllipsisIcon } from 'lucide-react'
import type { NavItem } from './nav-items'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'

/** A view tab: a 30px slot with a 7px radius and a 15px icon (#622 final board). */
const TAB_CLASS = 'relative flex h-[30px] shrink-0 items-center justify-center rounded-[7px] text-soft-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap max-md:min-w-tap'

/** The selected tab: the selected row's fill and ink. */
const TAB_ACTIVE_CLASS = 'bg-sidebar-row-selected text-foreground hover:bg-sidebar-row-selected'

/** Views that yield to the five primary tabs first when the column is narrow, promoted inline in order as room opens. */
const OVERFLOW_PATHS: readonly string[] = ['/git', '/automations', '/workflows', '/reports']

/** Six 28px slots with 8px gaps (208px) fit the default 264px sidebar (239px inner width) before layout measures. */
export const DEFAULT_VIEW_TAB_SLOTS = 6

/** Rounding slack so fractional CSS pixels do not hide a tab that visually fits. */
const FIT_SLACK_PX = 0.5

/** How many equal-width slots fit in `available` CSS px with `gap` between them, or null when unmeasured. */
export function fittingViewTabSlots(available: number, slotWidth: number, gap: number): number | null {
  if (!Number.isFinite(available) || !Number.isFinite(slotWidth) || available <= 0 || slotWidth <= 0) return null
  const safeGap = Number.isFinite(gap) && gap >= 0 ? gap : 0
  return Math.max(1, Math.floor((available + FIT_SLACK_PX + safeGap) / (slotWidth + safeGap)))
}

function orderViewTabs(items: readonly NavItem[]): NavItem[] {
  const primary = items.filter(item => !OVERFLOW_PATHS.includes(item.to))
  const secondary = items.filter(item => OVERFLOW_PATHS.includes(item.to))
  return [...primary, ...secondary]
}

/**
 * Splits `items` into inline tabs and overflow menu items for `maxSlots` available slots.
 * Primary tabs stay fixed on the left; secondary tabs promote inline in NAV_ITEMS order as room
 * opens. When every item fits within `maxSlots`, none overflows and no More button is needed.
 */
export function partitionViewTabs(items: readonly NavItem[], maxSlots: number): { inline: NavItem[]; overflow: NavItem[] } {
  const slots = Number.isFinite(maxSlots) ? Math.max(1, Math.floor(maxSlots)) : DEFAULT_VIEW_TAB_SLOTS
  const ordered = orderViewTabs(items)
  if (ordered.length <= slots) return { inline: ordered, overflow: [] }
  const inlineCount = Math.max(1, slots - 1)
  return { inline: ordered.slice(0, inlineCount), overflow: ordered.slice(inlineCount) }
}

function readFittingViewTabSlots(nav: HTMLElement): number | null {
  const firstTab = nav.querySelector<HTMLElement>('[data-view-tab]')
  if (!firstTab) return null
  // The tabs' own row holds the gap; the nav around it holds the padding.
  const row = firstTab.parentElement ?? nav
  const style = getComputedStyle(row)
  const padLeft = Number.parseFloat(style.paddingLeft) || 0
  const padRight = Number.parseFloat(style.paddingRight) || 0
  const available = row.clientWidth - padLeft - padRight
  const gap = Number.parseFloat(style.columnGap)
  return fittingViewTabSlots(available, firstTab.getBoundingClientRect().width, Number.isFinite(gap) ? gap : 0)
}

function useFittingViewTabSlots(navRef: RefObject<HTMLElement | null>, firstTabKey: string | undefined): number {
  const [maxSlots, setMaxSlots] = useState(DEFAULT_VIEW_TAB_SLOTS)

  useLayoutEffect(() => {
    const nav = navRef.current
    if (!nav) return
    const measure = () => {
      const next = readFittingViewTabSlots(nav)
      if (next !== null) setMaxSlots(prev => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(nav)
    const firstTab = nav.querySelector<HTMLElement>('[data-view-tab]')
    if (firstTab) observer.observe(firstTab)
    return () => observer.disconnect()
  }, [navRef, firstTabKey])

  return maxSlots
}

export function SidebarViewTabs({ items, activeTo, needsYou = false, onNavigate }: {
  items: NavItem[]
  activeTo: string | null
  needsYou?: boolean | undefined
  onNavigate?: (() => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  const nav = useRef<HTMLElement>(null)
  const firstTabKey = orderViewTabs(items)[0]?.to
  const maxSlots = useFittingViewTabSlots(nav, firstTabKey)
  const { inline, overflow } = partitionViewTabs(items, maxSlots)
  useEffect(() => {
    if (overflow.length === 0) setOpen(false)
  }, [overflow.length])
  const menuOpen = open && overflow.length > 0
  const moveFocus = (event: KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const controls = Array.from(nav.current?.querySelectorAll<HTMLElement>('[data-view-tab]') ?? [])
    const current = controls.indexOf(document.activeElement as HTMLElement)
    if (current < 0) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + controls.length) % controls.length
    controls[next]?.focus()
  }
  // Every tab is one fixed 28px slot (hearsay-tools/squawk#4884): the active tab takes the selected
  // fill, never a label, so no tab moves when the page changes. The row keeps a fixed 8px gap and
  // promotes overflow views inline as the sidebar widens or density tightens; More hides once all
  // views fit. More always wears the ellipsis (hearsay-tools/squawk#5137): while an overflow page
  // is open, its slot takes the selected fill, its name says both ("More views: Git"), and a small
  // pill under the tabs names the page. The strip's bottom padding holds the pill on every route
  // and the pill is out of flow, so the strip keeps one height and the list below it never moves
  // (hearsay-tools/squawk#5009); the pill clears the divider and the content under it.
  const activeOverflow = overflow.find(item => item.to === activeTo)
  const overflowActive = activeOverflow !== undefined
  const moreLabel = activeOverflow ? `More views: ${activeOverflow.label}` : 'More views'
  return <TooltipProvider><nav ref={nav} aria-label="Main" data-slot="view-tabs" onKeyDown={moveFocus} className="relative shrink-0 border-b border-border px-3 pt-2.5 pb-[24px]">
  <div data-slot="view-tabs-row" className="flex items-center gap-[8px] max-md:gap-1 max-md:overflow-x-auto">
    {inline.map(item => {
      const active = item.to === activeTo
      const Icon = item.icon
      const dot = item.to === '/' && needsYou && !active
      return <Tooltip key={item.to}><TooltipTrigger asChild><Link to={item.to} onClick={onNavigate} data-view-tab aria-label={item.label} aria-current={active ? 'page' : undefined}
        className={cn(TAB_CLASS, 'w-7', active && TAB_ACTIVE_CLASS)}>
        <span className="relative"><Icon className="size-[15px] shrink-0" aria-hidden="true" />{dot ? <span aria-label="Tasks need you" data-slot="nav-needs-you-dot" className="absolute -top-1 -right-1 size-[7px] rounded-full border-[1.5px] border-sidebar bg-pending-strong" /> : null}</span>
      </Link></TooltipTrigger><TooltipContent side="bottom" sideOffset={6} style={{ pointerEvents: 'none' }}>{item.label}</TooltipContent></Tooltip>
    })}
    {overflow.length ? <DropdownMenu open={menuOpen} onOpenChange={setOpen}>
      <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild><button type="button" data-view-tab aria-label={moreLabel} aria-current={activeOverflow ? 'page' : undefined} data-active={overflowActive ? 'true' : undefined}
        className={cn(TAB_CLASS, 'w-7', (menuOpen || overflowActive) && TAB_ACTIVE_CLASS)}>
        <EllipsisIcon className="size-[15px] shrink-0" aria-hidden="true" />
      </button></DropdownMenuTrigger></TooltipTrigger><TooltipContent side="bottom" sideOffset={6} style={{ pointerEvents: 'none' }}>{moreLabel}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end" sideOffset={4} className="w-48 rounded-[10px] border-border bg-sidebar p-[5px] shadow-[0_10px_28px_#00000047]">
        {overflow.map(item => { const Icon = item.icon; const active = item.to === activeTo
          return <DropdownMenuItem key={item.to} asChild className={cn('h-8 max-md:min-h-tap gap-2.5 rounded-md px-[9px] text-[13px] text-foreground focus:bg-sidebar-row-hover', active && 'bg-sidebar-row-selected font-medium')}>
            <Link to={item.to} onClick={onNavigate} aria-current={active ? 'page' : undefined}><Icon className="size-[15px] text-soft-foreground" />{item.label}</Link>
          </DropdownMenuItem>
        })}
      </DropdownMenuContent>
    </DropdownMenu> : null}
  </div>
  {activeOverflow ? <ActiveOverflowPill item={activeOverflow} /> : null}
  </nav></TooltipProvider>
}

/** The open overflow page's name, inside the strip at its right end under More: 3px above the
 *  divider and 3px below the tabs, in the strip's 24px bottom padding. Decorative: More's
 *  accessible name already says it. */
function ActiveOverflowPill({ item }: { item: NavItem }) {
  return <span data-slot="view-tabs-overflow-active" aria-hidden="true"
    className="pointer-events-none absolute right-3 bottom-[3px] rounded-full border border-border bg-sidebar-row-selected px-1.5 text-xs leading-4 font-medium whitespace-nowrap text-foreground">
    {item.label}
  </span>
}

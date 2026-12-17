import * as React from 'react'

import { EllipsisIcon } from '@/components/design-icons'
import { MoreSheet } from '@/components/more-sheet'
import { type NavItem } from '@/components/nav-items'
import { AttentionBadge, FOR_YOU_CATEGORIES } from '@/components/signal-pill'
import type { ProjectSignal } from '@/lib/project-signal'
import { CockpitLink } from './cockpit-link'
import { useLocation } from 'react-router'
import { isToolsPathname } from '@/lib/app-shell-route'
import { cn } from '@/lib/utils'

/** Tailwind's `md`, the same breakpoint the wrapper's `md:hidden` expresses in CSS. */
const DESKTOP_MEDIA_QUERY = '(min-width: 768px)'

/** The Needs you badge's placement, from the icon's box. */
const TAB_COUNT = '-top-[4px] right-auto left-[22px]'
const TAB_DOT = 'top-[15px] right-auto bottom-auto left-[26px]'

// Five links plus More fit at 320px with 48px icon boxes. Keep existing page tabs
// before allocating remaining slots to handler links, regardless of desktop order.
function phoneItems(items: readonly NavItem[]) {
  const requested = items.filter(item => item.mobile === 'tab')
  const slots = new Set([...requested.filter(item => !item.external), ...requested.filter(item => item.external)].slice(0, 5))
  return items.map(item => item.mobile === 'tab' && !slots.has(item) ? { ...item, mobile: 'more' as const } : item)
}

/**
 * The phone's view switcher (#621), mirroring the desktop view tabs: Tasks, Needs you, Activity, GitHub (only
 * while the forge is available) and More, in the slot the shell reserves as grid row 4. It is
 * for LIST screens; the shell does not render it on a pushed screen (an opened task, a GitHub issue or pull request) or while
 * the keyboard is up. Nothing floats over the page: New task is in each task list's header.
 *
 * `items` is `visibleNavItems(...)`, so the forge gate is decided once, for every surface. The
 * bar restricts it to items marked for the tab bar; the rest are the More sheet's.
 *
 * The Needs you badge shows only the states that are a reason to tap (amber needs you, red unread
 * failure): the current project's on a project route, the whole workspace's on a global route
 * (hearsay-tools/squawk#4882). Working and finished are status and stay off the bar.
 */
export function MobileTabBar({
  items,
  activeTo,
  signal,
  workspace = false,
  projectName,
}: {
  items: readonly NavItem[]
  activeTo: string | null
  /** The current project's signal, or the workspace total on a global route; undefined while
   *  unknown. */
  signal?: ProjectSignal | undefined
  /** A global route: Tasks opens All tasks rather than a project list. */
  workspace?: boolean | undefined
  projectName?: string | null | undefined
}) {
  const [moreOpen, setMoreOpen] = React.useState(false)
  const moreButton = React.useRef<HTMLButtonElement | null>(null)
  const { pathname } = useLocation()
  // Same two guards as the shell's drawer: the sheet must not survive the navigation that
  // replaced its view (back/forward, ⌘K), nor the viewport widening past `md`, where its overlay
  // would keep dimming and trapping an already-visible desktop layout.
  React.useEffect(() => {
    setMoreOpen(false)
  }, [pathname])
  React.useEffect(() => {
    const query = window.matchMedia?.(DESKTOP_MEDIA_QUERY)
    if (!query) return
    if (query.matches) setMoreOpen(false)
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMoreOpen(false)
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const placed = phoneItems(items)
  const tabs = placed.filter((item) => item.mobile === 'tab')
  // Workspace Tools has no tab of its own; More is the bar's home for every view off the bar.
  const moreActive = isToolsPathname(pathname)
    || (activeTo !== null && placed.some((item) => item.to === activeTo && item.mobile !== 'tab'))

  // The active tab: an accent pill inset 2px below the bar's top border, as wide as and centered
  // over the selected fill behind its icon (hearsay-tools/squawk#4945), not only brighter ink.
  // The inset keeps it off the border seam, so it never merges with a card edge scrolled above
  // the bar (hearsay-tools/squawk#5132). Both are the cockpit's own: the accent is
  // the line tabs' underline, the fill the sidebar's selected row.
  const tabClass = (active: boolean) =>
    cn(
      'relative flex h-full min-h-tap min-w-tap flex-1 flex-col items-center justify-center gap-[3px] text-xs leading-none focus-visible:outline-2 focus-visible:outline-ring',
      active ? 'font-semibold text-foreground' : 'font-medium text-soft-foreground',
    )
  const indicator = (active: boolean) => active ? <span aria-hidden="true" data-slot="mobile-tab-indicator" className="absolute top-[2px] left-1/2 h-[3px] w-[48px] -translate-x-1/2 rounded-full bg-accent-strong" /> : null
  const iconClass = (active: boolean) => cn('flex h-[26px] w-[48px] items-center justify-center rounded-full', active && 'bg-sidebar-row-selected')

  return (
    <>
      <nav aria-label="Views" data-slot="mobile-tab-bar" className="flex h-[54px] items-stretch">
        {tabs.map((item) => {
          const active = item.to === activeTo
          const Icon = item.icon
          const badge = item.badge ? { needsYou: item.badge, failedUnread: signal?.failedUnread ?? 0, inMotion: 0, finishedUnread: 0 } : null
          return (
            <CockpitLink external={item.external} workspace={workspace}
              key={item.to}
              to={item.to}
              data-tab={item.to}
              aria-description={item.badge?.toString()}
              aria-current={active ? 'page' : undefined}
              className={cn(tabClass(active), item.to === '/needs-you' && 'min-w-max')}
            >
              {indicator(active)}
              <span data-slot="mobile-tab-icon" className={iconClass(active)}>
                <span className="relative flex">
                  <Icon aria-hidden="true" className="size-[21px]" />
                  {/* The counter starts 1px right of the 21px icon and grows rightward, so it never
                      covers the glyph; the dot sits centred under it, ring to ring, so the pair reads
                      as one badge (hearsay-tools/squawk#5125). */}
                  {badge ? <AttentionBadge signal={badge} categories={FOR_YOU_CATEGORIES} ring={active ? 'border-sidebar-row-selected' : 'border-sidebar'} countClassName={TAB_COUNT} dotClassName={TAB_DOT} /> : null}
                </span>
              </span>
              <span className="max-w-full truncate">{item.label}</span>
            </CockpitLink>
          )
        })}
        <button
          ref={moreButton}
          type="button"
          data-tab="more"
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          data-active={moreActive ? 'true' : undefined}
          onClick={() => setMoreOpen(true)}
          className={tabClass(moreActive)}
        >
          {indicator(moreActive)}
          <span data-slot="mobile-tab-icon" className={iconClass(moreActive)}>
            <EllipsisIcon aria-hidden="true" className="size-[21px]" />
          </span>
          More
        </button>
      </nav>
      <MoreSheet
        open={moreOpen}
        onOpenChange={setMoreOpen}
        onCloseAutoFocus={(event) => {
          // The button is a plain onClick, not a SheetTrigger, so Radix has no trigger to give
          // focus back to and would drop it on <body>.
          if (moreButton.current?.isConnected) {
            event.preventDefault()
            moreButton.current.focus()
          }
        }}
        projectName={projectName}
        items={placed}
        activeTo={activeTo}
        workspace={workspace}
      />
    </>
  )
}

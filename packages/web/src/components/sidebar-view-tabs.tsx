import { useRef, useState, type KeyboardEvent } from 'react'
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

/** The views the desktop More menu holds. */
const OVERFLOW_PATHS: readonly string[] = ['/git', '/automations', '/workflows', '/reports']

export function SidebarViewTabs({ items, activeTo, needsYou = false, onNavigate }: {
  items: NavItem[]
  activeTo: string | null
  needsYou?: boolean | undefined
  onNavigate?: (() => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  const nav = useRef<HTMLElement>(null)
  // Five primary tabs fit unclipped: Tasks, Activity, GitHub, Skills, Settings. Git, Workflows and
  // Reports always sit in More (spec 2026-11-05-live-activity-view, Navigation). Filtering
  // preserves the NAV_ITEMS order: Git first, then the optional Automations.
  const overflow = items.filter(item => OVERFLOW_PATHS.includes(item.to))
  const primary = items.filter(item => !overflow.includes(item))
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
  // fill, never a label, so no tab moves when the page changes. The row keeps a fixed 8px gap: five
  // tabs and More are 208px, the default column's inner width. More is last, so only it may grow:
  // on an overflow page it shows that page's icon, and its name too where the column has room.
  const activeOverflow = overflow.find(item => item.to === activeTo)
  const overflowActive = activeOverflow !== undefined
  const OverflowIcon = activeOverflow?.icon ?? EllipsisIcon
  const moreLabel = activeOverflow ? `More views: ${activeOverflow.label}` : 'More views'
  return <TooltipProvider><nav ref={nav} aria-label="Main" data-slot="view-tabs" onKeyDown={moveFocus} className="flex shrink-0 items-center gap-[8px] max-md:gap-1 max-md:overflow-x-auto border-b border-border px-3 pt-2.5 pb-2">
    {primary.map(item => {
      const active = item.to === activeTo
      const Icon = item.icon
      const dot = item.to === '/' && needsYou && !active
      return <Tooltip key={item.to}><TooltipTrigger asChild><Link to={item.to} onClick={onNavigate} data-view-tab aria-label={item.label} aria-current={active ? 'page' : undefined}
        className={cn(TAB_CLASS, 'w-7', active && TAB_ACTIVE_CLASS)}>
        <span className="relative"><Icon className="size-[15px] shrink-0" aria-hidden="true" />{dot ? <span aria-label="Tasks need you" data-slot="nav-needs-you-dot" className="absolute -top-1 -right-1 size-[7px] rounded-full border-[1.5px] border-sidebar bg-pending-strong" /> : null}</span>
      </Link></TooltipTrigger><TooltipContent side="bottom" sideOffset={6} style={{ pointerEvents: 'none' }}>{item.label}</TooltipContent></Tooltip>
    })}
    {overflow.length ? <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild><button type="button" data-view-tab aria-label={moreLabel} aria-current={activeOverflow ? 'page' : undefined} data-active={overflowActive ? 'true' : undefined}
        className={cn(TAB_CLASS, 'min-w-7', activeOverflow ? 'gap-1.5 @min-[340px]/sidebar:px-[9px]' : 'w-7', (open || overflowActive) && TAB_ACTIVE_CLASS)}>
        <OverflowIcon className="size-[15px] shrink-0" aria-hidden="true" />
        {activeOverflow ? <span data-slot="view-tab-overflow-label" className="hidden truncate text-[12px] font-semibold @min-[340px]/sidebar:inline">{activeOverflow.label}</span> : null}
      </button></DropdownMenuTrigger></TooltipTrigger><TooltipContent side="bottom" sideOffset={6} style={{ pointerEvents: 'none' }}>{moreLabel}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end" sideOffset={4} className="w-48 rounded-[10px] border-border bg-sidebar p-[5px] shadow-[0_10px_28px_#00000047]">
        {overflow.map(item => { const Icon = item.icon; const active = item.to === activeTo
          return <DropdownMenuItem key={item.to} asChild className={cn('h-8 max-md:min-h-tap gap-2.5 rounded-md px-[9px] text-[13px] text-foreground focus:bg-sidebar-row-hover', active && 'bg-sidebar-row-selected font-medium')}>
            <Link to={item.to} onClick={onNavigate} aria-current={active ? 'page' : undefined}><Icon className="size-[15px] text-soft-foreground" />{item.label}</Link>
          </DropdownMenuItem>
        })}
      </DropdownMenuContent>
    </DropdownMenu> : null}
  </nav></TooltipProvider>
}

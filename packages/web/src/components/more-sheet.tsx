import { ChevronRightIcon } from '@/components/design-icons'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import type { NavItem } from '@/components/nav-items'
import { CockpitLink } from './cockpit-link'
import { cn } from '@/lib/utils'

/** The row of every phone bottom-sheet menu: 50 px high, an 18 px icon, then the label. */
export const SHEET_ROW_CLASS =
  'flex h-[50px] min-h-tap w-full items-center gap-[14px] rounded-[10px] px-[10px] text-[14.5px] text-foreground hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg]:text-muted-foreground'

export function MoreSheet({
  open,
  onOpenChange,
  onCloseAutoFocus,
  projectName,
  items,
  activeTo,
  workspace = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Where focus goes on close; the tab bar's More button is not a SheetTrigger. */
  onCloseAutoFocus?: (event: Event) => void
  /** The current project's name, beside the title. Absent on global routes. */
  projectName?: string | null | undefined
  /** `visibleNavItems(...)` or `workspaceNavItems(...)` — in desktop order. */
  items: readonly NavItem[]
  activeTo: string | null
  workspace?: boolean | undefined
}) {
  const fixed = items.filter(item => (item.mobile ?? 'more') === 'more')
  const flagged = items.filter(item => item.mobile === 'secondary')
  const close = () => onOpenChange(false)

  const renderRow = (item: NavItem) => {
    const { to, label, icon: Icon } = item
    const active = to === activeTo
    return (
      <CockpitLink external={item.external} workspace={workspace}
        key={to}
        to={to}
        onClick={close}
        data-slot="more-row"
        data-more-row={to}
        aria-current={active ? 'page' : undefined}
        className={cn(SHEET_ROW_CLASS, active && 'bg-sidebar-row-selected hover:bg-sidebar-row-selected')}
      >
        <Icon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{to === '/settings' ? 'Project settings' : label}</span>
        <ChevronRightIcon aria-hidden="true" className="!size-[15px]" />
      </CockpitLink>
    )
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        data-slot="more-sheet"
        showCloseButton={false}
        onCloseAutoFocus={onCloseAutoFocus}
        // Nothing to describe beyond the rows; Radix warns when it cannot find a description.
        aria-describedby={undefined}
        className="max-h-dvh overflow-y-auto gap-0 rounded-t-[20px] border-border bg-sidebar px-[14px] pt-[10px] pb-[max(14px,env(safe-area-inset-bottom))] md:hidden"
      >
        <div className="mt-[14px] flex items-baseline gap-[10px] px-[10px] pb-[6px]">
          <SheetTitle className="text-[17px] leading-tight font-bold">More</SheetTitle>
          {projectName ? <span data-slot="more-project" className="min-w-0 truncate text-[12.5px] text-soft-foreground">{projectName}</span> : null}
        </div>
        <div className="flex flex-col gap-[2px]">{fixed.map(renderRow)}</div>
        {flagged.length > 0 ? (
          <>
            <div role="separator" className="mx-[10px] mt-[8px] border-t border-border" />
            <div className="px-[10px] pt-[12px] pb-[4px] text-[12px] font-medium text-soft-foreground">More views</div>
            <div className="flex flex-col gap-[2px]">{flagged.map(renderRow)}</div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

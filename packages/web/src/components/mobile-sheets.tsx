import { Slot } from 'radix-ui'
import * as React from 'react'

import { GroundList, type GroundListProps, type GroundRowShell } from '@/components/ground-menu/ground-list'
import { SHEET_ROW_CLASS } from '@/components/nav-row-styles'
import { ProjectSwitchPanel, type ProjectSwitchPanelProps } from '@/components/project-switch/project-switch-panel'
import type { BarPanel } from '@/components/station-bar/station-bar'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { useViewportInsets } from '@/lib/keyboard-inset'
import { returnFocus, type OpenBarPanel } from '@/lib/use-bar-panels'
import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'

/**
 * The two panels of the bar as bottom sheets, below `md`
 * (`.ai/specs/2026-12-18-four-stations-shell.md` §7). `openPanel` holds one panel at most, so one
 * sheet at most is open. Escape, the overlay and a pull down close it, and so does a navigation.
 */
export function MobileSheets({ openPanel, onOpenPanel, opener, projectSwitch, ground }: {
  openPanel: BarPanel | null
  onOpenPanel: OpenBarPanel
  /** The control that opened the sheet, and gets the focus back (`useBarPanels`). */
  opener: React.RefObject<HTMLElement | null>
  projectSwitch: Omit<ProjectSwitchPanelProps, 'atHost' | 'onClose' | 'className'>
  ground: Omit<GroundListProps, 'Row'>
}) {
  const desktop = useIsDesktop()
  const close = () => onOpenPanel(null)
  // A sheet must not outlive its breakpoint: it would dim and trap a desktop page. Only the change
  // of the breakpoint closes it: `onOpenPanel` is new after each address change, and the desktop bar
  // has its panels in the same state.
  const closeSheet = React.useEffectEvent(close)
  React.useEffect(() => { if (desktop) closeSheet() }, [desktop])
  return (
    <>
      <BarSheet slot="project-switch-sheet" title="Switch project" titleClassName="sr-only" open={!desktop && openPanel === 'projects'} opener={opener} fallback='[data-slot="mobile-top-bar"] [data-slot="project-switch-button"]' onClose={close}>
        <ProjectSwitchPanel {...projectSwitch} onClose={close} className="flex-1 pt-2" />
      </BarSheet>
      <BarSheet slot="ground-sheet" title="Ground" titleClassName="px-[18px] pt-3 pb-1 text-[17px] leading-tight font-bold" open={!desktop && openPanel === 'ground'} opener={opener} fallback='[data-slot="mobile-tab-bar"] [data-tab="ground"]' onClose={close}>
        {/* A link to the open page, or one that opens a new tab, does not change the address. */}
        <div className="min-h-0 overflow-y-auto overscroll-contain px-2 pb-2" onClick={(event) => { if (event.target instanceof Element && event.target.closest('a')) close() }}>
          <GroundList {...ground} Row={SheetRow} />
        </div>
      </BarSheet>
    </>
  )
}

/** `outline-hidden` of a menu row would leave the ring of a sheet row undrawn. */
const SheetRow: GroundRowShell = ({ className, children }) => <Slot.Root className={cn(className, SHEET_ROW_CLASS, 'focus-visible:outline-solid')}>{children}</Slot.Root>

function BarSheet({ slot, title, titleClassName, open, opener, fallback, onClose, children }: {
  slot: string
  title: string
  titleClassName: string
  open: boolean
  opener: React.RefObject<HTMLElement | null>
  /** The control that gets the focus when the opener is gone. */
  fallback: string
  onClose: () => void
  children: React.ReactNode
}) {
  const content = React.useRef<HTMLDivElement>(null)
  // The keyboard of the search field covers the lower edge on iOS: stand on it.
  const { top, bottom } = useViewportInsets()
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <SheetContent
        ref={content}
        side="bottom"
        data-slot={slot}
        showCloseButton={false}
        aria-describedby={undefined}
        style={{ bottom, maxHeight: `calc(100dvh - ${top + bottom}px - 24px)` }}
        className="gap-0 overflow-hidden rounded-t-[20px] border-border bg-popover pt-[10px] pb-[env(safe-area-inset-bottom)] md:hidden"
        // Escape during a reorder drops the project where it was. The sheet stays.
        onEscapeKeyDown={(event) => {
          if (content.current?.querySelector('[data-dragging]')) event.preventDefault()
        }}
        // Radix skips links when it looks for the first control: Ground would open on its last row.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          content.current?.querySelector<HTMLElement>('input, a[href], button')?.focus({ preventScroll: true })
        }}
        // The opener is no SheetTrigger, so Radix has nothing to give the focus back to.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          returnFocus(opener, document.querySelector<HTMLElement>(fallback))
        }}
      >
        <SheetTitle className={titleClassName}>{title}</SheetTitle>
        {children}
      </SheetContent>
    </Sheet>
  )
}

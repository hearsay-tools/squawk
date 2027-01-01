import * as React from 'react'

import { ProjectSwitchPanel, type ProjectSwitchPanelProps } from '@/components/project-switch/project-switch-panel'
import type { BarPanel } from '@/components/station-bar/station-bar'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { returnFocus, type OpenBarPanel } from '@/lib/use-bar-panels'

/** The controls of the bar that open this panel. A press on one is theirs, not one outside. */
const OPENERS = '[data-slot="project-switch"]'

/** The project switch as a panel under the bar's switch: `wrapSwitch` of `StationBar`. */
export function ProjectSwitchPopover({ anchor, openPanel, onOpenPanel, opener, ...panel }: Omit<ProjectSwitchPanelProps, 'onClose' | 'className'> & {
  anchor: React.ReactElement
  openPanel: BarPanel | null
  onOpenPanel: OpenBarPanel
  /** The control that opened the panel (`useBarPanels`). */
  opener?: React.RefObject<HTMLElement | null> | undefined
}) {
  const content = React.useRef<HTMLDivElement>(null)
  const switchRef = React.useRef<HTMLDivElement>(null)
  const close = () => onOpenPanel(null)
  return (
    <Popover open={openPanel === 'projects'} onOpenChange={(open) => { if (!open) close() }}>
      <PopoverAnchor asChild ref={switchRef}>{anchor}</PopoverAnchor>
      <PopoverContent
        ref={content}
        aria-label="Switch project"
        align="start"
        sideOffset={14}
        collisionPadding={8}
        className="flex max-h-(--radix-popover-content-available-height) w-[600px] flex-col overflow-hidden p-0"
        onInteractOutside={(event) => {
          if (event.target instanceof Element && event.target.closest(OPENERS)) event.preventDefault()
        }}
        // Escape during a reorder drops the project where it was. The panel stays.
        onEscapeKeyDown={(event) => {
          if (content.current?.querySelector('[data-dragging]')) event.preventDefault()
        }}
        // The popover has no trigger of its own. A click that focused another control keeps it.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const active = document.activeElement
          if (active === null || active === document.body || content.current?.contains(active)) returnFocus(opener, switchRef.current?.querySelector('button'))
        }}
      >
        <ProjectSwitchPanel {...panel} onClose={close} />
      </PopoverContent>
    </Popover>
  )
}

import type { ReactElement } from 'react'

import { GroundList, type GroundListProps, type GroundRowShell } from '@/components/ground-menu/ground-list'
import type { BarPanel } from '@/components/station-bar/station-bar'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import type { OpenBarPanel } from '@/lib/use-bar-panels'

const MenuRow: GroundRowShell = ({ className, stays, children }) => (
  <DropdownMenuItem asChild className={className} onSelect={(event) => { if (stays) event.preventDefault() }}>{children}</DropdownMenuItem>
)

/** The Ground menu under the bar's Ground button: `wrapGround` of `StationBar`. */
export function GroundMenu({ button, openPanel, onOpenPanel, ...list }: Omit<GroundListProps, 'Row'> & {
  button: ReactElement
  openPanel: BarPanel | null
  onOpenPanel: OpenBarPanel
}) {
  return (
    <DropdownMenu open={openPanel === 'ground'} onOpenChange={(open) => onOpenPanel(open ? 'ground' : null)}>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={14} className="w-[292px] p-0">
        <GroundList {...list} Row={MenuRow} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

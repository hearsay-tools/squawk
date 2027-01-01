import type { ComponentProps, MouseEvent } from 'react'
import { LayoutGridIcon, ServerIcon } from 'lucide-react'

import { CockpitLink } from '@/components/cockpit-link'
import { ChevronDownIcon, LayersIcon, PlusIcon, SearchIcon } from '@/components/design-icons'
import { ElsewhereCounts } from '@/components/station-bar/station-glyph'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { openCommandPalette } from '@/lib/command-palette-events'
import { Link } from '@/lib/project-router'
import { localHostLabel } from '@/lib/host-context'
import { elsewhereWords, type ElsewhereSignal } from '@/lib/station-model'
import { commandShortcutHint } from '@/lib/use-command-shortcut'
import { cn } from '@/lib/utils'

/** The controls of the bar beside its stations. Each hides its label when the row's `data-drop`
 *  names it (`useBarDrops`), and keeps its accessible name. */

/** A button of the bar whose page is open. */
const CURRENT_BUTTON = 'aria-[current=page]:border-control-border aria-[current=page]:bg-muted'

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'

/** A saved host that needs a look. A connected, connecting or paused host has no chip. */
export interface BarHost {
  id: string
  name: string
  health: 'offline' | 'degraded'
}

/** Both names can be long. In a narrow bar the project can use a second line. */
export function ScopeName({ host, name, singleLine }: { host: string | null; name: string; singleLine?: boolean }) {
  const Icon = host === null ? LayersIcon : ServerIcon
  return (
    <>
      <Icon aria-hidden="true" className="size-[1.15em] shrink-0 text-accent-text" />
      <span className={cn('flex min-w-0 items-center gap-x-2 text-start leading-4 max-md:gap-x-1 group-data-[drop~=host]/bar:gap-x-1', !singleLine && 'flex-wrap')}>
        {host === null ? null : (
          <span className="flex min-w-0 items-center gap-2 max-md:gap-1 group-data-[drop~=host]/bar:gap-1">
            <span data-slot="project-switch-host" className="max-w-40 truncate text-accent-text">{host}</span>
            <span aria-hidden="true" className="text-soft-foreground">/</span>
          </span>
        )}
        <span data-slot="project-switch-name" className="max-w-[180px] truncate">{name}</span>
      </span>
    </>
  )
}

/** The project and, beside it, what other projects need. Both parts open the same panel. The chevron
 *  goes and the name shortens only when every other part already gave way (`drop~=host`). */
export function ProjectSwitch({ project, scopeHost = localHostLabel(), elsewhere, open, onClick, className, ...props }: Omit<ComponentProps<'div'>, 'onClick'> & {
  project: { name: string } | null
  scopeHost?: string | null | undefined
  elsewhere: ElsewhereSignal | null
  open: boolean
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const name = scopeHost === null ? 'All hosts' : project?.name ?? 'All projects'
  const label = scopeHost === null ? name : `${scopeHost} / ${name}`
  const words = elsewhere && elsewhereWords(elsewhere, project ? 'in other projects' : 'on other hosts')
  return (
    // After the props: the popover's anchor passes its own slot.
    <div className={cn('flex h-[34px] shrink-0 items-stretch rounded-md border border-border bg-background touch:h-tap group-data-[drop~=host]/bar:min-w-0 group-data-[drop~=host]/bar:shrink', className)} {...props} data-slot="project-switch">
      <button
        type="button" onClick={onClick} aria-haspopup="dialog" aria-expanded={open} aria-label={`Switch project: ${label}`}
        title={label} data-slot="project-switch-button"
        className={cn('flex min-w-0 items-center gap-2 rounded-md px-2 text-[13px] active:bg-muted font-semibold max-md:gap-1.5 max-md:px-1.5 max-md:text-xs group-data-[drop~=host]/bar:gap-1 group-data-[drop~=host]/bar:px-1.5 group-data-[drop~=host]/bar:text-xs touch:min-w-tap pointer-hover:bg-muted', FOCUS_RING)}
      >
        <ScopeName host={scopeHost} name={name} />
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 group-data-[drop~=host]/bar:hidden" />
      </button>
      {elsewhere ? (
        <button
          type="button" onClick={onClick} aria-haspopup="dialog" aria-expanded={open} aria-label={words ?? undefined}
          title={words ?? undefined} data-slot="elsewhere-chip"
          className={cn('flex shrink-0 items-center gap-2 rounded-e-md border-s border-border px-2.5 group-data-[drop~=host]/bar:px-1.5 text-xs text-muted-foreground touch:min-w-tap pointer-hover:bg-muted', FOCUS_RING)}
        >
          <ElsewhereCounts signal={elsewhere} />
          <span aria-hidden="true" className="group-data-[drop~=detail]/bar:hidden">elsewhere</span>
        </button>
      ) : null}
    </div>
  )
}

export function HostChip({ host: { id, name, health } }: { host: BarHost }) {
  const label = `${name} ${health}`
  return (
    <Button asChild variant="outline" size="sm" data-slot="host-chip" data-health={health} className="text-xs font-medium">
      <CockpitLink workspace to={`/hosts#host-${id}`} aria-label={label} title={label}>
        <StatusDot aria-hidden="true" shape={health === 'offline' ? 'ring' : 'filled'} />
        <span className="max-w-[160px] truncate group-data-[drop~=host]/bar:hidden">{label}</span>
      </CockpitLink>
    </Button>
  )
}

/** Looks like a field and opens the command palette, which has the real one. */
export function SearchField() {
  const hint = commandShortcutHint('k')
  return (
    <Button
      variant="outline" size="sm" onClick={openCommandPalette} aria-label="Find a task or page" title={`Find a task or page (${hint})`} data-slot="bar-search"
      className="w-[280px] min-w-[150px] shrink justify-start border-control-border bg-background font-normal text-soft-foreground group-data-[drop~=search]/bar:w-auto group-data-[drop~=search]/bar:border-border group-data-[drop~=search]/bar:bg-card group-data-[drop~=search]/bar:min-w-0 group-data-[drop~=search]/bar:shrink-0"
    >
      <SearchIcon aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-start group-data-[drop~=search]/bar:hidden">Find a task or page</span>
      <kbd aria-hidden="true" className="shrink-0 font-sans text-xs group-data-[drop~=search]/bar:hidden">{hint}</kbd>
    </Button>
  )
}

/** Neutral: gold in the bar means only that a task needs the user. */
export function NewTaskLink({ current }: { current: boolean }) {
  return (
    <Button asChild variant="outline" size="sm" className={CURRENT_BUTTON}>
      <Link to="/new" aria-label="New task" title="New task (C)" aria-current={current ? 'page' : undefined} data-bar-item="new-task">
        <PlusIcon aria-hidden="true" />
        <span className="group-data-[drop~=new-task]/bar:hidden">New task</span>
      </Link>
    </Button>
  )
}

/** Opens the menu of every page that is not a station. */
export function GroundButton({ current, open, className, ...props }: ComponentProps<typeof Button> & { current: boolean; open: boolean }) {
  return (
    <Button
      variant="outline" size="sm" aria-haspopup="menu" aria-expanded={open} aria-label="Ground" aria-current={current ? 'page' : undefined} title="Ground: every other page"
      className={cn(CURRENT_BUTTON, 'aria-expanded:bg-muted', className)}
      {...props}
      data-slot="ground-button"
    >
      <LayoutGridIcon aria-hidden="true" />
      <span className="group-data-[drop~=ground]/bar:hidden">Ground</span>
      <ChevronDownIcon aria-hidden="true" className="size-3 group-data-[drop~=ground]/bar:hidden" />
    </Button>
  )
}

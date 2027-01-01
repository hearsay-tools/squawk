import { useMemo, useState, type KeyboardEvent } from 'react'
import { ServerIcon } from 'lucide-react'
import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'

import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, FolderOpenIcon } from '@/components/design-icons'
import { chevron, chipClass, usePickerPopover } from '@/components/picker-pill'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { hostStatePresentation } from '@/lib/host-state'
import { orderProjects } from '@/lib/project-order'
import { useProjectOrder } from '@/lib/use-project-order'
import { cn } from '@/lib/utils'

import { hasCheckout, joinTaskProjects, matchProjects, type RemoteCheckout, type TaskProjectRow } from './new-task-projects'

function ProjectOption({ row, selected, disabled, pick }: {
  row: TaskProjectRow
  selected: boolean
  disabled: boolean
  pick: (row: TaskProjectRow) => void
}) {
  const { local, project, copies } = row
  const available = copies.filter(copy => copy.state === 'connected')
  const hosts = copies.map(copy => copy.state === 'connected'
    ? copy.hostLabel : `${copy.hostLabel} · ${hostStatePresentation(copy.state).label}`)
  return (
    <CommandItem
      value={row.key}
      data-slot="project-option"
      data-project-id={project.id}
      className={copies.length ? 'touch:min-h-tap' : undefined}
      disabled={row.disabled || (!local && disabled)}
      onSelect={() => pick(row)}
    >
      <span className="min-w-0 flex-1 text-xs">
        <span className="block truncate font-medium">{project.name}</span>
        {!local && (
          <span className="mt-0.5 flex items-start gap-1 text-muted-foreground">
            <ServerIcon aria-hidden="true" className="mt-0.5 size-3" />
            <span className="[overflow-wrap:anywhere]">
              {hosts.join(', ')}
              {copies.length === 1 && project.id !== project.name ? ` · ${project.id}` : null}
            </span>
          </span>
        )}
      </span>
      {project.status === 'missing' ? (
        <span className="shrink-0 text-xs text-soft-foreground">folder not found</span>
      ) : project.branch !== undefined && (local || copies.length === 1) ? (
        <span className={cn('font-mono text-xs text-soft-foreground', local ? 'shrink-0' : 'max-w-1/2 truncate')}>{project.branch}</span>
      ) : null}
      {selected && <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-link-foreground" />}
      {!local && available.length > 1 && <ChevronRightIcon aria-hidden="true" />}
    </CommandItem>
  )
}

function stepHost(event: KeyboardEvent<HTMLDivElement>) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (!step || !(event.target instanceof HTMLButtonElement)) return
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
  event.preventDefault()
  buttons[buttons.indexOf(event.target) + step]?.focus()
}

/** A local pick changes the form's project. A remote pick names its exact checkout. */
export function ProjectPill({ projects, projectId, selectedHost, selectedName, hosts, moveDisabled, onPick, onSelectHost }: {
  projects: readonly ProjectListEntry[]
  projectId: string | undefined
  selectedHost?: string | null | undefined
  selectedName?: string | undefined
  hosts: readonly HostProjectsEntry[]
  moveDisabled: boolean
  onPick: (projectId: string) => void
  onSelectHost: (host: RemoteCheckout) => void
}) {
  const { open, search, setSearch, onOpenChange } = usePickerPopover()
  const { order } = useProjectOrder()
  const rows = useMemo(() => joinTaskProjects(orderProjects(projects, order), hosts), [projects, order, hosts])
  const [returning, setReturning] = useState(false)
  const [choosing, setChoosing] = useState<TaskProjectRow | null>(null)
  if ((!open && !selectedName && rows.length <= 1) || projectId === undefined) return null
  const selected = projects.find(project => project.id === projectId)
  const matched = matchProjects(rows, search)
  function toggle(next: boolean) {
    setReturning(false)
    setChoosing(null)
    onOpenChange(next)
  }
  function choose(copy: RemoteCheckout) {
    toggle(false)
    onSelectHost(copy)
  }
  function pick(row: TaskProjectRow) {
    if (row.local) {
      onPick(row.project.id)
      toggle(false)
      return
    }
    const available = row.copies.filter(copy => copy.state === 'connected')
    if (available.length === 1) choose(available[0]!)
    else setChoosing(row)
  }
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <button
          disabled={moveDisabled}
          type="button"
          data-slot="project-pill"
          aria-label="Project"
          title="Which project this task runs in — its skills, workflows, settings and draft"
          className={cn(chipClass, 'border-foreground/60 font-semibold text-foreground')}
        >
          <FolderOpenIcon aria-hidden="true" className="size-3 shrink-0 text-soft-foreground" />
          <span className="max-w-40 truncate">{selectedName ?? selected?.name ?? projectId}</span>
          {chevron}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={8} className="w-[300px] max-w-[calc(100vw-2rem)] p-0">
        {choosing ? (
          <div className="max-h-(--radix-popover-content-available-height) overflow-y-auto p-1" onKeyDown={stepHost}>
            <div className="mb-1 flex items-center gap-2 border-b pb-1 text-xs font-medium">
              <Button type="button" size="sm" variant="ghost" onClick={() => { setReturning(true); setChoosing(null) }}>
                <ArrowLeftIcon aria-hidden="true" /> Back
              </Button>
              <span className="truncate">Run {choosing.project.name} on</span>
            </div>
            {choosing.copies.filter(copy => copy.state === 'connected').map((copy, index) => {
              const available = hasCheckout(hosts, copy)
              return (
                <Button
                  key={copy.hostId}
                  type="button"
                  size="block"
                  variant="ghost"
                  autoFocus={index === 0}
                  disabled={moveDisabled || !available}
                  onClick={() => choose(copy)}
                >
                  <ServerIcon aria-hidden="true" />
                  <span className="[overflow-wrap:anywhere]">{copy.hostLabel}{available ? '' : ' · Unavailable'}</span>
                </Button>
              )
            })}
          </div>
        ) : (
          <Command shouldFilter={false}>
            <CommandInput autoFocus={returning} placeholder="search projects…" value={search} onValueChange={setSearch} />
            <CommandList data-slot="project-menu" className="max-h-[min(18rem,calc(var(--radix-popover-content-available-height)-3rem))]">
              {matched.length === 0 ? <CommandEmpty>Nothing matches.</CommandEmpty> : null}
              {matched.map(row => (
                <ProjectOption
                  key={row.key}
                  row={row}
                  selected={selectedHost ? row.copies.some(copy => copy.hostId === selectedHost && copy.project.id === projectId) : row.local && row.project.id === projectId}
                  disabled={moveDisabled}
                  pick={pick}
                />
              ))}
            </CommandList>
            <p className="border-t border-border px-3 py-2 text-xs leading-snug text-soft-foreground">
              {hosts.length ? 'Skills, workflows and settings come from the selected checkout.' : 'Skills, workflows, settings and the draft re-resolve against the selected project.'}
            </p>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  )
}

import * as React from 'react'
import type { ReactNode } from 'react'
import type { CockpitTaskFilterItem } from '@open-mercato/cezar-api-client'
import { ListFilterIcon } from 'lucide-react'

import { Count } from '@/components/data-primitives'
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useCockpitTaskFilters } from '@/lib/capabilities'
import { getActiveHostId } from '@/lib/host-context'
import { readStoredSidebarOrigin, writeStoredSidebarOrigin } from '@/lib/sidebar-origin'
import { availableOrigin, parseOrigin, taskOrigins, type TaskOrigin } from '@/lib/task-origin'
import { cn } from '@/lib/utils'

/**
 * The sidebar task list's origin filter: All, Direct, or any plugin-registered task filter ID.
 * It filters Working and Finished; Needs you lists every origin (`lib/sidebar-origin.ts`).
 *
 * The Tasks table keeps its own origin in the URL. Changing one must not change the other.
 * Context is what keeps every sidebar group on the same question; the table is not a consumer.
 *
 * Stored per host in the browser. While destination health is unknown, saved storage is never
 * overwritten; once settled, the active origin is validated against destination `cockpitTaskFilters`.
 */
type SidebarOriginValue = [
  origin: TaskOrigin,
  setOrigin: (origin: TaskOrigin) => void,
  taskFilters: readonly CockpitTaskFilterItem[],
]

const EMPTY_FILTERS: readonly CockpitTaskFilterItem[] = []

const SidebarOriginContext = React.createContext<SidebarOriginValue | null>(null)

export function SidebarOriginProvider({ children }: { children: ReactNode }) {
  const hostId = getActiveHostId()
  const [state, setState] = React.useState<{ hostId: string | null; picked: TaskOrigin }>(() => ({
    hostId,
    picked: readStoredSidebarOrigin(),
  }))
  const picked = state.hostId === hostId ? state.picked : readStoredSidebarOrigin()
  React.useEffect(() => {
    if (state.hostId !== hostId) setState({ hostId, picked: readStoredSidebarOrigin() })
  }, [hostId, state.hostId])
  const knownFilters = useCockpitTaskFilters()
  const taskFilters = knownFilters ?? EMPTY_FILTERS
  const origin = knownFilters === undefined ? 'all' : availableOrigin(picked, knownFilters)
  const setOrigin = React.useCallback((next: TaskOrigin) => {
    const active = getActiveHostId()
    setState({ hostId: active, picked: next })
    writeStoredSidebarOrigin(next)
  }, [])
  // The tuple is memoized so a re-render of the provider (which sits high in the tree) does not
  // invalidate the context for every consumer below it.
  const value = React.useMemo((): SidebarOriginValue => [origin, setOrigin, taskFilters], [origin, setOrigin, taskFilters])
  return <SidebarOriginContext.Provider value={value}>{children}</SidebarOriginContext.Provider>
}

/** Throws without a provider, on purpose: a default would let a sidebar consumer mount outside
 *  the shell and quietly keep its own private filter. */
export function useSidebarOrigin(): SidebarOriginValue {
  const value = React.useContext(SidebarOriginContext)
  if (!value) throw new Error('useSidebarOrigin must be used inside a <SidebarOriginProvider>')
  return value
}

/**
 * The filter's control in the task list's header: an icon button that opens the registered origins
 * with their counts. While a filter is on, the button takes the pressed origin chip's tint and
 * names the origin, so the header says what the list leaves out.
 */
export function SidebarOriginFilter({ origin, counts, taskFilters, onChange }: {
  origin: TaskOrigin
  /** Unarchived tasks per origin (`originCounts`), the counts of the Tasks page's chips. */
  counts: Record<string, number>
  taskFilters: readonly CockpitTaskFilterItem[]
  onChange: (origin: TaskOrigin) => void
}) {
  const origins = taskOrigins(taskFilters)
  if (origins.length === 0) return null
  const label = origins.find((option) => option.value === origin)?.label
  const filtered = origin !== 'all'
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-slot="sidebar-origin-filter"
          data-origin={origin}
          aria-label={filtered ? `Task origin: ${label}` : 'Task origin: All'}
          title="Filter Working and Finished by task origin"
          className="group/origin inline-flex shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-link-foreground"
        >
          {/* The 22px pill is what is painted. On a phone the button around it is the 44px target
              every button gets (`styles/accessibility.css`), so the tint must not fill the button. */}
          <span
            className={cn(
              'inline-flex h-[22px] min-w-[22px] items-center justify-center gap-1 rounded-md text-xs font-medium text-soft-foreground group-hover/origin:bg-sidebar-row-hover group-hover/origin:text-foreground',
              filtered && 'bg-accent-strong/15 px-1.5 text-accent-text group-hover/origin:bg-accent-strong/20 group-hover/origin:text-accent-text',
            )}
          >
            <ListFilterIcon className="size-[13px] shrink-0" aria-hidden="true" />
            {filtered ? label : null}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} className="w-52 rounded-[10px] border-border bg-sidebar p-[5px]">
        <DropdownMenuLabel className="px-[9px] py-1 text-xs font-normal text-soft-foreground">Show in Working and Finished</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={origin} onValueChange={(value) => onChange(parseOrigin(value))}>
          {origins.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} data-origin={option.value} className="h-8 rounded-md text-[13px] text-foreground focus:bg-sidebar-row-hover max-md:min-h-tap">
              {option.label}
              <Count value={counts[option.value] ?? 0} className="ml-auto text-xs text-soft-foreground" />
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <p data-slot="sidebar-origin-hint" className="-mx-[5px] mt-[5px] border-t border-border px-[14px] pt-2 pb-1 text-xs text-soft-foreground">Needs you always lists every task.</p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

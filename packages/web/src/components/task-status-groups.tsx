import * as React from 'react'
import type { CockpitTaskFilterItem, RunSummary } from '@open-mercato/cezar-api-client'

import { Count } from '@/components/data-primitives'
import { TaskSectionCard, TaskSectionHeading, TaskSectionStrip } from '@/components/task-section-card'
import { Button } from '@/components/ui/button'
import type { BucketLabel } from '@/lib/task-groups'
import { groupTone, taskOrigins, type TaskOrigin } from '@/lib/task-origin'
import { cn } from '@/lib/utils'

/**
 * The Tasks pages' shared controls (hearsay-tools/cezarion#1616): the origin chips, the foldable
 * status groups, and a row's inline preview. Project tasks and All tasks render the same pieces,
 * so the two pages read as one surface.
 */

/** All / Direct / registered plugin task filters, each with the count it would show. Hidden when
 *  no plugin task filters are registered. Independent of Active / Archived tabs. */
export function OriginFilter({
  origin,
  counts,
  taskFilters,
  onChange,
  compact = false,
}: {
  origin: TaskOrigin
  counts: Record<string, number>
  taskFilters: readonly CockpitTaskFilterItem[]
  onChange: (origin: TaskOrigin) => void
  compact?: boolean
}) {
  const origins = taskOrigins(taskFilters)
  if (origins.length === 0) return null
  return (
    <div
      role="group"
      aria-label="Task origin"
      data-slot="origin-filter"
      className={cn(
        'flex flex-wrap items-center',
        compact ? 'inline-flex rounded-md border border-border bg-card p-0.5 gap-0.5' : 'gap-1.5',
      )}
    >
      {origins.map((option) => {
        const pressed = option.value === origin
        return (
          <button
            key={option.value}
            type="button"
            data-origin={option.value}
            aria-pressed={pressed}
            onClick={() => onChange(option.value)}
            className={cn(
              compact
                ? 'inline-flex min-h-tap items-center gap-1 rounded-sm px-2.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground md:min-h-0 md:h-8'
                : 'inline-flex min-h-tap items-center gap-1.5 rounded-full border border-border px-3 text-[13px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground',
              pressed && (compact ? 'bg-accent-strong/15 text-accent-text' : 'border-accent-strong bg-accent-strong/10 text-accent-text'),
            )}
          >
            {option.label}{' '}
            <Count value={counts[option.value] ?? 0} />
          </button>
        )
      })}
    </div>
  )
}

/**
 * Expand groups / Collapse groups: visibility only. Neither changes what the list holds. Shown
 * from `md`: on a phone each heading toggles its own group, and the first task stays above the
 * fold.
 */
export function GroupFoldControls({
  onExpand,
  onCollapse,
  compact = false,
  allCollapsed = false,
}: {
  onExpand: () => void
  onCollapse: () => void
  compact?: boolean
  allCollapsed?: boolean
}) {
  if (compact) {
    return (
      <div data-slot="group-fold-controls" className="hidden items-center md:flex">
        {allCollapsed ? (
          <Button type="button" variant="ghost" size="sm" className="px-2 text-xs text-muted-foreground" data-action="expand-groups" onClick={onExpand}>
            Expand all
          </Button>
        ) : (
          <Button type="button" variant="ghost" size="sm" className="px-2 text-xs text-muted-foreground" data-action="collapse-groups" onClick={onCollapse}>
            Collapse all
          </Button>
        )}
      </div>
    )
  }
  return (
    <div data-slot="group-fold-controls" className="hidden flex-wrap items-center gap-1 md:ml-auto md:flex md:gap-2">
      <Button type="button" variant="ghost" size="default" data-action="expand-groups" onClick={onExpand}>Expand groups</Button>
      <Button type="button" variant="ghost" size="default" data-action="collapse-groups" onClick={onCollapse}>Collapse groups</Button>
    </div>
  )
}

/**
 * One status group: a section card whose heading keeps its name, count and dot when folded, and
 * its rows. `folded` is the reader's saved choice; `collapsed` is what renders, which a search can
 * override to show a match without changing the saved choice.
 */
export function StatusGroupSection({
  id,
  label,
  count,
  members,
  folded,
  collapsed,
  onToggle,
  children,
}: {
  id: string
  label: BucketLabel
  count: number
  /** The runs whose outcome the heading dot reports: a failed one turns the Finished dot red. */
  members: readonly RunSummary[]
  folded: boolean
  collapsed: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  const tone = groupTone(label, members)
  return (
    <TaskSectionCard data-slot="task-status-group" data-bucket={label} data-folded={folded} data-tone={tone} aria-labelledby={`${id}-heading`}>
      <TaskSectionStrip open={!collapsed}>
        <TaskSectionHeading
          id={`${id}-heading`}
          label={label}
          count={count}
          tone={tone}
          className="flex-1"
          toggle={{ slot: 'status-group-toggle', collapsed, controls: `${id}-rows`, onToggle, className: 'min-h-tap px-4 md:min-h-[38px]' }}
        />
      </TaskSectionStrip>
      <div id={`${id}-rows`} hidden={collapsed}>
        {collapsed ? null : children}
      </div>
    </TaskSectionCard>
  )
}

/** A row's inline preview: the error a failed run recorded, the headline of the task's last report,
 *  and Open task. */
export function TaskPreview({ headline, error, open }: {
  headline?: string | undefined
  error?: string | undefined
  /** The Open task link, built by the caller's router. */
  open: React.ReactNode
}) {
  return (
    <div data-slot="task-preview" className="flex flex-col gap-2 text-xs">
      {error ? <p data-slot="task-preview-error" className="break-words text-semantic-red">{error}</p> : null}
      {headline ? <p data-slot="task-preview-headline" className="break-words text-foreground">{headline}</p> : null}
      <div>{open}</div>
    </div>
  )
}

import * as React from 'react'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import {
  ChevronsLeftIcon,
  ChevronsRightIcon,
  Clock3Icon,
  CoinsIcon,
  DollarSignIcon,
  LinkIcon,
  MemoryStickIcon,
} from 'lucide-react'
import { CpuIcon, FileDiffIcon, GitBranchIcon, WorkflowIcon } from '@/components/design-icons'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useRunUsage } from '@/api/global-events'
import type { TaskColumnDefinition, TaskColumnIcon, TaskColumnId } from '@/lib/task-columns'
import { usageCells, type UsageCell } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'

/** The detailed Project Tasks table's cells that read usage or fold away. */

export const TD_BASE = 'h-[88px] border-b border-border px-2.5 whitespace-nowrap first:pl-4 last:pr-4'

export function FoldedTd({ column }: { column: TaskColumnId }) {
  return (
    <div
      role="cell"
      aria-hidden="true"
      data-column-id={column}
      data-folded="true"
      className={cn(TD_BASE, 'px-0 first:pl-0 last:pr-0')}
    />
  )
}

export function UsageTds({
  run,
  cpuExpanded,
  memoryExpanded,
}: {
  run: RunSummary
  cpuExpanded: boolean
  memoryExpanded: boolean
}) {
  const sample = useRunUsage(run.id)
  const cells = usageCells(run, sample)
  return (
    <>
      {cpuExpanded ? <UsageTd column="cpu" cell={cells.cpu} /> : <FoldedTd column="cpu" />}
      {memoryExpanded ? <UsageTd column="memory" cell={cells.mem} /> : <FoldedTd column="memory" />}
    </>
  )
}

function UsageTd({ column, cell }: { column: 'cpu' | 'memory'; cell: UsageCell }) {
  const accessibleText = cell.text && cell.title ? `${cell.text}; ${cell.title}` : cell.text
  return (
    <div
      role="cell"
      data-usage={column === 'memory' ? 'mem' : column}
      data-column-id={column}
      data-usage-kind={cell.kind}
      className={cn(
        TD_BASE,
        'overflow-hidden text-right font-mono tabular-nums',
        cell.kind === 'live' && 'bg-accent-strong/5 text-xs font-medium text-foreground',
        cell.kind === 'peak' && 'text-xs text-supporting-foreground',
        cell.kind === 'none' && 'text-xs text-soft-foreground',
      )}
    >
      <BoundedMetric text={cell.text || '—'} accessibleText={accessibleText || undefined} />
    </div>
  )
}

export function BoundedMetric({ text, accessibleText }: { text: string; accessibleText?: string | undefined }) {
  return (
    <span
      data-slot="bounded-metric"
      {...(accessibleText ? { 'aria-label': accessibleText, title: accessibleText } : {})}
      className="block max-w-full overflow-hidden text-ellipsis"
    >
      {text}
    </span>
  )
}

function Th({
  children,
  right = false,
  columnId,
  folded = false,
}: {
  children: React.ReactNode
  right?: boolean
  columnId: TaskColumnId
  folded?: boolean
}) {
  return (
    <div
      role="columnheader"
      data-column-id={columnId}
      data-folded={folded || undefined}
      className={cn(
        'h-[38px] border-b border-border px-2.5 text-left text-xs font-semibold tracking-[0.05em] whitespace-nowrap text-supporting-foreground uppercase first:pl-4 last:pr-4',
        right && 'text-right',
        folded && 'px-0 first:pl-0 last:pr-0',
      )}
    >
      {children}
    </div>
  )
}

export function TaskColumnHeader({
  column,
  expanded,
  onToggle,
  disabled,
}: {
  column: TaskColumnDefinition
  expanded: boolean
  onToggle: (id: TaskColumnId) => void
  disabled: boolean
}) {
  if (!column.canFold) {
    return (
      <Th columnId={column.id} right={column.align === 'right'}>
        {column.label}
      </Th>
    )
  }

  const action = expanded ? 'Fold' : 'Expand'
  return (
    <Th columnId={column.id} right={column.align === 'right'} folded={!expanded}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`${action} ${column.label} column`}
            aria-pressed={expanded}
            disabled={disabled}
            onClick={() => onToggle(column.id)}
            className={cn(
              'inline-flex h-8 w-full items-center gap-1 rounded-sm px-0.5 text-inherit outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-wait disabled:opacity-60',
              column.align === 'right' ? 'justify-end' : 'justify-start',
              !expanded && 'justify-center px-0',
            )}
          >
            {expanded ? (
              <>
                <span className="min-w-0 truncate">{column.label}</span>
                <ChevronsLeftIcon className="size-3 opacity-55" aria-hidden="true" />
              </>
            ) : (
              <>
                <TaskColumnIconView icon={column.icon} />
                <ChevronsRightIcon className="size-3 opacity-70" aria-hidden="true" />
              </>
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">
          {column.label} · {action} column
        </TooltipContent>
      </Tooltip>
    </Th>
  )
}

function TaskColumnIconView({ icon }: { icon?: TaskColumnIcon | undefined }) {
  const className = 'size-3.5'
  switch (icon) {
    case 'workflow':
      return <WorkflowIcon className={className} aria-hidden="true" />
    case 'branch':
      return <GitBranchIcon className={className} aria-hidden="true" />
    case 'diff':
      return <FileDiffIcon className={className} aria-hidden="true" />
    case 'reference':
      return <LinkIcon className={className} aria-hidden="true" />
    case 'tokens':
      return <CoinsIcon className={className} aria-hidden="true" />
    case 'cost':
      return <DollarSignIcon className={className} aria-hidden="true" />
    case 'cpu':
      return <CpuIcon className={className} aria-hidden="true" />
    case 'memory':
      return <MemoryStickIcon className={className} aria-hidden="true" />
    case 'started':
      return <Clock3Icon className={className} aria-hidden="true" />
    default:
      return null
  }
}

import type { RunSummary } from '@open-mercato/cezar-api-client'
import { useRunUsage } from '@/api/global-events'
import type { TaskColumnId } from '@/lib/task-columns'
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

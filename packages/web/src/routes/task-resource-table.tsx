import * as React from 'react'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { DiffStat, RelativeTime } from '@/components/data-primitives'
import { DirectionalUsage, directionalUsageLabel } from '@/components/directional-usage'
import { Pill } from '@/components/pill'
import { TaskReferenceChip } from '@/components/reference-conflict-action'
import { SquawkCode } from '@/components/squawk-code'
import { TaskListItems } from '@/components/task-list-items'
import { RunReportHeadline } from '@/components/task-report-headline'
import { TaskListFrame } from '@/components/task-section-card'
import { EditableRunTitle, TaskRowLabelPill } from '@/components/task-table'
import { TooltipProvider } from '@/components/ui/tooltip'
import { UNREAD_ROW_CLASS } from '@/components/unread-mark'
import { deriveAttention } from '@/lib/attention'
import { useNavigate } from '@/lib/project-router'
import { isUnread } from '@/lib/read-state'
import { runStatusPresentation } from '@/lib/status-semantics'
import { isColumnExpanded, type NormalizedExpandedColumns, type TaskColumnDefinition } from '@/lib/task-columns'
import { runTitle } from '@/lib/task-groups'
import { taskResourceGrid } from '@/lib/task-list-render'
import type { TaskRowModel } from '@/lib/task-model'
import { formatCost, scheduledResume, taskReference, workflowLabel } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'
import type { ResourceTableProps } from './finished-source'
import { BranchChip, Dash } from './task-list-parts'
import { BoundedMetric, FoldedTd, TD_BASE, TaskColumnHeader, UsageTds } from './task-resource-cells'

/** A project's detailed desktop table: every resource column, each foldable from its header. */
export function TaskResourceTable({ rows, columns, choices, now, onArchive, onTogglePin }: ResourceTableProps) {
  return (
    <TaskListFrame data-slot="tasks-table" className="overflow-x-auto">
      <TooltipProvider>
        <div
          role="table"
          aria-rowcount={rows.length + 1}
          className="task-resource-grid"
          style={taskResourceGrid(columns, choices.expanded) as React.CSSProperties}
        >
          <div role="row" aria-rowindex={1} className="task-resource-row">
            {columns.map((column) => (
              <TaskColumnHeader
                key={column.id}
                column={column}
                expanded={isColumnExpanded(column.id, choices.expanded)}
                onToggle={choices.toggle}
                disabled={choices.pending}
              />
            ))}
          </div>
          <TaskListItems itemSize={76} items={rows} itemKey={(row) => row.runId}>
            {(row, index) => (
              <TableRow
                rowIndex={index + 2}
                row={row}
                onArchive={onArchive}
                onTogglePin={onTogglePin}
                now={now}
                columns={columns}
                expandedColumns={choices.expanded}
              />
            )}
          </TaskListItems>
        </div>
      </TooltipProvider>
    </TaskListFrame>
  )
}

interface TableRowProps extends Pick<ResourceTableProps, 'columns' | 'now' | 'onArchive' | 'onTogglePin'> {
  rowIndex: number
  row: TaskRowModel
  expandedColumns: NormalizedExpandedColumns
}

/** Every cell reads the run, so a rebuilt model of the same run changes nothing here. */
function sameRow({ row: before, ...previous }: TableRowProps, { row: after, ...next }: TableRowProps): boolean {
  return before.run === after.run && (Object.keys(previous) as (keyof typeof previous)[]).every((key) => previous[key] === next[key])
}

const TableRow = React.memo(function TableRow({
  rowIndex,
  row,
  onArchive,
  onTogglePin,
  now,
  columns,
  expandedColumns,
}: TableRowProps) {
  const navigate = useNavigate()
  const { run } = row
  const attention = deriveAttention(run)
  const scheduled = scheduledResume(run)
  const to = `/tasks/${run.id}`
  const cost = formatCost(run.costUsd)
  const reference = taskReference(run)

  return (
    <div
      role="row"
      aria-rowindex={rowIndex}
      data-slot="task-table-row"
      data-run-id={run.id}
      onClick={(event) => {
        if ((event.target as Element).closest('a, button, input')) return
        navigate(to)
      }}
      className={cn('task-resource-row group/row cursor-pointer hover:bg-muted', isUnread(run) && UNREAD_ROW_CLASS)}
    >
      {columns.map((column) => {
        if (column.id === 'memory') return null
        if (column.id === 'cpu') {
          return (
            <UsageTds
              key={column.id}
              run={run}
              cpuExpanded={isColumnExpanded('cpu', expandedColumns)}
              memoryExpanded={isColumnExpanded('memory', expandedColumns)}
            />
          )
        }
        return (
          <TaskTableCell
            key={column.id}
            column={column}
            expanded={isColumnExpanded(column.id, expandedColumns)}
            run={run}
            attention={attention}
            scheduled={scheduled}
            reference={reference}
            cost={cost}
            to={to}
            onQuickArchive={onArchive && (() => onArchive(row))}
            onTogglePin={onTogglePin && ((pinned) => onTogglePin(row, pinned))}
            now={now}
          />
        )
      })}
    </div>
  )
}, sameRow)

function DetailedTaskCell({
  run,
  to,
  onQuickArchive,
  onTogglePin,
}: {
  run: RunSummary
  to: string
  onQuickArchive?: (() => void) | undefined
  onTogglePin?: ((pinned: boolean) => void) | undefined
}) {
  const rowLabels = run.cockpitRowLabels?.filter(label => !label.sidebarOnly) ?? []
  return (
    <div role="cell" data-column-id="task" className={cn(TD_BASE, 'min-w-0 whitespace-normal')}>
      <EditableRunTitle
        run={run}
        to={to}
        title={runTitle(run)}
        isWorker={run.delegation?.role === 'worker'}
        pinned={Boolean(run.pinned)}
        onTogglePin={onTogglePin}
        onQuickArchive={onQuickArchive}
        lines={2}
      />
      <RunReportHeadline run={run} className="mt-0.5" />
      {rowLabels.length > 0 ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {rowLabels.map((label) => (
            <TaskRowLabelPill key={label.id} label={label} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function DetailedStatusCell({
  run,
  attention,
  scheduled,
}: {
  run: RunSummary
  attention: ReturnType<typeof deriveAttention>
  scheduled: ReturnType<typeof scheduledResume>
}) {
  const status = runStatusPresentation(run, attention)
  return (
    <div role="cell" data-column-id="status" className={cn(TD_BASE, 'overflow-hidden')}>
      <Pill
        dot={status.tone}
        shape={status.shape}
        pulse={status.pulse}
        title={scheduled?.title ?? status.label}
        className="w-full max-w-full overflow-hidden"
      >
        <span className="min-w-0 whitespace-normal">
          {status.label}
          {scheduled ? (
            <>
              {' '}
              <span className="block tabular-nums">{scheduled.label}</span>
            </>
          ) : null}
        </span>
      </Pill>
    </div>
  )
}

function TaskTableCell({
  column,
  expanded,
  run,
  attention,
  scheduled,
  reference,
  cost,
  to,
  onQuickArchive,
  onTogglePin,
  now,
}: {
  column: TaskColumnDefinition
  expanded: boolean
  run: RunSummary
  attention: ReturnType<typeof deriveAttention>
  scheduled: ReturnType<typeof scheduledResume>
  reference: ReturnType<typeof taskReference>
  cost: string
  to: string
  onQuickArchive?: (() => void) | undefined
  onTogglePin?: ((pinned: boolean) => void) | undefined
  now: number
}) {
  if (!expanded) return <FoldedTd column={column.id} />

  switch (column.id) {
    case 'squawk':
      return (
        <div role="cell" data-column-id="squawk" className={TD_BASE}>
          {run.squawkCode ? <SquawkCode code={run.squawkCode} tone={runStatusPresentation(run, attention).tone} className="whitespace-normal wrap-anywhere" /> : <Dash />}
        </div>
      )
    case 'status':
      return <DetailedStatusCell run={run} attention={attention} scheduled={scheduled} />
    case 'task':
      return (
        <DetailedTaskCell
          run={run}
          to={to}
          onQuickArchive={onQuickArchive}
          onTogglePin={onTogglePin}
        />
      )
    case 'workflow':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'max-w-0 truncate text-[13px] text-muted-foreground')}>
          {workflowLabel(run)}
        </div>
      )
    case 'branch':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'max-w-0 overflow-hidden')}>
          {run.branch ? <BranchChip branch={run.branch} /> : <Dash />}
        </div>
      )
    case 'diff':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'overflow-hidden')}>
          {run.diffStat ? <DiffStat stat={run.diffStat} compact className="block max-w-full" /> : <Dash />}
        </div>
      )
    case 'reference':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'overflow-hidden')}>
          {reference ? (
            <TaskReferenceChip run={run} reference={reference} className="max-w-full overflow-hidden" />
          ) : (
            <Dash />
          )}
        </div>
      )
    case 'tokens': {
      const tokensLabel = directionalUsageLabel(run.inputTokens, run.outputTokens)
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'text-right text-xs text-muted-foreground')}>
          <DirectionalUsage
            inputTokens={run.inputTokens}
            outputTokens={run.outputTokens}
            variant="table"
            omitWhenUnknown={false}
            title={tokensLabel}
            className="block max-w-full overflow-hidden text-ellipsis"
          />
        </div>
      )
    }
    case 'cost':
      return (
        <div
          role="cell"
          data-column-id={column.id}
          className={cn(TD_BASE, 'text-right font-mono text-xs text-muted-foreground tabular-nums')}
        >
          {cost ? <BoundedMetric text={cost} accessibleText={`$${run.costUsd}`} /> : <Dash />}
        </div>
      )
    case 'started':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'text-right text-xs text-supporting-foreground')}>
          <RelativeTime iso={run.startedAt ?? run.createdAt} now={now} />
        </div>
      )
    default:
      return null
  }
}

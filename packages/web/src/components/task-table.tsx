import { SquawkCode } from '@/components/squawk-code'
import { deriveAttention } from '@/lib/attention'
import { runStatusPresentation } from '@/lib/status-semantics'
import * as React from 'react'
import { ArchiveRestoreIcon, EyeIcon, EyeOffIcon, PencilIcon } from 'lucide-react'
import { Link as RouterLink, useNavigate as useRouterNavigate } from 'react-router'

import type { CockpitTaskRowLabel, RunStatePreview, RunSummary } from '@open-mercato/cezar-api-client'
import { isSweepable } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { DiffStat, Path, RelativeTime } from '@/components/data-primitives'
import { ArchiveIcon } from '@/components/design-icons'
import { TitleEditInput } from '@/components/editable-title'
import { HostBadge, HostStalePill } from '@/components/host-state-pill'
import { TaskRowLabelGroup, TaskRowLabelPill } from '@/components/task-row-labels'
export { TaskRowLabelPill }
import { Pill } from '@/components/pill'
import { PinToggle } from '@/components/pin-toggle'
import { TaskReferenceChip } from '@/components/reference-conflict-action'
import { ReferenceList } from '@/components/reference-overflow'
import { guardSwipeStart, RunRowSwipeFrame } from '@/components/run-row-actions'
import { TaskListItems } from '@/components/task-list-items'
import { TaskCardBadge } from '@/components/task-card-badge'
import { TaskListFrame } from '@/components/task-section-card'
import { taskTitleInk, UNREAD_ROW_CLASS, UnreadMark } from '@/components/unread-mark'
import { TaskTelemetryPopover, TelemetryOpenButton } from '@/components/task-telemetry-popover'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSwipeToArchive } from '@/components/use-swipe-to-archive'
import { Link as ScopedLink, useNavigate as useScopedNavigate } from '@/lib/project-router'
import { PENDING_FINISH_LABEL, watchingPrLabel } from '@/lib/pr-watch-display'
import { isUnread } from '@/lib/read-state'
import {
  isColumnExpanded,
  normalizeExpandedColumns,
  TASK_COLUMNS,
  UNIFIED_TABLE_COLUMN_IDS,
  type NormalizedExpandedColumns,
  type TaskColumnDefinition,
  type TaskColumnId,
} from '@/lib/task-columns'
import type { TaskRowModel } from '@/lib/task-model'
import { useTaskTitleEditor } from '@/lib/task-title-editor'
import { cn } from '@/lib/utils'

/** Supported `<TaskTable />` layout densities across Project Tasks, Global Tasks, and mobile. */
export type TaskTableDensity = 'table' | 'compact' | 'card'

export interface TaskTableProps {
  items: readonly TaskRowModel[]
  density: TaskTableDensity
  now: number
  /** False keeps the column names for assistive technology only (e.g. second open group). */
  showHeader?: boolean
  /** Render the automatic project badge on each row (Global Tasks). */
  showProject?: boolean
  /** False hides the Reference column when no visible row has a PR or issue reference. */
  showReferences?: boolean
  /** Workspace-persisted column visibility map. */
  expandedColumns?: NormalizedExpandedColumns
  showTokens?: boolean
  showCost?: boolean
  /** Project Tasks uses project-scoped links; Global Tasks uses absolute `/p/:projectId/...` links. */
  scopedLinks?: boolean
  /** Project Tasks reads live SSE usage when the telemetry popover opens; Global Tasks uses snapshots. */
  liveUsageSource?: 'stream' | 'snapshot'
  /** Enable inline task title rename when mounted inside `TaskTitleEditorProvider`. */
  allowRename?: boolean
  onQuickArchive?: ((item: TaskRowModel) => void) | undefined
  onTogglePin?: ((item: TaskRowModel, pinned: boolean) => void) | undefined
  onArchive?: ((item: TaskRowModel, archived: boolean) => void) | undefined
  onSetRead?: ((item: TaskRowModel, read: boolean) => void) | undefined
  /** Swipe a finished phone card left to archive it (`card` density only). Resolving `false`
   *  (or rejecting) says the archive failed, and the card snaps back. Keep it stable: cards are
   *  memoised on their props. */
  onSwipeArchive?: ((item: TaskRowModel) => Promise<unknown>) | undefined
  busy?: boolean
  /** Historic surface slot names for E2E and route styling compatibility. */
  tableSlot?: string
  rowSlot?: string
  cardSlot?: string
}

const UNIFIED_COLUMN_SET = new Set<TaskColumnId>(UNIFIED_TABLE_COLUMN_IDS)

/** Ordered visible columns for `<TaskTable />` table and compact densities. */
export function resolveVisibleColumns(
  expandedColumns: NormalizedExpandedColumns,
  showReferences: boolean,
): TaskColumnDefinition[] {
  return TASK_COLUMNS.filter((column) => {
    if (!UNIFIED_COLUMN_SET.has(column.id)) return false
    if (column.id === 'task') return true
    if (column.id === 'reference' && !showReferences) return false
    return isColumnExpanded(column.id, expandedColumns)
  })
}

const MIN_TASK_COLUMN_WIDTH_PX = 240
const TABLE_COLUMN_GAP_PX = 10
const TABLE_HORIZONTAL_PADDING_PX = 32

function gridTemplateFor(columns: readonly TaskColumnDefinition[]): string {
  return columns
    .map((column) => (column.id === 'task' ? 'minmax(0, 1fr)' : column.width ?? '100px'))
    .join(' ')
}

function tableMinWidthPx(columns: readonly TaskColumnDefinition[]): number {
  const tracks = columns.reduce(
    (sum, column) =>
      sum + (column.id === 'task' ? MIN_TASK_COLUMN_WIDTH_PX : Number.parseFloat(column.width ?? '100') || 100),
    0,
  )
  const gaps = Math.max(0, columns.length - 1) * TABLE_COLUMN_GAP_PX
  return tracks + gaps + TABLE_HORIZONTAL_PADDING_PX
}

function titleTextClass(run: RunSummary, clamp: boolean): string {
  return cn(
    clamp
      ? 'line-clamp-2 min-w-0 whitespace-normal rounded-sm text-[13.5px] leading-[1.35]'
      : 'min-w-0 truncate rounded-sm text-[13px] leading-[18px]',
    taskTitleInk(run),
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground',
  )
}

const PREVIEW_BADGE: Record<RunStatePreview['kind'], { label: string; tone: string }> = {
  ask: { label: 'Ask', tone: 'text-semantic-amber' },
  permission: { label: 'Permission', tone: 'text-semantic-amber' },
  review: { label: 'Review', tone: 'text-accent-text' },
  error: { label: 'Error', tone: 'text-semantic-red' },
}

/**
 * Concise urgent or error preview rendered beneath the row metadata. Table rows wrap the text
 * across up to two lines so a pending question reads in the Task column; mobile cards
 * (`multiline`) wrap it across up to three lines.
 */
export function TaskStatePreview({
  preview,
  multiline = false,
  className,
}: {
  preview: RunStatePreview | undefined
  multiline?: boolean
  className?: string | undefined
}) {
  if (!preview) return null
  const badge = PREVIEW_BADGE[preview.kind]
  return (
    <p
      data-slot="task-state-preview"
      data-preview-kind={preview.kind}
      data-preview-lines={multiline ? '3' : '2'}
      title={preview.text}
      className={cn(
        'mt-1 min-w-0 break-words text-xs leading-[1.35] text-muted-foreground',
        multiline ? 'line-clamp-3' : 'line-clamp-2',
        className,
      )}
    >
      <span className={cn('mr-1.5 text-xs font-semibold', badge.tone)}>{badge.label}</span>
      {preview.text}
    </p>
  )
}

function ProjectBadge({ name, href, fullPage = false }: { name: string; href?: string | undefined; fullPage?: boolean | undefined }) {
  const cls = 'inline-flex h-[18px] max-w-[140px] shrink-0 items-center truncate rounded-md border border-border bg-muted px-1.5 font-mono text-xs leading-none font-medium text-foreground'
  if (!href) {
    return (
      <span data-slot="task-project" className={cls} title={name}>
        {name}
      </span>
    )
  }
  if (fullPage) {
    return (
      <a href={href} data-slot="task-project" title={name} className={cn(cls, 'hover:border-control-border hover:bg-muted/80')}>
        {name}
      </a>
    )
  }
  return (
    <RouterLink to={href} data-slot="task-project" title={name} className={cn(cls, 'hover:border-control-border hover:bg-muted/80')}>
      {name}
    </RouterLink>
  )
}

function TaskLink({ scoped, fullPage = false, to, className, title, children, ...props }: {
  scoped: boolean
  fullPage?: boolean | undefined
  to: string
  className?: string | undefined
  title?: string | undefined
  children: React.ReactNode
} & Record<string, unknown>) {
  if (fullPage) {
    return (
      <a href={to} title={title} className={className} {...props}>
        {children}
      </a>
    )
  }
  if (scoped) {
    return (
      <ScopedLink to={to} title={title} className={className} {...props}>
        {children}
      </ScopedLink>
    )
  }
  return (
    <RouterLink to={to} title={title} className={className} {...props}>
      {children}
    </RouterLink>
  )
}

function ArchiveTaskButton({ run, title, onArchive }: {
  run: RunSummary
  title: string
  onArchive?: (() => void) | undefined
}) {
  if (!onArchive || !isSweepable(run)) return null
  return (
    <button
      type="button"
      aria-label={`Archive ${title}`}
      title="Archive task"
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-soft-foreground hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-tap max-md:min-w-tap no-hover:min-h-tap no-hover:min-w-tap"
      onClick={(event) => {
        event.stopPropagation()
        onArchive()
      }}
    >
      <ArchiveIcon className="size-3.5" aria-hidden="true" />
    </button>
  )
}

export function EditableRunTitle({
  run,
  to,
  title,
  isWorker,
  pinned,
  rowLabels,
  scoped = true,
  onTogglePin,
  onQuickArchive,
  lines = 1,
  compact = false,
}: {
  run: RunSummary
  to: string
  title: string
  isWorker: boolean
  pinned: boolean
  rowLabels?: readonly CockpitTaskRowLabel[] | undefined
  scoped?: boolean
  onQuickArchive?: (() => void) | undefined
  onTogglePin?: ((pinned: boolean) => void) | undefined
  lines?: 1 | 2
  compact?: boolean
}) {
  const editor = useTaskTitleEditor(run)
  const { tone } = runStatusPresentation(run, deriveAttention(run))
  if (editor.editing) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-slot="table-title-editor">
        <TitleEditInput editor={editor} className="basis-full text-[13px] font-medium" />
        <Button size="sm" aria-label="Save title" onMouseDown={(event) => event.preventDefault()} onClick={editor.commit}>
          Save
        </Button>
        <Button size="sm" variant="outline" aria-label="Cancel rename" onMouseDown={(event) => event.preventDefault()} onClick={editor.cancel}>
          Cancel
        </Button>
      </div>
    )
  }
  const titleClass = cn(
    lines === 2
      ? 'line-clamp-2 min-w-0 whitespace-normal rounded-sm text-[13px] leading-[18px]'
      : 'min-w-0 truncate rounded-sm text-[13px] leading-[18px]',
    taskTitleInk(run),
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground',
  )
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5', compact || lines === 1 ? 'h-[18px]' : 'min-h-[18px]')}>
      {isWorker ? <span className="shrink-0 text-xs text-muted-foreground">Worker</span> : null}
      <SquawkCode code={run.squawkCode} tone={tone} />
      <TaskLink scoped={scoped} to={to} title={title} data-task-control="title" className={titleClass}>
        {title}
      </TaskLink>
      <TaskRowLabelGroup labels={rowLabels} />
      {isUnread(run) ? <UnreadMark /> : null}
      <button
        type="button"
        data-slot="row-rename"
        aria-label="Rename task"
        onClick={editor.begin}
        className="shrink-0 rounded-sm p-0.5 text-soft-foreground opacity-0 transition-opacity group-hover/row:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <PencilIcon className="size-3" aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="flex-1" />
      {onTogglePin ? (
        <PinToggle
          pinned={pinned}
          onToggle={onTogglePin}
          className="size-[19px] opacity-70 group-hover/row:opacity-100 focus-visible:opacity-100 no-hover:opacity-100 data-[pinned=true]:opacity-100"
        />
      ) : null}
      <ArchiveTaskButton run={run} title={title} onArchive={onQuickArchive} />
    </span>
  )
}

function EditableTaskTitle({ model, scoped, onQuickArchive, onTogglePin, compact }: {
  model: TaskRowModel
  scoped: boolean
  onQuickArchive?: ((item: TaskRowModel) => void) | undefined
  onTogglePin?: ((item: TaskRowModel, pinned: boolean) => void) | undefined
  compact: boolean
}) {
  return (
    <EditableRunTitle
      run={model.run}
      to={model.href}
      title={model.title}
      isWorker={model.isWorker}
      pinned={model.pinned}
      rowLabels={model.rowLabels}
      scoped={scoped}
      onTogglePin={onTogglePin ? (pinned) => onTogglePin(model, pinned) : undefined}
      onQuickArchive={onQuickArchive ? () => onQuickArchive(model) : undefined}
      compact={compact}
    />
  )
}

function StaticTaskTitle({ model, scoped, onQuickArchive, onTogglePin, clamp }: {
  model: TaskRowModel
  scoped: boolean
  onQuickArchive?: ((item: TaskRowModel) => void) | undefined
  onTogglePin?: ((item: TaskRowModel, pinned: boolean) => void) | undefined
  clamp: boolean
}) {
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5', clamp ? 'items-start' : 'h-[18px]')}>
      {model.isWorker ? <span className="shrink-0 text-xs text-muted-foreground">Worker</span> : null}
      <SquawkCode code={model.run.squawkCode} tone={model.status.tone} />
      <TaskLink scoped={scoped} fullPage={model.fullPageNav} to={model.href} title={model.title} data-task-control="title" className={cn(titleTextClass(model.run, clamp), clamp && 'flex-1')}>
        {model.title}
      </TaskLink>
      {!clamp ? <TaskRowLabelGroup labels={model.rowLabels} /> : null}
      {model.unread ? <UnreadMark /> : null}
      {!clamp ? <span aria-hidden="true" className="flex-1" /> : null}
      {onTogglePin ? (
        <PinToggle
          pinned={model.pinned}
          onToggle={(pinned) => onTogglePin(model, pinned)}
          className={clamp ? '-mt-0.5 shrink-0' : 'size-[19px] opacity-70 group-hover/row:opacity-100 focus-visible:opacity-100 no-hover:opacity-100 data-[pinned=true]:opacity-100'}
        />
      ) : null}
      <ArchiveTaskButton run={model.run} title={model.title} onArchive={onQuickArchive ? () => onQuickArchive(model) : undefined} />
    </span>
  )
}

function RowStatusPills({ model }: { model: TaskRowModel }) {
  const { status, scheduled } = model
  const statusLabel = model.pendingFinish ? PENDING_FINISH_LABEL : status.label
  return (
    <>
      <Pill
        data-pending-finish={model.pendingFinish ? 'true' : undefined}
        dot={status.tone}
        shape={status.shape}
        pulse={model.hostStale ? false : status.pulse}
        title={scheduled?.title ?? statusLabel}
        className="shrink-0 py-0.5"
      >
        {statusLabel}
        {scheduled ? <span className="tabular-nums"> {scheduled.label}</span> : null}
      </Pill>
      {model.watchingPrNumber !== undefined ? (
        <Pill
          data-slot="watching-pr-pill"
          dot="running"
          shape="ring"
          pulse={false}
          className="shrink-0 py-0.5"
        >
          {watchingPrLabel(model.watchingPrNumber)}
        </Pill>
      ) : null}
    </>
  )
}

function RowMetaLine({ model, showProject, showRowLabelsOnMeta, singleLine = false, trailing, className }: {
  model: TaskRowModel
  showProject: boolean
  showRowLabelsOnMeta: boolean
  singleLine?: boolean
  trailing?: React.ReactNode
  className?: string | undefined
}) {
  const { queuePosition, runnerModel, tags } = model
  const scrollAccess = singleLine ? {
    role: 'group',
    'aria-label': `Metadata for ${model.title}`,
    tabIndex: 0,
    onFocusCapture: (event: React.FocusEvent<HTMLDivElement>) => {
      if (event.currentTarget.scrollWidth > event.currentTarget.clientWidth) {
        event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    },
  } : undefined
  return (
    <div data-slot="task-meta-line" {...scrollAccess} className={cn('mt-1 flex min-w-0 items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground', singleLine ? 'flex-nowrap overflow-x-auto whitespace-nowrap [scrollbar-width:none]' : 'flex-wrap', className)}>
      <RowStatusPills model={model} />
      {model.openCardCount > 0 ? <TaskCardBadge count={model.openCardCount} leadTitle={model.firstOpenCardTitle} /> : null}
      {model.hostStale ? <HostStalePill /> : null}
      {showProject && model.hostLabel ? <HostBadge label={model.hostLabel} hostId={model.hostId} /> : null}
      {showProject && model.projectName ? <ProjectBadge name={model.projectName} href={model.projectHref} fullPage={model.fullPageNav} /> : null}
      {showRowLabelsOnMeta ? model.rowLabels.map((label) => <TaskRowLabelPill key={label.id} label={label} />) : null}
      {runnerModel ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span aria-hidden="true" className="max-md:hidden">·</span>
          <span data-slot="task-runner-model" title={runnerModel} className="min-w-0 truncate">{runnerModel}</span>
        </span>
      ) : null}
      {model.run.status === 'queued' && queuePosition !== null ? (
        <>
          <span aria-hidden="true">·</span>
          <span data-slot="queue-note" className="shrink-0 tabular-nums">#{queuePosition} in queue</span>
        </>
      ) : null}
      {tags.map((tag) => (
        <span key={tag} data-slot="task-tag" className={cn('rounded bg-muted px-1.5 py-px text-xs text-soft-foreground', singleLine && 'min-w-0 truncate')}>
          {tag}
        </span>
      ))}
      {trailing}
    </div>
  )
}

function PopoverRowActions({ model, onSetRead, onArchive, busy }: {
  model: TaskRowModel
  onSetRead?: ((item: TaskRowModel, read: boolean) => void) | undefined
  onArchive?: ((item: TaskRowModel, archived: boolean) => void) | undefined
  busy: boolean
}) {
  if (!onSetRead && !onArchive) return null
  return (
    <>
      {onSetRead && model.canToggleRead ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-action={model.unread ? 'mark-read' : 'mark-unread'}
          aria-label={model.unread ? `Mark ${model.title} read` : `Mark ${model.title} unread`}
          disabled={busy}
          onClick={() => onSetRead(model, model.unread)}
        >
          {model.unread ? <EyeIcon className="size-3.5" aria-hidden="true" /> : <EyeOffIcon className="size-3.5" aria-hidden="true" />}
          {model.unread ? 'Mark read' : 'Mark unread'}
        </Button>
      ) : null}
      {onArchive && model.canArchive ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-action={model.run.archived ? 'unarchive-run' : 'archive-run'}
          aria-label={model.run.archived ? `Restore ${model.title} to the active list` : `Archive ${model.title}`}
          disabled={busy}
          onClick={() => onArchive(model, !model.run.archived)}
        >
          {model.run.archived ? <ArchiveRestoreIcon className="size-3.5" aria-hidden="true" /> : <ArchiveIcon className="size-3.5" aria-hidden="true" />}
          {model.run.archived ? 'Unarchive' : 'Archive'}
        </Button>
      ) : null}
    </>
  )
}

/** Full counts up to 9,999 fit the summary Changes track (`+9,999 −9,999`); larger ones use the compact form. */
const FULL_DIFF_COUNT_LIMIT = 10_000

/** The shared plain reference (mark with its problem badge, number, in the state colour), as in the sidebar. */
function ReferenceCellContent({ model, scoped }: { model: TaskRowModel; scoped: boolean }) {
  if (model.references.length === 0) return <span className="text-xs text-soft-foreground">—</span>
  if (scoped) {
    return <TaskReferenceChip run={model.run} reference={model.references[0]!} plain className="text-xs" />
  }
  return (
    <span className="text-xs">
      <ReferenceList
        references={model.references}
        maxVisible={1}
        taskTitle={model.title}
        projectId={model.projectId}
        hostId={model.hostId}
        runId={model.runId}
        repoBase={model.repoBase}
        plain
      />
    </span>
  )
}

interface TaskRowRenderContext {
  model: TaskRowModel
  now: number
  scoped: boolean
  showProject: boolean
  allowRename: boolean
  showTokens: boolean
  showCost: boolean
  liveUsageSource: 'stream' | 'snapshot'
  compact: boolean
  onQuickArchive?: ((item: TaskRowModel) => void) | undefined
  onTogglePin?: ((item: TaskRowModel, pinned: boolean) => void) | undefined
  onSetRead?: ((item: TaskRowModel, read: boolean) => void) | undefined
  onArchive?: ((item: TaskRowModel, archived: boolean) => void) | undefined
  busy: boolean
}

function RowTelemetryControl({
  model,
  scoped,
  showTokens,
  showCost,
  liveUsageSource,
  onSetRead,
  onArchive,
  busy,
  className,
}: Pick<
  TaskRowRenderContext,
  'model' | 'scoped' | 'showTokens' | 'showCost' | 'liveUsageSource' | 'onSetRead' | 'onArchive' | 'busy'
> & { className?: string | undefined }) {
  return (
    <TaskTelemetryPopover
      model={model}
      showTokens={showTokens}
      showCost={showCost}
      liveUsageSource={liveUsageSource}
      className={className}
      openLink={
        <TelemetryOpenButton>
          <TaskLink scoped={scoped} fullPage={model.fullPageNav} to={model.href} data-task-control="open">
            Open task<span className="sr-only">: {model.title}</span>
          </TaskLink>
        </TelemetryOpenButton>
      }
      extraActions={<PopoverRowActions model={model} onSetRead={onSetRead} onArchive={onArchive} busy={busy} />}
    />
  )
}

function TableCell({
  column,
  ...ctx
}: TaskRowRenderContext & {
  column: TaskColumnDefinition
}) {
  const { model, now, scoped, showProject, allowRename, compact, onTogglePin } = ctx
  switch (column.id) {
    case 'task':
      return (
        <div role="cell" data-column-id="task" className={cn('min-w-0 pr-1', compact ? 'py-1.5' : 'py-2.5')}>
          {allowRename ? (
            <EditableTaskTitle model={model} scoped={scoped} onQuickArchive={ctx.onQuickArchive} onTogglePin={onTogglePin} compact={compact} />
          ) : (
            <StaticTaskTitle model={model} scoped={scoped} onQuickArchive={ctx.onQuickArchive} onTogglePin={onTogglePin} clamp={false} />
          )}
          <RowMetaLine
            model={model}
            showProject={showProject}
            showRowLabelsOnMeta={false}
            singleLine
          />
          <TaskStatePreview preview={model.statePreview} />
        </div>
      )
    case 'runner':
      return (
        <div role="cell" data-column-id="runner" className="min-w-0 truncate text-xs text-muted-foreground" title={model.runnerModel}>
          {model.runnerModel ?? <span className="text-soft-foreground">—</span>}
        </div>
      )
    case 'workflow':
      return (
        <div role="cell" data-column-id="workflow" className="min-w-0 truncate text-xs text-muted-foreground" title={model.workflow}>
          {model.workflow}
        </div>
      )
    case 'branch':
      return (
        <div role="cell" data-column-id="branch" className="min-w-0 overflow-hidden">
          {model.branch ? <Path value={model.branch} variant="chip" /> : <span className="text-xs text-soft-foreground">—</span>}
        </div>
      )
    case 'diff':
      return (
        <div role="cell" data-column-id="diff" className="text-xs">
          {model.diffStat ? <DiffStat stat={model.diffStat} compact={model.diffStat.adds >= FULL_DIFF_COUNT_LIMIT || model.diffStat.dels >= FULL_DIFF_COUNT_LIMIT} /> : <span className="text-soft-foreground">—</span>}
        </div>
      )
    case 'reference':
      return (
        <div role="cell" data-column-id="reference" className="min-w-0">
          <ReferenceCellContent model={model} scoped={scoped} />
        </div>
      )
    case 'usage':
      return (
        <div role="cell" data-column-id="usage" className="flex justify-end">
          <RowTelemetryControl {...ctx} />
        </div>
      )
    case 'started':
      return (
        <div role="cell" data-column-id="started" className="text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          <RelativeTime iso={model.startedAt} now={now} />
        </div>
      )
    default:
      return null
  }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('a, button, input, [role="dialog"]'))
}

function sameRowLabels(a: readonly CockpitTaskRowLabel[], b: readonly CockpitTaskRowLabel[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((label, index) => {
    const other = b[index]!
    return (
      label.id === other.id &&
      label.text === other.text &&
      label.icon === other.icon &&
      label.title === other.title &&
      label.sidebarMark === other.sidebarMark
    )
  })
}

function sameTaskModel(a: TaskRowModel, b: TaskRowModel): boolean {
  if (a === b) return true
  return (
    a.run === b.run &&
    a.hostId === b.hostId &&
    a.hostLabel === b.hostLabel &&
    a.hostStale === b.hostStale &&
    a.href === b.href &&
    a.projectName === b.projectName &&
    a.projectHref === b.projectHref &&
    a.runnerModel === b.runnerModel &&
    a.usageSummary === b.usageSummary &&
    a.queuePosition === b.queuePosition &&
    a.pendingFinish === b.pendingFinish &&
    a.watchingPrNumber === b.watchingPrNumber &&
    sameRowLabels(a.rowLabels, b.rowLabels) &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, index) => tag === b.tags[index])
  )
}

function samePropsWithModel<T extends { model: TaskRowModel }>(previous: T, next: T): boolean {
  const { model: a, ...before } = previous
  const { model: b, ...after } = next
  return (
    sameTaskModel(a, b) &&
    (Object.keys(before) as (keyof typeof before)[]).every((key) => before[key] === after[key])
  )
}

function useTaskRowNavigation(scoped: boolean) {
  const scopedNavigate = useScopedNavigate()
  const routerNavigate = useRouterNavigate()
  return (href: string, fullPage?: boolean) => {
    if (fullPage) {
      window.location.assign(href)
      return
    }
    if (scoped) scopedNavigate(href)
    else routerNavigate(href)
  }
}

function taskRowDataAttributes(model: TaskRowModel, slot: string) {
  return {
    'data-slot': slot,
    'data-task-row': 'true',
    'data-status': model.run.status,
    'data-urgent': model.urgent ? 'true' : undefined,
    'data-run-id': model.runId,
    'data-project': model.projectId,
    'data-host-id': model.hostId,
    'data-host-stale': model.hostStale ? 'true' : undefined,
    'data-host-live': model.hostId !== undefined ? String(!model.hostStale) : undefined,
  }
}

export const TaskTableRow = React.memo(function TaskTableRow({
  rowIndex,
  columns,
  gridTemplate,
  rowSlot,
  ...ctx
}: TaskRowRenderContext & {
  rowIndex: number
  columns: readonly TaskColumnDefinition[]
  gridTemplate: string
  rowSlot: string
}) {
  const { model, scoped } = ctx
  const navigateTo = useTaskRowNavigation(scoped)

  return (
    <div
      role="row"
      aria-rowindex={rowIndex}
      {...taskRowDataAttributes(model, rowSlot)}
      style={{ gridTemplateColumns: gridTemplate }}
      onClick={(event) => {
        if (isInteractiveTarget(event.target)) return
        navigateTo(model.href, model.fullPageNav)
      }}
      className={cn(
        'group/row grid cursor-pointer items-center gap-x-2.5 border-b border-border px-4 transition-colors hover:bg-muted/70',
        model.hostStale
          ? 'bg-muted/30 hover:bg-muted/50'
          : model.urgent && 'bg-pending/[0.07] hover:bg-pending/[0.11]',
        model.unread && UNREAD_ROW_CLASS,
      )}
    >
      {columns.map((column) => (
        <TableCell key={column.id} column={column} {...ctx} />
      ))}
    </div>
  )
}, samePropsWithModel)

export const TaskTableCard = React.memo(function TaskTableCard({
  model,
  now,
  scoped,
  showProject,
  showTokens,
  showCost,
  liveUsageSource,
  onTogglePin,
  onQuickArchive,
  onSetRead,
  onArchive,
  onSwipeArchive,
  busy,
  cardSlot,
}: {
  model: TaskRowModel
  now: number
  scoped: boolean
  showProject: boolean
  showTokens: boolean
  showCost: boolean
  liveUsageSource: 'stream' | 'snapshot'
  onQuickArchive?: ((item: TaskRowModel) => void) | undefined
  onTogglePin?: ((item: TaskRowModel, pinned: boolean) => void) | undefined
  onSetRead?: ((item: TaskRowModel, read: boolean) => void) | undefined
  onArchive?: ((item: TaskRowModel, archived: boolean) => void) | undefined
  onSwipeArchive?: ((item: TaskRowModel) => Promise<unknown>) | undefined
  busy: boolean
  cardSlot: string
}) {
  const navigateTo = useTaskRowNavigation(scoped)
  // The sidebar row's swipe (hearsay-tools/squawk#780 §7) on the phone card: a finished, unarchived task only.
  const swipeable = Boolean(onSwipeArchive) && isSweepable(model.run)
  const swipe = useSwipeToArchive({ id: model.key, enabled: swipeable, onArchive: () => onSwipeArchive?.(model) })

  return (
    <RunRowSwipeFrame
      inertReferences
      swipeable={swipeable}
      swipe={swipe}
      title={model.title}
      onArchive={() => onSwipeArchive?.(model)}
    >
    <article
      {...taskRowDataAttributes(model, cardSlot)}
      onClick={(event) => {
        if (isInteractiveTarget(event.target)) return
        navigateTo(model.href, model.fullPageNav)
      }}
      {...(swipeable ? guardSwipeStart(swipe.bind) : {})}
      // A mouse drag on a swipeable card (a narrow desktop window) is the swipe, not a link drag.
      onDragStart={swipeable ? (event) => event.preventDefault() : undefined}
      style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
      className={cn(
        'flex cursor-pointer flex-col gap-1.5 border-b border-border px-3 py-2.5',
        model.hostStale ? 'bg-muted/30' : model.urgent && 'bg-pending/[0.07]',
        model.unread && UNREAD_ROW_CLASS,
        // The card moves 1:1 under the finger; only the snap back or out animates, and not at all
        // under reduced motion.
        !swipeable
          ? 'transition-colors'
          : cn('select-none', swipe.phase !== 'dragging' && 'motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out'),
      )}
    >
      <div data-slot="mobile-task-title-row">
        <StaticTaskTitle model={model} scoped={scoped} onQuickArchive={onQuickArchive} onTogglePin={onTogglePin} clamp />
      </div>
      <RowMetaLine
        model={model}
        showProject={showProject}
        showRowLabelsOnMeta
        className="mt-0"
        trailing={
          !model.runnerModel ? (
            <span data-slot="mobile-task-workflow" className="min-w-0 truncate">{model.workflow}</span>
          ) : null
        }
      />
      <TaskStatePreview preview={model.statePreview} multiline className="mt-0" />
      <div data-slot="mobile-task-meta" className="-my-1 flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground touch:-my-2">
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
          {model.references.length > 0 ? <ReferenceCellContent model={model} scoped={scoped} /> : null}
          {model.references.length > 0 && (model.queuePosition !== null || model.diffStat) ? (
            <span aria-hidden="true" className="shrink-0 text-soft-foreground">·</span>
          ) : null}
          {model.queuePosition !== null ? (
            <span data-slot="queue-note" className="shrink-0 tabular-nums">#{model.queuePosition} in queue</span>
          ) : model.diffStat ? (
            <DiffStat stat={model.diffStat} />
          ) : model.references.length === 0 ? (
            <span data-slot="mobile-task-workflow" className="min-w-0 truncate">{model.workflow}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <TaskTelemetryPopover
            model={model}
            showTokens={showTokens}
            showCost={showCost}
            liveUsageSource={liveUsageSource}
            openLink={
              <TelemetryOpenButton>
                <TaskLink scoped={scoped} fullPage={model.fullPageNav} to={model.href} data-task-control="open">
                  Open task<span className="sr-only">: {model.title}</span>
                </TaskLink>
              </TelemetryOpenButton>
            }
            extraActions={<PopoverRowActions model={model} onSetRead={onSetRead} onArchive={onArchive} busy={busy} />}
          />
          <RelativeTime iso={model.startedAt} now={now} />
        </span>
      </div>
    </article>
    </RunRowSwipeFrame>
  )
}, samePropsWithModel)

/**
 * Shared task list component for Project Tasks, Global Tasks, and mobile task cards
 * (hearsay-tools/squawk#4377). Supports `table`, `compact`, and `card` densities over one
 * `TaskRowModel` projection and `TaskListItems` virtualization.
 */
export function TaskTable({
  items,
  density,
  now,
  showHeader = true,
  showProject = false,
  showReferences = true,
  expandedColumns = normalizeExpandedColumns(undefined),
  showTokens = true,
  showCost = true,
  scopedLinks = true,
  liveUsageSource = 'stream',
  allowRename = false,
  onTogglePin,
  onQuickArchive,
  onArchive,
  onSetRead,
  onSwipeArchive,
  busy = false,
  tableSlot = 'tasks-summary',
  rowSlot = 'task-summary-row',
  cardSlot = 'task-card',
}: TaskTableProps) {
  const columns = React.useMemo(
    () => resolveVisibleColumns(expandedColumns, showReferences),
    [expandedColumns, showReferences],
  )
  const gridTemplate = React.useMemo(() => gridTemplateFor(columns), [columns])
  const tableMinWidth = React.useMemo(() => tableMinWidthPx(columns), [columns])

  if (density === 'card') {
    return (
      <TooltipProvider>
        <TaskListFrame
          data-slot="task-cards"
          data-task-table="true"
          data-density="card"
          className="flex flex-col overflow-hidden"
        >
          <TaskListItems itemSize={91} items={items} itemKey={(item) => item.key}>
            {(item) => (
              <TaskTableCard
                key={item.key}
                model={item}
                now={now}
                scoped={scopedLinks}
                showProject={showProject}
                showTokens={showTokens}
                showCost={showCost}
                liveUsageSource={liveUsageSource}
                onQuickArchive={onQuickArchive}
                onTogglePin={onTogglePin}
                onSetRead={onSetRead}
                onArchive={onArchive}
                onSwipeArchive={onSwipeArchive}
                busy={busy}
                cardSlot={cardSlot}
              />
            )}
          </TaskListItems>
        </TaskListFrame>
      </TooltipProvider>
    )
  }

  const compact = density === 'compact'
  return (
    <TooltipProvider>
      <TaskListFrame
        data-slot={tableSlot}
        data-task-table="true"
        data-density={density}
        data-head={showHeader}
        data-reference-column={showReferences}
        className="overflow-x-auto"
      >
        <div
          role="table"
          aria-rowcount={items.length + 1}
          style={{ minWidth: `${tableMinWidth}px` }}
          className="w-full"
        >
          <div
            role="row"
            aria-rowindex={1}
            data-slot="task-table-head"
            style={{ gridTemplateColumns: gridTemplate }}
            className={cn('grid items-center gap-x-2.5 border-b border-border px-4', !showHeader && 'sr-only')}
          >
            {columns.map((column) => (
              <div
                role="columnheader"
                key={column.id}
                data-column-id={column.id}
                className={cn(
                  'flex h-8 items-center text-xs font-medium tracking-[0.04em] whitespace-nowrap text-muted-foreground uppercase',
                  column.align === 'right' && 'justify-end text-right',
                )}
              >
                {column.summaryLabel ?? column.label}
              </div>
            ))}
          </div>
          <TaskListItems itemSize={compact ? 56 : 63} items={items} itemKey={(item) => item.key}>
            {(item, index) => (
              <TaskTableRow
                key={item.key}
                model={item}
                rowIndex={index + 2}
                columns={columns}
                gridTemplate={gridTemplate}
                now={now}
                scoped={scopedLinks}
                showProject={showProject}
                allowRename={allowRename}
                showTokens={showTokens}
                showCost={showCost}
                liveUsageSource={liveUsageSource}
                compact={compact}
                onQuickArchive={onQuickArchive}
                onTogglePin={onTogglePin}
                onSetRead={onSetRead}
                onArchive={onArchive}
                busy={busy}
                rowSlot={rowSlot}
              />
            )}
          </TaskListItems>
        </div>
      </TaskListFrame>
    </TooltipProvider>
  )
}

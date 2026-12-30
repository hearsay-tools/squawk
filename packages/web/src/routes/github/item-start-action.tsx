import { useRef } from 'react'
import { EllipsisIcon, PlayIcon } from 'lucide-react'

import { useQueryScope } from '@/api/project-scope-context'
import { CheckIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StatusDot } from '@/components/status-dot'
import type { NewTaskItem } from '@/lib/new-task-item'
import { isNewTaskPanelCovered, useNewTaskPanelNavigation } from '@/lib/new-task-panel'
import { Link } from '@/lib/project-router'

import { canStartTask, type GithubTasks, type GithubRowTask, type ItemTaskState } from './use-github-row-tasks'

/**
 * The one way the GitHub pages draw "this item has a task": a link to `/tasks/<id>`. With the
 * task's state it reads `<state> · Open task` behind the state's dot; with only the id of a task
 * that just started it reads `Open queued task` behind a check. `compact` shortens the label
 * to `Open task` where the width is short (the phone top bar), keeping the full words in its
 * accessible name.
 */
function ItemTaskButton({ task: { runId, status }, compact, place }: {
  task: GithubRowTask
  compact: boolean
  place: 'header' | 'row'
}) {
  const full = status ? `${status.label} · Open task` : 'Open queued task'
  return (
    <Button asChild variant={place === 'row' ? 'ghost' : 'outline'} size="sm">
      <Link
        to={`/tasks/${runId}`}
        data-action={`gh-${place}-view-task`}
        {...(compact ? { 'aria-label': full, title: full } : {})}
      >
        {place === 'row' ? null : status ? (
          <StatusDot tone={status.tone} shape={status.shape} pulse={status.pulse} aria-hidden="true" />
        ) : (
          <CheckIcon size={16} aria-hidden="true" className="size-3.5 text-success" />
        )}
        {compact ? 'Open task' : full}
      </Link>
    </Button>
  )
}

/** Open the New task panel with the draft of the item. It starts nothing. */
export function useStartTask({ kind, number, title, url }: NewTaskItem): () => void {
  const projectId = useQueryScope()
  const panel = useNewTaskPanelNavigation()
  return () => {
    // Only these four go into the history entry, not the text of the item.
    if (!isNewTaskPanelCovered()) panel?.open(projectId, { kind, number, title, url })
  }
}

const START_UNAVAILABLE = 'Waits for the tasks of this project. If a read fails, use Retry or Retry reading tasks.'

/** Start task, or the button that waits for the list of tasks. */
export function StartTaskButton({ item, task, place, quiet = false }: { item: NewTaskItem; task: ItemTaskState; place: 'header' | 'row'; quiet?: boolean }) {
  const start = useStartTask(item)
  const disabled = !canStartTask(task)
  const row = place === 'row'
  return (
    <Button
      type="button" variant={row ? 'ghost' : task === null && !quiet ? 'primary' : 'outline'} size="sm" data-action={`gh-${place}-start`}
      disabled={disabled}
      className={row ? 'text-accent-text disabled:pointer-events-auto' : 'disabled:pointer-events-auto'}
      title={disabled ? START_UNAVAILABLE : `Write a task for this ${item.kind === 'pr' ? 'PR' : 'issue'}`}
      onClick={start}
    >
      {row ? null : <PlayIcon aria-hidden="true" className="size-3.5" />}
      Start task
    </Button>
  )
}

/** The primary action of an item, the same at every place: its task, then Start task when the item can
 *  start one. `compact` has room for one button, so the page shows Start task for a finished task.
 *  `quiet`: the page is that of a task that still works on the item, so a second one is not the main action. */
export function ItemStartAction({ item, task, place = 'header', compact = false, quiet = false }: {
  item: NewTaskItem
  task: ItemTaskState
  place?: 'header' | 'row'
  compact?: boolean
  quiet?: boolean
}) {
  const known = task === 'unknown' ? null : task
  return (
    <>
      {known ? <ItemTaskButton task={known} compact={compact} place={place} /> : null}
      {known === null || (known.finished && !compact) ? <StartTaskButton item={item} task={task} place={place} quiet={quiet} /> : null}
    </>
  )
}

/** One recovery control per page. A refused read will not retry on a timer. */
export function TaskReadNotice({ tasks }: { tasks: GithubTasks }) {
  if (!tasks.retry) return null
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      {tasks.retriesAddress ? 'Could not read the project address.' : 'Could not read the tasks of this project.'}
      <Button variant="outline" size="sm" disabled={tasks.retrying} onClick={tasks.retry}>Retry reading tasks</Button>
    </div>
  )
}

/** The alternate action belongs only to a finished task. Wait for the menu to release focus
 *  before opening the panel: an open menu covers it. */
function FinishedTaskMenu({ item, task }: { item: NewTaskItem; task: GithubRowTask }) {
  const start = useStartTask(item)
  const requested = useRef(false)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={`More actions for #${item.number}`}><EllipsisIcon aria-hidden="true" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
        if (!requested.current) return
        requested.current = false
        event.preventDefault()
        if (canStartTask(task)) start()
      }}>
        {item.kind === 'issue' ? (
          <DropdownMenuItem
            disabled={!canStartTask(task)}
            className="data-[disabled]:pointer-events-auto"
            title={task.readFailed ? START_UNAVAILABLE : undefined}
            onSelect={() => { requested.current = true }}
          >
            Start task
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem asChild><Link to={`/tasks/${task.runId}`}>Open task</Link></DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function RowActions({ item, task, blocked, detailPath, onOpen }: {
  item: NewTaskItem
  task: ItemTaskState
  blocked?: boolean
  detailPath: string
  onOpen?: () => void
}) {
  const known = task === 'unknown' ? null : task
  const open = known && !known.finished
  return (
    <div data-slot="gh-row-actions" className="flex shrink-0 items-center">
      {item.kind === 'issue' || open ? (
        <ItemStartAction item={item} task={task} place="row" compact />
      ) : blocked ? (
        <StartTaskButton item={item} task={task} place="row" />
      ) : (
        <Button asChild size="sm" variant="ghost" className="text-accent-text"><Link to={detailPath} onClick={onOpen}>Review</Link></Button>
      )}
      {known?.finished ? <FinishedTaskMenu item={item} task={known} /> : null}
    </div>
  )
}

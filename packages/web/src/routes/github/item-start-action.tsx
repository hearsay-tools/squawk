import { PlayIcon } from 'lucide-react'

import { useQueryScope } from '@/api/project-scope-context'
import { CheckIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { StatusDot } from '@/components/status-dot'
import type { NewTaskItem } from '@/lib/new-task-item'
import { isNewTaskPanelCovered, useNewTaskPanelNavigation } from '@/lib/new-task-panel'
import { Link } from '@/lib/project-router'

import { canStartTask, type GithubRowTask, type ItemTaskState } from './use-github-row-tasks'

/**
 * The one way the GitHub pages draw "this item has a task": a link to `/tasks/<id>`. With the
 * task's state it reads `<state> · Open task` behind the state's dot; with only the id of a task
 * that just started it reads `Open queued task` behind a check. `compact` shortens the label
 * to `Open task` where the width is short (the phone top bar), keeping the full words in its
 * accessible name.
 */
function ItemTaskButton({ task: { runId, status }, compact, action }: {
  task: GithubRowTask
  compact: boolean
  /** `data-action` of the link. */
  action: string
}) {
  const full = status ? `${status.label} · Open task` : 'Open queued task'
  return (
    <Button asChild variant="outline" size="sm">
      <Link
        to={`/tasks/${runId}`}
        data-action={action}
        {...(compact ? { 'aria-label': full, title: full } : {})}
      >
        {status ? (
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

/** Start task, or the button that waits for the list of tasks. */
export function StartTaskButton({ item, task, place, quiet = false }: { item: NewTaskItem; task: ItemTaskState; place: 'header' | 'row'; quiet?: boolean }) {
  const start = useStartTask(item)
  const unknown = task === 'unknown'
  return (
    <Button
      type="button" variant={task === null && !quiet ? 'primary' : 'outline'} size="sm" data-action={`gh-${place}-start`}
      disabled={unknown}
      title={unknown ? 'Waits for the tasks of this project. If a read fails, the page tries again.' : `Write a task for this ${item.kind === 'pr' ? 'PR' : 'issue'}`}
      onClick={start}
    >
      <PlayIcon aria-hidden="true" className="size-3.5" />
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
      {known ? <ItemTaskButton task={known} compact={compact} action={`gh-${place}-view-task`} /> : null}
      {known === null || (canStartTask(task) && !compact) ? <StartTaskButton item={item} task={task} place={place} quiet={quiet} /> : null}
    </>
  )
}

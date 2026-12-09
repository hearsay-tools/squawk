import { PlayIcon } from 'lucide-react'

import type { GithubItem } from '@open-mercato/cezar-api-client'
import { CheckIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { StatusDot } from '@/components/status-dot'
import { Link } from '@/lib/project-router'

import type { GithubRowTask } from './use-github-row-tasks'

/**
 * The one way the GitHub pages draw "this item has a task": a link to `/tasks/<id>`. With the
 * task's state it reads `<state> · Open task` behind the state's dot; with only the id of a run
 * queued from this page it reads `Open queued task` behind a check. `compact` shortens the label
 * to `Open task` where the width is short (the phone top bar), keeping the full words in its
 * accessible name. The header action, the hand-off's bottom row and the list row's summary draw it.
 */
export function ItemTaskButton({ runId, task, compact = false, size = 'sm', slot, action, className }: {
  runId: string
  task: GithubRowTask | null
  compact?: boolean
  size?: 'default' | 'sm'
  /** `data-slot` of the link, for the surface that reads it. */
  slot?: string
  /** `data-action` of the link. */
  action?: string
  className?: string
}) {
  const status = task?.status
  const full = status ? `${status.label} · Open task` : 'Open queued task'
  return (
    <Button asChild variant="outline" size={size} className={className}>
      <Link
        to={`/tasks/${runId}`}
        data-slot={slot}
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

/** The pane's above-the-fold action: the hand-off below, one click away — or the task it
 *  already queued, or the task that already names the item. It jumps to the prompt rather than
 *  starting a run, so the workflow, skills and runner below stay the reader's choice. */
export function HandoffHeaderAction({ item, task, queuedRunId, compact = false }: {
  item: GithubItem
  task: GithubRowTask | null
  queuedRunId: string | null
  compact?: boolean
}) {
  const runId = task?.runId ?? queuedRunId
  if (runId) return <ItemTaskButton runId={runId} task={task} compact={compact} action="gh-header-view-task" />
  return (
    <Button
      type="button"
      variant="primary"
      size="sm"
      data-action="gh-header-handoff"
      title={`Write the prompt and pick the workflow and runner for this ${item.kind === 'pr' ? 'PR' : 'issue'}`}
      onClick={focusHandToAgentPrompt}
    >
      <PlayIcon aria-hidden="true" className="size-3.5" />
      Hand to agent
    </Button>
  )
}

/** The merge box's conflict action: bring the hand-to-agent prompt below it into view. */
export function focusHandToAgentPrompt() {
  const prompt = document.querySelector<HTMLTextAreaElement>('[data-slot="gh-detail-inner"] [data-slot="gh-custom-prompt"]')
  prompt?.scrollIntoView({ block: 'center' })
  prompt?.focus({ preventScroll: true })
}

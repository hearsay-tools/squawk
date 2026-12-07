import { useRun } from '@/api/queries'
import { ArrowUpIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'

/** The fixed phone bar needs only the known ID, so navigation never waits on a lookup. */
export function CompactParentTaskLink({ id }: { id: string }) {
  return (
    <Link
      to={`/tasks/${id}`}
      aria-label={`Parent task ${id}`}
      data-slot="mobile-parent-task-link"
      className="inline-flex shrink-0 items-center justify-center gap-1 rounded-sm px-2 text-[13px] text-muted-foreground [min-block-size:2.75rem] [min-inline-size:2.75rem] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-muted active:text-foreground"
    >
      <ArrowUpIcon aria-hidden className="shrink-0 [block-size:1.2cap] [inline-size:auto]" />
      Parent
    </Link>
  )
}

/** Parent navigation stays outside the activity disclosures and on every task tab. */
export function ParentTaskLink({ id }: { id: string }) {
  const parent = useRun(id)
  const title = parent.data ? runTitle(parent.data) : id
  return (
    <div data-slot="parent-task" className="flex min-w-0 flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
      <Link
        to={`/tasks/${id}`}
        aria-label={`Parent task ${id}`}
        title={`Parent · ${title}`}
        data-slot="parent-task-link"
        className="flex min-h-tap min-w-0 max-w-full items-center gap-2 rounded-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:text-foreground"
      >
        <ArrowUpIcon aria-hidden className="h-[1.2cap] w-auto shrink-0" />
        <span className="shrink-0">Parent</span>
        <span aria-hidden>·</span>
        <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap">{title}</span>
      </Link>
      {parent.isError ? <>
        <span>Parent record unavailable or deleted</span>
        <Button variant="outline" onClick={() => void parent.refetch()}>Retry parent task</Button>
      </> : null}
    </div>
  )
}

/** Provenance line when a top-level task was launched via an operator-approved `start_task` card. */
export function ProposedByLink({ id }: { id: string }) {
  const proposer = useRun(id)
  const label = proposer.data ? runTitle(proposer.data) : id.slice(0, 8)
  return (
    <p
      data-slot="proposed-by-provenance"
      className="min-w-0 text-xs leading-relaxed text-muted-foreground"
    >
      Proposed by task{' '}
      <Link
        to={`/tasks/${id}`}
        data-slot="proposed-by-link"
        title={`Proposed by task ${label}`}
        className="inline-flex max-w-full min-w-0 items-center rounded-sm align-baseline font-medium text-link-foreground underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-hover:underline touch:min-h-tap"
      >
        <span className="truncate">{label}</span>
      </Link>
      , approved by operator
    </p>
  )
}

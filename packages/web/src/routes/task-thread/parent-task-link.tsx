import { SquawkCode } from '@/components/squawk-code'
import { useRun } from '@/api/queries'
import { ArrowUpIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Link, useNavigate } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import type { TaskMenuItem } from './task-menu'

/** The fixed phone bar needs only the known ID, so navigation never waits on a lookup. */
export function CompactParentTaskLink({ id }: { id: string }) {
  return (
    <Link
      to={`/tasks/${id}`}
      aria-label={`Parent task ${id}`}
      data-slot="mobile-parent-task-link"
      className="inline-flex shrink-0 items-center justify-center gap-1 rounded-sm px-2 max-sm:flex-col max-sm:gap-0 max-sm:px-0 text-[13px] text-muted-foreground [min-block-size:2.75rem] [min-inline-size:2.75rem] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-muted active:text-foreground"
    >
      <ArrowUpIcon aria-hidden className="shrink-0 [block-size:1.2cap] [inline-size:auto]" />
      <span className="max-sm:text-xs">Parent</span>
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
        <SquawkCode code={parent.data?.squawkCode} />
        <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap">{title}</span>
      </Link>
      {parent.isError ? <>
        <span>Parent record unavailable or deleted</span>
        <Button variant="outline" onClick={() => void parent.refetch()}>Retry parent task</Button>
      </> : null}
    </div>
  )
}

/** Provenance line when a top-level task was launched via an operator-approved `start_task` card.
 *  Same one-line shape as `ParentTaskLink`: a sentence with the title in the middle wrapped to
 *  three tall lines on phones. "approved by operator" is always true here, so it stays in the
 *  accessible name and tooltip only. */
export function ProposedByLink({ id }: { id: string }) {
  const label = useProposerLabel(id)
  const name = `Proposed by task ${label}, approved by operator`
  return (
    <div data-slot="proposed-by-provenance" className="flex min-w-0 items-center text-[13px] text-muted-foreground">
      <Link
        to={`/tasks/${id}`}
        aria-label={name}
        title={name}
        data-slot="proposed-by-link"
        className="flex min-h-tap min-w-0 max-w-full items-center gap-2 rounded-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:text-foreground"
      >
        <ArrowUpIcon aria-hidden className="h-[1.2cap] w-auto shrink-0" />
        <span className="shrink-0">Proposed by</span>
        <span aria-hidden>·</span>
        <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap">{label}</span>
      </Link>
    </div>
  )
}

function useProposerLabel(id: string | undefined): string {
  const proposer = useRun(id)
  return proposer.data ? runTitle(proposer.data) : (id ?? '').slice(0, 8)
}

/** Phones keep provenance in the "⋯" menu: it never changes, so it does not earn a header row. */
export function useProposedByMenuItems(id: string | undefined, shown: boolean): TaskMenuItem[] {
  const navigate = useNavigate()
  const label = useProposerLabel(shown ? id : undefined)
  if (!shown || !id) return []
  return [{
    key: 'proposed-by',
    label: 'Proposed by',
    icon: ArrowUpIcon,
    meta: label,
    metaTitle: `${label}, approved by operator`,
    ariaLabel: `Proposed by task ${label}, approved by operator`,
    onSelect: () => void navigate(`/tasks/${id}`),
  }]
}

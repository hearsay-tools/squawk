import { useState } from 'react'
import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import { SquawkCode } from '@/components/squawk-code'
import { useRun, useRunRelationships } from '@/api/queries'
import { ArrowUpIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Link, useNavigate } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'
import { activityPath } from './activity-route'
import { WorkerGlyph, useRelatedRunTitle, useShownWorkerStatus, workerAgentLine, workerIdsOf } from './run-relationships'
import type { TaskMenuItem } from './task-menu'

/** The fixed phone bar needs only the known ID, so navigation never waits on a lookup. */
export function CompactParentTaskLink({ id }: { id: string }) {
  return (
    <Link
      to={activityPath(id)}
      aria-label={`Parent task ${id}`}
      data-slot="mobile-parent-task-link"
      className="inline-flex shrink-0 items-center justify-center gap-1 rounded-sm px-2 max-sm:flex-col max-sm:gap-0 max-sm:px-0 text-[13px] text-muted-foreground [min-block-size:2.75rem] [min-inline-size:2.75rem] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-muted active:text-foreground"
    >
      <ArrowUpIcon aria-hidden className="shrink-0 [block-size:1.2cap] [inline-size:auto]" />
      <span className="max-sm:text-xs">Parent</span>
    </Link>
  )
}

/** Parent navigation stays outside the activity disclosures and on every task tab. Links back to
 *  the supervisor's Overview (worker roster) and offers a sibling switcher when the supervisor
 *  has multiple workers (hearsay-tools/squawk#5641). */
export function ParentTaskLink({ id, currentRunId }: { id: string; currentRunId?: string | undefined }) {
  const parent = useRun(id)
  const title = parent.data ? runTitle(parent.data) : id
  return (
    <div data-slot="parent-task" className="flex min-w-0 flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
      <Link
        to={activityPath(id)}
        aria-label={`Parent task ${id}`}
        title={`Parent · ${title}`}
        data-slot="parent-task-link"
        className="flex min-h-tap min-w-0 max-w-full items-center gap-2 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:text-foreground"
      >
        <ArrowUpIcon aria-hidden className="h-[1.2cap] w-auto shrink-0" />
        <span className="shrink-0">Parent</span>
        <span aria-hidden>·</span>
        <SquawkCode code={parent.data?.squawkCode} />
        <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap">{title}</span>
      </Link>
      {currentRunId ? <SiblingWorkerSwitcher parentId={id} parentDelegation={parent.data?.delegation} currentRunId={currentRunId} /> : null}
      {parent.isError ? <>
        <span>Parent record unavailable or deleted</span>
        <Button variant="outline" onClick={() => void parent.refetch()}>Retry parent task</Button>
      </> : null}
    </div>
  )
}

function SiblingWorkerSwitcher({ parentId, parentDelegation, currentRunId }: {
  parentId: string
  parentDelegation: ReturnType<typeof useRun>['data'] extends infer R ? R extends { delegation?: infer D } ? D : undefined : undefined
  currentRunId: string
}) {
  const [open, setOpen] = useState(false)
  const isRootWithSiblings = parentDelegation?.role === 'root' && parentDelegation.receipts.length >= 2
  const isSupervisingWorker = parentDelegation?.role === 'worker' && parentDelegation.spawnGrant !== undefined
  // Root parents know their sibling count from receipts, so relationships fetch lazily on menu open.
  // Worker supervisors lack root receipts, so we read their relationships only when they hold a spawn grant.
  const relationships = useRunRelationships(parentId, { enabled: isSupervisingWorker || (open && isRootWithSiblings) })
  const titleOfRun = useRelatedRunTitle(relationships.data)
  const shownStatus = useShownWorkerStatus()
  const workers = new Map(relationships.data?.workers.map(worker => [worker.workerId, worker]))
  const ids = workerIdsOf(parentDelegation, relationships.data)
  if (ids.length < 2) return null
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-slot="sibling-worker-switcher"
          aria-label={`Switch worker (${ids.length} workers)`}
          className="shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <span>Workers · {ids.length}</span>
          <ChevronDownIcon aria-hidden="true" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto">
        {ids.map(workerId => {
          const worker = workers.get(workerId)
          const shown = worker ? shownStatus(worker) : undefined
          const agent = worker ? workerAgentLine(worker) : undefined
          const current = workerId === currentRunId
          return (
            <DropdownMenuItem key={workerId} asChild className={cn('items-start gap-2', current && 'bg-muted/60 font-medium')}>
              <Link to={`/tasks/${workerId}`} aria-current={current ? 'page' : undefined} className="flex w-full min-w-0 items-center gap-2">
                <WorkerGlyph status={shown} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{titleOfRun(workerId) ?? `Worker ${workerId.slice(0, 8)}`}</span>
                  {agent ? <span className="block truncate text-xs font-normal text-muted-foreground">{agent}</span> : null}
                </span>
                {current ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-accent-text" /> : null}
              </Link>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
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

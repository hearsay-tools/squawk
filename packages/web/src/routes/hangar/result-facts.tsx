import type { ReactNode } from 'react'
import { CheckIcon, XIcon } from 'lucide-react'
import { DiffStat } from '@/components/data-primitives'
import { useReferenceScope, useReferenceStatus } from '@/components/reference-status'
import { SquawkCode } from '@/components/squawk-code'
import { REFERENCE_CONFLICT, referenceStatusPresentation } from '@/lib/reference-status'
import type { TaskReference } from '@/lib/tasks-table'
import { formatCost, isOwnRepoReference } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'
import { hostIsOffline, type Result } from './hangar-model'

/** The outcome by shape and colour. The words stand beside it. */
export function ResultGlyph({ failed, className }: { failed: boolean; className?: string }) {
  const Icon = failed ? XIcon : CheckIcon
  return <Icon role="img" aria-label={failed ? 'Failed' : 'Finished'} className={cn('size-3.5 shrink-0', failed ? 'text-semantic-red' : 'text-semantic-green', className)} />
}

/** The number and, when the list read knows it, the state in the words of the reference chips. */
function PullRequestFact({ row, reference }: { row: Result; reference: TaskReference }) {
  const scope = useReferenceScope()
  const own = isOwnRepoReference(reference, row.repoBase ?? scope.repoBase)
  const { status, conflicting } = useReferenceStatus('PR', own ? reference.number : undefined, row.address.projectId, row.hostId)
  const state = (conflicting ? REFERENCE_CONFLICT : referenceStatusPresentation(status))?.label
  return <>PR #{reference.number}{state ? ` ${state.toLowerCase()}` : ''}</>
}

/** The facts that exist, one after the other. A long one is cut, a line never breaks inside one.
 *  The dot stands before its fact, and the edge of the line cuts it off the first one. */
function Facts({ items, className, ...props }: { items: readonly (ReactNode | false | undefined | '')[]; className?: string; 'data-slot': string }) {
  return <span {...props} className={cn('block min-w-0 overflow-hidden text-xs text-muted-foreground', className)}>
    <span className="-ms-4 flex flex-wrap">
      {items.filter(Boolean).map((item, index) => <span key={index} className="flex max-w-full min-w-0">
        <span aria-hidden="true" className="w-4 shrink-0 text-center">·</span><span className="min-w-0 truncate">{item}</span>
      </span>)}
    </span>
  </span>
}

const pullRequestFact = (row: Result) => {
  const reference = row.references.find((item) => item.kind === 'PR')
  return reference && <PullRequestFact row={row} reference={reference} />
}

const codeFact = (row: Result) => row.run.squawkCode && <SquawkCode code={row.run.squawkCode} tone="neutral" />
const offlineFact = (row: Result) => hostIsOffline(row) && 'host is offline'

/** The second line of a closed row. */
export function RowFacts({ row, showCost }: { row: Result; showCost: boolean }) {
  const text = row.run.status === 'failed' ? row.run.error?.trim().split('\n', 1)[0] : undefined
  return <Facts data-slot="result-facts" items={[
    row.projectName, row.hostLabel, offlineFact(row), pullRequestFact(row), text || row.run.reportHeadline,
    showCost && formatCost(row.run.costUsd), codeFact(row),
  ]} />
}

/** The line of facts in the open frame. The text of the result stands above it. */
export function FrameFacts({ row, showCost }: { row: Result; showCost: boolean }) {
  const { diffStat } = row
  return <Facts data-slot="result-details" className="mt-3" items={[
    row.projectName, row.hostLabel, diffStat && <DiffStat stat={diffStat} />,
    pullRequestFact(row), row.runnerModel, row.branch, showCost && formatCost(row.run.costUsd), codeFact(row),
  ]} />
}

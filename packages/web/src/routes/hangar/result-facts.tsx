import { TaskRunnerModel } from '@/components/runner-icon'
import type { ReactNode } from 'react'
import { BanIcon, CheckIcon, XIcon } from 'lucide-react'
import { CodedLines } from '@/components/coded-lines'
import { DiffStat, RelativeTime } from '@/components/data-primitives'
import { PinIcon } from '@/components/design-icons'
import { useReferenceScope, useReferenceStatus } from '@/components/reference-status'
import { REFERENCE_CONFLICT, referenceStatusPresentation } from '@/lib/reference-status'
import type { TaskReference } from '@/lib/tasks-table'
import { formatCost, isOwnRepoReference } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'
import type { TaskRowModel } from '@/lib/task-model'
import { hostIsOffline } from './hangar-model'

/** The outcome by shape and colour. The words stand beside it. */
export function ResultGlyph({ failed, cancelled, className }: { failed: boolean; cancelled?: boolean; className?: string }) {
  if (cancelled) return <BanIcon role="img" aria-label="Cancelled" className={cn('size-3.5 shrink-0 text-muted-foreground', className)} />
  const Icon = failed ? XIcon : CheckIcon
  return <Icon role="img" aria-label={failed ? 'Failed' : 'Finished'} className={cn('size-3.5 shrink-0', failed ? 'text-semantic-red' : 'text-semantic-green', className)} />
}

/** The number and, when the list read knows it, the state in the words of the reference chips. */
function PullRequestFact({ row, reference }: { row: TaskRowModel; reference: TaskReference }) {
  const scope = useReferenceScope()
  const own = isOwnRepoReference(reference, row.repoBase ?? scope.repoBase)
  const { status, conflicting } = useReferenceStatus('PR', own ? reference.number : undefined, row.projectId, row.hostId)
  const state = (conflicting ? REFERENCE_CONFLICT : referenceStatusPresentation(status))?.label
  return <>PR #{reference.number}{state ? ` ${state.toLowerCase()}` : ''}</>
}

/** Give names and the summary the remaining room. A short fact never stretches. */
function flexible(text: string | undefined) {
  return text && { text }
}

/** The facts that exist, one after the other. A long one is cut, a line never breaks inside one.
 *  The dot stands before its fact, and the edge of the line cuts it off the first one. */
function Facts({ items, className, ...props }: { items: readonly (ReactNode | { text: string })[]; className?: string; 'data-slot': string }) {
  return <span {...props} className={cn('block min-w-0 overflow-hidden text-xs text-muted-foreground', className)}>
    <span className="-ms-2.5 flex flex-wrap">
      {items.filter(Boolean).map((item, index) => {
        const cut = typeof item === 'object' && item !== null && 'text' in item
        return <span key={index} className={cn('flex min-w-0', cut ? 'max-w-max flex-[1_1_3em]' : 'max-w-full')}>
          <span aria-hidden="true" className="w-2.5 shrink-0 text-center">·</span><span className="min-w-0 truncate">{cut ? item.text : item}</span>
        </span>
      })}
    </span>
  </span>
}

const pullRequestFact = (row: TaskRowModel) => {
  const reference = row.references.find((item) => item.kind === 'PR')
  return reference && <PullRequestFact row={row} reference={reference} />
}

const offlineFact = (row: TaskRowModel) => hostIsOffline(row) && 'host is offline'

/** The second line of a closed row. */
function RowFacts({ row, showCost }: { row: TaskRowModel; showCost: boolean }) {
  const text = row.run.status === 'failed' ? row.run.error?.trim().split('\n', 1)[0] : undefined
  return <Facts data-slot="result-facts" items={[
    flexible(row.projectName), flexible(row.hostLabel), offlineFact(row), pullRequestFact(row), flexible(text || row.run.reportHeadline),
    showCost && formatCost(row.run.costUsd),
  ]} />
}

/** Both kinds of closed result give the facts the full line, also under the finish time. */
export function ResultLine({ row, showCost, now, read = false }: { row: TaskRowModel; showCost: boolean; now: number; read?: boolean }) {
  const { status, finishedAt } = row.run
  return <>
    <ResultGlyph failed={status === 'failed'} cancelled={status === 'cancelled'} className="self-start [margin-block-start:3px]" />
    <CodedLines code={row.run.squawkCode} tone={status === 'failed' ? 'danger' : status === 'cancelled' ? 'neutral' : 'success'} className="gap-y-0.5"
      title={<span className="flex min-w-0 items-baseline gap-2">
        <span data-slot="result-title" className={cn('line-clamp-2 min-w-0 flex-1 text-sm leading-5 wrap-anywhere', !read && 'font-semibold')}>
          {read && row.pinned && <PinIcon role="img" aria-label="Pinned" className="me-1 inline size-3 text-accent-text" />}{row.title}
        </span>
        {finishedAt && <RelativeTime iso={finishedAt} now={now} ago className="shrink-0 text-xs text-muted-foreground" />}
      </span>}
      facts={<RowFacts row={row} showCost={showCost} />} />
  </>
}

/** The line of facts in the open frame. The text of the result stands above it. */
export function FrameFacts({ row, showCost }: { row: TaskRowModel; showCost: boolean }) {
  const { diffStat } = row
  return <Facts data-slot="result-details" className="mt-3" items={[
    row.projectName, row.hostLabel, diffStat && <DiffStat stat={diffStat} />,
    pullRequestFact(row), row.runnerModel && <TaskRunnerModel row={row} />, row.branch, showCost && formatCost(row.run.costUsd),
  ]} />
}

import { DecisionDiamond, DecisionTime } from '@/components/decision-frame'
import { SquawkCode } from '@/components/squawk-code'
import { buttonVariants } from '@/components/ui/button'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'
import { CardQuickAction, type CardDecisionProps } from './card-decision'
import type { Decision } from './decision-list'

export function ClosedDecision({ item, workspace, open, cardProps }: {
  item: Decision
  workspace: boolean
  open: () => void
  cardProps: Omit<CardDecisionProps, 'cardId'>
}) {
  const { group, row, failed } = item
  const title = runTitle(group.run)
  const quick = row.card && (row.kind === 'manual' || row.kind === 'merge_pr') ? row.card : undefined
  const label = row.kind === 'permission' || row.kind === 'review' ? 'Review' : 'Open'
  return (
    <div className="group flex min-w-0 items-center gap-2 rounded-xl border border-border pe-3 pointer-hover:border-accent-strong/50">
      <button type="button" aria-expanded={false} onClick={open} data-action="open-decision"
        className="flex min-h-tap min-w-0 flex-1 items-center gap-3 rounded-xl ps-3 py-3 text-start focus-visible:outline-2 focus-visible:outline-ring md:ps-4">
        <DecisionDiamond failed={failed} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span data-slot="needs-you-headline" className="line-clamp-2 text-sm leading-snug font-semibold wrap-anywhere">{title}</span>
          <span className="flex min-w-0 items-center gap-x-1 max-md:flex-wrap text-xs text-muted-foreground">
            {workspace ? <span className="min-w-0 wrap-anywhere max-md:basis-full md:max-w-[30%] md:truncate">{item.projectName}</span> : null}
            <span data-slot="decision-kind" className="max-w-full wrap-anywhere">{workspace ? <span className="hidden md:inline">· </span> : null}{cardKindLabel(row.kind)}</span>
            {row.card ? <span className="min-w-0 basis-0 grow truncate md:basis-auto md:grow-0">· {row.title}</span> : null}
            <span className="shrink-0">· <DecisionTime compactRow since={row.card?.createdAt ?? group.since} failed={failed} /></span>
            <SquawkCode code={group.run.squawkCode} tone={failed ? 'danger' : 'pending'} />
          </span>
        </span>
        <span className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'group-has-[[data-action=card-submit]]:hidden group-has-[[data-action=card-review]]:hidden')}>{label}</span>
      </button>
      {quick ? <CardQuickAction {...cardProps} cardId={quick.id} readUpdatedAt={quick.updatedAt} onReview={open} /> : null}
    </div>
  )
}

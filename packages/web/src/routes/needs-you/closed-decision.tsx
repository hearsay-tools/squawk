import { DecisionDiamond, DecisionTime } from '@/components/decision-frame'
import { SquawkCode } from '@/components/squawk-code'
import { buttonVariants } from '@/components/ui/button'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'
import { CardPullRequestChip } from '@/routes/task-thread/action-view'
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
    <div className="group relative flex min-w-0 items-center gap-x-2 max-md:flex-wrap rounded-xl border border-border pe-3 pointer-hover:border-accent-strong/50">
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
        <span className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), row.card?.pr && 'md:absolute md:end-3', 'group-has-[[data-action=card-submit]]:hidden group-has-[[data-action=card-review]]:hidden')}>{label}</span>
      </button>
      {row.card?.pr ? <span className="max-md:order-last max-md:basis-full max-md:ps-8 max-md:pb-2 max-md:[&_a]:min-h-tap md:me-20 md:group-has-[[data-action=card-submit]]:me-0 md:group-has-[[data-action=card-review]]:me-0">
        <CardPullRequestChip title={row.title} pr={row.card.pr} />
      </span> : null}
      {quick ? <CardQuickAction {...cardProps} cardId={quick.id} readUpdatedAt={quick.updatedAt} onReview={open} /> : null}
    </div>
  )
}

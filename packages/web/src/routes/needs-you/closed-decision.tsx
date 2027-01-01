import { DecisionDiamond, DecisionTime } from '@/components/decision-frame'
import { HostTag } from '@/components/host-tag'
import { CodedLines } from '@/components/coded-lines'
import { buttonVariants } from '@/components/ui/button'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'
import { CardPullRequestChip } from '@/routes/task-thread/action-view'
import { CardQuickAction, type CardDecisionProps } from './card-decision'
import type { Decision } from './tower-decisions'

export function ClosedDecision({ item, workspace, open, cardProps }: {
  item: Decision
  workspace: boolean
  open: () => void
  cardProps: Omit<CardDecisionProps, 'cardId'>
}) {
  const { group, row } = item
  const failed = row.kind === 'failed'
  const away = item.host?.phase === 'away'
  const quick = !away && row.card && (row.kind === 'manual' || row.kind === 'merge_pr') ? row.card : undefined
  const label = !away && (row.kind === 'permission' || row.kind === 'review') ? 'Review' : 'Open'
  return (
    <div className="group relative flex min-w-0 items-center gap-x-2 max-md:flex-wrap rounded-xl border border-border pe-3 pointer-hover:border-accent-strong/50">
      <button type="button" aria-expanded={false} onClick={open} data-action="open-decision"
        className="flex min-h-tap min-w-0 flex-1 items-center gap-3 rounded-xl ps-3 py-3 text-start focus-visible:outline-2 focus-visible:outline-ring md:ps-4">
        <DecisionDiamond failed={failed} />
        <CodedLines code={group.run.squawkCode} tone={failed ? 'danger' : 'pending'} className="gap-y-1"
          title={<span data-slot="needs-you-headline" className="line-clamp-2 text-sm leading-snug font-semibold wrap-anywhere">{runTitle(group.run)}</span>}
          facts={<span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {workspace ? <span data-slot="decision-project" className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 wrap-anywhere max-md:basis-full">
              {item.projectName}
              {item.host ? <HostTag label={item.host.label} host={item.host} /> : null}
            </span> : null}
            <span className="flex min-w-0 grow basis-[22rem] items-center gap-x-1">
              <span data-slot="decision-kind" className="max-w-full shrink-0 wrap-anywhere">{cardKindLabel(row.kind)}</span>
              {row.card ? <span className="min-w-0 truncate">· {row.title}</span> : null}
              {item.since ? <span className="shrink-0">· <DecisionTime compactRow since={item.since} failed={failed} /></span> : null}
            </span>
          </span>} />
        <span className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), row.card?.pr && 'md:absolute md:end-3', 'group-has-[[data-action=card-submit]]:hidden group-has-[[data-action=card-review]]:hidden')}>{label}</span>
      </button>
      {row.card?.pr ? <span className="max-md:order-last max-md:basis-full max-md:ps-8 max-md:pb-2 max-md:[&_a]:min-h-tap md:me-20 md:group-has-[[data-action=card-submit]]:me-0 md:group-has-[[data-action=card-review]]:me-0">
        <CardPullRequestChip title={row.title} pr={row.card.pr} />
      </span> : null}
      {quick ? <CardQuickAction {...cardProps} cardId={quick.id} readUpdatedAt={quick.updatedAt} onReview={open} /> : null}
    </div>
  )
}

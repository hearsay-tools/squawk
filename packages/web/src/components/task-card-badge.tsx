import { ListChecksIcon } from 'lucide-react'
import { cardBadgeLabel } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'

/**
 * Static open-card badge shared by the sidebar quick-list and the Tasks table
 * (`.ai/specs/2026-12-06-supervisor-cards.md` §6). Never pulses — the task row keeps its honest
 * execution dot beside this badge.
 */
export function TaskCardBadge({
  count,
  leadTitle,
  compact = false,
  className,
}: {
  count: number
  leadTitle?: string | undefined
  compact?: boolean
  className?: string | undefined
}) {
  if (count <= 0) return null
  const label = cardBadgeLabel(count)
  const tooltip = leadTitle ? `${label}: ${leadTitle}` : label
  return (
    <span
      data-slot="task-card-badge"
      data-card-count={count}
      title={tooltip}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 font-medium text-inbox-count-foreground tabular-nums',
        compact
          ? 'rounded-sm bg-inbox-count px-1 text-xs leading-[1.25]'
          : 'rounded-full border border-pending/30 bg-inbox-count px-2 py-px text-xs',
        className,
      )}
    >
      <ListChecksIcon aria-hidden="true" className="size-3 shrink-0" />
      <span>{label}</span>
    </span>
  )
}

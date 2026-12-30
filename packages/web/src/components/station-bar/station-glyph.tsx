import { CheckIcon, GithubIcon, XIcon } from '@/components/icons'
import { StatusDot } from '@/components/status-dot'
import type { ElsewhereSignal, StationId } from '@/lib/station-model'
import { cn } from '@/lib/utils'

/** The mark of a task that needs the user: a diamond in the current ink. */
export function DiamondGlyph({ className }: { className?: string | undefined }) {
  return <span aria-hidden="true" data-glyph="diamond" className={cn('inline-block size-[7px] shrink-0 rotate-45 rounded-[1px] bg-current', className)} />
}

/** The mark of a failed result: a cross in the current ink. */
export function CrossGlyph({ className }: { className?: string | undefined }) {
  return <XIcon aria-hidden="true" data-glyph="cross" className={cn('size-[10px] shrink-0', className)} />
}

/** The mark of a finished result: a check in the current ink. */
export function CheckGlyph({ className }: { className?: string | undefined }) {
  return <CheckIcon aria-hidden="true" data-glyph="check" className={cn('size-[10px] shrink-0', className)} />
}

/** The muted glyph before a station's name. The one colour in the bar is a count that asks. */
export function StationGlyph({ id }: { id: StationId }) {
  if (id === 'needs-you') return <DiamondGlyph className="size-[8px] text-soft-foreground" />
  if (id === 'working') return <StatusDot aria-hidden="true" />
  if (id === 'finished') return <CheckGlyph className="size-[13px] text-soft-foreground" />
  return <GithubIcon aria-hidden="true" className="size-[14px] shrink-0 text-soft-foreground" />
}

/**
 * What other projects need, as the diamond, the cross and the check with their counts. A zero is not drawn.
 * The bar's last drop hides the finished results beside a count that asks for the user.
 * Decorative: the control around it names the counts with `elsewhereWords`.
 */
export function ElsewhereCounts({ signal, className }: { signal: ElsewhereSignal; className?: string | undefined }) {
  return (
    <span aria-hidden="true" data-slot="elsewhere-counts" className={cn('inline-flex shrink-0 items-center gap-2 font-mono text-xs font-semibold tabular-nums', className)}>
      {signal.needsYou > 0 ? <span className="inline-flex items-center gap-1.5 text-semantic-amber"><DiamondGlyph />{signal.needsYou}</span> : null}
      {signal.failedUnread > 0 ? <span className="inline-flex items-center gap-1 text-semantic-red"><CrossGlyph />{signal.failedUnread}</span> : null}
      {signal.finishedUnread > 0 ? <span className={cn('inline-flex items-center gap-1 text-semantic-green', signal.needsYou + signal.failedUnread > 0 && 'group-data-[drop~=host]/bar:hidden')}><CheckGlyph />{signal.finishedUnread}</span> : null}
    </span>
  )
}

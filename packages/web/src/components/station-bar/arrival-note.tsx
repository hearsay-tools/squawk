import { HostTag } from '@/components/host-tag'
import { DiamondGlyph } from '@/components/station-bar/station-glyph'
import { Link } from '@/lib/project-router'
import { decisionWords, type TowerDecision } from '@/lib/station-model'

/**
 * The note under the Tower station when a decision arrives (spec §2). The live region stays
 * mounted, so assistive technology reads each new note; the note never takes focus. It offers no
 * answer: an answer needs its evidence beside it.
 */
export function ArrivalNote({ decision, count, to }: { decision: TowerDecision | null; count: number; to: string }) {
  return (
    <div role="status" aria-live="polite" data-slot="arrival-note-region" className="absolute start-0 top-[calc(100%+6px)]">
      {decision ? (
        <div data-slot="arrival-note" className="flex w-[356px] flex-col gap-1.5 rounded-lg border border-pending bg-popover px-3.5 py-3 text-popover-foreground shadow-md">
          <span className="flex items-center gap-2 text-xs font-semibold text-semantic-amber"><DiamondGlyph />New decision</span>
          <span className="line-clamp-2 text-sm font-semibold [overflow-wrap:anywhere]">{decision.title}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="shrink-0">{decision.kind}</span>
            {decision.hostLabel === undefined ? null : <>· <HostTag label={decision.hostLabel} /></>}
          </span>
          <span className="flex items-baseline justify-between gap-3 text-xs">
            <Link to={to} className="rounded-sm font-semibold text-link-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Open in Tower</Link>
            <span className="text-muted-foreground">{decisionWords(count)}</span>
          </span>
        </div>
      ) : null}
    </div>
  )
}

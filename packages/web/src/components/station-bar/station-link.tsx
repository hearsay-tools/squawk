import type { ReactNode } from 'react'

import { COUNT_TONES } from '@/components/nav-count'
import { SEGMENT_CLASS } from '@/components/signal-pill'
import { CheckGlyph, CrossGlyph, DiamondGlyph, StationGlyph } from '@/components/station-bar/station-glyph'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Link } from '@/lib/project-router'
import type { Station, StationCount } from '@/lib/station-model'
import { cn } from '@/lib/utils'

/** One station: glyph, name and one count at most. `children` hang from it (the arrival note). */
export function StationLink({ station, hint, current, children }: {
  station: Station
  /** The bare key that goes to this place in the bar. */
  hint: string
  current: boolean
  children?: ReactNode
}) {
  const { id, to, name, plain, count } = station
  return (
    <div className="relative flex">
      <Tooltip>
        <TooltipTrigger asChild>
          <Link
            to={to}
            data-slot="station"
            data-station={id}
            aria-current={current ? 'page' : undefined}
            className={cn(
              'relative flex items-center gap-2 px-3 text-[13px] font-semibold whitespace-nowrap text-muted-foreground group-data-[drop~=search]/bar:gap-1.5 group-data-[drop~=search]/bar:px-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-hover:text-foreground',
              'aria-[current=page]:text-foreground aria-[current=page]:after:absolute aria-[current=page]:after:inset-x-2 aria-[current=page]:after:bottom-0 aria-[current=page]:after:h-0.5 aria-[current=page]:after:bg-foreground',
            )}
          >
            <StationGlyph id={id} />
            {name}
            {count ? <><StationCountMark count={count} /><span className="sr-only">, {count.words}</span></> : null}
          </Link>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={2}>
          {plain} <kbd className="ms-1.5">{hint}</kbd>
        </TooltipContent>
      </Tooltip>
      {children}
    </div>
  )
}

const TONE_CLASS = { amber: SEGMENT_CLASS.amber, red: COUNT_TONES.red, green: COUNT_TONES.green }
const TONE_GLYPH = { amber: DiamondGlyph, red: CrossGlyph, green: CheckGlyph }

/** The count of a station: a pill with its glyph, or a plain number. Decorative: the link around it
 *  says `count.words`. */
export function StationCountMark({ count: { value, tone, age } }: { count: StationCount }) {
  const Glyph = tone && TONE_GLYPH[tone]
  return (
    <span
      aria-hidden="true"
      data-slot="station-count"
      data-tone={tone ?? 'plain'}
      className={cn('font-mono text-xs font-semibold tabular-nums', tone && 'inline-flex h-5 items-center gap-1.5 rounded-full px-[7px]', tone && TONE_CLASS[tone])}
    >
      {Glyph ? <Glyph /> : null}
      {value}
      {age ? <span data-slot="station-age" className="font-medium group-data-[drop~=detail]/bar:hidden">· {age}</span> : null}
    </span>
  )
}

import type { ReactNode } from 'react'
import { SquawkCode } from '@/components/squawk-code'
import type { StatusDotTone } from '@/components/status-dot'
import { cn } from '@/lib/utils'

/**
 * The two lines of a task row. The code stands before the title. On a phone it starts the second
 * line instead, so the title keeps the full width. One element moves, so it is read only once.
 */
export function CodedLines({ code, tone, title, facts, className }: {
  code: string | undefined
  tone: StatusDotTone
  title: ReactNode
  facts: ReactNode
  className?: string
}) {
  return <span className={cn('grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-baseline', className)}>
    <SquawkCode code={code} tone={tone}
      className="me-2 max-md:row-start-2 max-md:me-1 max-md:after:ms-1 max-md:after:text-muted-foreground max-md:after:font-sans max-md:after:font-normal max-md:after:content-['·']" />
    <span className="col-start-2 row-start-1 min-w-0 max-md:col-span-full">{title}</span>
    <span className="col-span-full row-start-2 min-w-0 max-md:col-span-1 max-md:col-start-2">{facts}</span>
  </span>
}

/** The top of an open panel. The code copies itself, before the title or, on a phone, at the end of the top line.
 *  `foreign`: the code is of another host, where it means another task here, so it has no copy action. */
export function CodedHeading({ code, foreign = false, top, title, className }: {
  code: string | undefined
  foreign?: boolean | undefined
  top: ReactNode
  title: ReactNode
  className?: string
}) {
  return <div className={cn('grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start', className)}>
    <div className="col-span-full row-start-1 min-w-0 self-center max-md:col-span-2">{top}</div>
    <SquawkCode panel={!foreign} code={code} className={cn('row-start-2 me-2 max-md:col-start-3 max-md:row-start-1 max-md:ms-2 max-md:me-0', foreign && 'md:mbs-1')} />
    <div className="col-span-2 col-start-2 row-start-2 min-w-0 max-md:col-span-full max-md:col-start-1">{title}</div>
  </div>
}

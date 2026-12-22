import type { RunSummary } from '@open-mercato/cezar-api-client'

import { isReadDoneItem } from '@/lib/read-state'
import { cn } from '@/lib/utils'

/** The headline of a task's last report, under the title of its row on the Working and Finished
 *  pages: one line, or up to two on a phone. A task without a report adds no line. */
export function TaskReportHeadline({ headline, className }: { headline: string | undefined; className?: string | undefined }) {
  if (!headline) return null
  return (
    <p
      data-slot="task-report-headline"
      title={headline}
      className={cn('line-clamp-2 min-w-0 text-[12.5px] leading-[18px] break-words text-foreground md:line-clamp-1', className)}
    >
      {headline}
    </p>
  )
}

/** The headline on a table row. It is never stronger than the title: a read, finished row mutes both (`taskTitleInk`). */
export function RunReportHeadline({ run, className }: { run: RunSummary; className?: string | undefined }) {
  return <TaskReportHeadline headline={run.reportHeadline} className={cn(isReadDoneItem(run) && !run.archived && 'text-muted-foreground', className)} />
}

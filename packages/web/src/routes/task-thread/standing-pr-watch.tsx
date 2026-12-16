import type { ApiRun } from '@open-mercato/cezar-api-client'
import { formatPrWatchSummaryFacts } from '@open-mercato/cezar-api-client/contract/ci-wait'

import { Pill } from '@/components/pill'
import { activeStandingPrWatch, watchingPrLabel } from '@/lib/pr-watch-display'
import { cn } from '@/lib/utils'

/** Quiet header indicator while an agent turn is `running` with a Standing PR Watch armed. */
export function WatchingPrPill({ run, className }: { run: ApiRun; className?: string | undefined }) {
  if (run.status !== 'running') return null
  const watch = activeStandingPrWatch(run)
  if (!watch) return null
  const facts = formatPrWatchSummaryFacts(watch.lastObservationSummary)
  const title = facts.length > 0
    ? `${watchingPrLabel(watch.prNumber)} · ${facts.join(' · ')}`
    : watchingPrLabel(watch.prNumber)
  return (
    <Pill
      data-slot="watching-pr-pill"
      dot="running"
      shape="ring"
      pulse={false}
      title={title}
      className={cn('min-w-0', className)}
    >
      <span className="truncate">{watchingPrLabel(watch.prNumber)}</span>
    </Pill>
  )
}

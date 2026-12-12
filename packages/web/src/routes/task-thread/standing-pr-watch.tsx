import { useContext } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { formatApiError } from '@/api/client'
import { useWithdrawPrWatch } from '@/api/queries'
import { Pill } from '@/components/pill'
import { EllipsisIcon } from '@/components/design-icons'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { toast } from '@/components/ui/toaster'
import {
  activeStandingPrWatch,
  formatPrWatchSummaryFacts,
  watchingPrLabel,
} from '@/lib/pr-watch-display'
import { cn, isHttpUrl } from '@/lib/utils'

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

interface WatchProps { runId: string; watchId: string; prNumber: number; url: string }

export function WatchActions(props: WatchProps) {
  const client = useContext(QueryClientContext)
  return client ? <WatchMenu key={props.watchId} {...props} /> : null
}

function WatchMenu({ runId, watchId, prNumber, url }: WatchProps) {
  const withdraw = useWithdrawPrWatch(runId)
  const message = withdraw.error ? `Could not stop watching PR #${prNumber}: ${formatApiError(withdraw.error)} Try again from the menu.` : undefined
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger data-action="wait-actions" aria-label={`Actions for PR #${prNumber}`} disabled={withdraw.isPending}
          className="inline-flex min-h-tap min-w-tap shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-50">
          <EllipsisIcon aria-hidden className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {isHttpUrl(url) && <DropdownMenuItem asChild className="min-h-tap">
            <a href={url} target="_blank" rel="noopener noreferrer">Open pull request</a>
          </DropdownMenuItem>}
          <DropdownMenuItem className="min-h-tap" data-action="withdraw-pr-watch" data-watch-id={watchId}
            onSelect={() => withdraw.mutate(watchId, { onError: error => toast(formatApiError(error), { tone: 'danger' }) })}>
            Stop watching PR
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {message && <p role="alert" className="basis-full text-xs text-danger [overflow-wrap:anywhere]">{message}</p>}
    </>
  )
}

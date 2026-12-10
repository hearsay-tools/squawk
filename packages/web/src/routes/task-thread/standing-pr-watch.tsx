import { useContext, useState } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { formatApiError } from '@/api/client'
import { useWithdrawPrWatch } from '@/api/queries'
import { Pill } from '@/components/pill'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { deriveAttention } from '@/lib/attention'
import {
  activeStandingPrWatch,
  formatPrWatchSummaryFacts,
  PENDING_FINISH_LABEL,
  watchingPrLabel,
} from '@/lib/pr-watch-display'
import { canonicalRungLabel } from '@/lib/status-semantics'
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

/** Shared Withdraw watch action + inline error alert preserving task state on failure. */
export function WithdrawWatchControl(props: {
  runId: string
  watchId: string
  prNumber: number
  className?: string | undefined
}) {
  const queryClient = useContext(QueryClientContext)
  if (!queryClient) return null
  return <WithdrawWatchControlInner {...props} />
}

function WithdrawWatchControlInner({
  runId,
  watchId,
  prNumber,
  className,
}: {
  runId: string
  watchId: string
  prNumber: number
  className?: string | undefined
}) {
  const withdraw = useWithdrawPrWatch(runId)
  const [errorState, setErrorState] = useState<{ watchId: string; message: string } | null>(null)
  const errorMessage = errorState?.watchId === watchId ? errorState.message : undefined

  const handleWithdraw = () => {
    setErrorState(null)
    withdraw.mutate(watchId, {
      onError: (error) => {
        const message = formatApiError(error)
        setErrorState({ watchId, message })
        toast(`Could not withdraw watch: ${message}`, { tone: 'danger' })
      },
    })
  }

  return (
    <div className={cn('flex flex-col items-start gap-1.5', className)}>
      <Button
        type="button"
        variant="outline"
        data-action="withdraw-pr-watch"
        data-watch-id={watchId}
        aria-label={`Withdraw watch on PR #${prNumber}`}
        disabled={withdraw.isPending}
        onClick={handleWithdraw}
      >
        {withdraw.isPending ? 'Withdrawing…' : 'Withdraw watch'}
      </Button>
      {errorMessage ? (
        <p
          role="alert"
          data-slot="withdraw-watch-error"
          className="text-xs font-medium text-semantic-red [overflow-wrap:anywhere]"
        >
          Could not withdraw watch: {errorMessage}
        </p>
      ) : null}
    </div>
  )
}

/** Task-thread header banner for a parked Standing PR Watch (Pending Finish or Waiting for feedback/CI/merge). */
export function StandingPrWatchBanner({ run, mobileRunningPill = false }: { run: ApiRun; mobileRunningPill?: boolean }) {
  const withdraw = useWithdrawPrWatch(run.id)
  const [errorState, setErrorState] = useState<{ watchId: string; message: string } | null>(null)

  if (run.status === 'running') {
    if (!mobileRunningPill) return null
    const watch = activeStandingPrWatch(run)
    if (!watch) return null
    return (
      <div className="pt-2">
        <WatchingPrPill run={run} />
      </div>
    )
  }
  if (run.status !== 'waiting') return null
  const watch = activeStandingPrWatch(run)
  if (!watch) return null

  const pendingFinish = Boolean(run.pendingFinish)
  const attention = deriveAttention(run)
  const heading = pendingFinish
    ? PENDING_FINISH_LABEL
    : canonicalRungLabel(attention.rung, attention.label, run.autoResumeReason)
  const facts = formatPrWatchSummaryFacts(watch.lastObservationSummary)
  const subtitle = pendingFinish
    ? `Task finished its work and stays parked until PR #${watch.prNumber} merges.`
    : `Standing PR watch active on PR #${watch.prNumber}.`
  const errorMessage = errorState?.watchId === watch.watchId ? errorState.message : undefined

  const handleWithdraw = () => {
    setErrorState(null)
    withdraw.mutate(watch.watchId, {
      onError: (error) => {
        const message = formatApiError(error)
        setErrorState({ watchId: watch.watchId, message })
        toast(`Could not withdraw watch: ${message}`, { tone: 'danger' })
      },
    })
  }

  return (
    <section
      data-slot="standing-pr-watch-banner"
      data-pending-finish={pendingFinish ? 'true' : undefined}
      aria-label={pendingFinish ? PENDING_FINISH_LABEL : 'Standing PR watch'}
      className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-card-edge bg-card px-3 py-2.5 shadow-card"
    >
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="flex min-w-0 flex-1 flex-col gap-1"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StatusDot tone={attention.tone} shape={attention.shape} pulse={attention.pulse} />
          <span
            data-slot={pendingFinish ? 'pending-finish-indicator' : 'standing-watch-heading'}
            className="text-sm font-semibold text-foreground"
          >
            {heading}
          </span>
          {isHttpUrl(watch.prUrl) ? (
            <a
              href={watch.prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-sm text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              PR #{watch.prNumber}
            </a>
          ) : (
            <span className="text-xs font-medium text-muted-foreground">PR #{watch.prNumber}</span>
          )}
        </div>
        <p data-slot="standing-watch-facts" className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {facts.length > 0 ? facts.join(' · ') : subtitle}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          type="button"
          variant="outline"
          data-action="withdraw-pr-watch"
          data-watch-id={watch.watchId}
          aria-label={`Withdraw watch on PR #${watch.prNumber}`}
          disabled={withdraw.isPending}
          onClick={handleWithdraw}
        >
          {withdraw.isPending ? 'Withdrawing…' : 'Withdraw watch'}
        </Button>
      </div>
      {errorMessage ? (
        <p
          role="alert"
          data-slot="withdraw-watch-error"
          className="basis-full text-xs font-medium text-semantic-red [overflow-wrap:anywhere]"
        >
          Could not withdraw watch: {errorMessage}
        </p>
      ) : null}
    </section>
  )
}

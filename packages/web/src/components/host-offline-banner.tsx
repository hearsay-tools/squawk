import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { getHealth } from '@/api/client'
import { mainQueryKeys, useActiveHostStatus } from '@/api/hosts'
import { invalidateLiveReads } from '@/api/live-coordinator'
import { HostStatePill } from '@/components/host-state-pill'
import { Button } from '@/components/ui/button'
import { hostOfflineMessage, hostStatePresentation } from '@/lib/host-state'
import { cn } from '@/lib/utils'

/**
 * Shown in the shell's banner row while viewing a remote host (`/h/<hostId>/…`) whose gateway
 * answers `host-unreachable` or a `409` host state (spec § Architecture 4,
 * hearsay-tools/squawk#4540).
 *
 * Keeps the last data the cockpit holds visible below and marks it as not live. Leaves
 * automatically when the host connects again, without a reload.
 */
export function HostOfflineBanner() {
  const status = useActiveHostStatus()
  const queryClient = useQueryClient()
  const [checking, setChecking] = useState(false)
  const [checkedFeedback, setCheckedFeedback] = useState<{ label: string; count: number } | null>(null)
  const isOffline = Boolean(status?.offline)

  useEffect(() => {
    if (!isOffline) setCheckedFeedback(null)
  }, [isOffline])

  if (!status || !status.offline || status.state === null) return null

  const state = status.state
  const presentation = hostStatePresentation(state)
  const message = hostOfflineMessage({
    hostId: status.hostId,
    hostLabel: status.hostLabel,
    state,
    gatewayCode: status.gatewayCode ?? undefined,
  })

  const onRetry = async () => {
    if (checking) return
    setChecking(true)
    try {
      // Hit the gateway's health route so the supervisor can run an on-demand connect attempt
      // (within its 10 s / 30 s rate limit), then refresh the main server's host state snapshot.
      try {
        await getHealth()
      } catch {
        // Gateway error updates the host-connection store automatically.
      }
      await queryClient.refetchQueries({ queryKey: mainQueryKeys.hosts, exact: true })
      invalidateLiveReads()
      const freshHosts = queryClient.getQueryData<{ hosts: Array<{ id: string; state: typeof state | 'connected' }> }>(
        mainQueryKeys.hosts,
      )
      const latestState = freshHosts?.hosts.find((host) => host.id === status.hostId)?.state ?? state
      if (latestState !== 'connected') {
        const latestLabel = hostStatePresentation(latestState).label
        setCheckedFeedback((prev) => ({ label: latestLabel, count: (prev?.count ?? 0) + 1 }))
      } else {
        setCheckedFeedback(null)
      }
    } finally {
      setChecking(false)
    }
  }

  return (
    <div
      data-slot="host-offline-banner"
      data-host-id={status.hostId}
      data-host-state={state}
      role={presentation.bannerTone === 'danger' ? 'alert' : 'status'}
      aria-live="polite"
      className={cn(
        'flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-4 py-1.5 text-sm text-foreground',
        presentation.bannerTone === 'danger' ? 'bg-destructive/10' : 'bg-muted/50',
      )}
    >
      <HostStatePill state={state} className="shrink-0" />
      <span className="min-w-0 flex-1 [overflow-wrap:break-word]">
        {message}
        {checkedFeedback ? (
          <span data-slot="host-retry-feedback" className="ml-2 text-xs text-muted-foreground">
            Checked just now — still {checkedFeedback.label}.
          </span>
        ) : null}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-action="host-retry"
        disabled={checking}
        onClick={() => void onRetry()}
        className="ml-auto shrink-0"
      >
        {checking ? 'Checking…' : 'Retry'}
      </Button>
    </div>
  )
}

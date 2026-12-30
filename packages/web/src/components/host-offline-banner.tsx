import { useServerOffline } from '@/api/server-connection'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, useSyncExternalStore } from 'react'

import { getHealth } from '@/api/client'
import { mainQueryKeys, useActiveHostStatus } from '@/api/hosts'
import { HostStatePill } from '@/components/host-state-pill'
import { Button } from '@/components/ui/button'
import { hostOfflineMessage, hostStatePresentation } from '@/lib/host-state'
import { cn } from '@/lib/utils'

function formatCheckTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function subscribeNetwork(notify: () => void) {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => {
    window.removeEventListener('online', notify)
    window.removeEventListener('offline', notify)
  }
}

function ServerOfflineBanner() {
  const browserOffline = useSyncExternalStore(subscribeNetwork, () => navigator.onLine === false)
  return (
    <div data-slot="server-offline-banner" role="alert" className="border-be border-border bg-destructive/10 px-4 py-2 text-sm text-foreground">
      <strong>Connection to Squawk lost.</strong> {browserOffline ? 'Your browser is offline. ' : ''}Showing last known data. Reconnecting…
    </div>
  )
}

/**
 * Shown in the shell's banner row while viewing a remote host (`/h/<hostId>/…`) whose main-server
 * state is non-connected (or after two consecutive `host-unreachable` gateway errors; spec §
 * Architecture 4, hearsay-tools/squawk#4540).
 *
 * Keeps the last data the cockpit holds visible below and marks it as not live. Leaves
 * automatically when the host connects again, without a reload.
 */
export function HostOfflineBanner() {
  const status = useActiveHostStatus()
  const queryClient = useQueryClient()
  const [checking, setChecking] = useState(false)
  const [checkedFeedback, setCheckedFeedback] = useState<{ label: string; time: string; count: number } | null>(null)
  const isOffline = Boolean(status?.offline)

  useEffect(() => {
    if (!isOffline) setCheckedFeedback(null)
  }, [isOffline])

  if (useServerOffline()) return <ServerOfflineBanner />

  if (!status || !status.offline || status.state === null) return null

  const state = status.state
  const presentation = hostStatePresentation(state)
  const message = hostOfflineMessage({
    hostId: status.hostId,
    hostLabel: status.hostLabel,
    state,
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
        // Gateway error triggers host-state sync automatically.
      }
      await queryClient.refetchQueries({ queryKey: mainQueryKeys.hosts, exact: true })
      const freshHosts = queryClient.getQueryData<{ hosts: Array<{ id: string; state: typeof state | 'connected' }> }>(
        mainQueryKeys.hosts,
      )
      const latestState = freshHosts?.hosts.find((host) => host.id === status.hostId)?.state ?? state
      if (latestState !== 'connected') {
        const latestLabel = hostStatePresentation(latestState).label
        const time = formatCheckTime(new Date())
        setCheckedFeedback((prev) => ({ label: latestLabel, time, count: (prev?.count ?? 0) + 1 }))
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
      className={cn(
        'flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-4 py-1.5 text-sm text-foreground',
        presentation.bannerTone === 'danger' ? 'bg-destructive/10' : 'bg-muted/50',
      )}
    >
      <HostStatePill state={state} className="shrink-0" />
      <span className="min-w-0 flex-1 [overflow-wrap:break-word]">
        {message}
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-slot="host-retry-feedback"
          className={checkedFeedback ? 'ml-2 text-xs text-muted-foreground' : 'sr-only'}
        >
          {checkedFeedback ? (
            <span key={checkedFeedback.count}>
              Still {checkedFeedback.label} ({checkedFeedback.time}).
            </span>
          ) : null}
        </span>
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

import { useEffect, useRef, type ReactNode } from 'react'

import { hostIdSchema } from '@open-mercato/cezar-api-client/contract/hosts'
import { useHostRecoverySync, useMainHosts } from '@/api/hosts'
import { CenteredState } from '@/components/centered-state'
import { TriangleAlertIcon } from '@/components/design-icons'
import { ReadingPage } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { hostHomeHref } from '@/lib/host-context'
import { UnknownHostRoute } from '@/routes/unknown-host'

/**
 * Guards remote-host mounts (`/h/<hostId>/…`) against unknown host ids before any remote-host
 * provider, stream, or query mounts (spec § State restore cases row 5, hearsay-tools/squawk#4540).
 *
 * - Renders `<UnknownHostRoute>` ONLY when a successful `GET /api/v1/hosts` proves `hostId` is
 *   absent (or when `hostId` fails syntax validation).
 * - If a background refetch fails while earlier `hosts` data already verified the host, keeps the
 *   cockpit mounted so unsent form/composer input is never discarded.
 * - If the very first `GET /api/v1/hosts` fails (main server unreachable/restarting), renders a
 *   retryable error state instead of claiming the host is not found.
 */
export function HostBoundary({
  hostId,
  children,
}: {
  hostId: string | null
  children: ReactNode
}) {
  useHostRecoverySync()
  const hostsQuery = useMainHosts({ enabled: hostId !== null, pollWhileOffline: true })
  const verifiedHostRef = useRef<string | null>(null)
  const knownInData = Boolean(hostId && hostsQuery.data?.hosts.some((host) => host.id === hostId))

  useEffect(() => {
    if (knownInData && hostId) verifiedHostRef.current = hostId
    else if (verifiedHostRef.current !== hostId) verifiedHostRef.current = null
    else if (hostsQuery.data && !hostsQuery.data.warning) verifiedHostRef.current = null
  }, [hostId, knownInData, hostsQuery.data])

  if (hostId === null) return <>{children}</>

  const validSyntax = hostIdSchema.safeParse(hostId).success
  if (hostsQuery.isPending && !hostsQuery.data) {
    return (
      <div data-route="host-resolving" className="flex min-h-dvh flex-col bg-background text-foreground">
        <p className="px-4 py-6 text-center text-xs text-soft-foreground">Loading…</p>
      </div>
    )
  }

  if (!validSyntax) {
    return (
      <div className="grid min-h-dvh bg-background text-foreground">
        <UnknownHostRoute hostId={hostId} hosts={hostsQuery.data?.hosts ?? []} warning={hostsQuery.data?.warning} />
      </div>
    )
  }

  if (!hostsQuery.data) {
    return (
      <div className="grid min-h-dvh bg-background text-foreground">
        <ReadingPage route="host-lookup-error" density="empty" flushPadding>
          <CenteredState
            icon={<TriangleAlertIcon size={16} />}
            tone="danger"
            title="Could not load saved hosts"
            subtitle="Could not reach this server to check saved hosts. Retry once the server is available."
            actions={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button type="button" variant="primary" onClick={() => void hostsQuery.refetch()}>
                  Retry
                </Button>
                <Button asChild variant="outline">
                  <a href={hostHomeHref(null)} data-slot="return-this-server">
                    Open this server
                  </a>
                </Button>
              </div>
            }
          />
        </ReadingPage>
      </div>
    )
  }

  // If an already-verified host's refetch returns an unreadable-registry warning (`hosts: []`),
  // keep the cockpit mounted rather than discarding unsent input — only a clean list proves removal.
  const keepVerifiedOnRegistryWarning = Boolean(hostsQuery.data.warning) && verifiedHostRef.current === hostId
  if (!knownInData && !keepVerifiedOnRegistryWarning) {
    return (
      <div className="grid min-h-dvh bg-background text-foreground">
        <UnknownHostRoute hostId={hostId} hosts={hostsQuery.data.hosts} warning={hostsQuery.data.warning} />
      </div>
    )
  }

  return <>{children}</>
}

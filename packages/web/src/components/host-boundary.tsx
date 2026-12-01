import type { ReactNode } from 'react'

import { hostIdSchema } from '@open-mercato/cezar-api-client/contract/hosts'
import { useHostRecoverySync, useMainHosts } from '@/api/hosts'
import { UnknownHostRoute } from '@/routes/unknown-host'

/**
 * Guards remote-host mounts (`/h/<hostId>/…`) against unknown host ids before any remote-host
 * provider, stream, or query mounts (spec § State restore cases row 5, hearsay-tools/squawk#4540).
 *
 * Reads only `GET /api/v1/hosts` from the main server (synchronous in-memory check; zero requests
 * to any remote host). When `hostId` is not saved (or invalid syntax), renders `<UnknownHostRoute>`
 * directly so nothing is ever sent to another host.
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

  if (hostId === null) return <>{children}</>

  const validSyntax = hostIdSchema.safeParse(hostId).success
  if (!validSyntax) {
    if (hostsQuery.isPending) {
      return (
        <div data-route="host-resolving" className="flex min-h-dvh flex-col bg-background text-foreground">
          <p className="px-4 py-6 text-center text-xs text-soft-foreground">Loading…</p>
        </div>
      )
    }
    return (
      <div className="min-h-dvh bg-background text-foreground">
        <UnknownHostRoute hostId={hostId} hosts={hostsQuery.data?.hosts ?? []} />
      </div>
    )
  }

  if (hostsQuery.isPending) {
    return (
      <div data-route="host-resolving" className="flex min-h-dvh flex-col bg-background text-foreground">
        <p className="px-4 py-6 text-center text-xs text-soft-foreground">Loading…</p>
      </div>
    )
  }

  if (hostsQuery.isError || !hostsQuery.data) {
    return (
      <div className="min-h-dvh bg-background text-foreground">
        <UnknownHostRoute hostId={hostId} hosts={[]} />
      </div>
    )
  }

  const known = hostsQuery.data.hosts.some((host) => host.id === hostId)
  if (!known) {
    return (
      <div className="min-h-dvh bg-background text-foreground">
        <UnknownHostRoute hostId={hostId} hosts={hostsQuery.data.hosts} />
      </div>
    )
  }

  return <>{children}</>
}

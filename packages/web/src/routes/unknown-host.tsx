import { ServerOffIcon } from 'lucide-react'

import type { HostSummary } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { HostStatePill } from '@/components/host-state-pill'
import { ReadingPage } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { hostHomeHref } from '@/lib/host-context'
import { orderHosts } from '@/lib/host-state'

/**
 * `/h/<unknown>/…` (spec § Architecture 4 & State restore cases, hearsay-tools/squawk#4540):
 * rendered when the URL names a host id that is not saved on the main server. Lists saved hosts
 * (id, label, state only — never admin-only fields) and links out with plain `<a>` page loads so
 * no data or request ever crosses to another host.
 */
export function UnknownHostRoute({
  hostId,
  hosts,
  warning,
}: {
  hostId: string
  hosts: readonly HostSummary[]
  warning?: string | undefined
}) {
  const ordered = orderHosts(hosts)

  return (
    <ReadingPage route="unknown-host" density="empty" flushPadding>
      <CenteredState
        icon={<ServerOffIcon />}
        tone="neutral"
        title={`“${hostId}” isn’t a saved host`}
        subtitle={
          ordered.length > 0
            ? 'This Squawk doesn’t have a saved host by that id. Choose a saved host below, or open this server:'
            : warning
              ? 'This Squawk could not load saved hosts.'
              : 'This Squawk doesn’t have a saved host by that id, and no remote hosts are saved yet.'
        }
      >
        {warning ? (
          <p data-slot="unknown-host-warning" role="alert" className="mx-auto max-w-sm rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
            {warning}
          </p>
        ) : null}
        {ordered.length > 0 ? (
          <div className="mx-auto flex w-full max-w-sm flex-col gap-3">
            <ul data-slot="saved-hosts" className="flex w-full flex-col gap-1.5 text-left">
              {ordered.map((host) => (
                <li key={host.id}>
                  <a
                    href={hostHomeHref(host.id)}
                    data-slot="saved-host-link"
                    data-host-id={host.id}
                    className="flex min-h-tap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm font-medium text-foreground shadow-xs transition-colors hover:bg-card-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span className="truncate">{host.label}</span>
                      <span className="font-mono text-xs font-normal text-muted-foreground">/h/{host.id}</span>
                    </span>
                    <HostStatePill state={host.state} className="shrink-0" />
                  </a>
                </li>
              ))}
            </ul>
            <div>
              <Button asChild variant="outline">
                <a href={hostHomeHref(null)} data-slot="return-this-server">
                  Open this server
                </a>
              </Button>
            </div>
          </div>
        ) : (
          <Button asChild variant="primary">
            <a href={hostHomeHref(null)} data-slot="return-this-server">
              Open this server
            </a>
          </Button>
        )}
      </CenteredState>
    </ReadingPage>
  )
}

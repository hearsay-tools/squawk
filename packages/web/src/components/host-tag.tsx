import { ServerIcon } from 'lucide-react'

import { hostStatePresentation } from '@/lib/host-state'
import { hostFact, type TowerHost } from '@/lib/tower-hosts'
import { cn } from '@/lib/utils'

/**
 * Names the host of a task where All projects mixes hosts. A mark and muted text, not a link. A host
 * that is not live says so after its name, in the danger colour when it is offline.
 */
export function HostTag({ label, host, className }: {
  label: string
  /** Absent: the host is known to be live. */
  host?: Pick<TowerHost, 'id' | 'phase' | 'state'> | undefined
  className?: string | undefined
}) {
  const fact = host ? hostFact(host) : null
  const danger = host?.phase === 'away' && hostStatePresentation(host.state).bannerTone === 'danger'
  return (
    <span data-slot="host-tag" data-host-id={host?.id} data-host-phase={host?.phase} title={label}
      className={cn('inline-flex min-w-0 max-w-full items-center gap-1 text-xs', danger ? 'text-semantic-red' : 'text-muted-foreground', className)}>
      <ServerIcon aria-hidden="true" className="size-3 shrink-0" />
      <span className="sr-only">on </span>
      <span className="truncate">{label}</span>
      {fact ? <span className="shrink-0">{fact}</span> : null}
    </span>
  )
}

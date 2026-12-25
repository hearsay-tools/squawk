import type * as React from 'react'
import { ServerIcon } from 'lucide-react'

import type { HostState } from '@open-mercato/cezar-api-client'
import { Pill } from '@/components/pill'
import { hostStatePresentation } from '@/lib/host-state'
import { cn } from '@/lib/utils'

/**
 * Shared visual form of a remote host's state across the rail, project switch, offline banner,
 * host status strip, and host-not-found page. Built directly on `<Pill>` + `<StatusDot>`.
 */
export function HostStatePill({
  state,
  className,
  ...props
}: Omit<React.ComponentProps<typeof Pill>, 'dot' | 'shape' | 'pulse' | 'children'> & {
  state: HostState
}) {
  const presentation = hostStatePresentation(state)
  return (
    <Pill
      data-slot="host-state-pill"
      data-host-state={state}
      dot={presentation.dotTone}
      shape={presentation.dotShape}
      pulse={presentation.dotPulse}
      className={className}
      {...props}
    >
      {presentation.label}
    </Pill>
  )
}

/**
 * Shared visual treatment for which remote host owns a task row or project group on All tasks
 * (hearsay-tools/squawk#4541). Built directly on `<Pill>` + `<ServerIcon>`.
 */
export function HostBadge({
  label,
  hostId,
  className,
}: {
  label: string
  hostId?: string | undefined
  className?: string | undefined
}) {
  return (
    <Pill
      data-slot="task-host"
      data-host-id={hostId}
      title={label}
      className={cn('h-[18px] max-w-[140px] shrink-0 gap-1 py-0 text-xs font-medium text-muted-foreground', className)}
    >
      <ServerIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </Pill>
  )
}

/**
 * Shared visual treatment for non-live cached rows of a remote host (hearsay-tools/squawk#4541).
 * Reuses the neutral hollow-ring `<Pill>` grammar used for `Not live` — distinct from host state.
 */
export function HostStalePill({
  label = 'Stale',
  title = 'Not live — showing last known tasks',
  className,
}: {
  label?: string
  title?: string
  className?: string | undefined
}) {
  return (
    <Pill
      data-slot="host-stale-pill"
      dot="neutral"
      shape="ring"
      title={title}
      className={cn('shrink-0 py-0.5 text-muted-foreground', className)}
    >
      {label}
    </Pill>
  )
}

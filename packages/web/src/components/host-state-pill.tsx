import type * as React from 'react'

import type { HostState } from '@open-mercato/cezar-api-client'
import { Pill } from '@/components/pill'
import { hostStatePresentation } from '@/lib/host-state'

/**
 * Shared visual form of a remote host's state across the rail, mobile drawer, offline banner,
 * and host-not-found page. Built directly on `<Pill>` + `<StatusDot>`.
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

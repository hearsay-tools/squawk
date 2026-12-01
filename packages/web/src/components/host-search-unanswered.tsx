import type { HostSearchUnanswered } from '@open-mercato/cezar-api-client'

import { formatUnansweredHostsText } from '@/lib/host-search'
import { cn } from '@/lib/utils'

/**
 * Shared plain-English notice naming saved remote hosts that did not answer a server search
 * (`GET /api/v1/hosts/runs-search`, hearsay-tools/squawk#4541). Reused by both the command
 * palette footer and the All tasks page so every search surface words unanswered hosts identically.
 */
export function HostSearchUnansweredNotice({
  unanswered,
  error = false,
  warning,
  className,
}: {
  unanswered: readonly HostSearchUnanswered[]
  error?: boolean | undefined
  warning?: string | undefined
  className?: string | undefined
}) {
  const text = formatUnansweredHostsText(unanswered, error) ?? warning ?? null
  if (!text) return null
  return (
    <p
      data-slot="host-search-unanswered"
      role="status"
      className={cn('text-xs text-soft-foreground', className)}
    >
      {text}
    </p>
  )
}

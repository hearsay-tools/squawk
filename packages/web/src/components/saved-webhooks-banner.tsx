import { useEffect, useState } from 'react'

import { savedWebhooksNotice } from '@open-mercato/cezar-api-client/contract/saved-webhooks-notice'
import { useHealth } from '@/api/queries'
import { renderPluginError } from '@/components/skipped-plugins-banner'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { hostStorageKey } from '@/lib/host-storage'

const DISMISSED_KEY = 'hsq:saved-webhooks-dismissed'

/** The number of projects this browser dismissed the notice for, per host. Zero without storage. */
function readDismissed(): number {
  try {
    const saved = Number(localStorage.getItem(hostStorageKey(DISMISSED_KEY)))
    return Number.isInteger(saved) && saved > 0 ? saved : 0
  } catch {
    return 0
  }
}

function writeDismissed(projects: number): void {
  try {
    if (projects === 0) localStorage.removeItem(hostStorageKey(DISMISSED_KEY))
    else localStorage.setItem(hostStorageKey(DISMISSED_KEY), String(projects))
  } catch {
    // Private mode or storage disabled: the choice lasts until the next page load.
  }
}

/**
 * Shell banner for saved webhooks without the Webhooks plugin (`health.savedWebhookProjects`, ADR
 * 0088 § 5). Dismiss hides it in this browser until the number of projects grows. A lower number,
 * or none once the plugin gives the command, lowers the saved one, so the next growth shows again.
 */
export function SavedWebhooksBanner() {
  const health = useHealth().data
  const projects = health?.savedWebhookProjects ?? 0
  const [dismissed, setDismissed] = useState(readDismissed)
  const lower = health !== undefined && projects < dismissed
  useEffect(() => {
    if (!lower) return
    writeDismissed(projects)
    setDismissed(projects)
  }, [lower, projects])
  if (projects <= dismissed) return null

  return (
    <div
      data-slot="saved-webhooks-banner"
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/50 px-4 py-2 text-sm text-foreground"
    >
      <p className="flex-[1_1_18rem] [min-inline-size:0] [overflow-wrap:anywhere]">
        <StatusDot tone="pending" className="me-2 align-middle" />
        {renderPluginError(savedWebhooksNotice(projects))}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label="Dismiss the webhooks notice"
        onClick={() => {
          writeDismissed(projects)
          setDismissed(projects)
        }}
      >
        Dismiss
      </Button>
    </div>
  )
}

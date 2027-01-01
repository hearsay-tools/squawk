import { useEffect, useState } from 'react'

import { renderPluginError } from '@/components/skipped-plugins-banner'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { hostStorageKey } from '@/lib/host-storage'

/** The number of projects this browser dismissed the notice for, per host. Zero without storage. */
function readDismissed(key: string): number {
  try {
    const saved = Number(localStorage.getItem(hostStorageKey(key)))
    return Number.isInteger(saved) && saved > 0 ? saved : 0
  } catch {
    return 0
  }
}

function writeDismissed(key: string, projects: number): void {
  try {
    if (projects === 0) localStorage.removeItem(hostStorageKey(key))
    else localStorage.setItem(hostStorageKey(key), String(projects))
  } catch {
    // Private mode or storage disabled: the choice lasts until the next page load.
  }
}

/**
 * Shell banner for saved data that needs a plugin Squawk bundled before. Dismiss hides it in this
 * browser until the number of projects grows. A lower number, or none once the plugin is there,
 * lowers the saved one, so the next growth shows again. `projects` is undefined until health answers.
 */
export function PluginNoticeBanner({ slot, storageKey, dismissLabel, projects, text }: {
  slot: string
  storageKey: string
  dismissLabel: string
  projects: number | undefined
  text: string
}) {
  const [dismissed, setDismissed] = useState(() => readDismissed(storageKey))
  const lower = projects !== undefined && projects < dismissed
  useEffect(() => {
    if (!lower) return
    writeDismissed(storageKey, projects)
    setDismissed(projects)
  }, [lower, projects, storageKey])
  if (projects === undefined || projects <= dismissed) return null

  return (
    <div
      data-slot={slot}
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/50 px-4 py-2 text-sm text-foreground"
    >
      <p className="flex-[1_1_18rem] [min-inline-size:0] [overflow-wrap:anywhere]">
        <StatusDot tone="pending" className="me-2 align-middle" />
        {renderPluginError(text)}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={dismissLabel}
        onClick={() => {
          writeDismissed(storageKey, projects)
          setDismissed(projects)
        }}
      >
        Dismiss
      </Button>
    </div>
  )
}

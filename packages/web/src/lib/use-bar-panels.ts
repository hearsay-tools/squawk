import * as React from 'react'
import { useLocation } from 'react-router'

import type { BarPanel } from '@/components/station-bar/station-bar'

/** Which panel of the bar is open: one at most. A navigation closes it. */
export function useBarPanels(): { openPanel: BarPanel | null; onOpenPanel: (panel: BarPanel | null) => void } {
  const { key } = useLocation()
  const [opened, setOpened] = React.useState<{ panel: BarPanel; at: string } | null>(null)
  // Back restores an earlier key, so a panel left there would open again.
  if (opened && opened.at !== key) setOpened(null)
  const onOpenPanel = React.useCallback((panel: BarPanel | null) => setOpened(panel && { panel, at: key }), [key])
  return { openPanel: opened?.at === key ? opened.panel : null, onOpenPanel }
}

import { useCallback, useEffect, useRef, useState } from 'react'

/** How long a `Saved` cue stays up after the last write landed. */
export const SAVED_CUE_MS = 2000

/**
 * The quiet confirmation an instant-save control shows after its write lands (hearsay-tools/squawk#4380):
 * pickers and toggles save on change, so they have no Save button and no bar, only this cue for
 * about two seconds. A failed write shows no cue; its error toast or note says what went wrong.
 *
 * `flash()` restarts the timer, so two quick changes keep one cue up for two seconds after the last.
 */
export function useSavedCue(): { saved: boolean; flash: () => void } {
  const [saved, setSaved] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const flash = useCallback(() => {
    clearTimeout(timer.current)
    setSaved(true)
    timer.current = setTimeout(() => setSaved(false), SAVED_CUE_MS)
  }, [])
  return { saved, flash }
}

/** The cue itself. The status region stays mounted so screen readers announce the change. */
export function SavedCue({ saved }: { saved: boolean }) {
  return (
    <span role="status" data-slot="settings-saved-cue" className="ms-1 text-xs font-medium text-muted-foreground">
      {saved ? 'Saved' : null}
    </span>
  )
}

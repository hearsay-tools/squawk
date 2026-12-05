import { useSyncExternalStore } from 'react'

/** The installed web app (Home Screen on iOS, an installed PWA elsewhere). In a browser tab the
 *  browser owns the left-edge back swipe, so the shell must not claim it there. */
export const STANDALONE_MEDIA_QUERY = '(display-mode: standalone)'

const query = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(STANDALONE_MEDIA_QUERY) : undefined)

function subscribe(listener: () => void): () => void {
  const media = query()
  media?.addEventListener?.('change', listener)
  return () => media?.removeEventListener?.('change', listener)
}

/** True in standalone display mode. Older iOS reports it only through `navigator.standalone`. */
export function isStandalone(): boolean {
  if (query()?.matches) return true
  return typeof navigator !== 'undefined' && (navigator as { standalone?: unknown }).standalone === true
}

export function useStandalone(): boolean {
  return useSyncExternalStore(subscribe, isStandalone, () => false)
}

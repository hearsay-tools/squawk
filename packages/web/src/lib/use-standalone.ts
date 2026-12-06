import { useSyncExternalStore } from 'react'

import { mediaQuery, subscribeMediaQuery } from '@/lib/media-query-store'

/** The installed web app (Home Screen on iOS, an installed PWA elsewhere). In a browser tab the
 *  browser owns the left-edge back swipe, so the shell must not claim it there. */
export const STANDALONE_MEDIA_QUERY = '(display-mode: standalone)'

const subscribe = (listener: () => void) => subscribeMediaQuery(STANDALONE_MEDIA_QUERY, listener)

/** True in standalone display mode. Older iOS reports it only through `navigator.standalone`. */
export function isStandalone(): boolean {
  if (mediaQuery(STANDALONE_MEDIA_QUERY)?.matches) return true
  return typeof navigator !== 'undefined' && (navigator as { standalone?: unknown }).standalone === true
}

export function useStandalone(): boolean {
  return useSyncExternalStore(subscribe, isStandalone, () => false)
}

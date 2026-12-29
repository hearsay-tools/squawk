import { useSyncExternalStore } from 'react'

import { mediaQuery, subscribeMediaQuery } from '@/lib/media-query-store'

/** The user's motion preference. */
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

const subscribe = (listener: () => void) => subscribeMediaQuery(REDUCED_MOTION_QUERY, listener)

/** True when the user asks for reduced motion; false wherever `matchMedia` is missing. */
function prefersReducedMotion(): boolean {
  return mediaQuery(REDUCED_MOTION_QUERY)?.matches ?? false
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, prefersReducedMotion, () => false)
}

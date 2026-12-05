/** A media query as a `useSyncExternalStore` source. Undefined where `matchMedia` is missing
 *  (jsdom, a prerender). */
export function mediaQuery(query: string): MediaQueryList | undefined {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : undefined
}

/** Call `listener` when `query` starts or stops matching. Returns the release. */
export function subscribeMediaQuery(query: string, listener: () => void): () => void {
  const media = mediaQuery(query)
  media?.addEventListener?.('change', listener)
  return () => media?.removeEventListener?.('change', listener)
}

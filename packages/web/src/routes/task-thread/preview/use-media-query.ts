import { useEffect, useState } from 'react'

/** The side pane (Session beside a side tab) shows from this width; below it every tab takes the page. */
export const SIDE_PANE_QUERY = '(min-width: 1280px)'
/** A phone: the preview's viewport is always Fit, and the report hides its Download link. */
export const PREVIEW_PHONE_QUERY = '(max-width: 767px)'

/** `matches` for a media query, live. `fallback` is the answer where `matchMedia` does not exist. */
export function useMediaQuery(query: string, fallback: boolean): boolean {
  const read = (): boolean => window.matchMedia?.(query).matches ?? fallback
  const [matches, setMatches] = useState(read)
  useEffect(() => {
    const list = window.matchMedia?.(query)
    if (!list) return
    const onChange = () => setMatches(list.matches)
    onChange()
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])
  return matches
}

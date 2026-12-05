import { useLayoutEffect, type RefObject } from 'react'

/**
 * The run header sticks to the top of the shell's scrolling main on the tabs that scroll with
 * the page (Changes, Commits, Files, the Activity list, a linked issue or PR), so the tab row
 * stays in reach as it does on Session. While it sticks, the main carries its height twice:
 *  - `--run-header-h`, so sticky chrome inside the tab (a diff's file header, a file tree) parks
 *    under the header instead of behind it;
 *  - `scroll-padding-top`, so a scroll to an element lands below the header.
 * A bounded page (Session, a whole-page Preview, the Question view, a report) scrolls inside
 * its own region under the header, so there the hook sets nothing.
 */
export function useStickyRunHeader(ref: RefObject<HTMLElement | null>, sticky: boolean) {
  useLayoutEffect(() => {
    const header = ref.current
    const main = header?.closest<HTMLElement>('[data-slot="main"]')
    if (!sticky || !header || !main) return
    const update = () => {
      const height = `${Math.round(header.getBoundingClientRect().height)}px`
      main.style.setProperty('--run-header-h', height)
      main.style.scrollPaddingTop = height
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(header)
    return () => {
      observer?.disconnect()
      main.style.removeProperty('--run-header-h')
      main.style.removeProperty('scroll-padding-top')
    }
  }, [ref, sticky])
}

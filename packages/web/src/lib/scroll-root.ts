/**
 * The element a view scrolls with (ADR 0034: one vertical scroll owner per pane). A pane that
 * scrolls on its own marks itself `data-scroll-root` (the task page's side pane); with none, the
 * app shell's main scrolls. Read it from the view's own element, never from the document: with a
 * side pane open the page has one scroller per pane.
 */
export const SCROLL_ROOT_SELECTOR = '[data-scroll-root], [data-slot="main"]'

/** The nearest scroll root of `el`, else the shell's main above it, else null. */
export function scrollRootOf(el: Element | null | undefined): HTMLElement | null {
  return el?.closest<HTMLElement>(SCROLL_ROOT_SELECTOR) ?? null
}

/** The nearest pane that scrolls on its own above `el`, or null when the shell's main scrolls it. */
export function ownScrollRootOf(el: Element | null | undefined): HTMLElement | null {
  const root = scrollRootOf(el)
  return root?.hasAttribute('data-scroll-root') ? root : null
}

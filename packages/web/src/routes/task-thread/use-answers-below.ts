import { useLayoutEffect, type RefObject } from 'react'

import { cardControlEnd, revealCardControl } from '@/components/card-panel-slot'

/** The focused control, or in a list the answer that the arrow keys marked. */
function focusedControl(view: HTMLElement) {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || !view.contains(active)) return null
  return document.getElementById(active.getAttribute('aria-activedescendant') ?? '') ?? active
}

/**
 * Marks the scroller of a decision `data-overflow-end` while answers of its question are behind
 * the sticky send row, so its stylesheet fades them out above that row. The end padding alone is
 * no answer. A focused control in plain view stays so when the card gets less height. The form
 * is a portal that moves between slots, so the scroller finds its parts.
 */
export function useAnswersBelow(viewRef: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const view = viewRef.current
    if (!enabled || !view || typeof ResizeObserver === 'undefined') return
    let end = 0
    let observed: Element[] = []
    let heights: number[] = []
    const mark = () => {
      const last = view.querySelector('[data-slot="ask-body"]')?.lastElementChild
      const footer = view.querySelector('[data-slot="ask-footer"]')
      const below = last && footer && last.getBoundingClientRect().bottom > footer.getBoundingClientRect().top + 1
      view.toggleAttribute('data-overflow-end', Boolean(below))
      end = cardControlEnd(view)
    }
    const resized = () => {
      heights = observed.map(node => node.getBoundingClientRect().height)
      const before = end
      mark()
      const control = end < before ? focusedControl(view) : null
      const box = control?.getBoundingClientRect()
      if (control && box && box.top >= view.getBoundingClientRect().top && box.bottom <= before) revealCardControl(view, control)
    }
    // Scroll runs before ResizeObserver. Preserve the old end for any pending resize,
    // but update it on a plain scroll (including when the fade disappears).
    const scrolled = () => {
      if (observed.every((node, index) => node.getBoundingClientRect().height === heights[index])) mark()
    }
    const sizes = new ResizeObserver(resized)
    const track = () => {
      sizes.disconnect()
      observed = [view, ...view.querySelectorAll('[data-slot="ask-body"], [data-slot="ask-footer"]')]
      for (const node of observed) sizes.observe(node, { box: 'border-box' })
    }
    const changes = new MutationObserver(track)
    track()
    // A card that arrives with a focused field needs the mark before `revealCardControl` places it.
    mark()
    changes.observe(view, { childList: true, subtree: true })
    view.addEventListener('scroll', scrolled, { passive: true })
    return () => {
      sizes.disconnect()
      changes.disconnect()
      view.removeEventListener('scroll', scrolled)
      view.removeAttribute('data-overflow-end')
    }
  }, [viewRef, enabled])
}

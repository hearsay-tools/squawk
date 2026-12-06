import * as React from 'react'

/** The width `el`'s content needs, however wide its box is. `scrollWidth` floors at `clientWidth`
 *  when the content fits, so a line measured in a wide box would "need" the whole box and drop its
 *  age on the first small shrink; a Range around the contents reports the real extent. jsdom has no
 *  Range rects: fall back to `scrollWidth`. */
function contentWidth(el: HTMLElement): number {
  const range = document.createRange()
  range.selectNodeContents(el)
  const width = range.getBoundingClientRect?.().width
  // Reference fitting removes inline chips, but age remains lower priority than those chips.
  // Use their preferred width so overflow cannot trick the age policy into restoring too early.
  const referenceList = el.querySelector<HTMLElement>('[data-reference-width]')
  const missingReferences = referenceList
    ? Math.max(0, Number(referenceList.dataset.referenceWidth) - referenceList.getBoundingClientRect().width) : 0
  return Math.ceil((width || el.scrollWidth) + missingReferences)
}

/** Whether the meta line should drop its age (#729): true while the line, WITH the age in place,
 *  is wider than its box. Deciding on "does it overflow right now" would flip every frame —
 *  dropping the age removes the overflow, which brings the age back — so the width the line needs
 *  is measured once per content `key`, with the age rendered, and every resize compares the box
 *  to that stored width. A key change (or the web fonts landing) while the age is off puts it back
 *  for one layout pass to re-measure; a layout effect runs before paint, so nothing shows. The
 *  effect depends on `key` and a re-measure tick only — never on the decision itself — so a flip
 *  cannot re-subscribe and re-trigger it. No ResizeObserver (jsdom): never drops. */
export function useAgeDropped(ref: React.RefObject<HTMLElement | null>, enabled: boolean, key: string): boolean {
  const [dropped, setDropped] = React.useState(false)
  const [tick, setTick] = React.useState(0)
  const droppedRef = React.useRef(false)
  const fontsHandled = React.useRef(false)
  const needed = React.useRef<{ key: string; width: number } | null>(null)
  const decide = React.useCallback((next: boolean) => {
    droppedRef.current = next
    setDropped(next)
  }, [])
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!enabled || !el || typeof ResizeObserver === 'undefined') {
      needed.current = null
      decide(false)
      return
    }
    let live = true
    const check = () => {
      if (!live) return
      if (needed.current?.key !== key) {
        // Stale or never measured, and the age is off: render it again; `tick` re-runs this effect.
        if (droppedRef.current) {
          decide(false)
          setTick((n) => n + 1)
          return
        }
        needed.current = { key, width: contentWidth(el) }
      }
      decide(needed.current.width > el.clientWidth)
    }
    check()
    const observer = new ResizeObserver(check)
    observer.observe(el)
    // A reference chip can change width with the same identity — its status glyph lands after
    // `useReferenceStatus` hydrates, a conflict turns it semibold — and neither moves the box
    // or the key. Watch every child but the age; a width that differs from the last one seen
    // (seeded when the child is bound) invalidates the stored measurement. The age is never
    // watched, so taking it off cannot re-trigger this.
    const seen = new WeakMap<Element, number>()
    const children = new ResizeObserver((entries) => {
      let changed = false
      for (const entry of entries ?? []) {
        // The border box, the same convention `bind` seeds with. An inline element (the state
        // word) has no box of its own for the observer and reports 0: read its rect instead, or
        // every first delivery is a change and the line re-measures in a loop while the age is off.
        const width = (entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width) || entry.target.getBoundingClientRect().width
        const previous = seen.get(entry.target)
        seen.set(entry.target, width)
        if (previous !== undefined && previous !== width) changed = true
      }
      if (!changed || !live) return
      needed.current = null
      check()
    })
    // The age and the separators are ours to toggle; everything else is content. A chip can be
    // REPLACED, not just resized — `ReferenceChip` returns a bare anchor while idle and a hover-card
    // subtree once its status request starts, after this effect ran — so the children are bound
    // again whenever the line's own children change, and a node we have not seen is a change.
    const bound = new Set<Element>()
    const bind = (): boolean => {
      let fresh = false
      for (const child of [...el.children, ...el.querySelectorAll('[data-slot="reference-list"] [data-slot="pr-chip"], [data-slot="reference-list"] [data-slot="issue-chip"]')]) {
        const { slot } = (child as HTMLElement).dataset
        if (slot === 'task-row-age' || child.getAttribute('aria-hidden') === 'true') continue
        if (bound.has(child)) continue
        bound.add(child)
        // Seeded now, so the first report is compared against what the measure saw: a status that
        // hydrates between the measure and the observer's first delivery is a change, not a baseline.
        seen.set(child, child.getBoundingClientRect().width)
        children.observe(child)
        fresh = true
      }
      return fresh
    }
    bind()
    const mutations = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => {
          if (!bind() || !live) return
          needed.current = null
          check()
        })
    mutations?.observe(el, { childList: true, subtree: true })
    // Web fonts change widths without resizing anything. Once per row, and only if they have not
    // landed: a resolved `ready` would otherwise re-fire on every effect run and re-measure
    // forever. A callback from a torn-down run does nothing (`live`); the current run's takes over.
    if (document.fonts && document.fonts.status !== 'loaded' && !fontsHandled.current) {
      void document.fonts.ready.then(() => {
        fontsHandled.current = true
        if (!live) return
        needed.current = null
        check()
      })
    }
    return () => {
      live = false
      observer.disconnect()
      children.disconnect()
      mutations?.disconnect()
    }
  }, [ref, enabled, key, tick, decide])
  return enabled && dropped
}

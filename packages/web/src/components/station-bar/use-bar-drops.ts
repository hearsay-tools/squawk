import { useLayoutEffect, type RefObject } from 'react'

import { dropsThatFit } from '@/lib/station-model'

/**
 * Keeps `data-drop` on the bar's row: the parts the bar gives up at its present width. It measures
 * the real row, because names, counts, fonts and density all change what fits. The attribute is
 * not in the JSX: each step must be laid out before the next is tried, all before the paint.
 */
export function useBarDrops(rowRef: RefObject<HTMLElement | null>): void {
  // No dependencies: any render can change a name or a count.
  useLayoutEffect(() => {
    if (rowRef.current) fitRow(rowRef.current)
  })
  useLayoutEffect(() => {
    const row = rowRef.current
    if (!row || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => fitRow(row))
    observer.observe(row)
    // A late font or another density changes the parts and not the row.
    for (const part of row.children) observer.observe(part)
    return () => observer.disconnect()
  }, [rowRef])
}

function fitRow(row: HTMLElement): void {
  const drops = dropsThatFit((tried) => {
    row.dataset.drop = tried.join(' ')
    return partsFit(row)
  })
  row.dataset.drop = drops.join(' ')
}

/** The last part ends inside the row. A note that hangs from the bar does not count. */
function partsFit(row: HTMLElement): boolean {
  const end = row.lastElementChild?.getBoundingClientRect().right ?? 0
  const padding = Number.parseFloat(getComputedStyle(row).paddingInlineEnd) || 0
  return end <= row.getBoundingClientRect().right - padding + 0.5
}

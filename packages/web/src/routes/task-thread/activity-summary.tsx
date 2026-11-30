import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import { cn } from '@/lib/utils'

export interface SummaryItem {
  id: string
  /** Smaller values disappear first. Equal priorities disappear together. */
  priority: number
  content: ReactNode
}

/** Keep whole values in the available space, independent of viewport or text length.
 * CSS provides a single clipped line while measurements are unavailable. Hidden items keep
 * their intrinsic width for measurement, but leave both the flow and the accessibility tree.
 * `lead` (CSS px) is space the first shown value needs before it. It belongs to the summary,
 * so the width it measures never depends on what it shows: a parent margin that appeared
 * with the first value let one value show, shrink the room, hide and repeat on every frame
 * (hearsay-tools/cezarion#1537).
 * `room` is for a summary inside a parent that takes only the width of its content, where the
 * summary's own width follows what it shows. It is a selector for an ancestor whose only child
 * is that parent and whose width does not depend on the content. The width that child leaves
 * unused counts as space for the summary. A selector, not a ref: an ancestor's ref is not yet
 * set when this layout effect first runs.
 * `className` sets the line's height and text size where it sits in a shorter line (the phone
 * status line, hearsay-tools/squawk#4581). */
export function ActivitySummary({ items, lead = 0, room, className }: { items: SummaryItem[]; lead?: number; room?: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [cutoff, setCutoff] = useState(-Infinity)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const roomElement = room ? element.closest(room) : null
    const measure = () => {
      const own = element.getBoundingClientRect().width
      // No layout box means no measurement yet. A laid-out zero width is real: the folded
      // Activity header leaves the summary no room on a phone, and then every value hides.
      if (!own && element.getClientRects().length === 0) return
      const width = own + unusedWidth(roomElement)
      const style = getComputedStyle(element)
      // Rectangles include ancestor zoom and transforms; computed gaps use CSS pixels.
      const cssWidth = Number.parseFloat(style.width)
      const scale = cssWidth > 0 ? own / cssWidth : 1
      const gap = (Number.parseFloat(style.columnGap) || 0) * scale
      const widths = Array.from(element.children, child => child.getBoundingClientRect().width)
      let remaining = items.map((item, index) => ({ ...item, width: widths[index] ?? 0 }))
      let next = -Infinity
      const total = () => remaining.reduce((sum, item) => sum + item.width, 0) + Math.max(0, remaining.length - 1) * gap + (remaining.length > 0 ? lead * scale : 0)
      for (const priority of [...new Set(items.map(item => item.priority))].sort((a, b) => a - b)) {
        if (total() <= width) break
        next = priority
        remaining = remaining.filter(item => item.priority > priority)
      }
      setCutoff(previous => previous === next ? previous : next)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    for (const child of element.children) observer.observe(child)
    if (roomElement) observer.observe(roomElement)
    return () => observer.disconnect()
  }, [items, lead, room])
  return (
    <span ref={ref} data-slot="activity-summary" className={cn('relative flex h-[max(1.5em,22px)] min-w-0 flex-1 items-center gap-2.5 overflow-clip whitespace-nowrap text-[13px] font-normal text-muted-foreground tabular-nums', className)}>
      {items.map(item => {
        const hidden = item.priority <= cutoff
        const first = item === items.find(candidate => candidate.priority > cutoff)
        return (
          <span key={item.id} data-summary-item={item.id} data-hidden={hidden} aria-hidden={hidden || undefined} inert={hidden || undefined}
            style={first && lead ? { marginInlineStart: lead } : undefined}
            className="inline-flex w-max shrink-0 items-center gap-1.5 data-[hidden=true]:invisible data-[hidden=true]:absolute">
            {/* The dot is drawn by CSS, so an item's text is its value alone (`$0.04`, not `·$0.04`). */}
            {!first || lead > 0 ? <span aria-hidden="true" data-slot="activity-separator" className="before:content-['·']" /> : null}
            {item.content}
          </span>
        )
      })}
    </span>
  )
}

/** The width `room` has left beside its only child. */
function unusedWidth(room: Element | null): number {
  const child = room?.firstElementChild
  if (!room || !child) return 0
  return Math.max(0, room.getBoundingClientRect().width - child.getBoundingClientRect().width)
}

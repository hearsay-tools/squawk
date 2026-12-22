import { useLayoutEffect, useState, type RefObject } from 'react'

/** True while `ref`'s clipped content is taller than its box. `watch` names the content; false stops the measuring. */
export function useOverflowing(ref: RefObject<HTMLElement | null>, enabled: boolean, watch: unknown): boolean {
  const [overflowing, setOverflowing] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!enabled || !node) return
    const measure = () => setOverflowing(node.scrollHeight > node.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref, enabled, watch])
  return overflowing
}

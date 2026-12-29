import { useLayoutEffect, useRef, useState } from 'react'

/** Measure the page, including its gutters but not the shell beside it. */
export function usePageWidth() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const page = ref.current
    if (!page) return
    const measure = () => setWidth(page.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(page, { box: 'border-box' })
    return () => observer.disconnect()
  }, [])
  return { ref, width }
}

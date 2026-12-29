import { createContext, useLayoutEffect, useRef, useState } from 'react'
import { browserDisclosure, type BrowserChoice } from '@/lib/browser-disclosure'
import type { TaskPage } from './task-page'

export const THREAD_FACTS_ID = 'thread-facts'
export const THREAD_FACTS_KEY = 'cez-thread-facts'
const { useChoice, saveChoice } = browserDisclosure(THREAD_FACTS_KEY)

type Location = Pick<TaskPage, 'route' | 'side'>
export type ThreadRight = { facts: boolean; control: 'toggle' | 'popover' | 'inert' }

/** Only a toggle control also handles `]`. Neither the column nor the side pane changes `width`. */
export function threadRight({ width, route, side, choice }: Location & { width: number; choice: BrowserChoice }): ThreadRight {
  if ((side ?? route) === 'overview') return { facts: false, control: 'inert' }
  // 820px reading column, 288px facts and two 24px gutters, even with wide reading enabled.
  if (side || route !== 'session' || width < 1156) return { facts: false, control: 'popover' }
  return { facts: choice !== 'closed', control: 'toggle' }
}

export const ThreadRightContext = createContext<ThreadRight>({ facts: false, control: 'popover' })

export function toggleFacts(shown: boolean): void {
  saveChoice(shown ? 'closed' : 'open')
}

/** Measure the box outside the split, but inside the task list and New task panel. Its first
 *  measurement must reach Session before paint, and must survive tab, task and pane changes. */
export function useThreadRight({ route, side }: Location) {
  const layout = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const choice = useChoice()
  useLayoutEffect(() => {
    const node = layout.current
    if (!node) return
    const measure = () => setWidth(node.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return { layout, right: threadRight({ route, side, width, choice }) }
}

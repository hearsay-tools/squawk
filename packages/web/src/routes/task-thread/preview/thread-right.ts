import { createContext, useLayoutEffect, useRef, useState } from 'react'
import { browserDisclosure, type BrowserChoice } from '@/lib/browser-disclosure'
import type { TaskPage } from './task-page'

export const THREAD_FACTS_ID = 'thread-facts'
export const THREAD_FACTS_KEY = 'cez-thread-facts'
const { useChoice, saveChoice } = browserDisclosure(THREAD_FACTS_KEY)

type Location = Pick<TaskPage, 'route' | 'side'>
const dock = { open: 'dock', folded: 'strip' } as const
const column = { open: 'column', folded: 'rows' } as const
const pane = { open: 'pane', folded: 'pane' } as const
const page = { open: 'page', folded: 'page' } as const

export type ThreadRight = {
  /** The facts column exists, even when it leads with a decision. */
  facts: boolean
  control: 'toggle' | 'popover' | 'inert'
  /** The stack owns selection. It and the column read the same destination for that selection. */
  decision: typeof dock | typeof column | typeof pane | typeof page | null
  notice: 'column' | 'dock' | 'toast'
}

/** Only a toggle control also handles `]`. Neither the column nor the side pane changes `width`. */
export function threadRight({ width, route, side, choice }: Location & { width: number; choice: BrowserChoice }): ThreadRight {
  // 820px reading column, 288px facts and two 24px gutters, even with wide reading enabled.
  const fits = !side && route === 'session' && width >= 1156
  const facts = fits && choice !== 'closed'
  const control = fits ? 'toggle' : (side ?? route) === 'overview' ? 'inert' : 'popover'
  if (!side && route !== 'session') return { facts, control, notice: 'toast', decision: route === 'needs-you' ? page : null }
  const notice = facts ? 'column' : 'dock'
  // 692px of text, 18px on each side, an 8px scrollbar and the 452px decision.
  const decision = side === 'needs-you' ? pane : facts && width >= 1188 ? column : dock
  return { facts, control, notice, decision }
}

export const ThreadRightContext = createContext<ThreadRight>(threadRight({ route: 'session', side: null, width: 0, choice: null }))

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

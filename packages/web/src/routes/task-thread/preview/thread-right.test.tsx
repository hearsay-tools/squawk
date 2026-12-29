// @vitest-environment jsdom -- layout measurements, two tabs and failed browser storage
import { act, cleanup, render, screen } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { THREAD_FACTS_KEY, threadRight, toggleFacts, useThreadRight } from './thread-right'
import type { PaneTab } from './task-page'

const session = { route: 'session', side: null, choice: null } as const
const storageEvent = (key: string | null) => act(() => { window.dispatchEvent(new StorageEvent('storage', { key })) })

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  storageEvent(null)
})

function Layout({ side = null, commit }: { side?: PaneTab | null; commit?: (value: string) => void }) {
  const { layout, right } = useThreadRight({ ...session, side })
  const value = side ?? (right.facts ? 'facts' : right.control)
  useLayoutEffect(() => { commit?.(value) })
  return <div ref={layout}>{value}</div>
}

function measure(width: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 900))
}

describe('What stands beside the conversation', () => {
  it('uses the popover below 1,156px, even after a choice to show facts', () => {
    expect(threadRight({ ...session, width: 1155, choice: 'open' })).toEqual({ facts: false, control: 'popover' })
    expect(threadRight({ ...session, width: 1156 })).toEqual({ facts: true, control: 'toggle' })
    expect(threadRight({ ...session, width: 1156, choice: 'closed' })).toEqual({ facts: false, control: 'toggle' })
  })

  it('keeps the popover on other tabs and an inert chip with Overview in either place', () => {
    const wide = { ...session, width: 1192 }
    expect(threadRight({ ...wide, route: 'files' })).toEqual({ facts: false, control: 'popover' })
    expect(threadRight({ ...wide, side: 'changes' })).toEqual({ facts: false, control: 'popover' })
    expect(threadRight({ ...wide, route: 'overview' })).toEqual({ facts: false, control: 'inert' })
    expect(threadRight({ ...wide, side: 'overview' })).toEqual({ facts: false, control: 'inert' })
  })

  it('reads before the first resize and swaps the pane and facts without a gap at 1,192px', () => {
    let resize = () => {}
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe = vi.fn()
      disconnect = disconnect
    })
    measure(1192)
    const commits: string[] = []
    const commit = (value: string) => { commits.push(value) }
    const page = render(<Layout commit={commit} />)
    expect(screen.getByText('facts')).toBeTruthy()
    commits.length = 0
    page.rerender(<Layout commit={commit} side="changes" />)
    page.rerender(<Layout commit={commit} />)
    expect(commits).toEqual(['changes', 'facts'])
    measure(1155)
    act(resize)
    expect(screen.getByText('popover')).toBeTruthy()
    page.unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('shares one choice across tasks and tabs without changing the saved task list', () => {
    measure(1192)
    localStorage.setItem('cez-thread-task-list', 'open')
    localStorage.setItem(THREAD_FACTS_KEY, 'invalid')
    const first = render(<Layout />)
    expect(screen.getByText('facts')).toBeTruthy()
    act(() => toggleFacts(true))
    first.unmount()
    render(<Layout />)
    expect(screen.getByText('toggle')).toBeTruthy()
    expect(localStorage.getItem('cez-thread-task-list')).toBe('open')
    localStorage.setItem(THREAD_FACTS_KEY, 'open')
    storageEvent(THREAD_FACTS_KEY)
    expect(screen.getByText('facts')).toBeTruthy()
  })

  it('keeps an unsaved choice until another tab clears storage', () => {
    measure(1192)
    const refuse = () => { throw new Error('Storage unavailable') }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse)
    render(<Layout />)
    expect(screen.getByText('facts')).toBeTruthy()
    act(() => toggleFacts(true))
    storageEvent('cez-thread-task-list')
    expect(screen.getByText('toggle')).toBeTruthy()
    storageEvent(null)
    expect(screen.getByText('facts')).toBeTruthy()
  })
})

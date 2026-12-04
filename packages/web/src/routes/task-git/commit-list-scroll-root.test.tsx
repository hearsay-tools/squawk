import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode, RefObject } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { COMMIT_VIRTUALIZE_THRESHOLD, CommitList, type CommitListItem } from './commit-list'

/** What the list hands virtua: the scroller it scrolls with and the measured start margin. */
const seen = vi.hoisted(() => ({ scroller: null as HTMLElement | null, startMargin: -1 }))
vi.mock('virtua', () => ({
  Virtualizer: ({ scrollRef, startMargin, children }: { scrollRef: RefObject<HTMLElement | null>; startMargin: number; children: ReactNode }) => {
    seen.scroller = scrollRef.current
    seen.startMargin = startMargin
    return <>{children}</>
  },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  seen.scroller = null
  seen.startMargin = -1
})

const commits: CommitListItem[] = Array.from({ length: COMMIT_VIRTUALIZE_THRESHOLD + 1 }, (_, index) => ({
  sha: `sha${index}`, subject: `commit ${index}`, author: 'ada', when: '2h ago', href: `/git/commits/sha${index}`,
}))

/** The shell's main at top 0, a pane at top 100 and the list at top 300. */
function renderList(paneIsScrollRoot: boolean) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const slot = this.getAttribute('data-slot')
    const top = slot === 'main' ? 0 : slot === 'pane' ? 100 : 300
    return { top, bottom: top + 100, left: 0, right: 100, width: 100, height: 100, x: 0, y: top, toJSON: () => ({}) }
  })
  render(
    <MemoryRouter>
      <main data-slot="main">
        <div data-slot="pane" {...(paneIsScrollRoot ? { 'data-scroll-root': '' } : {})}>
          <CommitList slot="task-commits" commits={commits} />
        </div>
      </main>
    </MemoryRouter>,
  )
}

it('virtualizes on the nearest pane that scrolls on its own, measuring the margin from it', () => {
  renderList(true)
  expect(seen.scroller?.getAttribute('data-slot')).toBe('pane')
  expect(seen.startMargin).toBe(200)
})

it('virtualizes on the shell main when no pane scrolls on its own', () => {
  renderList(false)
  expect(seen.scroller?.getAttribute('data-slot')).toBe('main')
  expect(seen.startMargin).toBe(300)
})

it('measures the margin again when a list that mounted hidden shows (hearsay-tools/squawk#4852)', () => {
  // A hidden list has no box: every rect reads 0 until it shows, and only its resize says so.
  let shown = false
  const resized: Array<() => void> = []
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized.push(callback) }
    observe() {}
    disconnect() {}
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const slot = this.getAttribute('data-slot')
    const top = !shown || slot === 'main' ? 0 : slot === 'pane' ? 100 : 300
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) }
  })
  render(
    <MemoryRouter>
      <main data-slot="main">
        <div data-slot="pane" data-scroll-root="">
          <CommitList slot="task-commits" commits={commits} />
        </div>
      </main>
    </MemoryRouter>,
  )
  expect(seen.startMargin).toBe(0)

  shown = true
  act(() => resized.forEach((callback) => callback()))
  expect(seen.startMargin).toBe(200)
})

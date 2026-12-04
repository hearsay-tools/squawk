import { cleanup, render, waitFor } from '@testing-library/react'
import { createRef, type ReactNode, type Ref } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { Diff } from './diff'
import type { DiffFileChange, DiffHandle } from './types'

/** What the diff hands virtua: the start margin it renders, and the margin each scroll starts with. */
const seen = vi.hoisted(() => ({ startMargin: -1, scrolls: [] as Array<{ index: number; startMargin: number }> }))
vi.mock('virtua', async () => {
  const { useImperativeHandle } = await import('react')
  return {
    Virtualizer: ({ ref, startMargin, children }: { ref: Ref<unknown>; startMargin: number; children: ReactNode }) => {
      seen.startMargin = startMargin
      useImperativeHandle(ref, () => ({
        scrollToIndex: (index: number) => seen.scrolls.push({ index, startMargin: seen.startMargin }),
      }))
      return <>{children}</>
    },
  }
})

/** Where the diff's file list starts below the shell's main; a test moves it without a resize. */
let filesTop = 500

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.getAttribute('data-slot') === 'diff-files' ? filesTop : 0
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) }
  })
  window.history.replaceState({}, '', '/?diff=virtual')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
  filesTop = 500
  seen.startMargin = -1
  seen.scrolls = []
})

function file(path: string): DiffFileChange {
  return { path, status: 'modified', adds: 1, dels: 0, patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n+x\n` }
}

it('renders the start margin the layout has now before it scrolls, so every virtua retry uses it (hearsay-tools/squawk#4852)', async () => {
  const view = createRef<DiffHandle>()
  render(<main data-slot="main"><Diff files={[file('a.ts'), file('b.ts')]} viewRef={view} /></main>)
  await waitFor(() => expect(seen.startMargin).toBe(500))

  // A folded phone tree moves the files up with no window resize, in the same step as the pick.
  filesTop = 100
  view.current!.scrollToPath('b.ts')

  expect(seen.scrolls).toEqual([{ index: 1, startMargin: 100 }])
  expect(seen.startMargin).toBe(100)
})

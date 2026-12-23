// @vitest-environment jsdom -- uses Testing Library renderHook
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createRevealingDiffRef,
  resetSelectedFiles,
  selectedFile,
  setSelectedFile,
  useRevealSelectedFile,
  useSelectedFile,
} from './selected-file'

afterEach(() => resetSelectedFiles())

const handle = () => ({ scrollToPath: vi.fn() })

describe('the selected file store', () => {
  it('keeps one path per task', () => {
    setSelectedFile('r1', 'a.ts')
    setSelectedFile('r2', 'b.ts')
    setSelectedFile('r1', 'c.ts')

    expect(selectedFile('r1')).toBe('c.ts')
    expect(selectedFile('r2')).toBe('b.ts')
    expect(selectedFile('r3')).toBeNull()
  })

  it('re-renders a reader of that task when the path changes', () => {
    const { result } = renderHook(() => useSelectedFile('r1'))
    expect(result.current).toBeNull()

    act(() => setSelectedFile('r1', 'a.ts'))

    expect(result.current).toBe('a.ts')
  })
})

describe('createRevealingDiffRef', () => {
  it('scrolls at once when the diff already has its handle', () => {
    const ref = createRevealingDiffRef()
    const diff = handle()
    ref.current = diff

    ref.reveal('a.ts')

    expect(diff.scrollToPath).toHaveBeenCalledWith('a.ts')
  })

  it('scrolls once, when the lazy diff hands over its handle', () => {
    const ref = createRevealingDiffRef()
    ref.reveal('a.ts')
    const diff = handle()

    ref.current = diff
    ref.current = null
    ref.current = diff // a refetch re-creates the handle; it must not scroll again

    expect(diff.scrollToPath).toHaveBeenCalledTimes(1)
    expect(diff.scrollToPath).toHaveBeenCalledWith('a.ts')
  })

  it('drops a waiting scroll on reveal(null)', () => {
    const ref = createRevealingDiffRef()
    ref.reveal('a.ts')
    ref.reveal(null)
    const diff = handle()

    ref.current = diff

    expect(diff.scrollToPath).not.toHaveBeenCalled()
  })
})

describe('useRevealSelectedFile', () => {
  const files = [{ path: 'a.ts' }, { path: 'b.ts' }]

  it('scrolls to the selected file once its view has loaded, and not on a later refetch', () => {
    setSelectedFile('r1', 'b.ts')
    const { result, rerender } = renderHook(({ list }) => useRevealSelectedFile('r1', 'changes', list), {
      initialProps: { list: undefined as typeof files | undefined },
    })
    const diff = handle()
    result.current.current = diff
    expect(diff.scrollToPath).not.toHaveBeenCalled()

    rerender({ list: files })
    rerender({ list: [...files] })

    expect(diff.scrollToPath).toHaveBeenCalledTimes(1)
    expect(diff.scrollToPath).toHaveBeenCalledWith('b.ts')
  })

  it('stays at the top when the view does not hold the selected file', () => {
    setSelectedFile('r1', 'gone.ts')
    const { result } = renderHook(() => useRevealSelectedFile('r1', 'changes', files))
    const diff = handle()

    result.current.current = diff

    expect(diff.scrollToPath).not.toHaveBeenCalled()
  })

  it('scrolls again for a new view, with that task’s own file', () => {
    setSelectedFile('r1', 'a.ts')
    setSelectedFile('r2', 'b.ts')
    const { result, rerender } = renderHook(({ runId, view }) => useRevealSelectedFile(runId, view, files), {
      initialProps: { runId: 'r1', view: 'commit:1' },
    })
    const diff = handle()
    result.current.current = diff

    rerender({ runId: 'r1', view: 'commit:2' })
    rerender({ runId: 'r2', view: 'commit:2' })

    expect(diff.scrollToPath.mock.calls).toEqual([['a.ts'], ['a.ts'], ['b.ts']])
  })
})

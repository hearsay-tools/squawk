// @vitest-environment jsdom -- uses localStorage
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_WORKBENCH_TREE_WIDTH,
  MIN_WORKBENCH_TREE_WIDTH,
  WORKBENCH_TREE_STORAGE_KEY,
  clampWorkbenchTreeWidth,
  maxWorkbenchTreeWidth,
  readStoredWorkbenchTreeWidth,
  writeStoredWorkbenchTreeWidth,
} from './workbench-split'

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('maxWorkbenchTreeWidth', () => {
  it.each([
    [1200, 600],
    [901, 450],
    // A narrow workbench still allows the minimum.
    [300, MIN_WORKBENCH_TREE_WIDTH],
    // Not measured yet: no ceiling.
    [0, Number.POSITIVE_INFINITY],
  ])('workbench %s → ceiling %s', (workbench, expected) => {
    expect(maxWorkbenchTreeWidth(workbench)).toBe(expected)
  })
})

describe('clampWorkbenchTreeWidth', () => {
  it.each([
    [300, Number.POSITIVE_INFINITY, 300],
    [317.5, Number.POSITIVE_INFINITY, 318],
    [120, Number.POSITIVE_INFINITY, MIN_WORKBENCH_TREE_WIDTH],
    [900, 600, 600],
    ['420', 600, 420],
  ])('%s under ceiling %s → %s', (raw, max, expected) => {
    expect(clampWorkbenchTreeWidth(raw, max)).toBe(expected)
  })

  it.each([null, '', 'wide', Number.NaN])('junk %s → the default', (raw) => {
    expect(clampWorkbenchTreeWidth(raw)).toBe(DEFAULT_WORKBENCH_TREE_WIDTH)
  })

  it('keeps the default under a ceiling smaller than it', () => {
    expect(clampWorkbenchTreeWidth(null, 250)).toBe(250)
  })
})

describe('stored width', () => {
  it('reads the default from empty or junk storage', () => {
    expect(readStoredWorkbenchTreeWidth()).toBe(DEFAULT_WORKBENCH_TREE_WIDTH)
    localStorage.setItem(WORKBENCH_TREE_STORAGE_KEY, 'wide')
    expect(readStoredWorkbenchTreeWidth()).toBe(DEFAULT_WORKBENCH_TREE_WIDTH)
  })

  it('round-trips a written width, clamped to the minimum on the way in', () => {
    writeStoredWorkbenchTreeWidth(340)
    expect(readStoredWorkbenchTreeWidth()).toBe(340)
    writeStoredWorkbenchTreeWidth(10)
    expect(localStorage.getItem(WORKBENCH_TREE_STORAGE_KEY)).toBe(String(MIN_WORKBENCH_TREE_WIDTH))
  })

  it('falls back to the default when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(readStoredWorkbenchTreeWidth()).toBe(DEFAULT_WORKBENCH_TREE_WIDTH)
    expect(() => writeStoredWorkbenchTreeWidth(300)).not.toThrow()
  })
})

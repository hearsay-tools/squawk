// @vitest-environment jsdom -- uses localStorage
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clampPanePercent,
  DEFAULT_PANE_PERCENT,
  MIN_PANE_PERCENT,
  PANE_WIDTH_STORAGE_KEY,
  PREVIEW_MEMORY_LIMIT,
  PREVIEW_MEMORY_STORAGE_KEY,
  readPreviewMemory,
  readPanePercent,
  readTabPanePercent,
  rememberPreview,
  rememberPanePercent,
  rememberTabPanePercent,
  tabPaneWidthKey,
} from './preview-memory'

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

const stored = (): Record<string, unknown> => JSON.parse(localStorage.getItem(PREVIEW_MEMORY_STORAGE_KEY) ?? '{}') as Record<string, unknown>

describe('preview memory (hearsay-tools/cezarion#2077)', () => {
  it('has no memory for a task it never saw', () => {
    expect(readPreviewMemory('r1')).toBeUndefined()
  })

  it('round-trips each kind of target and the width', () => {
    rememberPreview('a', { target: { port: 5173 }, percent: 40 }, 1)
    rememberPreview('b', { target: { agent: true } }, 2)
    rememberPreview('c', { target: { url: 'https://example.com/docs' } }, 3)
    expect(readPreviewMemory('a')).toEqual({ target: { port: 5173 }, percent: 40 })
    expect(readPreviewMemory('b')).toEqual({ target: { agent: true } })
    expect(readPreviewMemory('c')).toEqual({ target: { url: 'https://example.com/docs' } })
  })

  it('merges a change into the task entry and leaves other tasks as they were', () => {
    rememberPreview('a', { target: { port: 5173 }, percent: 40 }, 1)
    rememberPreview('b', { target: { port: 3000 } }, 2)
    rememberPreview('a', { percent: 50 }, 3)
    expect(readPreviewMemory('a')).toEqual({ target: { port: 5173 }, percent: 50 })
    expect(readPreviewMemory('b')).toEqual({ target: { port: 3000 } })
  })

  it('forgets a target when told to', () => {
    rememberPreview('a', { target: { port: 5173 }, percent: 40 }, 1)
    rememberPreview('a', { target: undefined }, 2)
    expect(readPreviewMemory('a')).toEqual({ percent: 40 })
  })

  it('does not read the open flag an older entry stored (hearsay-tools/squawk#4695)', () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ a: { open: true, target: { port: 5173 }, at: 1 } }))
    expect(readPreviewMemory('a')).toEqual({ target: { port: 5173 } })
    rememberPreview('a', { percent: 40 }, 2)
    expect(stored()).toEqual({ a: { target: { port: 5173 }, percent: 40, at: 2 } })
  })

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['a string', '"x"'],
  ])('reads %s as no memory, and the next write replaces it', (_name, raw) => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, raw)
    expect(readPreviewMemory('a')).toBeUndefined()
    rememberPreview('a', { percent: 40 }, 1)
    expect(readPreviewMemory('a')).toEqual({ percent: 40 })
  })

  it.each([
    ['a port out of range', { port: 70000 }],
    ['a fractional port', { port: 51.5 }],
    ['an agent flag that is not true', { agent: 'yes' }],
    ['a url of another scheme', { url: 'javascript:void(0)' }],
    ['an unknown shape', { file: '/etc/passwd' }],
  ])('drops %s from a hand-edited entry', (_name, target) => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ a: { target, percent: 40, at: 1 } }))
    expect(readPreviewMemory('a')).toEqual({ percent: 40 })
  })

  it('drops a width that is not a number', () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ a: { target: { port: 5173 }, percent: 'wide', at: 1 } }))
    expect(readPreviewMemory('a')).toEqual({ target: { port: 5173 } })
  })

  it('degrades to no memory when storage throws (private mode)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => rememberPreview('a', { percent: 40 })).not.toThrow()
    expect(readPreviewMemory('a')).toBeUndefined()
    expect(readPanePercent('a')).toBe(DEFAULT_PANE_PERCENT)
  })
})

describe('pane width', () => {
  it.each([
    [10, 30],
    [30, 30],
    [52.4, 52],
    [75, 75],
    [99, 75],
  ])('clamps %s to %s', (input, output) => {
    expect(clampPanePercent(input)).toBe(output)
  })

  it("reads the task's own width first, then the last width set anywhere, then the default", () => {
    expect(readPanePercent('a')).toBe(DEFAULT_PANE_PERCENT)
    localStorage.setItem(PANE_WIDTH_STORAGE_KEY, '44')
    expect(readPanePercent('a')).toBe(44)
    rememberPreview('a', { percent: 66 })
    expect(readPanePercent('a')).toBe(66)
    expect(readPanePercent('b')).toBe(44)
    expect(readPanePercent(undefined)).toBe(44)
  })

  it('clamps a stored width outside the limits', () => {
    localStorage.setItem(PANE_WIDTH_STORAGE_KEY, '5')
    rememberPreview('a', { percent: 120 })
    expect(readPanePercent('a')).toBe(75)
    expect(readPanePercent('b')).toBe(30)
  })
})

describe('preview memory validation and eviction', () => {
  it.each([null, 1, 'entry', [], false])('ignores an invalid entry %j', value => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ a: value }))
    expect(readPreviewMemory('a')).toBeUndefined()
  })

  it.each([null, [], 'target', 1, { port: 0 }, { port: -1 }, { port: '5173' }, { agent: false }, { url: 7 }, { url: 'xhttps://example.com' }])('drops an invalid target %j', target => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ a: { target, percent: 40 } }))
    expect(readPreviewMemory('a')).toEqual({ percent: 40 })
  })

  it.each([{ port: 1 }, { port: 65535 }, { url: 'http://example.com' }, { url: 'HTTPS://example.com' }])('keeps a valid target %j', target => {
    rememberPreview('a', { target })
    expect(readPreviewMemory('a')).toEqual({ target })
  })

  it('prefers a port over agent and URL, then agent over URL', () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({
      a: { target: { port: 5173, agent: true, url: 'https://example.com' } },
      b: { target: { port: 0, agent: true, url: 'https://example.com' } },
    }))
    expect(readPreviewMemory('a')).toEqual({ target: { port: 5173 } })
    expect(readPreviewMemory('b')).toEqual({ target: { agent: true } })
  })

  it('saves the current time and removes explicit undefined keys from storage', () => {
    vi.spyOn(Date, 'now').mockReturnValue(12345)
    rememberPreview('a', { target: { port: 5173 }, percent: 40 })
    expect(stored()).toEqual({ a: { target: { port: 5173 }, percent: 40, at: 12345 } })
    rememberPreview('a', { percent: undefined })
    expect(stored()).toEqual({ a: { target: { port: 5173 }, at: 12345 } })
  })

  it('keeps the full limit and evicts by last change rather than insertion order', () => {
    for (let i = 0; i < PREVIEW_MEMORY_LIMIT; i += 1) rememberPreview(`r${i}`, { percent: 40 }, i + 1)
    expect(Object.keys(stored())).toHaveLength(PREVIEW_MEMORY_LIMIT)
    expect(readPreviewMemory('r0')).toEqual({ percent: 40 })
    rememberPreview('r0', { percent: 50 }, 1000)
    rememberPreview('new', { percent: 40 }, 1001)
    expect(readPreviewMemory('r0')).toEqual({ percent: 50 })
    expect(readPreviewMemory('r1')).toBeUndefined()
    expect(readPreviewMemory('r2')).toEqual({ percent: 40 })
    expect(Object.keys(stored())).toHaveLength(PREVIEW_MEMORY_LIMIT)
    expect(readPreviewMemory('new')).toEqual({ percent: 40 })
  })

  it('evicts invalid entries and entries without numeric ages before dated entries', () => {
    const all: Record<string, unknown> = { invalid: null, missing: { percent: 40 }, text: { at: 'old' } }
    for (let i = 0; i < PREVIEW_MEMORY_LIMIT; i += 1) all[`r${i}`] = { percent: 40, at: i + 1 }
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify(all))
    rememberPreview('new', { percent: 40 }, 1000)
    expect(Object.keys(stored())).toHaveLength(PREVIEW_MEMORY_LIMIT)
    for (const id of ['invalid', 'missing', 'text', 'r0']) expect(readPreviewMemory(id)).toBeUndefined()
    expect(readPreviewMemory('r1')).toEqual({ percent: 40 })
  })
})

describe('remembered pane width writes', () => {
  it('writes the global width without making an unscoped task entry', () => {
    rememberPanePercent(undefined, 49)
    expect(localStorage.getItem(PANE_WIDTH_STORAGE_KEY)).toBe('49')
    expect(stored()).toEqual({})
    expect(readPanePercent(undefined)).toBe(49)
  })

  it('writes both the global width and the scoped width', () => {
    rememberPanePercent('a', 51)
    expect(readPreviewMemory('a')).toEqual({ percent: 51 })
    expect(readPanePercent('b')).toBe(51)
  })

  it('still writes the task width if the global width write fails', () => {
    const original = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === PANE_WIDTH_STORAGE_KEY) throw new Error('denied')
      original.call(this, key, value)
    })
    expect(() => rememberPanePercent('a', 54)).not.toThrow()
    expect(readPreviewMemory('a')).toEqual({ percent: 54 })
  })

  it.each(['0', '-1', 'not a number', ''])('uses the default for an unusable last width %j', value => {
    localStorage.setItem(PANE_WIDTH_STORAGE_KEY, value)
    expect(readPanePercent(undefined)).toBe(DEFAULT_PANE_PERCENT)
  })
})

describe('Overview side-pane width (hearsay-tools/squawk#4726)', () => {
  it('first opens at the pane minimum, not at the width Changes and Preview share', () => {
    rememberPanePercent('r1', 64)
    expect(readTabPanePercent('overview')).toBe(MIN_PANE_PERCENT)
  })

  it('keeps its own width per browser, apart from the width of Changes and Preview, and the reverse', () => {
    rememberPanePercent('r1', 64)
    rememberTabPanePercent('overview', 42)
    expect(localStorage.getItem(tabPaneWidthKey('overview'))).toBe('42')
    expect(readTabPanePercent('overview')).toBe(42)
    expect(readPanePercent('r1')).toBe(64)
    expect(readPanePercent('r2')).toBe(64)
    rememberPanePercent('r1', 50)
    expect(readTabPanePercent('overview')).toBe(42)
  })

  it('clamps a stored width and reads junk or a throwing store as the minimum', () => {
    localStorage.setItem(tabPaneWidthKey('overview'), '99')
    expect(readTabPanePercent('overview')).toBe(75)
    localStorage.setItem(tabPaneWidthKey('overview'), 'wide')
    expect(readTabPanePercent('overview')).toBe(MIN_PANE_PERCENT)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    expect(readTabPanePercent('overview')).toBe(MIN_PANE_PERCENT)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    expect(() => rememberTabPanePercent('overview', 40)).not.toThrow()
  })
})

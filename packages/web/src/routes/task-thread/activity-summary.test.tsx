import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ActivitySummary } from './activity-summary'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** Controlled layout exercises the real measurement and ResizeObserver path. Browser QA
 * checks intrinsic font widths separately. Every value here is 40px, with a 10px gap. */
function layout(scale = 1) {
  let width = 400
  let resize = () => {}
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return { width: this.hasAttribute('data-summary-item') ? 40 * scale : width } as DOMRect
  })
  vi.stubGlobal('getComputedStyle', () => ({ columnGap: '10px', width: `${width / scale}px` }))
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe() {}
    disconnect() {}
  })
  return (next: number) => { width = next; act(() => resize()) }
}

const visible = () => [...document.querySelectorAll('[data-summary-item][data-hidden="false"]')].map(el => el.textContent?.replace(/^·/, ''))

it('removes usage values in order, then restores them when space returns', () => {
  const resize = layout()
  render(<ActivitySummary items={[
    { id: 'provider', priority: 2, content: 'openai' },
    { id: 'model', priority: 4, content: 'gpt-6' },
    { id: 'effort', priority: 3, content: 'high' },
    { id: 'cost', priority: 1, content: '$26' },
    { id: 'tokens', priority: 0, content: 'IN 668 · OUT 197.5k' },
  ]} />)
  expect(visible()).toEqual(['openai', 'gpt-6', 'high', '$26', 'IN 668 · OUT 197.5k'])
  resize(239)
  expect(visible()).toEqual(['openai', 'gpt-6', 'high', '$26'])
  resize(189)
  expect(visible()).toEqual(['openai', 'gpt-6', 'high'])
  resize(139)
  expect(visible()).toEqual(['gpt-6', 'high'])
  resize(89)
  expect(visible()).toEqual(['gpt-6'])
  resize(39)
  expect(visible()).toEqual([])
  expect(document.querySelector('[data-summary-item="model"]')?.getAttribute('aria-hidden')).toBe('true')
  expect(document.querySelector('[data-summary-item="model"]')?.hasAttribute('inert')).toBe(true)
  resize(240)
  expect(visible()).toEqual(['openai', 'gpt-6', 'high', '$26', 'IN 668 · OUT 197.5k'])
})

it('keeps session status longest and drops the reference chips first', () => {
  const resize = layout()
  render(<ActivitySummary items={[
    { id: 'status', priority: 5, content: 'Waiting for CI' },
    { id: 'runner', priority: 2, content: 'claude' },
    { id: 'model', priority: 4, content: 'opus' },
    { id: 'effort', priority: 3, content: 'high' },
    { id: 'cost', priority: 1, content: '$26' },
    { id: 'chips', priority: 0, content: 'PR #1422 · Issue #1333' },
  ]} />)
  resize(289)
  expect(visible()).toEqual(['Waiting for CI', 'claude', 'opus', 'high', '$26'])
  resize(239)
  expect(visible()).toEqual(['Waiting for CI', 'claude', 'opus', 'high'])
  resize(189)
  expect(visible()).toEqual(['Waiting for CI', 'opus', 'high'])
  resize(139)
  expect(visible()).toEqual(['Waiting for CI', 'opus'])
  resize(89)
  expect(visible()).toEqual(['Waiting for CI'])
  resize(39)
  expect(visible()).toEqual([])
})

it('counts scaled gaps at 200% zoom before keeping a value', () => {
  const resize = layout(2)
  render(<ActivitySummary items={[
    { id: 'model', priority: 1, content: 'opus' },
    { id: 'cost', priority: 0, content: '$26' },
  ]} />)
  resize(179)
  expect(visible()).toEqual(['opus'])
  resize(180)
  expect(visible()).toEqual(['opus', '$26'])
})

// hearsay-tools/cezarion#1478: the folded Activity header gives the summary only the space its
// status and step leave, which is none on a 320px phone. A laid-out summary with zero width must
// hide every value; only a summary with no layout box at all keeps the CSS fallback.
it('hides every value when its laid-out width reaches zero', () => {
  const resize = layout()
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
  render(<ActivitySummary items={[
    { id: 'model', priority: 4, content: 'opus' },
    { id: 'chips', priority: 0, content: 'PR #1422' },
  ]} />)
  expect(visible()).toEqual(['opus', 'PR #1422'])
  resize(0)
  expect(visible()).toEqual([])
  expect(document.querySelector('[data-summary-item="chips"]')?.hasAttribute('inert')).toBe(true)
  resize(400)
  expect(visible()).toEqual(['opus', 'PR #1422'])
})

it('keeps every value while the summary has no layout box', () => {
  const resize = layout()
  render(<ActivitySummary items={[{ id: 'model', priority: 4, content: 'opus' }]} />)
  resize(0)
  expect(visible()).toEqual(['opus'])
})

// hearsay-tools/cezarion#1537: the folded Activity header puts its 8px gap before the first shown
// value. The summary counts that lead and draws it itself, so a value never shows into room
// that only exists while nothing shows.
it('counts the lead before the first shown value and draws it there', () => {
  const resize = layout()
  render(<ActivitySummary lead={8} items={[
    { id: 'runner', priority: 2, content: 'claude' },
    { id: 'model', priority: 4, content: 'auto' },
  ]} />)
  resize(47)
  expect(visible()).toEqual([])
  expect(document.querySelector<HTMLElement>('[data-summary-item="model"]')?.style.marginInlineStart).toBe('')
  resize(48)
  expect(visible()).toEqual(['auto'])
  expect(document.querySelector<HTMLElement>('[data-summary-item="model"]')?.style.marginInlineStart).toBe('8px')
  resize(98)
  expect(visible()).toEqual(['claude', 'auto'])
  expect(document.querySelector<HTMLElement>('[data-summary-item="runner"]')?.style.marginInlineStart).toBe('8px')
  expect(document.querySelector<HTMLElement>('[data-summary-item="model"]')?.style.marginInlineStart).toBe('')
})

it('separates visible metadata without a leading dot on a standalone summary', () => {
  layout()
  render(<ActivitySummary items={[
    { id: 'runner', priority: 2, content: 'Claude Code' },
    { id: 'model', priority: 4, content: 'opus' },
    { id: 'effort', priority: 3, content: 'high' },
  ]} />)
  // CSS draws each dot, so the text holds the values alone and no value carries a stray `·`.
  expect(document.querySelector('[data-slot="activity-summary"]')?.textContent).toBe('Claude Codeopushigh')
  expect(document.querySelectorAll('[data-slot="activity-separator"][aria-hidden="true"]')).toHaveLength(2)
})

// The header Activity trigger takes only the width of what it shows, so the summary's own width
// follows the shown values: measured alone, a dropped value could never return. `room` names the
// slot around the trigger, and the width the trigger leaves unused there counts as space.
it('counts the unused width of its room, so a dropped value returns in a content-sized parent', () => {
  let roomWidth = 200
  let resize = () => {}
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-summary-item')) return { width: 40 } as DOMRect
    if (this.hasAttribute('data-room')) return { width: roomWidth } as DOMRect
    // The summary takes the width of its shown values; the button adds 60px of its own content.
    const shown = document.querySelectorAll('[data-summary-item][data-hidden="false"]').length
    const own = Math.min(shown * 40 + Math.max(0, shown - 1) * 10, roomWidth - 60)
    return { width: this.tagName === 'BUTTON' ? own + 60 : own } as DOMRect
  })
  // A summary that shows nothing is laid out at zero width. jsdom reports no box at all.
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
  vi.stubGlobal('getComputedStyle', () => ({ columnGap: '10px', width: '0px' }))
  const observed: Element[] = []
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe(element: Element) { observed.push(element) }
    disconnect() {}
  })
  const set = (next: number) => { roomWidth = next; act(() => resize()) }
  render(
    <span data-room>
      <button type="button">
        <ActivitySummary room="[data-room]" items={[
          { id: 'step', priority: 0, content: 'Implement' },
          { id: 'workers', priority: 2, content: '3 workers' },
          { id: 'cost', priority: 1, content: '$20' },
        ]} />
      </button>
    </span>,
  )
  expect(observed).toContain(document.querySelector('[data-room]'))
  expect(visible()).toEqual(['Implement', '3 workers', '$20'])
  set(199)
  expect(visible()).toEqual(['3 workers', '$20'])
  set(149)
  expect(visible()).toEqual(['3 workers'])
  set(99)
  expect(visible()).toEqual([])
  set(150)
  expect(visible()).toEqual(['3 workers', '$20'])
  set(200)
  expect(visible()).toEqual(['Implement', '3 workers', '$20'])
})

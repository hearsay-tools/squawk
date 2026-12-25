import { useState } from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { CLOSE_PHASES, CLOSE_RATIO, SNAP_MS, TOP_AREA_PX, useSwipeToClose } from './use-swipe-to-close'

const CLOSE_PHASE = Object.fromEntries(CLOSE_PHASES.map(phase => [phase, phase])) as { [Phase in (typeof CLOSE_PHASES)[number]]: Phase }
const HEIGHT = 400

/** `decline`: the parent hears the close request and keeps the sheet open. */
function Panel({ onClose, enabled = true, decline = false }: { onClose: () => void; enabled?: boolean; decline?: boolean }) {
  const [open, setOpen] = useState(true)
  const swipe = useSwipeToClose({ enabled, open, onClose: () => { onClose(); if (!decline) setOpen(false) } })
  return (
    <div data-testid="sheet" ref={swipe.sheetRef} data-offset={swipe.offset} data-phase={swipe.phase} style={swipe.style} {...swipe.bind}>
      <a href="#row" data-testid="link">row</a>
      <input data-testid="field" />
      <div data-testid="editable" contentEditable suppressContentEditableWarning>text</div>
      <div data-testid="hscroll" style={{ overflowX: 'auto' }}><span data-testid="hscroll-item">chip</span></div>
      <div data-testid="vscroll" style={{ overflowY: 'auto' }}><span data-testid="vscroll-item">item</span></div>
      {createPortal(<div data-testid="dialog">A dialog, menu or popover that a control of the sheet opened</div>, document.body)}
    </div>
  )
}

const sheet = () => screen.getByTestId('sheet')
const state = () => ({ offset: Number(sheet().dataset.offset), phase: sheet().dataset.phase })

let clock = 1_000_000
const advance = (ms: number) => {
  clock += ms
  vi.setSystemTime(clock)
}

/** One drag on `target`: down at (100, y0), the moves in order (each `ms` after the last), then up. */
function drag(target: HTMLElement, moves: Array<{ dy: number; dx?: number; ms?: number }>, { y0 = 200, release = true } = {}) {
  fireEvent.pointerDown(target, { pointerId: 1, clientX: 100, clientY: y0, button: 0, isPrimary: true })
  let last = { dx: 0, dy: 0 }
  for (const move of moves) {
    advance(move.ms ?? 100)
    last = { dx: move.dx ?? 0, dy: move.dy }
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100 + last.dx, clientY: y0 + last.dy })
  }
  if (release) fireEvent.pointerUp(target, { pointerId: 1, clientX: 100 + last.dx, clientY: y0 + last.dy })
}

function stubMedia({ phone = true, reduced = false } = {}) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width') ? phone : query.includes('reduced-motion') ? reduced : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(clock)
  stubMedia()
  // jsdom lays nothing out: every box is the 400px sheet, its top at 0.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 360, height: HEIGHT, top: 0, left: 0, right: 360, bottom: HEIGHT, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useSwipeToClose', () => {
  it('follows the finger down once the gesture locks', () => {
    render(<Panel onClose={vi.fn()} />)
    drag(sheet(), [{ dy: 4 }], { release: false })
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.idle })
    advance(100)
    fireEvent.pointerMove(sheet(), { pointerId: 1, clientX: 100, clientY: 260 })
    expect(state()).toEqual({ offset: 60, phase: CLOSE_PHASE.dragging })
    expect(sheet().style.transform).toBe('translate3d(0, 60px, 0)')
    expect(sheet().style.transition).toBe('none')
  })

  it(`closes on a slow release past ${CLOSE_RATIO * 100}% of the height`, () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dy: 40 }, { dy: 80 }, { dy: HEIGHT * CLOSE_RATIO + 1 }], { y0: 20 })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(state().phase).toBe(CLOSE_PHASE.closing)
  })

  it('pins the close threshold at 30% of the height', () => {
    expect(CLOSE_RATIO).toBe(0.3)
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dy: 40 }, { dy: 80 }, { dy: HEIGHT * 0.3 - 2 }], { y0: 20 })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('returns to rest and swipes again when the parent keeps the sheet open', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} decline />)
    drag(sheet(), [{ dy: 80 }, { dy: 200 }], { y0: 10 })
    expect(onClose).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(SNAP_MS))
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.idle })
    drag(sheet(), [{ dy: 80 }, { dy: 200 }], { y0: 10 })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('keeps the pull of the first finger when a second finger presses the sheet', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dy: 30 }, { dy: 60 }], { release: false })
    fireEvent.pointerDown(sheet(), { pointerId: 2, clientX: 50, clientY: 300, button: 0 })
    fireEvent.pointerUp(sheet(), { pointerId: 2, clientX: 50, clientY: 300 })
    advance(100)
    fireEvent.pointerMove(sheet(), { pointerId: 1, clientX: 100, clientY: 380 })
    expect(state()).toEqual({ offset: 180, phase: CLOSE_PHASE.dragging })
    fireEvent.pointerUp(sheet(), { pointerId: 1, clientX: 100, clientY: 380 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('snaps back on a slow, short release, with a transition', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dy: 30 }, { dy: 60 }])
    expect(onClose).not.toHaveBeenCalled()
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.settling })
    expect(sheet().style.transition).toBe(`transform ${SNAP_MS}ms ease-out`)
    act(() => vi.advanceTimersByTime(SNAP_MS))
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.idle })
  })

  it('closes on a short downward fling', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dy: 12, ms: 10 }, { dy: 60, ms: 30 }])
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not move the sheet under reduced motion, and still closes past the threshold', () => {
    stubMedia({ reduced: true })
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dy: 30 }, { dy: 60 }], { release: false })
    expect(sheet().style.transform).toBe('')
    fireEvent.pointerUp(sheet(), { pointerId: 1, clientX: 100, clientY: 260 })
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.idle })
    drag(sheet(), [{ dy: 80 }, { dy: 160 }], { y0: 20 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('gives up a horizontal or an upward first move for good', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(sheet(), [{ dx: 30, dy: 5 }, { dx: 30, dy: 200 }])
    drag(sheet(), [{ dy: -20 }, { dy: 200 }])
    expect(onClose).not.toHaveBeenCalled()
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.idle })
  })

  it.each([
    ['a text field', 'field'],
    ['a contenteditable', 'editable'],
  ])('ignores a gesture that starts in %s', (_name, id) => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(screen.getByTestId(id), [{ dy: 40 }, { dy: 200 }])
    expect(onClose).not.toHaveBeenCalled()
  })

  it.each([{ last: 'a move', moves: [{ dy: 200 }] }, { last: 'the release', moves: [] }])('gives way to a row whose drag starts after the lock, seen at $last', ({ moves }) => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    const row = screen.getByTestId('link')
    drag(row, [{ dy: 150 }], { release: false })
    expect(state().phase).toBe(CLOSE_PHASE.dragging)
    row.setAttribute('data-dragging', '')
    for (const { dy } of moves) {
      fireEvent.pointerMove(row, { pointerId: 1, clientX: 100, clientY: 200 + dy })
      expect(state().offset).toBe(0)
    }
    fireEvent.pointerUp(row, { pointerId: 1, clientX: 100, clientY: 400 })
    expect(onClose).not.toHaveBeenCalled()
    expect(state().offset).toBe(0)
  })

  // React sends the events of a portal to the sheet too.
  it('ignores a drag in a dialog that opened from the sheet', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(screen.getByTestId('dialog'), [{ dy: 40 }, { dy: 200 }], { release: false })
    expect(state()).toEqual({ offset: 0, phase: CLOSE_PHASE.idle })
    fireEvent.pointerUp(screen.getByTestId('dialog'), { pointerId: 1, clientX: 100, clientY: 400 })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('ignores a gesture that starts in a horizontal scroller', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    const scroller = screen.getByTestId('hscroll')
    Object.defineProperty(scroller, 'scrollWidth', { value: 600 })
    Object.defineProperty(scroller, 'clientWidth', { value: 300 })
    drag(screen.getByTestId('hscroll-item'), [{ dy: 40 }, { dy: 200 }])
    expect(onClose).not.toHaveBeenCalled()
  })

  it('starts in a scrolled list only from the top area', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    const scroller = screen.getByTestId('vscroll')
    scroller.scrollTop = 50
    const item = screen.getByTestId('vscroll-item')
    drag(item, [{ dy: 40 }, { dy: 200 }], { y0: TOP_AREA_PX + 20 })
    expect(onClose).not.toHaveBeenCalled()
    drag(item, [{ dy: 40 }, { dy: 200 }], { y0: TOP_AREA_PX - 10 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not start below the top area when the sheet itself is scrolled', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    sheet().style.overflowY = 'auto'
    sheet().scrollTop = 50
    drag(screen.getByTestId('link'), [{ dy: 40 }, { dy: 200 }], { y0: TOP_AREA_PX + 20 })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('starts anywhere in a list scrolled to its top', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} />)
    drag(screen.getByTestId('vscroll-item'), [{ dy: 40 }, { dy: 200 }], { y0: 200 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('cancels the browser pan on a downward touchmove, not on an upward one', () => {
    render(<Panel onClose={vi.fn()} />)
    fireEvent.pointerDown(sheet(), { pointerId: 1, clientX: 100, clientY: 200, button: 0 })
    expect(fireEvent.touchMove(sheet(), { touches: [{ clientX: 100, clientY: 190 }] })).toBe(true)
    expect(fireEvent.touchMove(sheet(), { touches: [{ clientX: 100, clientY: 205 }] })).toBe(false)
  })

  it('swallows the click that ends a drag, and not a later tap', () => {
    render(<Panel onClose={vi.fn()} />)
    const onClick = vi.fn()
    screen.getByTestId('link').addEventListener('click', onClick)
    drag(screen.getByTestId('link'), [{ dy: 30 }, { dy: 40 }])
    fireEvent.click(screen.getByTestId('link'))
    expect(onClick).not.toHaveBeenCalled()
    fireEvent.pointerDown(screen.getByTestId('link'), { pointerId: 2, clientX: 100, clientY: 200, button: 0 })
    fireEvent.pointerUp(screen.getByTestId('link'), { pointerId: 2, clientX: 100, clientY: 200 })
    fireEvent.click(screen.getByTestId('link'))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('does nothing while disabled', () => {
    const onClose = vi.fn()
    render(<Panel onClose={onClose} enabled={false} />)
    drag(sheet(), [{ dy: 80 }, { dy: 300 }])
    expect(onClose).not.toHaveBeenCalled()
    expect(state().offset).toBe(0)
  })
})

describe('SheetContent side="bottom"', () => {
  function BottomSheet({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
    return (
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom" aria-describedby={undefined} data-testid="bottom">
          <SheetTitle>Bottom</SheetTitle>
        </SheetContent>
      </Sheet>
    )
  }

  it('shows a grabber and closes through onOpenChange(false) on a long pull', () => {
    const onOpenChange = vi.fn()
    render(<BottomSheet onOpenChange={onOpenChange} />)
    const content = screen.getByTestId('bottom')
    expect(content.querySelector('[data-slot="sheet-grabber"]')).not.toBeNull()
    drag(content, [{ dy: 80 }, { dy: 200 }], { y0: 10 })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps the cleanup a callback ref returns', () => {
    const cleanupRef = vi.fn()
    const refCallback = vi.fn((_node: HTMLDivElement | null) => cleanupRef)
    const view = render(
      <Sheet open onOpenChange={vi.fn()}>
        <SheetContent side="bottom" aria-describedby={undefined} ref={refCallback}>
          <SheetTitle>Bottom</SheetTitle>
        </SheetContent>
      </Sheet>,
    )
    expect(refCallback).toHaveBeenCalledWith(expect.any(HTMLElement))
    view.unmount()
    expect(cleanupRef).toHaveBeenCalledTimes(1)
    expect(refCallback).not.toHaveBeenCalledWith(null)
  })

  it('does not swipe on the wider layout', () => {
    stubMedia({ phone: false })
    const onOpenChange = vi.fn()
    render(<BottomSheet onOpenChange={onOpenChange} />)
    drag(screen.getByTestId('bottom'), [{ dy: 80 }, { dy: 200 }], { y0: 10 })
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('closes an uncontrolled sheet too', () => {
    render(
      <Sheet defaultOpen>
        <SheetContent side="bottom" aria-describedby={undefined} data-testid="bottom">
          <SheetTitle>Bottom</SheetTitle>
        </SheetContent>
      </Sheet>,
    )
    drag(screen.getByTestId('bottom'), [{ dy: 80 }, { dy: 200 }], { y0: 10 })
    act(() => vi.runAllTimers())
    expect(screen.queryByTestId('bottom')).toBeNull()
  })
})

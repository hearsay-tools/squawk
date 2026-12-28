// @vitest-environment jsdom -- geometry fixtures use Document and DOMRect browser globals.
import { describe, expect, it } from 'vitest'

import { fitSheetBelowToast, measurePhoneToastPlacement } from './toaster-placement'

function box(top: number, width = 390, height = 54): DOMRect {
  return { top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
}

function fixture(width = 390, height = 844) {
  const doc = document.implementation.createHTMLDocument()
  const win = { innerWidth: width, innerHeight: height, visualViewport: null } as unknown as Window
  return { doc, win }
}

describe('measurePhoneToastPlacement', () => {
  it('clears the safe area without any bottom controls', () => {
    const { doc, win } = fixture()
    expect(measurePhoneToastPlacement(doc, win).bottom).toBe('max(12px, var(--toast-safe-bottom))')
    Object.defineProperty(win, 'visualViewport', { value: { height: 520, offsetTop: 0 } })
    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('336px')
  })

  it('places a list toast above the visible tab bar', () => {
    const { doc, win } = fixture()
    const tabs = doc.createElement('nav')
    tabs.dataset.slot = 'mobile-tab-bar'
    tabs.getBoundingClientRect = () => box(736)
    doc.body.append(tabs)

    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('120px')
  })

  it('uses the tallest task obstruction and follows a changing dock height', () => {
    const { doc, win } = fixture()
    const dock = doc.createElement('footer')
    dock.dataset.slot = 'thread-dock'
    dock.getBoundingClientRect = () => box(600, 390, 180)
    const review = doc.createElement('section')
    review.dataset.slot = 'review-strip'
    review.getBoundingClientRect = () => box(700, 390, 144)
    doc.body.append(dock, review)

    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('256px')
    dock.getBoundingClientRect = () => box(520, 390, 260)
    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('336px')
  })

  it.each(['ground-sheet', 'project-switch-sheet', 'sheet-content'])('clears the header above %s', (slot) => {
    const { doc, win } = fixture()
    const sheet = doc.createElement('div')
    sheet.dataset.slot = slot
    sheet.dataset.swipePhase = 'idle'
    sheet.getBoundingClientRect = () => box(420, 390, 424)
    sheet.dataset.state = 'closed'
    doc.body.append(sheet)
    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('--toast-safe-bottom')

    const header = doc.createElement('header')
    header.dataset.slot = 'mobile-top-bar'
    header.getBoundingClientRect = () => box(0, 390, 104)
    doc.body.append(header)
    sheet.dataset.state = 'open'
    expect(measurePhoneToastPlacement(doc, win).top).toContain('116px')

    Object.defineProperty(win, 'visualViewport', { value: { height: 520, offsetTop: 140 } })
    expect(measurePhoneToastPlacement(doc, win).top).toContain('152px')
  })

  it('bounds a long notification between a two-line header and the raised task dock', () => {
    const { doc, win } = fixture()
    Object.defineProperty(win, 'visualViewport', { value: { height: 520, offsetTop: 0 } })
    const header = doc.createElement('header')
    header.dataset.slot = 'mobile-top-bar'
    header.getBoundingClientRect = () => box(0, 390, 75)
    const dock = doc.createElement('footer')
    dock.dataset.slot = 'thread-dock'
    dock.getBoundingClientRect = () => box(340, 390, 180)
    doc.body.append(header, dock)

    const style = measurePhoneToastPlacement(doc, win)
    // Header ends at 75, dock starts at 340. Leave 12 px on both sides of the 241 px band.
    expect(style.bottom).toBe('max(516px, var(--toast-safe-bottom))')
    expect(style['--toast-room']).toBe('calc(844px - max(87px, var(--toast-safe-top)) - max(516px, var(--toast-safe-bottom)))')
    expect(style.maxHeight).toBe('var(--toast-room)')
  })

  it('clears the visible Settings actions until they hide or unmount', () => {
    const { doc, win } = fixture()
    const bar = doc.createElement('div')
    bar.dataset.slot = 'settings-save-bar'
    bar.getBoundingClientRect = () => box(683.5, 390, 93.5)
    doc.body.append(bar)
    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('172.5px')
    bar.hidden = true
    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('12px')
    bar.remove()
    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('12px')
  })

  it('keeps the top anchor during exit, but not after cancellation or when hidden', () => {
    const { doc, win } = fixture()
    const sheet = doc.createElement('div')
    sheet.dataset.swipePhase = 'idle'
    sheet.dataset.state = 'closed'
    sheet.getBoundingClientRect = () => box(300, 390, 544)
    const exit = { animationName: 'exit', playState: 'running' } as CSSAnimation
    sheet.getAnimations = () => [exit]
    doc.body.append(sheet)
    expect(measurePhoneToastPlacement(doc, win).top).toBeDefined()
    sheet.getAnimations = () => []
    expect(measurePhoneToastPlacement(doc, win).top).toBeUndefined()
    sheet.dataset.state = 'open'
    expect(measurePhoneToastPlacement(doc, win).top).toBeDefined()
    sheet.hidden = true
    expect(measurePhoneToastPlacement(doc, win).top).toBeUndefined()
  })

  it('stays above the visual viewport when the keyboard covers the bottom controls', () => {
    const { doc, win } = fixture()
    Object.defineProperty(win, 'visualViewport', { value: { height: 520, offsetTop: 0 } })
    const dock = doc.createElement('footer')
    dock.dataset.slot = 'thread-dock'
    dock.getBoundingClientRect = () => box(600, 390, 180)
    doc.body.append(dock)

    expect(measurePhoneToastPlacement(doc, win).bottom).toContain('336px')
  })
})

describe('fitSheetBelowToast', () => {
  it('clears a tall menu, retains tighter limits and restores only its own cap after a drag', () => {
    const sheet = document.createElement('div')
    const stack = document.createElement('div')
    stack.style.top = '87px'
    stack.getBoundingClientRect = () => box(87, 190, 66)
    sheet.dataset.swipePhase = 'idle'
    sheet.dataset.state = 'open'
    sheet.style.bottom = `${window.innerHeight - 300}px`
    sheet.style.transform = 'translateY(50px)'
    Object.defineProperty(sheet, 'offsetHeight', { get: () => parseFloat(sheet.style.maxHeight) || 241 })
    fitSheetBelowToast(sheet, stack)
    expect(300 - parseFloat(sheet.style.maxBlockSize) - stack.getBoundingClientRect().bottom).toBe(12)
    const heldLimit = sheet.style.maxBlockSize
    sheet.dataset.state = 'closed'
    sheet.getAnimations = () => [{ animationName: 'exit', playState: 'running' }] as unknown as CSSAnimation[]
    fitSheetBelowToast(sheet, null)
    expect(sheet.style.maxBlockSize).toBe(heldLimit)
    sheet.getAnimations = () => []
    fitSheetBelowToast(sheet, null)
    expect(sheet.style.maxBlockSize).toBe('')
    sheet.dataset.state = 'open'
    expect(sheet.style.transform).toBe('translateY(50px)')

    sheet.style.maxHeight = '100px'
    fitSheetBelowToast(sheet, stack)
    expect(sheet.style.maxBlockSize).toBe('')
    expect(sheet.style.maxHeight).toBe('100px')
    sheet.style.maxHeight = '240px'
    stack.getBoundingClientRect = () => box(102, 190, 66)
    fitSheetBelowToast(sheet, stack)
    expect(sheet.style.maxBlockSize).toBe('120px')
    sheet.dataset.swipePhase = 'dragging'
    fitSheetBelowToast(sheet, null)
    expect(sheet.style.maxBlockSize).toBe('120px')
    sheet.dataset.swipePhase = 'idle'
    fitSheetBelowToast(sheet, null)
    expect(sheet.style.maxBlockSize).toBe('')
    expect(sheet.style.maxHeight).toBe('240px')
    fitSheetBelowToast(sheet, stack)
    sheet.dataset.state = 'closed'
    sheet.getAnimations = () => [{ animationName: 'exit', playState: 'running' }] as unknown as CSSAnimation[]
    fitSheetBelowToast(sheet, null)
    sheet.dataset.state = 'open'
    sheet.getAnimations = () => []
    fitSheetBelowToast(sheet, stack)
    sheet.dispatchEvent(new Event('animationcancel'))
    expect(sheet.style.maxBlockSize).toBe('120px')
    sheet.style.maxBlockSize = '80px'
    stack.getBoundingClientRect = () => box(103, 190, 66)
    fitSheetBelowToast(sheet, stack)
    expect(sheet.style.maxBlockSize).toBe('80px')
    fitSheetBelowToast(sheet, null)
    expect(sheet.style.maxBlockSize).toBe('80px')
  })
})

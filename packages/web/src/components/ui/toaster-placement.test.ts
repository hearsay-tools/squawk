// @vitest-environment jsdom -- geometry fixtures use Document and DOMRect browser globals.
import { describe, expect, it } from 'vitest'

import { measurePhoneToastPlacement } from './toaster-placement'

function box(top: number, width = 390, height = 54): DOMRect {
  return { top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
}

function fixture(width = 390, height = 844) {
  const doc = document.implementation.createHTMLDocument()
  const win = { innerWidth: width, innerHeight: height, visualViewport: null } as unknown as Window
  return { doc, win }
}

describe('measurePhoneToastPlacement', () => {
  it('keeps desktop toasts at their existing top anchor', () => {
    const { doc, win } = fixture(768)
    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'desktop', top: 64 })
  })

  it('places a list toast above the visible tab bar', () => {
    const { doc, win } = fixture()
    const tabs = doc.createElement('nav')
    tabs.dataset.slot = 'mobile-tab-bar'
    tabs.getBoundingClientRect = () => box(736)
    doc.body.append(tabs)

    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-bottom', bottom: 120 })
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

    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-bottom', bottom: 256 })
    dock.getBoundingClientRect = () => box(520, 390, 260)
    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-bottom', bottom: 336 })
  })

  it('returns to the top while a bottom sheet is visible', () => {
    const { doc, win } = fixture()
    const sheet = doc.createElement('div')
    sheet.dataset.slot = 'sheet-content'
    sheet.getBoundingClientRect = () => box(420, 390, 424)
    sheet.dataset.state = 'closed'
    doc.body.append(sheet)
    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-bottom', bottom: 16 })

    const header = doc.createElement('header')
    header.dataset.slot = 'mobile-top-bar'
    header.getBoundingClientRect = () => box(0, 390, 104)
    doc.body.append(header)
    sheet.dataset.state = 'open'
    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-top', top: 116 })

    Object.defineProperty(win, 'visualViewport', { value: { height: 520, offsetTop: 140 } })
    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-top', top: 152 })
  })

  it('stays above the visual viewport when the keyboard covers the bottom controls', () => {
    const { doc, win } = fixture()
    Object.defineProperty(win, 'visualViewport', { value: { height: 520, offsetTop: 0 } })
    const dock = doc.createElement('footer')
    dock.dataset.slot = 'thread-dock'
    dock.getBoundingClientRect = () => box(600, 390, 180)
    doc.body.append(dock)

    expect(measurePhoneToastPlacement(doc, win)).toEqual({ kind: 'phone-bottom', bottom: 336 })
  })
})

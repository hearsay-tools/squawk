import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { touch, touchDrag } from '@/test/touch.testkit'
import { AppShell, type AppShellProps } from './app-shell'
import { ThemeProvider } from './theme-provider'

const path = () => screen.getByTestId('path').textContent
const hint = () => document.querySelector('[data-slot="station-swipe"]')
const main = () => screen.getByRole('main')
const from = { x: 190, y: 200 }
const left = { x: 70, y: 200 }
const right = { x: 310, y: 200 }

function Page({ click }: { click: () => void }) {
  return <>
    <span data-testid="path">{useLocation().pathname}</span>
    <button onClick={click}>Answer</button>
    <textarea />
    <div style={{ overflowX: 'auto' }}><span>Scrollable</span></div>
  </>
}

function open(entry = '/p/demo/working', props: Partial<AppShellProps> = {}) {
  const click = vi.fn()
  render(<ThemeProvider><MemoryRouter initialEntries={[entry]}>
    <AppShell {...props}><Page click={click} /></AppShell>
  </MemoryRouter></ThemeProvider>)
  return click
}

function swipe(to = left, target: Element = main(), start = from, release = true) {
  act(() => { touchDrag(target, start, [to], { release, advance: () => {} }) })
}

function viewport(height: number, scale: number) {
  vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { height, scale, offsetTop: 0 }))
}

function media(desktop: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: desktop && q === DESKTOP_MEDIA_QUERY, addEventListener() {}, removeEventListener() {} }))
}

beforeEach(() => {
  media(false)
  vi.stubGlobal('innerWidth', 390)
  vi.stubGlobal('innerHeight', 844)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('phone station gestures', () => {
  it('skips plugin tabs and swallows the release click, but not a fresh tap', () => {
    const click = open(undefined, { navigation: [{ id: 'notes', scope: 'project', order: 18, label: 'Notes', icon: 'file-text', mobile: 'tab', target: { kind: 'page', path: '/notes' } }] })
    const button = screen.getByText('Answer')
    swipe(left, button, from, false)
    expect(hint()?.textContent).toBe('Hangar')
    expect(path()).toBe('/p/demo/working')
    act(() => { touch(button, 'touchend', []) })
    fireEvent.click(button)
    expect(click).not.toHaveBeenCalled()
    expect(path()).toBe('/p/demo/finished')
    fireEvent.click(button)
    expect(click).toHaveBeenCalledOnce()
  })

  it.each([
    ['/needs-you', right], ['/finished', left], ['/p/demo/github', left], ['/p/demo/git', left],
    ['/p/demo/tasks/one', right], ['/p/demo/github/issues/1', right], ['/p/demo/new', left],
  ] as const)('does not leave %s or show a neighbor', (route, to) => {
    open(route)
    swipe(to, main(), from, false)
    expect(hint()).toBeNull()
    act(() => { touch(main(), 'touchend', []) })
    expect(path()).toBe(route)
  })

  it('stops at Hangar without GitHub and still goes back one station', () => {
    open('/p/demo/finished', { forgeAvailable: false })
    swipe()
    expect(path()).toBe('/p/demo/finished')
    swipe(right)
    expect(path()).toBe('/p/demo/working')
  })

  it('leaves both edges, fields and horizontal scrollers to the browser', () => {
    open('/working')
    const child = screen.getByText('Scrollable')
    Object.defineProperty(child.parentElement!, 'scrollWidth', { value: 500 })
    swipe(right, main(), { x: 24, y: 200 })
    swipe(left, main(), { x: 366, y: 200 })
    swipe(left, child)
    swipe(left, screen.getByRole('textbox'))
    expect(path()).toBe('/working')
    swipe()
    expect(path()).toBe('/finished')
  })

  it.each(['menu', 'dialog', 'alertdialog'])('does not swipe behind a %s', role => {
    open()
    const overlay = document.createElement('div')
    overlay.setAttribute('role', role)
    main().append(overlay)
    swipe()
    expect(path()).toBe('/p/demo/working')
  })

  it.each(['desktop', 'zoom', 'keyboard'])('leaves the page alone: %s', mode => {
    media(mode === 'desktop')
    viewport(mode === 'desktop' ? 844 : 500, mode === 'zoom' ? 2 : 1)
    open()
    expect(main().style.touchAction).not.toBe('pan-y pinch-zoom')
    swipe()
    expect(path()).toBe('/p/demo/working')
  })

  it.each(['cancel', 'second finger', 'outside finger'])('drops an armed swipe on %s', cause => {
    open()
    swipe(left, main(), from, false)
    expect(hint()?.hasAttribute('data-past')).toBe(true)
    act(() => {
      if (cause === 'cancel') touch(main(), 'touchcancel', [])
      else touch(cause === 'second finger' ? main() : document.body, 'touchstart', [left, right])
      touch(main(), 'touchend', [])
    })
    expect(hint()).toBeNull()
    expect(path()).toBe('/p/demo/working')
  })

  it('reserves the horizontal pan only at normal zoom and releases it on a pushed screen', () => {
    viewport(844, 1)
    open()
    const page = main()
    const zoom = (scale: number) => act(() => {
      Object.assign(window.visualViewport!, { scale })
      window.visualViewport!.dispatchEvent(new Event('resize'))
    })
    expect(page.style.touchAction).toBe('pan-y pinch-zoom')
    zoom(2)
    expect(page.style.touchAction).toBe('')
    zoom(1)
    expect(page.style.touchAction).toBe('pan-y pinch-zoom')
    cleanup()
    expect(page.style.touchAction).toBe('')
    open('/p/demo/tasks/one')
    expect(main().style.touchAction).not.toBe('pan-y pinch-zoom')
  })

  it('does not cancel drift before the 10 px lock or take over a vertical scroll', () => {
    open('/needs-you')
    const move = (dx: number, dy: number) => touch(main(), 'touchmove', [{ x: from.x + dx, y: from.y + dy }]).defaultPrevented
    act(() => {
      touch(main(), 'touchstart', [from])
      expect(move(9, 0)).toBe(false) // Tower has no previous station.
      expect(move(-3, 0)).toBe(false)
      expect(move(-9, 1)).toBe(false)
      expect(move(-9, -9)).toBe(false)
    })
    expect(hint()).toBeNull()
    act(() => {
      expect(move(-9, -10)).toBe(false)
      expect(move(-90, -10)).toBe(false)
      touch(main(), 'touchend', [])
    })
    expect(path()).toBe('/needs-you')
  })

  it('locks one axis for the whole drag, with ties going to pull', () => {
    open()
    const pull = () => document.querySelector('[data-slot="pull-refresh"]')?.getAttribute('data-phase')
    swipe({ x: 180, y: 210 }, main(), from, false)
    act(() => { touch(main(), 'touchmove', [left]) })
    expect(pull()).toBe('pulling')
    expect(hint()).toBeNull()
    act(() => { touch(main(), 'touchend', []) })
    expect(path()).toBe('/p/demo/working')
    swipe({ x: 180, y: 209 }, main(), from, false)
    act(() => { touch(main(), 'touchmove', [{ x: 80, y: 400 }]) })
    expect(pull()).toBe('idle')
    expect(hint()?.textContent).toBe('Hangar')
  })
})

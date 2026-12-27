import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Toaster, resetToasts, toast } from './toaster'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.useRealTimers()
})

describe('Toaster', () => {
  it('renders nothing while the queue is empty', () => {
    render(<Toaster />)
    expect(document.querySelector('[data-slot="toaster"]')).toBeNull()
  })

  it('shows a toast() message as a status live region and auto-dismisses it', () => {
    render(<Toaster />)
    act(() => toast('Command copied to clipboard.'))

    const item = screen.getByRole('status')
    expect(item.textContent).toBe('Command copied to clipboard.')
    expect(item.getAttribute('data-tone')).toBe('default')

    // The lifetime timer only marks the toast as exiting — it stays mounted so the exit
    // animation has something to animate.
    act(() => vi.advanceTimersByTime(5000))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')

    // …and the second timer is what actually removes it.
    act(() => vi.advanceTimersByTime(200))
    expect(document.querySelector('[data-slot="toast"]')).toBeNull()
  })

  it('themes default toasts with dark surface tokens in dark mode and contrast surface in light mode', () => {
    render(<Toaster />)
    act(() => {
      toast('Saved')
      toast('Failed', { tone: 'danger' })
    })

    const [defaultToast, dangerToast] = screen.getAllByRole('status')
    const defaultTokens = defaultToast!.className.split(/\s+/)
    expect(defaultTokens).toContain('bg-card-2')
    expect(defaultTokens).toContain('text-foreground')
    expect(defaultTokens).toContain('border')
    expect(defaultTokens).not.toContain('bg-contrast')
    expect(defaultTokens).toContain('[.light_&]:bg-contrast')
    expect(defaultTokens).toContain('[.light_&]:text-contrast-foreground')

    const dangerTokens = dangerToast!.className.split(/\s+/)
    expect(dangerTokens).toContain('bg-danger')
    expect(dangerTokens).toContain('text-danger-foreground')
  })

  it('clears the safe-area insets at its top-right anchor', () => {
    // Touch and phone rules (styles/accessibility.css): chrome clears the safe-area insets.
    // jsdom resolves no env(), so the class is the cheapest proof.
    render(<Toaster />)
    act(() => toast('anchored'))

    const className = document.querySelector('[data-slot="toaster"]')!.className
    expect(className).toContain('md:top-[calc(64px+env(safe-area-inset-top))]')
    expect(className).toContain('right-[calc(16px+env(safe-area-inset-right))]')
  })

  it('anchors above the phone tabs instead of covering the top bar', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('innerHeight', 844)
    try {
      render(<><nav data-slot="mobile-tab-bar" /><Toaster /></>)
      screen.getByRole('navigation').getBoundingClientRect = () => new DOMRect(0, 790, 390, 54)
      act(() => toast('Added to the queue'))
      const stack = screen.getByRole('status').parentElement!
      expect(stack.style.bottom).toContain('66px')
      expect(stack.style.top).toBe('')
      expect(stack.className).toContain('env(safe-area-inset-bottom)')
      act(() => {
        toast('Long details\n'.repeat(30), { action: { label: 'Undo', onAction: vi.fn() } })
        toast('Archived', { action: { label: 'Restore', onAction: vi.fn() } })
      })
      expect(stack.style.maxHeight).not.toBe('')
      expect(stack.className).toContain('max-md:overflow-y-auto')
      expect(screen.getByRole('region').className).toContain('--toast-room')
      expect(screen.getByRole('region').className).toContain('max-md:overscroll-auto')
      expect(screen.getAllByRole('button')).toHaveLength(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reserves the rendered stack height above a tall sheet until dismissal', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('innerHeight', 300)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 87, 190, 66))
    try {
      render(<><div role="dialog" data-swipe-phase="idle" data-state="open" /><Toaster /></>)
      const sheet = screen.getByRole('dialog')
      Object.defineProperty(sheet, 'offsetHeight', { value: 241 })
      act(() => toast('Saved'))
      const bottom = screen.getByRole('status').getBoundingClientRect().bottom
      expect(window.innerHeight - parseFloat(sheet.style.maxBlockSize) - bottom).toBe(12)
      act(() => vi.advanceTimersByTime(5200))
      expect(sheet.style.maxBlockSize).toBe('')
    } finally {
      rect.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it.each(['animationend', 'animationcancel'] as const)('releases a retained cap on %s after Toaster unmounts', (eventName) => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('innerHeight', 300)
    const sheet = document.createElement('div')
    sheet.dataset.swipePhase = 'idle'
    sheet.dataset.state = 'open'
    sheet.style.bottom = '0px'
    Object.defineProperty(sheet, 'offsetHeight', { value: 400, configurable: true })
    document.body.append(sheet)
    const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === sheet) return new DOMRect(0, 0, 390, 300)
      if (this.dataset.slot === 'toaster') return new DOMRect(0, 0, 390, 100)
      return new DOMRect()
    })
    try {
      const { unmount } = render(<Toaster />)
      act(() => toast('Saved'))
      sheet.dataset.state = 'closed'
      sheet.getAnimations = () => [{ animationName: 'exit', playState: 'running' }] as unknown as CSSAnimation[]
      unmount()
      expect(sheet.style.maxBlockSize).not.toBe('')
      sheet.getAnimations = () => []
      const child = sheet.appendChild(document.createElement('span'))
      child.dispatchEvent(new Event(eventName, { bubbles: true }))
      expect(sheet.style.maxBlockSize).not.toBe('')
      sheet.dispatchEvent(new Event(eventName))
      expect(sheet.style.maxBlockSize).toBe('')
    } finally {
      rects.mockRestore()
      vi.unstubAllGlobals()
      sheet.remove()
    }
  })

  // Rule: Accessibility rules (reduced motion; styles/accessibility.css).
  it('animates in on open and out on close, only when motion is allowed', () => {
    render(<Toaster />)
    act(() => toast('animated'))

    const item = screen.getByRole('status')
    expect(item.getAttribute('data-state')).toBe('open')
    expect(item.className).toContain('motion-safe:animate-in')
    expect(item.className).toContain('motion-safe:data-[state=closed]:animate-out')

    // The store keeps the closed node for EXIT_MS (toaster.tsx), so the slide-out must last
    // exactly that long: shorter wastes nothing, longer is unmounted mid-flight.
    const duration = Number(/\bmotion-safe:duration-(\d+)\b/.exec(item.className)?.[1])
    act(() => vi.advanceTimersByTime(5000))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    act(() => vi.advanceTimersByTime(duration - 1))
    expect(screen.queryByRole('status')).not.toBeNull()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('stacks multiple toasts and dismisses each on its own clock', () => {
    render(<Toaster />)
    act(() => toast('first'))
    act(() => vi.advanceTimersByTime(2000))
    act(() => toast('second', { tone: 'danger' }))

    const toasts = screen.getAllByRole('status')
    expect(toasts.map((t) => t.textContent)).toEqual(['first', 'second'])
    expect(toasts[1]!.getAttribute('data-tone')).toBe('danger')

    // 3s later the first (5s old) starts exiting while the second (3s old) is untouched.
    act(() => vi.advanceTimersByTime(3000))
    expect(
      screen.getAllByRole('status').map((t) => [t.textContent, t.getAttribute('data-state')]),
    ).toEqual([
      ['first', 'closed'],
      ['second', 'open'],
    ])

    // The first one's exit timer removes only itself; the second keeps its own clock running.
    act(() => vi.advanceTimersByTime(200))
    expect(screen.getAllByRole('status').map((t) => t.textContent)).toEqual(['second'])

    // The second reaches its own 5s at t=7000 and then leaves the same way.
    act(() => vi.advanceTimersByTime(1800))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    act(() => vi.advanceTimersByTime(200))
    expect(document.querySelector('[data-slot="toast"]')).toBeNull()
  })

  it('shows a repeated `once` message one time, for its full time after the last call', () => {
    render(<Toaster />)
    act(() => toast('why', { once: true }))
    act(() => vi.advanceTimersByTime(4000))
    act(() => toast('why', { once: true }))
    expect(screen.getAllByRole('status')).toHaveLength(1)
    act(() => vi.advanceTimersByTime(4999))
    expect(screen.getAllByRole('status').map((t) => t.getAttribute('data-state'))).toEqual(['open'])
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    // The one on its way out does not count: the next call shows a new one.
    act(() => toast('why', { once: true }))
    act(() => vi.advanceTimersByTime(200))
    expect(screen.getAllByRole('status').map((t) => t.getAttribute('data-state'))).toEqual(['open'])
  })

  it('renders no button and keeps the 5s lifetime without an action', () => {
    render(<Toaster />)
    act(() => toast('plain'))
    expect(document.querySelector('[data-slot="toast-action"]')).toBeNull()
    act(() => vi.advanceTimersByTime(5000))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    act(() => vi.advanceTimersByTime(200))
    expect(document.querySelector('[data-slot="toast"]')).toBeNull()
  })

  it('does not pause a plain toast on hover', () => {
    render(<Toaster />)
    act(() => toast('plain'))
    act(() => vi.advanceTimersByTime(3000))
    fireEvent.pointerEnter(screen.getByRole('status'))
    act(() => vi.advanceTimersByTime(2000))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
  })

  it('preserves line breaks in multiline messages, scrolls inside a focusable region, and pauses danger toasts while hovered or focused', () => {
    render(<Toaster />)
    const message = [
      'error: Your local changes to the following files would be overwritten by merge:',
      'packages/cezar/src/server/repo-pull.ts',
      'Please commit your changes or stash them before you merge.',
    ].join('\n')
    act(() => toast(message, { tone: 'danger' }))

    const toastEl = screen.getByRole('status')
    const region = screen.getByRole('region', { name: 'Notification details' })
    expect(region.textContent).toBe(message)
    expect(region.tabIndex).toBe(0)
    expect(region.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['whitespace-pre-line', 'overflow-y-auto', 'overscroll-contain', 'max-h-[min(60vh,360px)]']),
    )
    expect(toastEl.className.split(/\s+/)).not.toContain('overflow-y-auto')

    act(() => vi.advanceTimersByTime(3000))
    fireEvent.pointerEnter(toastEl)
    act(() => vi.advanceTimersByTime(10000))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
    fireEvent.pointerLeave(toastEl)
    fireEvent.focusIn(region)
    act(() => vi.advanceTimersByTime(10000))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
    fireEvent.focusOut(region)
    act(() => vi.advanceTimersByTime(1999))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
  })

  it('keeps an action button outside the message scrollport and aligned to the start on tall action toasts', () => {
    render(<Toaster />)
    act(() =>
      toast('Line 1\nLine 2\nLine 3', {
        tone: 'danger',
        action: { label: 'Try again', onAction: vi.fn() },
      }),
    )

    const toastEl = screen.getByRole('status')
    const region = screen.getByRole('region', { name: 'Notification details' })
    const button = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!
    expect(toastEl.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex', 'items-start']))
    expect(toastEl.className.split(/\s+/)).not.toContain('overflow-y-auto')
    expect(region.className.split(/\s+/)).toContain('overflow-y-auto')
    expect(region.contains(button)).toBe(false)
  })

  describe('with an action', () => {
    const show = (onAction = vi.fn()) => {
      render(<Toaster />)
      act(() => toast('Archived "X"', { action: { label: 'Undo', onAction } }))
      return onAction
    }

    it('lives 8s', () => {
      show()
      act(() => vi.advanceTimersByTime(7999))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    })

    it('renders a real, tabbable button', () => {
      show()
      const button = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!
      expect(button.tagName).toBe('BUTTON')
      expect(button.getAttribute('type')).toBe('button')
      expect(button.tabIndex).toBe(0)
      expect(button.textContent).toBe('Undo')
    })

    it('pauses while hovered and resumes with the remaining time', () => {
      show()
      const toastEl = screen.getByRole('status')
      act(() => vi.advanceTimersByTime(3000))
      fireEvent.pointerEnter(toastEl)
      act(() => vi.advanceTimersByTime(17000))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
      fireEvent.pointerLeave(toastEl)
      act(() => vi.advanceTimersByTime(4999))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    })

    it('pauses while the button holds focus', () => {
      show()
      const button = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!
      act(() => vi.advanceTimersByTime(3000))
      fireEvent.focusIn(button)
      act(() => vi.advanceTimersByTime(17000))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
      fireEvent.focusOut(button)
      act(() => vi.advanceTimersByTime(4999))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
    })

    it('stays paused while focus remains after the pointer leaves', () => {
      show()
      const toastEl = screen.getByRole('status')
      const button = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!
      fireEvent.pointerEnter(toastEl)
      fireEvent.focusIn(button)
      fireEvent.pointerLeave(toastEl)
      act(() => vi.advanceTimersByTime(20000))
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('open')
    })

    it('runs onAction once and starts the exit at once on click', () => {
      const onAction = show()
      fireEvent.click(document.querySelector('[data-slot="toast-action"]')!)
      expect(onAction).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
      act(() => vi.advanceTimersByTime(200))
      expect(document.querySelector('[data-slot="toast"]')).toBeNull()
    })

    it('ignores a second click and still dismisses when onAction throws', () => {
      const onAction = vi.fn(() => {
        throw new Error('boom')
      })
      show(onAction)
      const swallow = (e: ErrorEvent) => e.preventDefault()
      window.addEventListener('error', swallow)
      const button = document.querySelector('[data-slot="toast-action"]')!
      try {
        fireEvent.click(button)
      } catch {
        // React rethrows handler errors; the toast must be dismissed regardless.
      }
      expect(screen.getByRole('status').getAttribute('data-state')).toBe('closed')
      try {
        fireEvent.click(button)
      } catch {
        // ignored
      }
      window.removeEventListener('error', swallow)
      expect(onAction).toHaveBeenCalledTimes(1)
    })

    it('returns focus to where it came from when the clicked button held it', () => {
      const trigger = document.createElement('button')
      document.body.appendChild(trigger)
      trigger.focus()
      show()
      const button = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!
      fireEvent.focusIn(button, { relatedTarget: trigger })
      button.focus()
      expect(document.activeElement).toBe(button)
      fireEvent.click(button)
      expect(document.activeElement).toBe(trigger)
      trigger.remove()
    })

    it('never moves focus into the toast, and skips a disconnected origin', () => {
      const trigger = document.createElement('button')
      document.body.appendChild(trigger)
      show()
      expect(document.activeElement).not.toBe(document.querySelector('[data-slot="toast-action"]'))
      const button = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!
      fireEvent.focusIn(button, { relatedTarget: trigger })
      trigger.remove()
      button.focus()
      fireEvent.click(button)
      act(() => vi.advanceTimersByTime(200))
      expect(document.activeElement).toBe(document.body)
    })

    // Rule: Accessibility rules (focus; styles/accessibility.css).
    it('has a focus-visible ring on the action button', () => {
      show()
      const cls = document.querySelector('[data-slot="toast-action"]')!.className
      expect(cls).toContain('focus-visible:outline-2')
    })

    it('resetToasts clears paused timers', () => {
      show()
      fireEvent.pointerEnter(screen.getByRole('status'))
      act(() => resetToasts())
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})

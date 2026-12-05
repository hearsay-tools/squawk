import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { visibleNavItems } from './nav-items'
import {
  DEFAULT_VIEW_TAB_SLOTS,
  SidebarViewTabs,
  fittingViewTabSlots,
  partitionViewTabs,
} from './sidebar-view-tabs'

const ALL_ITEMS = visibleNavItems({ forge: true, automations: true, reports: true })
const NO_FORGE_ITEMS = visibleNavItems({ forge: false, automations: true, reports: true })
const MINIMAL_ITEMS = visibleNavItems({ forge: false, automations: false, reports: false })

describe('fittingViewTabSlots', () => {
  it.each([
    ['default 264px sidebar (239px inner)', 239, 28, 8, 6],
    ['just under 7 slots', 243, 28, 8, 6],
    ['within 0.5px rounding slack for 7 slots', 243.6, 28, 8, 7],
    ['exact 7 slots (269px sidebar)', 244, 28, 8, 7],
    ['exact 8 slots (305px sidebar)', 280, 28, 8, 8],
    ['exact 9 slots (341px sidebar)', 316, 28, 8, 9],
    ['compact density at 264px sidebar', 242, 24.5, 8, 7],
    ['ultra density at 264px sidebar', 245, 21, 8, 8],
    ['narrow positive width clamps to 1', 10, 28, 8, 1],
  ])('%s → %i slots', (_label, available, slotWidth, gap, expected) => {
    expect(fittingViewTabSlots(available, slotWidth, gap)).toBe(expected)
  })

  it.each([
    ['zero available width', 0, 28, 8],
    ['negative available width', -12, 28, 8],
    ['zero slot width', 239, 0, 8],
    ['NaN width', Number.NaN, 28, 8],
  ])('returns null on %s', (_label, available, slotWidth, gap) => {
    expect(fittingViewTabSlots(available, slotWidth, gap)).toBeNull()
  })
})

describe('partitionViewTabs', () => {
  it('keeps five primary tabs fixed on the left and promotes overflow items as slots open', () => {
    const at6 = partitionViewTabs(ALL_ITEMS, 6)
    expect(at6.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'GitHub', 'Skills', 'Settings'])
    expect(at6.overflow.map(i => i.label)).toEqual(['Git', 'Automations', 'Workflows', 'Reports'])

    const at7 = partitionViewTabs(ALL_ITEMS, 7)
    expect(at7.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'GitHub', 'Skills', 'Settings', 'Git'])
    expect(at7.overflow.map(i => i.label)).toEqual(['Automations', 'Workflows', 'Reports'])

    const at8 = partitionViewTabs(ALL_ITEMS, 8)
    expect(at8.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'GitHub', 'Skills', 'Settings', 'Git', 'Automations'])
    expect(at8.overflow.map(i => i.label)).toEqual(['Workflows', 'Reports'])

    const at9 = partitionViewTabs(ALL_ITEMS, 9)
    expect(at9.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'GitHub', 'Skills', 'Settings', 'Git', 'Automations', 'Workflows', 'Reports'])
    expect(at9.overflow).toEqual([])
  })

  it('fills a freed primary slot when forge is unavailable and hides More when every view fits', () => {
    const noForgeAt6 = partitionViewTabs(NO_FORGE_ITEMS, 6)
    expect(noForgeAt6.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'Skills', 'Settings', 'Git'])
    expect(noForgeAt6.overflow.map(i => i.label)).toEqual(['Automations', 'Workflows', 'Reports'])

    const noForgeAt8 = partitionViewTabs(NO_FORGE_ITEMS, 8)
    expect(noForgeAt8.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'Skills', 'Settings', 'Git', 'Automations', 'Workflows', 'Reports'])
    expect(noForgeAt8.overflow).toEqual([])

    const minimalAtDefault = partitionViewTabs(MINIMAL_ITEMS, DEFAULT_VIEW_TAB_SLOTS)
    expect(minimalAtDefault.inline.map(i => i.label)).toEqual(['Tasks', 'Activity', 'Skills', 'Settings', 'Git', 'Workflows'])
    expect(minimalAtDefault.overflow).toEqual([])
  })

  it('handles narrow columns and empty lists without dropping below one inline tab', () => {
    const at3 = partitionViewTabs(ALL_ITEMS, 3)
    expect(at3.inline.map(i => i.label)).toEqual(['Tasks', 'Activity'])
    expect(at3.overflow).toHaveLength(7)

    expect(partitionViewTabs([], 6)).toEqual({ inline: [], overflow: [] })
  })
})

describe('SidebarViewTabs dynamic overflow', () => {
  let navClientWidth = 263
  let slotWidth = 28
  let observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = []

  const triggerResize = (target?: Element) => {
    act(() => {
      for (const observer of observers) {
        if (!target || observer.targets.has(target)) {
          observer.callback([], {} as ResizeObserver)
        }
      }
    })
  }

  beforeEach(() => {
    navClientWidth = 263
    slotWidth = 28
    observers = []
    vi.stubGlobal('ResizeObserver', class {
      private entry: { callback: ResizeObserverCallback; targets: Set<Element> }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: new Set() }
        observers.push(this.entry)
      }
      observe(target: Element) { this.entry.targets.add(target) }
      unobserve(target: Element) { this.entry.targets.delete(target) }
      disconnect() { this.entry.targets.clear() }
    })

    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      // The tabs' row sits inside the nav's 12px side padding.
      return this.dataset.slot === 'view-tabs-row' ? Math.max(0, navClientWidth - 24) : 0
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this.hasAttribute('data-view-tab') ? slotWidth : 0
      return {
        width,
        height: 30,
        top: 0,
        left: 0,
        right: width,
        bottom: 30,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }
    })
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const computed = originalGetComputedStyle(el, pseudo)
      if (el instanceof HTMLElement && el.dataset.slot === 'view-tabs-row') {
        return new Proxy(computed, {
          get(target, prop) {
            if (prop === 'paddingLeft' || prop === 'paddingRight') return '0px'
            if (prop === 'columnGap') return '8px'
            const value = Reflect.get(target, prop)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return computed
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function renderTabs(activeTo: string | null = '/git', items = ALL_ITEMS) {
    return render(
      <MemoryRouter>
        <SidebarViewTabs items={items} activeTo={activeTo} />
      </MemoryRouter>,
    )
  }

  const nav = () => screen.getByRole('navigation', { name: 'Main' })

  it('promotes hidden views inline as the sidebar widens and hides More when all fit', () => {
    renderTabs('/git')
    expect(within(nav()).getAllByRole('link').map(a => a.getAttribute('aria-label'))).toEqual([
      'Tasks', 'Activity', 'GitHub', 'Skills', 'Settings',
    ])
    expect(within(nav()).getByRole('button', { name: 'More views: Git' }).getAttribute('aria-current')).toBe('page')

    // Widen to 268px nav (244px inner): Git promotes inline and takes aria-current; More resets.
    navClientWidth = 268
    triggerResize(nav())
    expect(within(nav()).getAllByRole('link').map(a => a.getAttribute('aria-label'))).toEqual([
      'Tasks', 'Activity', 'GitHub', 'Skills', 'Settings', 'Git',
    ])
    expect(within(nav()).getByRole('link', { name: 'Git' }).getAttribute('aria-current')).toBe('page')
    const moreAfterGit = within(nav()).getByRole('button', { name: 'More views' })
    expect(moreAfterGit.getAttribute('aria-current')).toBeNull()
    expect(moreAfterGit.getAttribute('data-active')).toBeNull()

    // Widen to 340px nav (316px inner): all 9 views fit inline and More disappears.
    navClientWidth = 340
    triggerResize(nav())
    expect(within(nav()).getAllByRole('link').map(a => a.getAttribute('aria-label'))).toEqual([
      'Tasks', 'Activity', 'GitHub', 'Skills', 'Settings', 'Git', 'Automations', 'Workflows', 'Reports',
    ])
    expect(within(nav()).queryByRole('button', { name: /^More views/ })).toBeNull()

    // Narrow back to 263px nav (239px inner): overflow returns and More marks Git active again.
    navClientWidth = 263
    triggerResize(nav())
    expect(within(nav()).getAllByRole('link').map(a => a.getAttribute('aria-label'))).toEqual([
      'Tasks', 'Activity', 'GitHub', 'Skills', 'Settings',
    ])
    expect(within(nav()).getByRole('button', { name: 'More views: Git' }).getAttribute('aria-current')).toBe('page')
  })

  it('re-measures when density shrinks the tab slot width at the same sidebar width', () => {
    renderTabs('/')
    expect(within(nav()).getAllByRole('link')).toHaveLength(5)

    // Ultra density: 21px tab slot inside the same 239px inner width fits 8 slots (7 inline + More).
    const firstTab = nav().querySelector<HTMLElement>('[data-view-tab]')!
    slotWidth = 21
    triggerResize(firstTab)
    expect(within(nav()).getAllByRole('link').map(a => a.getAttribute('aria-label'))).toEqual([
      'Tasks', 'Activity', 'GitHub', 'Skills', 'Settings', 'Git', 'Automations',
    ])
    expect(within(nav()).getByRole('button', { name: 'More views' })).toBeTruthy()
  })

  it('keeps the previous slot count while hidden (clientWidth === 0) and does not reopen More after widening', async () => {
    renderTabs('/')
    const navEl = nav()
    const more = within(navEl).getByRole('button', { name: 'More views' })
    fireEvent.keyDown(more, { key: 'Enter' })
    expect(await screen.findByRole('menuitem', { name: 'Git' })).toBeTruthy()

    // Widen until all fit (More unmounts), then narrow back: menu stays closed.
    navClientWidth = 340
    triggerResize(navEl)
    expect(within(navEl).queryByRole('button', { name: /^More views/ })).toBeNull()
    expect(screen.queryByRole('menu')).toBeNull()

    // Hiding the sidebar (e.g. mobile viewport) does not collapse the slot count.
    navClientWidth = 0
    triggerResize(navEl)
    expect(within(navEl).getAllByRole('link')).toHaveLength(9)

    navClientWidth = 263
    triggerResize(navEl)
    expect(within(navEl).getByRole('button', { name: 'More views' })).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

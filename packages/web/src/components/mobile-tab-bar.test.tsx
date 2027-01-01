import { bundledNavigation } from '@/test/navigation.testkit'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MobileTabBar } from '@/components/mobile-tab-bar'
import { activeNavPath, visibleNavItems } from '@/components/nav-items'
import { phoneTabs } from '@/lib/phone-shell'
import type { ProjectSignal } from '@/lib/project-signal'
import type { StationData } from '@/lib/station-data'
import { signalOf, SWITCH_NOW } from '@/test/project-switch.testkit'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: SWITCH_NOW }) })
afterEach(() => { cleanup(); vi.useRealTimers() })

const data = (counts: Partial<ProjectSignal>, decisionMinutes: readonly number[] = []): StationData => ({
  counts: signalOf(counts), signal: signalOf(counts), waitingTaskIds: [],
  decisions: decisionMinutes.map((minutes) => {
    const since = new Date(SWITCH_NOW - minutes * 60_000).toISOString()
    return { key: String(minutes), task: String(minutes), title: 'Ask', kind: 'Permission', since, askedAt: since }
  }),
})

function renderBar(
  entry: string,
  availability: Parameters<typeof visibleNavItems>[0] = { forge: true },
  props: Partial<React.ComponentProps<typeof MobileTabBar>> = {},
) {
  const path = entry.replace(/^\/p\/[^/]+/, '') || '/'
  const items = visibleNavItems({ navigation: bundledNavigation({ automations: false }), ...availability })
  const onOpenGround = vi.fn()
  render(
    <MemoryRouter initialEntries={[entry]}>
      <MobileTabBar tabs={phoneTabs(items)} activeTo={activeNavPath(path, items)} workspace={false} data={undefined} groundCurrent={false} groundOpen={false} onOpenGround={onOpenGround} {...props} />
    </MemoryRouter>,
  )
  return onOpenGround
}

const bar = () => screen.getByRole('navigation', { name: 'Views' })
const tabNames = () => Array.from(bar().children).map((tab) => tab.lastElementChild?.textContent)
const ground = () => within(bar()).getByRole('button', { name: 'Ground' })
const indicators = () => bar().querySelectorAll('[data-slot="mobile-tab-indicator"]')

describe('MobileTabBar', () => {
  it('shows the station names and Ground', () => {
    renderBar('/needs-you')
    expect(tabNames()).toEqual(['Tower', 'In flight', 'Hangar', 'Intake', 'Ground'])
  })

  it('has no Intake tab without a forge', () => {
    renderBar('/needs-you', { forge: false })
    expect(tabNames()).toEqual(['Tower', 'In flight', 'Hangar', 'Ground'])
  })

  it('has the tab of a plugin page under its own label', () => {
    renderBar('/notes', { forge: true, navigation: [{ id: 'notes', label: 'Notes', order: 0, scope: 'project', icon: 'notes', mobile: 'tab', target: { kind: 'page', path: '/notes' } }] })
    expect(tabNames()).toEqual(['Notes', 'Tower', 'In flight', 'Hangar', 'Intake', 'Ground'])
    expect(within(bar()).getByRole('link', { name: 'Notes' }).getAttribute('aria-current')).toBe('page')
  })

  it('marks the tab that owns the route, including project-scoped and nested routes', () => {
    renderBar('/p/cezarion/working')
    expect(within(bar()).getByRole('link', { name: 'In flight' }).getAttribute('aria-current')).toBe('page')
    expect(within(bar()).getByRole('link', { name: 'Tower' }).hasAttribute('aria-current')).toBe(false)
    expect(ground().hasAttribute('aria-current')).toBe(false)
  })

  it('marks Ground, and no tab, for a page of the Ground sheet', () => {
    renderBar('/p/cezarion/git', { forge: true }, { groundCurrent: true })
    expect(ground().getAttribute('aria-current')).toBe('page')
    expect(ground().querySelector('[data-slot="mobile-tab-indicator"]')).not.toBeNull()
    expect(indicators()).toHaveLength(1)
  })

  it('gives the active tab an accent bar, not only brighter ink (hearsay-tools/squawk#4945)', () => {
    renderBar('/p/cezarion/working')
    const indicator = within(bar()).getByRole('link', { name: 'In flight' }).querySelector('[data-slot="mobile-tab-indicator"]') as HTMLElement
    expect(indicator.getAttribute('aria-hidden')).toBe('true')
    expect(indicator.className).toContain('bg-accent-strong')
    expect(indicators()).toHaveLength(1)
  })

  it.each([
    { entry: '/needs-you', groundCurrent: false }, { entry: '/p/cezarion/finished', groundCurrent: false }, { entry: '/p/cezarion/git', groundCurrent: true },
  ])('centers the indicator on $entry (hearsay-tools/squawk#5006), as a pill below the border (hearsay-tools/squawk#5132)', ({ entry, groundCurrent }) => {
    renderBar(entry, { forge: true }, { groundCurrent })
    const classes = indicators()[0]!.className.split(' ')
    expect(classes).toEqual(expect.arrayContaining(['left-1/2', 'w-[48px]', '-translate-x-1/2', 'top-[2px]', 'rounded-full']))
    expect(classes).not.toContain('top-0')
  })

  it('marks nothing on /new', () => {
    renderBar('/new', { forge: true }, { activeTo: '/new' })
    expect(bar().querySelector('[aria-current]')).toBeNull()
  })

  it('opens Ground, and says that it is open', () => {
    const onOpenGround = renderBar('/needs-you', { forge: true }, { groundOpen: true })
    expect([ground().getAttribute('aria-haspopup'), ground().getAttribute('aria-expanded')]).toEqual(['dialog', 'true'])
    fireEvent.click(ground())
    expect(onOpenGround).toHaveBeenCalledTimes(1)
  })
})

describe('the counts of the tabs', () => {
  const counts = () => [...bar().querySelectorAll('[data-slot="station-count"]')].map((count) => {
    const tab = count.closest('a')!
    return [tab.getAttribute('data-tab'), count.getAttribute('data-tone'), count.firstChild?.nodeName.toLowerCase() === 'svg' || count.querySelector('[data-glyph]') !== null, tab.getAttribute('aria-label')]
  })

  it('are one per station at most, with the marks and the words of the bar', () => {
    renderBar('/needs-you', { forge: true }, { data: data({ needsYou: 1, failedUnread: 1, inMotion: 3, finishedUnread: 4 }, [14, 2]) })
    expect(counts()).toEqual([
      ['/needs-you', 'amber', true, 'Tower, 2 decisions wait, the oldest for 14 minutes'],
      ['/working', 'plain', false, 'In flight, 3 running or holding tasks'],
      // The failed result only: never the sum with the finished ones.
      ['/finished', 'red', true, 'Hangar, 1 failed result unread'],
    ])
  })

  it('show the whole number', () => {
    renderBar('/', { forge: true }, { data: data({ finishedUnread: 12 }) })
    expect(counts()).toEqual([['/finished', 'green', true, 'Hangar, 12 finished results unread']])
    expect(bar().querySelector('[data-slot="station-count"]')?.textContent).toBe('12')
  })

  it.each([{ when: 'nothing waits', value: data({}) }, { when: 'the tasks have not loaded', value: undefined }])('are absent while $when', ({ value }) => {
    renderBar('/', { forge: true }, { data: value })
    expect(counts()).toEqual([])
    expect(within(bar()).getByRole('link', { name: 'Tower' }).hasAttribute('aria-label')).toBe(false)
  })
})

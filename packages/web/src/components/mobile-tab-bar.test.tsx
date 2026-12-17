import { bundledNavigation } from '@/test/navigation.testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MobileTabBar } from '@/components/mobile-tab-bar'
import { activeNavPath, visibleNavItems } from '@/components/nav-items'

afterEach(cleanup)

function Location() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

function renderBar(
  entry: string,
  availability: Parameters<typeof visibleNavItems>[0] = { forge: true },
  props: Partial<React.ComponentProps<typeof MobileTabBar>> = {},
) {
  const path = entry.replace(/^\/p\/[^/]+/, '') || '/'
  const items = visibleNavItems({ navigation: bundledNavigation({ automations: false }), needsYou: props.signal?.needsYou, ...availability })
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <MobileTabBar items={items} activeTo={activeNavPath(path, items)} projectName="cezarion" {...props} />
      <Location />
    </MemoryRouter>,
  )
}

const bar = () => screen.getByRole('navigation', { name: 'Views' })
const tabLabels = () => Array.from(bar().children).map((el) => el.textContent?.replace(/\d+\+?$/, '').trim())

describe('MobileTabBar', () => {
  it('shows Needs you, Working, Finished, GitHub and More when the forge is available', () => {
    renderBar('/needs-you')
    expect(tabLabels()).toEqual(['Needs you', 'Working', 'Finished', 'GitHub', 'More'])
  })

  it('keeps the fixed tabs and More on screen and moves excess tabs into the sheet', () => {
    const extras = Array.from({ length: 8 }, (_, i) => ({
      id: `notes-${i}`, label: `Notes ${i} link`, order: i, scope: 'project', icon: 'notes', mobile: 'tab',
      target: { kind: 'route', path: `/api/v1/notes-${i}` },
    } as const))
    renderBar('/needs-you', { forge: true, navigation: [...extras, ...bundledNavigation()] })
    expect(tabLabels()).toEqual(['Notes 0 link', 'Needs you', 'Working', 'Finished', 'GitHub', 'More'])
    fireEvent.click(within(bar()).getByRole('button', { name: 'More' }))
    expect(screen.getByRole('link', { name: 'Notes 1 link' })).toBeTruthy()
  })

  it('drops the GitHub tab without a forge, leaving four slots', () => {
    renderBar('/needs-you', { forge: false })
    expect(tabLabels()).toEqual(['Needs you', 'Working', 'Finished', 'More'])
  })

  it('never puts flag-gated or More views in the bar, even with every flag on', () => {
    renderBar('/needs-you', { forge: true, navigation: bundledNavigation() })
    expect(tabLabels()).toEqual(['Needs you', 'Working', 'Finished', 'GitHub', 'More'])
  })

  it('marks the tab that owns the route, including project-scoped and nested routes', () => {
    renderBar('/p/cezarion/working')
    expect(within(bar()).getByRole('link', { name: 'Working' }).getAttribute('aria-current')).toBe('page')
    expect(within(bar()).getByRole('link', { name: 'Needs you' }).hasAttribute('aria-current')).toBe(false)
    expect(within(bar()).getByRole('button', { name: 'More' }).hasAttribute('data-active')).toBe(false)
  })

  it('lights More for Git, which lives in the More sheet, on nested routes too', () => {
    renderBar('/p/cezarion/git/commits')
    expect(within(bar()).queryByRole('link', { name: 'Git' })).toBeNull()
    expect(within(bar()).getByRole('button', { name: 'More' }).getAttribute('data-active')).toBe('true')
  })

  it('lights More, and no tab, for a route that lives in the More sheet', () => {
    renderBar('/skills')
    expect(within(bar()).getByRole('button', { name: 'More' }).getAttribute('data-active')).toBe('true')
    expect(within(bar()).queryAllByRole('link').filter((a) => a.getAttribute('aria-current'))).toHaveLength(0)
  })

  it('gives the active tab an accent bar and a filled icon pill, not only brighter ink (hearsay-tools/squawk#4945)', () => {
    renderBar('/p/cezarion/working')
    const working = within(bar()).getByRole('link', { name: 'Working' })
    const indicator = working.querySelector('[data-slot="mobile-tab-indicator"]') as HTMLElement
    expect(indicator.getAttribute('aria-hidden')).toBe('true')
    expect(indicator.className).toContain('bg-accent-strong')
    expect(working.querySelector('[data-slot="mobile-tab-icon"]')?.className).toContain('bg-sidebar-row-selected')
    // The inactive tabs carry neither mark.
    const needsYou = within(bar()).getByRole('link', { name: 'Needs you' })
    expect(needsYou.querySelector('[data-slot="mobile-tab-indicator"]')).toBeNull()
    expect(needsYou.querySelector('[data-slot="mobile-tab-icon"]')?.className).not.toContain('bg-sidebar-row-selected')
    expect(bar().querySelectorAll('[data-slot="mobile-tab-indicator"]')).toHaveLength(1)
  })

  it('marks More, and only More, with the indicator on a More-sheet route', () => {
    renderBar('/p/cezarion/git')
    const more = within(bar()).getByRole('button', { name: 'More' })
    expect(more.querySelector('[data-slot="mobile-tab-indicator"]')).not.toBeNull()
    expect(more.querySelector('[data-slot="mobile-tab-icon"]')?.className).toContain('bg-sidebar-row-selected')
    expect(bar().querySelectorAll('[data-slot="mobile-tab-indicator"]')).toHaveLength(1)
  })

  it.each(['/needs-you', '/p/cezarion/working', '/p/cezarion/finished', '/github', '/p/cezarion/git'])(
    'centers the indicator over the 48px icon pill on %s (hearsay-tools/squawk#5006)',
    (entry) => {
      renderBar(entry)
      const indicator = bar().querySelector('[data-slot="mobile-tab-indicator"]') as HTMLElement
      const pill = indicator.parentElement!.querySelector('[data-slot="mobile-tab-icon"]') as HTMLElement
      expect(indicator.className.split(' ')).toEqual(expect.arrayContaining(['left-1/2', 'w-[48px]', '-translate-x-1/2']))
      expect(indicator.className).not.toMatch(/inset-x-/)
      expect(pill.className.split(' ')).toContain('w-[48px]')
    },
  )

  it('insets the indicator below the bar\'s top border as a pill, off the seam (hearsay-tools/squawk#5132)', () => {
    renderBar('/p/cezarion/working')
    const classes = (bar().querySelector('[data-slot="mobile-tab-indicator"]') as HTMLElement).className.split(' ')
    expect(classes).toEqual(expect.arrayContaining(['top-[2px]', 'rounded-full']))
    expect(classes).not.toContain('top-0')
  })

  it.each(['/tools', '/tools/', '/Tools'])('lights More on Workspace Tools at %s, a view with no tab of its own (hearsay-tools/squawk#5006)', (entry) => {
    renderBar(entry, { forge: true }, { activeTo: null })
    const more = within(bar()).getByRole('button', { name: 'More' })
    expect(more.getAttribute('data-active')).toBe('true')
    expect(more.querySelector('[data-slot="mobile-tab-indicator"]')).not.toBeNull()
    expect(bar().querySelectorAll('[data-slot="mobile-tab-indicator"]')).toHaveLength(1)
  })

  it('lights nothing on /new', () => {
    renderBar('/new', { forge: true }, { activeTo: '/new' })
    expect(within(bar()).getByRole('button', { name: 'More' }).hasAttribute('data-active')).toBe(false)
  })

  it('badges Needs you with the needs-you count and a failed dot, never working or finished (hearsay-tools/squawk#4882)', () => {
    renderBar('/needs-you', { forge: true }, { signal: { needsYou: 2, failedUnread: 1, inMotion: 3, finishedUnread: 4 } })
    const working = within(bar()).getByRole('link', { name: 'Working' })
    expect(working.querySelector('[data-slot="attention-count"]')).toBeNull()
    const needs = bar().querySelector('[data-tab="/needs-you"]')!
    const count = needs.querySelector('[data-slot="attention-count"]')!
    expect([count.getAttribute('data-signal-tone'), count.getAttribute('data-count')]).toEqual(['amber', '2'])
    expect(needs.querySelector('[data-slot="attention-dot"]')?.getAttribute('data-signal-tone')).toBe('red')
    expect(bar().querySelectorAll('[data-slot="attention-count"]')).toHaveLength(1)
  })

  it('does not count unread failures when nothing needs you', () => {
    renderBar('/', { forge: true }, { signal: { needsYou: 0, failedUnread: 3, inMotion: 1, finishedUnread: 0 } })
    expect(bar().querySelector('[data-slot="attention-count"]')).toBeNull()
    expect(bar().querySelector('[data-slot="attention-dot"]')).toBeNull()
  })

  it('keeps the counter below the bar’s top edge and right of the 21px icon, the dot centred under it (hearsay-tools/squawk#4882, hearsay-tools/squawk#5125)', () => {
    renderBar('/', { forge: true }, { signal: { needsYou: 2, failedUnread: 1, inMotion: 0, finishedUnread: 0 } })
    const classes = (slot: string) => bar().querySelector(`[data-slot="${slot}"]`)!.className.split(' ')
    // Starts at 22px, past the icon's 21px box, and grows rightward: a wide `9+` never covers the glyph.
    expect(classes('attention-count')).toEqual(expect.arrayContaining(['-top-[4px]', 'left-[22px]', 'right-auto']))
    expect(classes('attention-count').filter((name) => /^-?right-\[/.test(name))).toEqual([])
    // 19px counter from 22px: the 11px dot at 26px is centred under it, from where the counter ends.
    expect(classes('attention-dot')).toEqual(expect.arrayContaining(['top-[15px]', 'left-[26px]', 'right-auto', 'bottom-auto']))
  })

  it('renders no badge for an idle or unknown project', () => {
    renderBar('/', { forge: true }, { signal: { needsYou: 0, failedUnread: 0, inMotion: 5, finishedUnread: 2 } })
    expect(bar().querySelector('[data-slot^="attention-"]')).toBeNull()
    cleanup()
    renderBar('/', { forge: true })
    expect(bar().querySelector('[data-slot^="attention-"]')).toBeNull()
  })

  it('holds the view tabs only: no New task button floats over the page', () => {
    renderBar('/p/cezarion/')
    expect(screen.queryByRole('link', { name: 'New task' })).toBeNull()
    expect(document.querySelector('[data-slot="mobile-new-task"]')).toBeNull()
  })
})

describe('More sheet', () => {
  const open = () => fireEvent.click(within(bar()).getByRole('button', { name: 'More' }))
  const sheet = () => screen.getByRole('dialog', { name: 'More' })

  it('lists Git, Skills, Workflows, Reports and Project settings, without flagged rows when flags are off', () => {
    renderBar('/')
    open()
    expect(within(sheet()).getAllByRole('link').map((a) => a.textContent)).toEqual(['Git', 'Skills', 'Workflows', 'Reports', 'Project settings'])
    expect(within(sheet()).queryByText('Shown when their flag is on')).toBeNull()
    expect(within(sheet()).getByText('cezarion')).toBeTruthy()
  })

  it('omits Reports from the More sheet and does not light More on /reports when reports is false', () => {
    renderBar('/reports', { forge: true, navigation: bundledNavigation({ reports: false, automations: false }) })
    expect(within(bar()).getByRole('button', { name: 'More' }).hasAttribute('data-active')).toBe(false)
    open()
    expect(within(sheet()).getAllByRole('link').map((a) => a.textContent)).toEqual(['Git', 'Skills', 'Workflows', 'Project settings'])
  })

  it('closes and navigates when a row is tapped', () => {
    renderBar('/p/cezarion/')
    open()
    fireEvent.click(within(sheet()).getByRole('link', { name: 'Workflows' }))
    expect(screen.getByTestId('location').textContent).toBe('/p/cezarion/workflows')
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull()
  })

  it('closes when the row of the current route is tapped again', () => {
    renderBar('/settings')
    open()
    const row = within(sheet()).getByRole('link', { name: 'Project settings' })
    expect(row.getAttribute('aria-current')).toBe('page')
    fireEvent.click(row)
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull()
  })
})

describe('More sheet lifecycle', () => {
  const open = () => fireEvent.click(within(bar()).getByRole('button', { name: 'More' }))

  it('returns focus to the More tab on Escape', async () => {
    renderBar('/')
    open()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'More' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull()
    // Radix restores focus on a zero-delay timer after the content unmounts.
    await waitFor(() => expect(document.activeElement).toBe(within(bar()).getByRole('button', { name: 'More' })))
  })

  it('closes on a route change that did not come from a row (back/forward, palette)', () => {
    function Jump() {
      const navigate = useNavigate()
      return <button onClick={() => navigate('/git')}>jump</button>
    }
    render(
      <MemoryRouter initialEntries={['/']}>
        <MobileTabBar items={visibleNavItems({ forge: true })} activeTo="/" />
        <Jump />
      </MemoryRouter>,
    )
    open()
    expect(screen.getByRole('dialog', { name: 'More' })).toBeTruthy()
    fireEvent.click(screen.getByText('jump'))
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull()
  })

  it('closes when the viewport widens past md', async () => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>()
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_: string, fn: (event: MediaQueryListEvent) => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: (event: MediaQueryListEvent) => void) => listeners.delete(fn),
    }))
    try {
      renderBar('/')
      open()
      expect(screen.getByRole('dialog', { name: 'More' })).toBeTruthy()
      act(() => {
        for (const fn of listeners) fn({ matches: true } as MediaQueryListEvent)
      })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull())
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

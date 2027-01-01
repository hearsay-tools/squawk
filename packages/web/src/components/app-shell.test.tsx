import { bundledNavigation } from '@/test/navigation.testkit'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Link as RouterLink, MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AppShell, routeOwnsScrollArrival, scrollArrivalKey, type AppShellProps } from './app-shell'
import { PageShell, useStationPageHeading } from './page-shell'
import type { StationData } from '@/lib/station-data'
import { useSessionLayoutOwner } from './shell-contexts'
import { ThemeProvider } from './theme-provider'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

// jsdom ships no `matchMedia`; the ThemeProvider needs one.
beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  )
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

/** Mount the shell at a URL, exactly as a cold-loaded deep link would.
 *
 *  jsdom has no layout engine and no media queries: nothing here can (or pretends to) measure a
 *  breakpoint. Responsive behavior is asserted structurally — the elements and the responsive
 *  classes that carry them — and verified for real in the e2e suite at an iPhone viewport.
 */
function renderShell(entry = '/', props: Partial<AppShellProps> = {}, children: ReactNode = <p>route content</p>) {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <AppShell navigation={bundledNavigation()} {...props}>
          {children}
          <LocationProbe />
        </AppShell>
      </MemoryRouter>
    </ThemeProvider>
  )
}

/** Makes the current URL assertable. */
function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

function MountedStationHeading({ station }: { station: 'needs-you' | 'working' | 'finished' }) {
  const header = useStationPageHeading({ station })
  return <PageShell template="Board" route={station} density="full" header={header} />
}

describe('AppShell', () => {
  it.each([
    ['needs-you', 'needs-you', { counts: { needsYou: 2, inMotion: 0, failedUnread: 0, finishedUnread: 0 }, decisions: [{ key: 'one', task: 'one', title: 'One', kind: 'Question', since: 'unknown', askedAt: 'unknown' }, { key: 'two', task: 'two', title: 'Two', kind: 'Question', since: 'unknown', askedAt: 'unknown' }] }, '2 decisions need you'],
    ['working', 'working', { counts: { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 } }, '3 tasks in flight'],
    ['finished', 'finished', { counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 2 } }, '2 unread results'],
    ['finished failed', 'finished', { counts: { needsYou: 0, inMotion: 0, failedUnread: 1, finishedUnread: 2 } }, '1 failed result to read'],
  ] as const)('uses one count source for the desktop station bar and %s heading', (_label, station, overrides, heading) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
    const data: StationData = {
      counts: overrides.counts,
      signal: overrides.counts,
      decisions: 'decisions' in overrides ? overrides.decisions : [],
      waitingTaskIds: [],
    }
    renderShell('/p/acme/' + station, { repo: { name: 'acme', branch: 'main' }, stationData: data }, <MountedStationHeading station={station} />)
    const barCount = document.querySelector(`[data-station="${station}"] [data-slot="station-count"]`)?.textContent ?? ''
    const headingText = screen.getByRole('heading', { level: 1, name: heading }).textContent ?? ''
    expect(Number(barCount.match(/^\d+/)?.[0])).toBe(Number(headingText.match(/^\d+/)?.[0]))
    expect(screen.getByRole('heading', { level: 1 }).closest('[data-slot="app-shell"]')).not.toBeNull()
  })

  it('keeps the page heading unknown when station data is loading or unread', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
    for (const countsUnread of [false, true]) {
      renderShell('/p/acme/working', { repo: { name: 'acme', branch: 'main' }, stationData: undefined, countsUnread }, <MountedStationHeading station="working" />)
      const barCount = document.querySelector('[data-station="working"] [data-slot="station-count"]')?.textContent
      expect(barCount).toBe(countsUnread ? '?' : undefined)
      expect(screen.getByRole('heading', { level: 1, name: 'Working' })).toBeTruthy()
      cleanup()
    }
  })

  it.each([
    ['needs-you', { counts: { needsYou: 2, inMotion: 0, failedUnread: 0, finishedUnread: 0 }, decisions: [{ key: 'one', task: 'one', title: 'One', kind: 'Question', since: 'unknown', askedAt: 'unknown' }, { key: 'two', task: 'two', title: 'Two', kind: 'Question', since: 'unknown', askedAt: 'unknown' }] }, '2 decisions need you'],
    ['working', { counts: { needsYou: 0, inMotion: 4, failedUnread: 0, finishedUnread: 0 } }, '4 tasks in flight'],
    ['finished', { counts: { needsYou: 0, inMotion: 0, failedUnread: 1, finishedUnread: 2 } }, '1 failed result to read'],
  ] as const)('matches counts on All projects for %s', (station, data, heading) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
    renderShell('/' + station, { stationData: { ...data, signal: data.counts, decisions: 'decisions' in data ? data.decisions : [], waitingTaskIds: [] } }, <MountedStationHeading station={station} />)
    const barCount = document.querySelector(`[data-station="${station}"] [data-slot="station-count"]`)?.textContent ?? ''
    const headingText = screen.getByRole('heading', { level: 1, name: heading }).textContent ?? ''
    expect(Number(barCount.match(/^\d+/)?.[0])).toBe(Number(headingText.match(/^\d+/)?.[0]))
  })

  it.each([
    [
      'known decision from a readable project',
      false,
      { counts: { needsYou: 1, inMotion: 0, failedUnread: 0, finishedUnread: 0 }, decisions: [{ key: 'one', task: 'one', title: 'One', kind: 'Question', since: 'unknown', askedAt: 'unknown' }] },
      '1 decision needs you',
    ],
    ['no known decision from a readable project', false, { counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 }, decisions: [] }, 'Tower is not complete'],
    ['no station data', true, undefined, 'Tower is not complete'],
  ] as const)('handles an unread project on All projects: %s', (_label, countsUnread, source, heading) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
    const stationData = source ? { counts: source.counts, signal: source.counts, decisions: source.decisions, waitingTaskIds: [] } : undefined
    renderShell('/needs-you', {
      stationData,
      countsUnread,
      mobileProjects: {
        projects: [{ id: 'broken', name: 'Broken', root: '/broken', addedAt: 'now', lastOpenedAt: 'now', source: 'local', status: 'ok' }],
        signals: new Map(),
        unread: ['broken'],
      },
    }, <MountedStationHeading station="needs-you" />)
    const barCount = document.querySelector('[data-station="needs-you"] [data-slot="station-count"]')?.textContent
    expect(barCount).toBe(countsUnread ? '?' : source?.decisions.length ? '1' : undefined)
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeTruthy()
  })

  it('resets the main scroller to the top on navigation (#mobile-scroll-top)', () => {
    renderShell('/', {}, <RouterLink to="/github">GitHub</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640
    expect(main.scrollTop).toBe(640) // jsdom kept the write — the reset below is the effect's
    fireEvent.click(within(main).getByRole('link', { name: 'GitHub' }))
    expect(screen.getByTestId('location').textContent).toBe('/github')
    expect(main.scrollTop).toBe(0)
  })

  it.each([
    ['/github', '/github/issues/42'],
    ['/github/prs', '/github/prs/43'],
    ['/p/cezar/github', '/p/cezar/github/issues/42'],
  ])('resets the main scroller on a GitHub item hop from %s to %s (hearsay-tools/squawk#4417)', (from, to) => {
    renderShell(from, {}, <RouterLink to={to}>Open item</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Open item' }))

    expect(screen.getByTestId('location').textContent).toBe(to)
    expect(main.scrollTop).toBe(0)
  })

  it('resets the main scroller when leaving GitHub for Tasks (#580)', () => {
    renderShell('/p/acme/github/issues/42', {}, <RouterLink to="/p/acme/working">Tasks</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Tasks' }))

    expect(screen.getByTestId('location').textContent).toBe('/p/acme/working')
    expect(main.scrollTop).toBe(0)
  })

  it('resets the main scroller when GitHub navigation switches projects (#580)', () => {
    renderShell('/p/alpha/github/issues/42', {}, <RouterLink to="/p/beta/github/issues/43">Other project</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Other project' }))

    expect(screen.getByTestId('location').textContent).toBe('/p/beta/github/issues/43')
    expect(main.scrollTop).toBe(0)
  })

  it('leaves task-to-task arrival to the destination transcript owner (#761)', () => {
    renderShell(
      '/p/acme/tasks/source',
      {},
      <RouterLink to="/p/acme/tasks/destination">Switch task</RouterLink>,
    )
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Switch task' }))

    expect(screen.getByTestId('location').textContent).toBe('/p/acme/tasks/destination')
    expect(main.scrollTop).toBe(640)
  })

  it.each([
    ['/p/acme/git?view=repo', '/p/acme/git'],
    ['/p/acme/git', '/p/acme/git?view=repo'],
  ])('resets the main scroller on the Git worktree/repository switch %s to %s', (from, to) => {
    renderShell(from, {}, <RouterLink to={to}>Switch Git view</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Switch Git view' }))

    expect(main.scrollTop).toBe(0)
  })

  it('keeps the scroll on desktop when only the selected commit changes, so a click deep in the list stays put', () => {
    // This file's matchMedia matches nothing (a phone); match the desktop query alone.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
    renderShell('/p/acme/tasks/run-1/commits/aaa', {}, <RouterLink to="/p/acme/tasks/run-1/commits/bbb">Next commit</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Next commit' }))

    expect(screen.getByTestId('location').textContent).toBe('/p/acme/tasks/run-1/commits/bbb')
    expect(main.scrollTop).toBe(640)
  })

  it('resets the scroll on a phone, where a commit opens on a page of its own', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    renderShell('/p/acme/git/commits/aaa', {}, <RouterLink to="/p/acme/git/commits/bbb">Next commit</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Next commit' }))

    expect(screen.getByTestId('location').textContent).toBe('/p/acme/git/commits/bbb')
    expect(main.scrollTop).toBe(0)
  })

  it('keeps the main scroller for an unrelated Git search change', () => {
    renderShell('/p/acme/git', {}, <RouterLink to="/p/acme/git?other=1">Filter</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'Filter' }))

    expect(main.scrollTop).toBe(640)
  })

  it('restores the generic top reset when leaving a task thread (#761)', () => {
    renderShell('/p/acme/tasks/source', {}, <RouterLink to="/p/acme/github">GitHub</RouterLink>)
    const main = screen.getByRole('main')
    main.scrollTop = 640

    fireEvent.click(within(main).getByRole('link', { name: 'GitHub' }))

    expect(screen.getByTestId('location').textContent).toBe('/p/acme/github')
    expect(main.scrollTop).toBe(0)
  })

  it('grants scroll ownership only to exact scoped main task routes', () => {
    expect(routeOwnsScrollArrival('/tasks/run-1')).toBe(false)
    expect(routeOwnsScrollArrival('/p/cezar/tasks/run-1')).toBe(true)
    expect(routeOwnsScrollArrival('/p/demo/TASKS/run-1')).toBe(true)
    expect(routeOwnsScrollArrival('/p/demo/tasks/run-1//')).toBe(true)
    expect(routeOwnsScrollArrival('/tasks/run-1/changes')).toBe(false)
    expect(routeOwnsScrollArrival('/p/cezar/tasks/run-1/files')).toBe(false)
    expect(routeOwnsScrollArrival('/tasks')).toBe(false)
  })

  it('keys a desktop commit list and its selected commits on one scroll position, and a phone path alone', () => {
    expect(scrollArrivalKey('/tasks/run-1/commits/abc123', true)).toBe('/tasks/run-1/commits')
    expect(scrollArrivalKey('/p/cezar/tasks/run-1/commits', true)).toBe('/p/cezar/tasks/run-1/commits')
    expect(scrollArrivalKey('/p/cezar/git/commits/abc123', true)).toBe('/p/cezar/git')
    expect(scrollArrivalKey('/git/commits', true)).toBe('/git')
    expect(scrollArrivalKey('/git', true)).toBe('/git')
    // Other views key on their own path.
    expect(scrollArrivalKey('/tasks/run-1/changes', true)).toBe('/tasks/run-1/changes')
    expect(scrollArrivalKey('/git/branches', true)).toBe('/git/branches')
    // A phone's commit page is a page of its own.
    expect(scrollArrivalKey('/tasks/run-1/commits/abc123', false)).toBe('/tasks/run-1/commits/abc123')
  })

  /** The layout contract from the spec. These classes are the whole reason the cockpit does not
   *  scroll its document or clip its composer on an iPhone — a refactor that drops one is a
   *  regression no visual test would catch on a desktop viewport. */
  describe('layout contract', () => {
    // Rule: .ai/specs/2026-07-14-cockpit-ui-redesign.md § Mobile (layout contract).
    it('is exactly one viewport tall and never scrolls the document', () => {
      renderShell()
      const shell = document.querySelector('[data-slot="app-shell"]') as HTMLElement
      // h-dvh, not h-screen: 100vh ignores mobile browser chrome.
      expect(shell.className).toContain('h-dvh')
      expect(shell.className).not.toContain('h-screen')
      expect(shell.className).toContain('overflow-hidden')
    })

    // Rule: .ai/specs/2026-07-14-cockpit-ui-redesign.md § Mobile (layout contract).
    it('makes the main region the only scroller, and contains its overscroll', () => {
      renderShell()
      const main = screen.getByRole('main')
      expect(main.className).toContain('overflow-y-auto')
      expect(main.className).toContain('overscroll-contain')
      expect(main.hasAttribute('data-session-layout')).toBe(false)
    })

    it('keeps main scrollable on a Session URL when no session layout owner mounts (e.g. UnknownProjectRoute)', () => {
      renderShell('/p/missing/tasks/run-1')
      const main = screen.getByRole('main')
      expect(main.hasAttribute('data-session-layout')).toBe(false)
      expect(main.className).toContain('overflow-y-auto')
      expect(main.className).toContain('overscroll-contain')
      expect(main.className).not.toContain('overflow-hidden')
    })

    it('locks main overflow only while a mounted session layout owns Session and restores scrolling across redirects', () => {
      function RedirectButtons() {
        const navigate = useNavigate()
        const { pathname } = useLocation()
        useSessionLayoutOwner(routeOwnsScrollArrival(pathname))
        return (
          <>
            <button type="button" onClick={() => navigate('/p/cezar/tasks/run-1/report?path=a.html')}>
              open report
            </button>
            <button type="button" onClick={() => navigate('/p/cezar/tasks/run-1/files?path=a.html', { replace: true })}>
              replace with files
            </button>
          </>
        )
      }
      renderShell('/p/cezar/tasks/run-1', {}, <RedirectButtons />)
      const main = screen.getByRole('main')
      expect(main.hasAttribute('data-session-layout')).toBe(true)
      expect(main.className).toContain('overflow-hidden')
      expect(main.className).not.toContain('overflow-y-auto')

      fireEvent.click(screen.getByRole('button', { name: 'open report' }))
      expect(main.hasAttribute('data-session-layout')).toBe(false)
      expect(main.className).toContain('overflow-y-auto')
      expect(main.className).not.toContain('overflow-hidden')

      fireEvent.click(screen.getByRole('button', { name: 'replace with files' }))
      expect(screen.getByTestId('location').textContent).toBe('/p/cezar/tasks/run-1/files')
      expect(main.hasAttribute('data-session-layout')).toBe(false)
      expect(main.className).toContain('overflow-y-auto')
      expect(main.className).toContain('overscroll-contain')
      expect(main.className).not.toContain('overflow-hidden')
    })

    // Rule: Touch and phone rules (styles/accessibility.css): chrome clears the safe-area insets.
    it('pads for safe areas and lets the keyboard reserve the composer row', () => {
      renderShell()
      const shell = document.querySelector('[data-slot="app-shell"]') as HTMLElement
      expect(shell.className).toContain('pl-[env(safe-area-inset-left)]')

      const bar = document.querySelector('[data-slot="mobile-top-bar"]') as HTMLElement
      expect(bar.className).toContain('pt-[env(safe-area-inset-top)]')

      // The composer row keeps the home-indicator gutter while empty, and yields to the
      // published keyboard inset when that obstruction is taller.
      const composer = document.querySelector('[data-slot="composer-row"]') as HTMLElement
      expect(composer.className).toContain(
        'pb-[max(env(safe-area-inset-bottom),var(--kb,0px))]',
      )
    })
  })

  describe('banner slot', () => {
    const bannerSlot = () => document.querySelector('[data-slot="banner-slot"]')

    it('renders nothing when no banner is passed', () => {
      renderShell()
      expect(bannerSlot()).toBeNull()
    })

    it('renders the banner above the routed view', () => {
      renderShell('/', { banner: <p>promo</p> })
      expect(screen.getByText('promo')).not.toBeNull()
    })

    // The regression guard for the #391 QA defect: the banner first shipped as `sticky top-0
    // z-10` *inside* `main`, where routed views' own `sticky top-0` headers (z-10 and z-20) sit
    // later in the DOM and painted over it — the banner vanished on scroll and its dismiss
    // button stopped being clickable on every route. Keeping the slot a sibling of the scroller
    // is what makes that unrepresentable; nesting it back inside `main` fails here.
    it('is a peer of the scroller, not a child of it, so route headers cannot paint over it', () => {
      renderShell('/', { banner: <p>promo</p> })
      const slot = bannerSlot() as HTMLElement
      const main = screen.getByRole('main')

      expect(main.contains(slot)).toBe(false)
      expect(slot.parentElement).toBe(main.parentElement)
    })
  })
})

import { signalOf, waits } from '@/test/project-switch.testkit'
import { bundledNavigation } from '@/test/navigation.testkit'
import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AppShell, type AppShellProps } from '@/components/app-shell'
import { ThemeProvider } from '@/components/theme-provider'
import type { MobileProjectNav } from '@/components/mobile-projects'

const insets = vi.hoisted(() => ({ bottom: 0 }))
vi.mock('@/lib/keyboard-inset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/keyboard-inset')>()),
  useViewportInsets: () => ({ top: 0, bottom: insets.bottom }),
  useKeyboardOpen: () => insets.bottom > 80,
}))

const NOW = Date.UTC(2026, 11, 25, 12)
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

beforeEach(() => {
  insets.bottom = 0
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const projects: MobileProjectNav = {
  projects: [
    { id: 'cezarion', name: 'Cezarion', root: '/r/c', addedAt: '2026-07-01T00:00:00.000Z', lastOpenedAt: '2026-07-01T00:00:00.000Z', source: 'local', status: 'ok', branch: 'main' },
    { id: 'other', name: 'Other', root: '/r/o', addedAt: '2026-07-01T00:00:00.000Z', lastOpenedAt: '2026-07-01T00:00:00.000Z', source: 'local', status: 'ok', branch: 'main' },
  ],
  signals: new Map([
    ['cezarion', { needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0 }],
    ['other', { needsYou: 7, failedUnread: 0, inMotion: 0, finishedUnread: 0 }],
  ]),
}

function renderShell(entry: string, props: Partial<AppShellProps> = {}) {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <AppShell navigation={bundledNavigation()} mobileProjects={projects} {...props}><p>route</p></AppShell>
      </MemoryRouter>
    </ThemeProvider>,
  )
}

const decisions = (count: number): AppShellProps['stationData'] => ({
  counts: { needsYou: count, failedUnread: 0, inMotion: 0, finishedUnread: 0 },
  signal: { needsYou: count, failedUnread: 0, inMotion: 0, finishedUnread: 0 },
  decisions: Array.from({ length: count }, (_, index) => ({ key: String(index), task: String(index), title: 'Ask', kind: 'Permission', since: minutesAgo(5), askedAt: minutesAgo(1) })),
  waitingTaskIds: [],
})

const tabBar = () => document.querySelector('[data-slot="mobile-tab-bar"]')
const floating = () => document.querySelector('[data-slot="mobile-new-task"]')

describe('AppShell mobile tab bar (#621)', () => {
  it('renders the tab bar in the composer row on list routes', () => {
    renderShell('/p/cezarion/')
    const row = document.querySelector('[data-slot="composer-row"]')!
    expect(row.contains(tabBar())).toBe(true)
  })

  it('counts the current project on Tower', () => {
    renderShell('/p/cezarion/', { stationData: decisions(2) })
    expect(tabBar()!.querySelector('[data-tab="/needs-you"]')?.getAttribute('href')).toBe('/p/cezarion/needs-you')
    expect(tabBar()!.querySelector('[data-slot="station-count"][data-tone="amber"]')!.textContent).toBe('2· 5m')
  })

  it.each(['/needs-you', '/working', '/finished', '/tools', '/settings/global/projects'])(
    'counts every project on Tower and keeps workspace tabs on the global route %s (hearsay-tools/squawk#4882, hearsay-tools/squawk#5453)',
    (entry) => {
      renderShell(entry, { workspaceCounts: { needsYou: 2 }, stationData: decisions(9) })
      const needs = tabBar()!.querySelector('[data-tab="/needs-you"]')!
      const working = tabBar()!.querySelector('[data-tab="/working"]')!
      const finished = tabBar()!.querySelector('[data-tab="/finished"]')!
      expect(needs.getAttribute('href')).toBe('/needs-you')
      expect(working.getAttribute('href')).toBe('/working')
      expect(finished.getAttribute('href')).toBe('/finished')
      expect(needs.querySelector('[data-slot="station-count"]')?.textContent).toBe('9· 5m')
    },
  )

  it.each([
    { count: 0, other: signalOf(), badge: null },
    { count: 1, other: waits(5), badge: '1· 5m' },
  ])('shows $count Tower decisions on Tools when the workspace navigation count is zero', ({ count, other, badge }) => {
    renderShell('/tools', {
      mobileProjects: { ...projects, signals: new Map([['cezarion', signalOf()], ['other', other]]) },
      workspaceCounts: { needsYou: 0 },
      stationData: decisions(count),
    })
    const tower = tabBar()!.querySelector('[data-tab="/needs-you"]')!
    expect(tower.getAttribute('href')).toBe('/needs-you')
    expect(tower.querySelector('[data-slot="station-count"]')?.textContent ?? null).toBe(badge)
    expect(tabBar()!.querySelector('[data-tab="/working"]')!.getAttribute('href')).toBe('/working')
  })

  it.each(['/tools', '/tools/'])('lights Ground, with its indicator, on Workspace Tools at %s (hearsay-tools/squawk#5006)', (entry) => {
    renderShell(entry)
    const ground = tabBar()!.querySelector('[data-tab="ground"]')!
    expect(ground.getAttribute('aria-current')).toBe('page')
    expect(ground.querySelector('[data-slot="mobile-tab-indicator"]')).not.toBeNull()
    expect(tabBar()!.querySelectorAll('[data-slot="mobile-tab-indicator"]')).toHaveLength(1)
  })

  it('keeps the Working and Finished tabs on the project list on a project route', () => {
    renderShell('/p/cezarion/working')
    expect(tabBar()!.querySelector('[data-tab="/needs-you"]')!.getAttribute('href')).toBe('/p/cezarion/needs-you')
    expect(tabBar()!.querySelector('[data-tab="/working"]')!.getAttribute('href')).toBe('/p/cezarion/working')
    expect(tabBar()!.querySelector('[data-tab="/finished"]')!.getAttribute('href')).toBe('/p/cezarion/finished')
  })

  it('gates the GitHub tab on the forge', () => {
    renderShell('/p/cezarion/', { forgeAvailable: false })
    expect(tabBar()!.querySelector('[data-tab="/github"]')).toBeNull()
    expect(tabBar()!.querySelectorAll('[data-tab]')).toHaveLength(4)
  })

  it.each(['/p/cezarion/tasks/abc', '/p/cezarion/tasks/abc/changes', '/p/cezarion/tasks/abc/files', '/p/cezarion/tasks/abc/commits/abc123'])(
    'hides the tab bar on pushed route %s',
    (entry) => {
      renderShell(entry)
      expect(tabBar()).toBeNull()
    },
  )

  it.each(['/p/cezarion/git?view=repo', '/p/cezarion/git/not-landed', '/p/cezarion/git/cleanup', '/p/cezarion/git/branches'])(
    'keeps the tab bar on the Git section screen %s (hearsay-tools/squawk#4915)',
    (entry) => {
      renderShell(entry)
      expect(tabBar()).not.toBeNull()
    },
  )

  it.each(['/p/cezarion/git', '/p/cezarion/git/commits/abc123'])(
    'keeps Ground active on the Git list and its commit detail at %s', (entry) => {
      renderShell(entry)
      expect(tabBar()?.querySelector('[data-tab="ground"]')?.getAttribute('aria-current')).toBe('page')
    },
  )

  it('keeps them on the tasks overview, which is a list', () => {
    renderShell('/p/cezarion/tasks')
    expect(tabBar()).not.toBeNull()
  })

  it('hides the tab bar while the on-screen keyboard is open', () => {
    insets.bottom = 300
    renderShell('/p/cezarion/')
    expect(tabBar()).toBeNull()
    // The row itself stays: it is what lifts the composer by --kb.
    expect(document.querySelector('[data-slot="composer-row"]')).not.toBeNull()
  })

  // New task is in each task list's own header: nothing floats over the rows at any scroll position.
  it.each(['/p/cezarion/needs-you', '/working', '/finished', '/p/cezarion/new', '/p/cezarion/working', '/p/cezarion/finished', '/p/cezarion/git', '/p/cezarion/settings', '/needs-you', '/tools'])(
    'keeps the tab bar and floats no New task button over %s',
    (entry) => {
      renderShell(entry)
      expect(tabBar()).not.toBeNull()
      expect(floating()).toBeNull()
      expect(document.querySelector('[data-slot="composer-row"] a[href$="/new"]')).toBeNull()
      expect(document.querySelector('[data-slot="main"]')?.className).not.toContain('max-md:pb-24')
    },
  )
})

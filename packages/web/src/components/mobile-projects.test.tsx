import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { AppShell } from '@/components/app-shell'
import { menuButtonLabel, type MobileProjectNav } from '@/components/mobile-projects'
import { scopedSignal } from '@/lib/signal-scope'
import { ThemeProvider } from '@/components/theme-provider'
import type { ProjectSignal } from '@/lib/project-signal'

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const project = (id: string, name = id): ProjectListEntry => ({
  id,
  name,
  root: `/home/me/${id}`,
  addedAt: '2026-07-01T00:00:00.000Z',
  lastOpenedAt: '2026-07-20T12:00:00.000Z',
  source: 'local',
  status: 'ok',
  branch: 'main',
})

const signal = (overrides: Partial<ProjectSignal> = {}): ProjectSignal => ({
  needsYou: 0,
  failedUnread: 0,
  inMotion: 0,
  finishedUnread: 0,
  ...overrides,
})

const PROJECTS = ['cezarion', 'toolkit-dev', 'api-platform', 'mvp-harbor', 'ops-monitor'].map((id) => project(id))
const SIGNALS = new Map<string, ProjectSignal>([
  ['cezarion', signal({ needsYou: 1, inMotion: 3, finishedUnread: 1 })],
  ['toolkit-dev', signal({ needsYou: 1, inMotion: 2 })],
  ['api-platform', signal({ failedUnread: 1 })],
  ['mvp-harbor', signal({ finishedUnread: 1 })],
])

const nav = (overrides: Partial<MobileProjectNav> = {}): MobileProjectNav => ({
  projects: PROJECTS,
  signals: SIGNALS,
  ...overrides,
})

function Probe(): ReactNode {
  return <span data-testid="location">{useLocation().pathname}</span>
}

// The current project's row carries the shared project menu (#621), which reads health, the
// registry and runs from the query cache. Seeded, never fetched: a pending fetch stays pending.
function renderShell(entry: string, mobileProjects: MobileProjectNav | null, props: Partial<React.ComponentProps<typeof AppShell>> = {}, localHandoff = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(queryKeys.health, { bootProject: 'cezarion', repo: { name: 'cezarion', root: '/home/me/cezarion', branch: 'main' }, capabilities: { localHandoff } })
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'cezarion', projects: PROJECTS })
  client.setQueryData(queryKeys.runs.list(), [])
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <AppShell repo={{ name: 'cezarion', branch: 'main' }} version="0.14.9" mobileProjects={mobileProjects} {...props}>
            <Probe />
          </AppShell>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  )
}

const menuButton = () => screen.getByRole('button', { name: /^Open projects/ })
const drawer = () => document.querySelector('[data-slot="mobile-nav-drawer"]') as HTMLElement
const rows = () => [...drawer().querySelectorAll<HTMLElement>('[data-slot="drawer-project"]')]
/** The attention badge as `[tone:count, dot tone]`; empty where it draws nothing. */
const badge = (root: Element) => {
  const count = root.querySelector('[data-slot="attention-count"]')
  const dot = root.querySelector('[data-slot="attention-dot"]')
  return [
    ...(count ? [`${count.getAttribute('data-signal-tone')}:${count.textContent}`] : []),
    ...(dot ? [`dot:${dot.getAttribute('data-signal-tone')}`] : []),
  ]
}

describe('menu button scope / menuButtonLabel', () => {
  it('sums every project but the current one, all four counts', () => {
    expect(scopedSignal(nav(), { kind: 'drawer', except: 'cezarion' })).toEqual({ needsYou: 1, failedUnread: 1, inMotion: 2, finishedUnread: 1 })
    // A global route has no current project, so every project is elsewhere.
    expect(scopedSignal(nav(), { kind: 'drawer', except: null })).toEqual({ needsYou: 2, failedUnread: 1, inMotion: 5, finishedUnread: 2 })
  })

  it('is unknown, not zero, until the runs index has loaded', () => {
    expect(scopedSignal(nav({ signals: null }), { kind: 'drawer', except: 'cezarion' })).toBeNull()
    expect(scopedSignal(null, { kind: 'drawer', except: 'cezarion' })).toBeNull()
  })

  it('spells the aggregate out, and says plain "Open projects" when all four are zero', () => {
    expect(menuButtonLabel(signal({ needsYou: 1, failedUnread: 1, inMotion: 2, finishedUnread: 1 }))).toBe(
      'Open projects. Elsewhere: 1 needs you, 1 failed, 2 working, 1 finished',
    )
    expect(menuButtonLabel(signal())).toBe('Open projects')
    expect(menuButtonLabel(null)).toBe('Open projects')
  })
})

describe('mobile top bar', () => {
  it('keeps the project button and search in the top bar', () => {
    renderShell('/p/cezarion/', nav())
    const bar = document.querySelector('[data-slot="mobile-top-bar"]') as HTMLElement
    expect(within(bar).getByRole('button', { name: 'Search' })).toBeTruthy()
    const picker = within(bar).getByRole('button', { name: 'Switch project: cezarion' })
    expect(picker.textContent).toContain('cezarion')
    expect(picker.textContent).toContain('main')
  })

  it('puts the OTHER projects’ most urgent count and the next state’s dot on the menu button, and spells all four out (hearsay-tools/squawk#4882)', () => {
    renderShell('/p/cezarion/', nav())
    const button = menuButton()
    expect(button.getAttribute('aria-label')).toBe('Open projects. Elsewhere: 1 needs you, 1 failed, 2 working, 1 finished')
    expect(badge(button)).toEqual(['amber:1', 'dot:red'])
    // Both parts hang on the menu icon itself, not on a wide button's far edge, so they cannot
    // float toward the project avatar (hearsay-tools/squawk#4945). The geometry, under every
    // density, resolves in mobile-projects.e2e.ts.
    const icon = button.querySelector('[data-slot="mobile-menu-icon"]') as HTMLElement
    expect(icon.querySelector('svg')).not.toBeNull()
    expect(icon.querySelector('[data-slot="attention-count"]')?.className).toContain('-right-[20px]')
    expect(icon.querySelector('[data-slot="attention-dot"]')?.className).toContain('-right-[16px]')
    expect(icon.querySelector('[data-slot="attention-dot"]')?.className).toContain('top-[13px]')
    expect(button.className.split(' ')).toContain('w-[44px]')
    expect(button.className).not.toContain('w-[64px]')
  })

  it('caps the menu button counter at 9+', () => {
    const big = new Map<string, ProjectSignal>([['toolkit-dev', signal({ needsYou: 12, failedUnread: 30, inMotion: 99, finishedUnread: 10 })]])
    renderShell('/p/cezarion/', nav({ signals: big }))
    expect(badge(menuButton())).toEqual(['amber:9+', 'dot:red'])
  })

  it('carries no badge and a plain label while activity is unknown or nothing is elsewhere', () => {
    renderShell('/p/cezarion/', nav({ signals: null }))
    expect(menuButton().getAttribute('aria-label')).toBe('Open projects')
    expect(badge(menuButton())).toEqual([])
    cleanup()
    renderShell('/p/cezarion/', nav({ projects: [PROJECTS[0]!] }))
    expect(menuButton().getAttribute('aria-label')).toBe('Open projects')
  })

  it('never puts a count on the project button', () => {
    renderShell('/p/cezarion/', nav())
    const picker = document.querySelector('[data-slot="mobile-project-picker"]') as HTMLElement
    expect(badge(picker)).toEqual([])
    expect(picker.textContent).not.toMatch(/\d/)
  })
})

describe('mobile drawer', () => {
  it('opens on the identity row and one row per project', () => {
    renderShell('/p/cezarion/', nav())
    fireEvent.click(menuButton())
    const identity = drawer().querySelector('[data-slot="drawer-identity"]') as HTMLElement
    expect(identity.textContent).toContain(`Squawk`)
    expect(identity.textContent).toContain('v0.14.9')
    expect(within(identity).getByRole('button', { name: 'Close menu' })).toBeTruthy()

    expect(rows().map((row) => row.getAttribute('data-project-id'))).toEqual(PROJECTS.map((entry) => entry.id))
    // The 64px row height (which a stray `flex-1` once collapsed to 40px) is measured in mobile-projects.e2e.ts.
    const version = identity.querySelector('[data-slot="drawer-version"]') as HTMLElement
    expect(version.getAttribute('title')).toBe('v0.14.9')
  })

  it('marks the current project, and shows each row’s badge and full state words', () => {
    renderShell('/p/cezarion/', nav())
    fireEvent.click(menuButton())
    const [current, toolkit, failed, finished, idle] = rows() as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    expect(current.getAttribute('aria-current')).toBe('page')
    expect(toolkit.getAttribute('aria-current')).toBeNull()

    expect(badge(current)).toEqual(['amber:1', 'dot:violet'])
    expect(badge(failed)).toEqual(['red:1'])
    expect(badge(idle)).toEqual([])

    const words = (row: HTMLElement) => [...row.querySelectorAll('[data-tone]')].map((el) => `${el.getAttribute('data-tone')}:${el.textContent}`)
    expect(words(current)).toEqual(['amber:1 needs you', 'violet:3 working', 'green:1 finished'])
    expect(words(failed)).toEqual(['red:1 failed'])
    expect(words(finished)).toEqual(['green:1 finished'])
    expect(idle.querySelector('[data-slot="drawer-project-state"]')?.textContent).toBe('idle')
    // The words' text inks hold 4.5:1 on the selected row in both themes: mobile-projects.e2e.ts.
  })

  it('says the activity is unknown rather than idle before the index loads', () => {
    renderShell('/p/cezarion/', nav({ signals: null }))
    fireEvent.click(menuButton())
    expect(rows()[1]!.querySelector('[data-slot="drawer-project-state"]')?.textContent).toBe('activity unknown')
  })

  it('opens a project on tap and closes the drawer', async () => {
    renderShell('/p/cezarion/', nav())
    fireEvent.click(menuButton())
    fireEvent.click(rows()[1]!)
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/p/toolkit-dev/'))
    await waitFor(() => expect(drawer()).toBeNull())
  })

  it('shows All projects and Add project with the capability off, even for one project', () => {
    renderShell('/p/cezarion/', nav({ projects: [PROJECTS[0]!] }))
    fireEvent.click(menuButton())
    expect(within(drawer()).getByRole('link', { name: 'All projects · task overview' }).getAttribute('href')).toBe('/tasks')
    expect(within(drawer()).getByRole('button', { name: 'Add project' })).toBeTruthy()
  })

  it('keeps Global settings and the theme cycle at the bottom', () => {
    renderShell('/p/cezarion/', nav())
    fireEvent.click(menuButton())
    const global = drawer().querySelector('[data-slot="drawer-global"]') as HTMLElement
    expect(within(global).getByRole('link', { name: 'Global settings' }).getAttribute('href')).toBe('/settings/global/appearance')
    const theme = within(global).getByRole('button', { name: /^Theme:/ })
    // The test provider starts on dark; the row cycles like the toggle does (dark → system).
    expect(theme.textContent).toBe('Theme · Dark')
    fireEvent.click(theme)
    expect(theme.textContent).toBe('Theme · System')
  })

  it('shares the current project task list without desktop nav and New task chrome (#811)', () => {
    renderShell('/p/cezarion/', nav(), { taskQuickList: <a href="/p/cezarion/tasks/x">A task</a> })
    fireEvent.click(menuButton())
    expect(drawer().querySelector('[data-slot="sidebar-content"]')).toBeNull()
    expect(within(drawer()).queryByRole('navigation', { name: 'Main' })).toBeNull()
    expect(within(drawer()).getByRole('link', { name: 'A task' }).getAttribute('href')).toBe('/p/cezarion/tasks/x')
    expect(within(drawer()).queryByRole('link', { name: /New task/ })).toBeNull()
  })

  describe('Tools row', () => {
    const tools = () => drawer().querySelector('[data-slot="drawer-tools"]') as HTMLElement

    it('opens /tools directly and closes the drawer', async () => {
      renderShell('/p/cezarion/', nav(), { toolsStatus: { blocked: false, note: null } })
      fireEvent.click(menuButton())
      expect(tools().getAttribute('href')).toBe('/tools')
      fireEvent.click(tools())
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/tools'))
      await waitFor(() => expect(drawer()).toBeNull())
    })

    it('carries the amber dot only when something blocks starting a task', () => {
      renderShell('/p/cezarion/', nav(), { toolsStatus: { blocked: true, note: null } })
      fireEvent.click(menuButton())
      const dot = tools().querySelector('[data-slot="drawer-tools-dot"]')
      expect(dot).not.toBeNull()
      expect(tools().getAttribute('aria-label')).toBe('Tools, needs setup')
      cleanup()
      renderShell('/p/cezarion/', nav(), { toolsStatus: { blocked: false, note: null } })
      fireEvent.click(menuButton())
      expect(tools().querySelector('[data-slot="drawer-tools-dot"]')).toBeNull()
      expect(tools().hasAttribute('aria-label')).toBe(false)
    })

    it('still announces the forge note when the row is blocked and labelled', () => {
      renderShell('/p/cezarion/', nav(), { toolsStatus: { blocked: true, note: 'No GitHub remote detected — the GitHub tab is hidden.' } })
      fireEvent.click(menuButton())
      const note = tools().querySelector('[data-slot="drawer-tools-note"]')!
      expect(tools().getAttribute('aria-label')).toBe('Tools, needs setup')
      expect(note.id).not.toBe('')
      expect(tools().getAttribute('aria-describedby')).toBe(note.id)
    })

    it('shows the forge note as the row’s second line, and only when there is one', () => {
      renderShell('/p/cezarion/', nav(), { toolsStatus: { blocked: false, note: 'No GitHub remote detected — the GitHub tab is hidden.' } })
      fireEvent.click(menuButton())
      expect(tools().querySelector('[data-slot="drawer-tools-note"]')?.textContent).toBe('No GitHub remote detected — the GitHub tab is hidden.')
      cleanup()
      renderShell('/p/cezarion/', nav(), { toolsStatus: { blocked: false, note: null } })
      fireEvent.click(menuButton())
      expect(tools().querySelector('[data-slot="drawer-tools-note"]')).toBeNull()
    })

    it('renders no row before health has answered', () => {
      renderShell('/p/cezarion/', nav())
      fireEvent.click(menuButton())
      expect(drawer().querySelector('[data-slot="drawer-tools"]')).toBeNull()
    })
  })

  describe('current project menu', () => {
    const trigger = () => within(document.querySelector('[data-slot="drawer-project-current"]') as HTMLElement).getByRole('button', { name: 'Project menu' })
    const open = () => fireEvent.pointerDown(trigger(), { button: 0, ctrlKey: false })

    it('puts a … beside the current row only, never inside its link', () => {
      renderShell('/p/cezarion/', nav())
      fireEvent.click(menuButton())
      expect(document.querySelectorAll('[data-slot="project-menu-trigger"]')).toHaveLength(1)
      expect(rows()[0]!.contains(trigger())).toBe(false)
      expect(rows()[0]!.parentElement).toBe(trigger().parentElement)
    })

    it('opens the shared menu: Mark all read, Open in, Copy path, Project settings', async () => {
      renderShell('/p/cezarion/', nav())
      fireEvent.click(menuButton())
      open()
      expect(await screen.findByRole('menuitem', { name: /Mark all read/ })).toBeTruthy()
      expect(screen.getByRole('menuitem', { name: /Open in/ })).toBeTruthy()
      expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy()
      expect(screen.getByRole('menuitem', { name: 'Project settings' }).getAttribute('href')).toBe('/p/cezarion/settings')
    })

    it('keeps the same localHandoff gate: no host actions remotely', async () => {
      renderShell('/p/cezarion/', nav(), {}, false)
      fireEvent.click(menuButton())
      open()
      await screen.findByRole('menuitem', { name: /Mark all read/ })
      expect(screen.queryByRole('menuitem', { name: 'Copy path' })).toBeNull()
      expect(screen.queryByRole('menuitem', { name: /Open in/ })).toBeNull()
      expect(screen.getByRole('menuitem', { name: 'Project settings' })).toBeTruthy()
    })

    it('closes the drawer when Project settings navigates', async () => {
      renderShell('/p/cezarion/', nav())
      fireEvent.click(menuButton())
      open()
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Project settings' }))
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/p/cezarion/settings'))
      await waitFor(() => expect(drawer()).toBeNull())
    })
  })

  it('renders without project data, keeping identity and global rows', () => {
    renderShell('/settings/global', null, { repo: null })
    fireEvent.click(menuButton())
    expect(rows()).toHaveLength(0)
    expect(within(drawer()).getByRole('button', { name: 'Close menu' })).toBeTruthy()
    expect(within(drawer()).getByRole('link', { name: 'Global settings' })).toBeTruthy()
  })
})

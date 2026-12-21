import { bundledNavigation } from '@/test/navigation.testkit'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectScope } from '@/api/project-scope-context'
import { AppShell, type AppShellProps } from '@/components/app-shell'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { ThemeProvider } from '@/components/theme-provider'

/**
 * Guards for the shell's chrome that no other shell test pins: the props that reach the desktop
 * breadcrumb, the sidebar slots, the update footer and drawer row, the mobile title and the tab
 * bar's More sheet. They pin today's output so the AppShell split (hearsay-tools/cezarion#1774)
 * cannot drop a prop on the way down without a test noticing.
 */

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

function renderShell(entry: string, props: Partial<AppShellProps> = {}) {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <AppShell {...props}><p>route</p></AppShell>
      </MemoryRouter>
    </ThemeProvider>,
  )
}

const projects: MobileProjectNav = {
  projects: [
    { id: 'cezarion', name: `Squawk`, root: '/r/c', addedAt: '2026-07-01T00:00:00.000Z', lastOpenedAt: '2026-07-01T00:00:00.000Z', source: 'local', status: 'ok', branch: 'main' },
  ],
  signals: new Map([['cezarion', { needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0 }]]),
}

/** Prints the project scope the shell gives the task list slot. */
function ScopeProbe() {
  const { projectId, apiBase } = useProjectScope()
  return <span data-testid="scope">{`${projectId} ${apiBase}`}</span>
}

const slot = (name: string, root: ParentNode = document) => root.querySelector(`[data-slot="${name}"]`) as HTMLElement | null
const sidebar = () => slot('sidebar') as HTMLElement
const openDrawer = () => fireEvent.click(screen.getByRole('button', { name: /^Open projects/ }))
const drawer = () => slot('mobile-nav-drawer')

describe('desktop breadcrumb', () => {
  it('prefers the breadcrumb prop over the repo chip', () => {
    renderShell('/p/demo/skills', {
      repo: { name: 'demo', branch: 'main' },
      breadcrumb: { project: 'Workspace', page: 'Tasks / Fix', branch: 'Isolated worktree' },
    })
    const breadcrumb = slot('desktop-breadcrumb')?.textContent
    for (const part of ['Workspace', 'Tasks / Fix', 'Isolated worktree']) expect(breadcrumb).toContain(part)
    expect(breadcrumb).not.toContain('demo')
  })

  it('falls back to the repo for a breadcrumb that names no project or branch', () => {
    renderShell('/p/demo/skills', { repo: { name: 'demo', branch: 'main' }, breadcrumb: { project: null, page: 'Skills' } })
    const breadcrumb = slot('desktop-breadcrumb')?.textContent
    for (const part of ['demo', 'Skills', 'main']) expect(breadcrumb).toContain(part)
  })

  it.each(['/needs-you', '/working', '/finished', '/tools', '/settings/global/projects'])('names no project and no branch from the repo on the global route %s', (entry) => {
    renderShell(entry, { navigation: bundledNavigation(), repo: { name: 'demo', branch: 'main' }, breadcrumb: { project: 'Workspace', page: 'Working' } })
    expect(slot('desktop-breadcrumb')?.textContent).toBe('Workspace/Working')
  })

  it.each(['/p/demo/', '/p/demo/new'])('has one height and gutter on %s', (entry) => {
    renderShell(entry)
    expect(slot('desktop-breadcrumb')?.className).toContain('h-16')
    expect(slot('desktop-breadcrumb')?.className).toContain('px-9')
  })

  it('names the active view, and Cezarion where no view is active', () => {
    renderShell('/p/demo/skills')
    expect(slot('desktop-breadcrumb')?.textContent).toBe('Skills')
    cleanup()
    renderShell('/p/demo/new')
    expect(slot('desktop-breadcrumb')?.textContent).toBe(`Squawk`)
  })
})

describe('mobile top bar title', () => {
  it('keeps the route title beside a repo on project routes', () => {
    renderShell('/p/demo/skills', { repo: { name: 'demo', branch: 'main' } })
    const bar = slot('mobile-top-bar') as HTMLElement
    expect(slot('mobile-project-picker', bar)?.textContent).toContain('demo')
    expect(slot('mobile-project-picker', bar)?.textContent).toContain('main')
    expect(slot('mobile-workspace-scope', bar)).toBeNull()
    const title = slot('mobile-route-title', bar)
    expect(title?.textContent).toBe('Skills')
    expect(title?.className).toContain('sr-only')
  })

  it('renders no title beside a repo on a project route where no view is active', () => {
    renderShell('/p/demo/new', { repo: { name: 'demo', branch: 'main' } })
    const bar = slot('mobile-top-bar') as HTMLElement
    expect(slot('mobile-project-picker', bar)?.textContent).toContain('demo')
    expect(slot('mobile-route-title', bar)).toBeNull()
  })

  it.each([
    ['/needs-you', 'Needs you'],
    ['/working', 'Working'],
    ['/finished', 'Finished'],
    ['/tools', 'Tools'],
    ['/settings/global/projects', 'Settings'],
    ['/Settings/Global/projects', 'Settings'],
  ])('shows workspace scope instead of repo and branch on global route %s', (entry, expectedTitle) => {
    renderShell(entry, { navigation: bundledNavigation(), repo: { name: 'demo', branch: 'main' } })
    const bar = slot('mobile-top-bar') as HTMLElement
    expect(slot('mobile-project-picker', bar)).toBeNull()
    expect(bar.textContent).not.toContain('demo')
    expect(bar.textContent).not.toContain('main')
    const scope = slot('mobile-workspace-scope', bar)
    expect(scope?.textContent).toContain('Workspace')
    const title = slot('mobile-route-title', bar)
    expect(title?.textContent).toBe(expectedTitle)
    expect(title?.className).not.toContain('sr-only')
    // The rail switches projects: the sidebar offers no one project's shortcuts (hearsay-tools/squawk#4947).
    expect(sidebar().textContent).not.toContain('Project shortcuts')
  })

  it('uses breadcrumb scope and page label on global routes when supplied', () => {
    renderShell('/settings/global/projects', {
      repo: { name: 'demo', branch: 'main' },
      breadcrumb: { project: 'Workspace', page: 'Settings / Projects' },
    })
    const bar = slot('mobile-top-bar') as HTMLElement
    expect(slot('mobile-project-picker', bar)).toBeNull()
    expect(slot('mobile-workspace-scope', bar)?.textContent).toContain('Workspace')
    expect(slot('mobile-route-title', bar)?.textContent).toBe('Settings / Projects')
  })
})

describe('desktop sidebar slots', () => {
  it('renders the project header, session scope and view sidebar in place of their defaults', () => {
    renderShell('/', {
      repo: { name: 'demo', branch: 'main' },
      projectHeader: <span data-testid="project-header">header</span>,
      sessionScope: <span data-testid="session-scope">scope</span>,
      sidebarList: <span data-testid="view-sidebar">view</span>,
      taskQuickList: <span data-testid="quick-list">quick</span>,
    })
    for (const id of ['project-header', 'session-scope', 'view-sidebar']) {
      expect(sidebar().querySelector(`[data-testid="${id}"]`)).not.toBeNull()
    }
    expect(sidebar().querySelector('[data-testid="quick-list"]')).toBeNull()
  })

  it('scopes the task list to the displayed project in the sidebar and the drawer', () => {
    renderShell('/p/cezarion/', { sidebarProjectId: 'other', taskQuickList: <ScopeProbe /> })
    expect(sidebar().querySelector('[data-testid="scope"]')?.textContent).toBe('other /api/v1/p/other')
    openDrawer()
    expect(drawer()?.querySelector('[data-testid="scope"]')?.textContent).toBe('other /api/v1/p/other')
  })

  it('hides the Needs you count when zero', () => {
    renderShell('/p/demo/skills', { projectCounts: { needsYou: 2 } })
    expect(slot('count', sidebar())).not.toBeNull()
    cleanup()
    renderShell('/p/demo/skills', { projectCounts: { needsYou: 0 } })
    expect(slot('count', sidebar())).toBeNull()
  })
})

describe('mobile tab bar More sheet', () => {
  const openMore = () => fireEvent.click(document.querySelector('[data-tab="more"]') as HTMLElement)

  it('names the registry project, else the repo', () => {
    renderShell('/p/cezarion/', { mobileProjects: projects, repo: { name: 'repo-name', branch: 'main' } })
    openMore()
    expect(slot('more-project')?.textContent).toBe(`Squawk`)
    cleanup()
    renderShell('/p/cezarion/', { repo: { name: 'repo-name', branch: 'main' } })
    openMore()
    expect(slot('more-project')?.textContent).toBe('repo-name')
  })
})

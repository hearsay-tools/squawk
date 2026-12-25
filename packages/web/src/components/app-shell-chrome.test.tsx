import { bundledNavigation } from '@/test/navigation.testkit'
import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectScope } from '@/api/project-scope-context'
import { AppShell, type AppShellProps } from '@/components/app-shell'
import { ThemeProvider } from '@/components/theme-provider'

/**
 * Guards for the shell's chrome that no other shell test pins: the props that reach the desktop
 * breadcrumb, the sidebar slots and the update footer. They pin today's output so the AppShell split (hearsay-tools/cezarion#1774)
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

/** Prints the project scope the shell gives the task list slot. */
function ScopeProbe() {
  const { projectId, apiBase } = useProjectScope()
  return <span data-testid="scope">{`${projectId} ${apiBase}`}</span>
}

const slot = (name: string, root: ParentNode = document) => root.querySelector(`[data-slot="${name}"]`) as HTMLElement | null
const sidebar = () => slot('sidebar') as HTMLElement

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

describe('desktop sidebar slots', () => {
  it('renders the project header and session scope in place of their defaults, above the task list', () => {
    renderShell('/', {
      repo: { name: 'demo', branch: 'main' },
      projectHeader: <span data-testid="project-header">header</span>,
      sessionScope: <span data-testid="session-scope">scope</span>,
      taskQuickList: <span data-testid="quick-list">quick</span>,
    })
    for (const id of ['project-header', 'session-scope', 'quick-list']) {
      expect(sidebar().querySelector(`[data-testid="${id}"]`)).not.toBeNull()
    }
  })

  it('scopes the task list to the displayed project in the sidebar', () => {
    renderShell('/p/cezarion/', { sidebarProjectId: 'other', taskQuickList: <ScopeProbe /> })
    expect(sidebar().querySelector('[data-testid="scope"]')?.textContent).toBe('other /api/v1/p/other')
  })

  it('hides the Needs you count when zero', () => {
    renderShell('/p/demo/skills', { projectCounts: { needsYou: 2 } })
    expect(slot('count', sidebar())).not.toBeNull()
    cleanup()
    renderShell('/p/demo/skills', { projectCounts: { needsYou: 0 } })
    expect(slot('count', sidebar())).toBeNull()
  })
})

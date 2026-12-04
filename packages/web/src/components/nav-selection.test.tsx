import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AppShell, type AppShellProps } from './app-shell'
import { ThemeProvider } from './theme-provider'

/*
 * #617 addendum 01c: one selection language for the sidebar. A selected nav item, New task on
 * /new and the footer's active icon take the task row's `--sidebar-row-selected` fill with
 * foreground ink; badges follow what they mean. The e2e selection-states spec resolves the same
 * rules against the real stylesheet in both themes.
 */

afterEach(() => {
  cleanup()
  localStorage.clear()
})

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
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

const sidebar = () => document.querySelector('[data-slot="sidebar"]') as HTMLElement
const nav = () => within(sidebar()).getByRole('navigation', { name: 'Main' })

describe('sidebar nav selection (#619)', () => {
  it('marks the active tab with the selected fill and keeps every tab an icon-only slot (hearsay-tools/squawk#4884)', () => {
    renderShell('/p/acme/activity')
    const activity = within(nav()).getByRole('link', { name: 'Activity' })
    expect(activity.getAttribute('aria-current')).toBe('page')
    expect(activity.className).toContain('bg-sidebar-row-selected')
    // No visible label grows the active tab, so its siblings keep their places.
    expect(activity.textContent).toBe('')
    const skills = within(nav()).getByRole('link', { name: 'Skills' })
    expect(skills.textContent).toBe('')
  })

  it.each(['/p/acme/', '/p/acme/activity', '/p/acme/github', '/p/acme/skills', '/p/acme/settings', '/p/acme/git'])(
    'gives every primary tab the same fixed slot on %s (hearsay-tools/squawk#4884)',
    (entry) => {
      renderShell(entry)
      const tabs = within(nav()).getAllByRole('link')
      expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['Tasks', 'Activity', 'GitHub', 'Skills', 'Settings'])
      for (const tab of tabs) {
        expect(tab.className.split(' ')).toContain('w-7')
        expect(tab.textContent).toBe('')
      }
    },
  )

  it.each([
    ['/p/acme/git', 'Git'],
    ['/p/acme/automations', 'Automations'],
    ['/p/acme/workflows/feature-delivery', 'Workflows'],
    ['/p/acme/reports', 'Reports'],
  ])('names the active overflow page %s on the More slot (hearsay-tools/squawk#4884)', (entry, label) => {
    renderShell(entry, { automationsAvailable: true })
    const more = within(nav()).getByRole('button', { name: `More views: ${label}` })
    expect(more.getAttribute('aria-current')).toBe('page')
    expect(more.className).toContain('bg-sidebar-row-selected')
    expect(more.className.split(' ')).toContain('w-7')
    expect(more.textContent).toBe('')
    // The page's own icon stands in for the bare ellipsis while it stays in overflow.
    expect(more.querySelector('svg.lucide-ellipsis')).toBeNull()
  })

  it.each([
    ['/p/acme/git', 'Git'],
    ['/p/acme/automations', 'Automations'],
    ['/p/acme/workflows', 'Workflows'],
    ['/p/acme/reports', 'Reports'],
  ])('keeps every other overflow view one click away on %s (hearsay-tools/squawk#4914)', async (entry, label) => {
    renderShell(entry, { automationsAvailable: true })
    const more = within(nav()).getByRole('button', { name: `More views: ${label}` })
    expect(more.getAttribute('aria-haspopup')).toBe('menu')
    // The page keeps its own icon; the chevron marks the slot as the menu trigger.
    expect(more.querySelector('[data-slot="more-views-chevron"]')).not.toBeNull()
    fireEvent.keyDown(more, { key: 'Enter' })
    const others = ['Git', 'Automations', 'Workflows', 'Reports'].filter(name => name !== label)
    for (const name of others) {
      const item = await screen.findByRole('menuitem', { name })
      expect(item.getAttribute('aria-current')).toBeNull()
    }
    expect(screen.getByRole('menuitem', { name: label }).getAttribute('aria-current')).toBe('page')
  })

  it('keeps the plain More slot when no overflow page is active', () => {
    renderShell('/p/acme/skills', { automationsAvailable: true })
    const more = within(nav()).getByRole('button', { name: 'More views' })
    expect(more.getAttribute('aria-current')).toBeNull()
    expect(more.className.split(' ')).toContain('w-7')
    expect(more.textContent).toBe('')
    expect(more.querySelector('[data-slot="more-views-chevron"]')).toBeNull()
  })

  it.each(['/new', '/p/acme/new'])('selects New task on %s with the current mark edge (hearsay-tools/squawk#4884)', (entry) => {
    renderShell(entry)
    const item = sidebar().querySelector('[data-sidebar-item="new-task"]')!
    expect(item.getAttribute('aria-current')).toBe('page')
    expect(item.className).toContain('bg-sidebar-row-selected')
    expect(item.className).toContain('inset-ring-soft-foreground')
    expect(within(nav()).queryAllByRole('link', { current: 'page' })).toHaveLength(0)
  })

  it('leaves New task unselected off /new', () => {
    renderShell('/p/acme/')
    const item = sidebar().querySelector('[data-sidebar-item="new-task"]')!
    expect(item.getAttribute('aria-current')).toBeNull()
    expect(item.className).not.toContain('inset-ring-soft-foreground')
  })

  it('shows attention only on the inactive Tasks tab', () => {
    renderShell('/', { needsYou: true })
    expect(sidebar().querySelector('[data-slot="nav-needs-you-dot"]')).toBeNull()
    cleanup()
    renderShell('/p/acme/activity', { needsYou: true })
    expect(sidebar().querySelector('[data-slot="nav-needs-you-dot"]')).not.toBeNull()
  })

  it('moves keyboard focus across the view row without changing routes', () => {
    renderShell('/p/acme/activity')
    const tasks = within(nav()).getByRole('link', { name: 'Tasks' })
    const activity = within(nav()).getByRole('link', { name: 'Activity' })
    tasks.focus()
    fireEvent.keyDown(tasks, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(activity)
    fireEvent.keyDown(activity, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'GitHub' }))
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(document.activeElement).toBe(within(nav()).getByRole('button', { name: 'More views' }))
    expect(activity.getAttribute('aria-current')).toBe('page')
  })

  it('leaves the mobile drawer without a nav list, so only the desktop tab is selected (#621)', () => {
    renderShell('/p/acme/activity')
    fireEvent.click(screen.getByRole('button', { name: /^Open projects/ }))
    const selected = document.querySelectorAll('nav[aria-label="Main"] a[aria-current="page"]')
    expect(selected).toHaveLength(1)
  })
})

describe('desktop sidebar scope on global routes (hearsay-tools/squawk#4881)', () => {
  const projectHeader = <div data-slot="project-header"><span data-slot="project-header-name">acme</span><span>main</span></div>
  const props: Partial<AppShellProps> = { projectHeader, repo: { name: 'acme', branch: 'main' }, sidebarProjectId: 'acme' }

  it.each(['/tasks', '/activity', '/tools', '/settings/global/appearance', '/settings/global/agents'])(
    'names the workspace, no branch and no current tab on %s',
    (entry) => {
      renderShell(entry, props)
      expect(sidebar().querySelector('[data-slot="project-header"]')).toBeNull()
      const header = sidebar().querySelector('[data-slot="workspace-header"]') as HTMLElement
      expect(header.textContent).toBe('WorkspaceAll projects')
      expect(sidebar().querySelector('[data-slot="sidebar-header"]')?.textContent).not.toContain('main')
      // The views and tasks below are one project's: the label says whose.
      expect(sidebar().querySelector('[data-slot="sidebar-project-shortcuts"]')?.textContent).toBe('Project shortcuts·acme')
      expect(within(nav()).queryAllByRole('link', { current: 'page' })).toHaveLength(0)
      expect(within(nav()).queryAllByRole('button', { current: 'page' })).toHaveLength(0)
    },
  )

  it.each([
    ['/tasks', 'All tasks'],
    ['/activity', 'All activity'],
    ['/tools', 'Tools'],
    ['/settings/global/agents', 'Global settings'],
  ])('lists workspace pages, not one project\'s tasks, under the Workspace header on %s (hearsay-tools/squawk#4913)', (entry, current) => {
    renderShell(entry, { ...props, taskQuickList: <p data-slot="acme-tasks">Tasks 4</p> })
    expect(sidebar().querySelector('[data-slot="task-quick-list"]')).toBeNull()
    expect(sidebar().querySelector('[data-slot="acme-tasks"]')).toBeNull()
    const workspace = within(sidebar()).getByRole('navigation', { name: 'Workspace' })
    const links = within(workspace).getAllByRole('link')
    expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['All tasks', '/tasks'],
      ['All activity', '/activity'],
      ['Tools', '/tools'],
      ['Global settings', '/settings/global/appearance'],
    ])
    expect(within(workspace).getByRole('link', { current: 'page' }).textContent).toBe(current)
  })

  it('keeps a global route\'s own sidebar list, such as global settings sections', () => {
    renderShell('/settings/global/appearance', { ...props, sidebarList: <p data-slot="settings-list">sections</p> })
    expect(sidebar().querySelector('[data-slot="settings-list"]')).not.toBeNull()
    expect(within(sidebar()).queryByRole('navigation', { name: 'Workspace' })).toBeNull()
  })

  it.each(['/p/acme/', '/p/acme/activity', '/p/acme/git'])('keeps the project task quick-list on the project route %s', (entry) => {
    renderShell(entry, { ...props, taskQuickList: <p data-slot="acme-tasks">Tasks 4</p> })
    expect(sidebar().querySelector('[data-slot="task-quick-list"] [data-slot="acme-tasks"]')).not.toBeNull()
    expect(within(sidebar()).queryByRole('navigation', { name: 'Workspace' })).toBeNull()
  })

  it.each([['/p/acme/', 'Tasks'], ['/p/acme/activity', 'Activity'], ['/p/acme/settings', 'Settings']])(
    'keeps the project header and its current tab on the project route %s',
    (entry, active) => {
      renderShell(entry, props)
      expect(sidebar().querySelector('[data-slot="project-header"]')?.textContent).toBe('acmemain')
      expect(sidebar().querySelector('[data-slot="workspace-header"]')).toBeNull()
      expect(sidebar().querySelector('[data-slot="sidebar-project-shortcuts"]')).toBeNull()
      expect(within(nav()).getByRole('link', { current: 'page' }).getAttribute('aria-label')).toBe(active)
    },
  )
})

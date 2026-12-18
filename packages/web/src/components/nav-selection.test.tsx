import { bundledNavigation } from '@/test/navigation.testkit'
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
        <AppShell navigation={bundledNavigation()} {...props}><p>route</p></AppShell>
      </MemoryRouter>
    </ThemeProvider>,
  )
}

const sidebar = () => document.querySelector('[data-slot="sidebar"]') as HTMLElement
const nav = () => within(sidebar()).getByRole('navigation', { name: 'Main' })

describe('sidebar nav selection (#619)', () => {
  it('marks the active row with the selected fill and gives every row a visible label (hearsay-tools/squawk#5162)', () => {
    renderShell('/p/acme/working')
    const working = within(nav()).getByRole('link', { name: 'Working' })
    expect(working.getAttribute('aria-current')).toBe('page')
    expect(working.className).toContain('bg-sidebar-row-selected')
    expect(working.textContent).toBe('Working')
    const skills = within(nav()).getByRole('link', { name: 'Skills' })
    expect(skills.textContent).toBe('Skills')
    expect(skills.className).not.toContain('bg-sidebar-row-selected')
  })

  it.each([
    ['/p/acme/needs-you', 'Needs you'],
    ['/p/acme/working', 'Working'],
    ['/p/acme/finished', 'Finished'],
    ['/p/acme/git', 'Git'],
    ['/p/acme/automations', 'Automations'],
    ['/p/acme/workflows/feature-delivery', 'Workflows'],
    ['/p/acme/reports', 'Reports'],
    ['/p/acme/settings', 'Settings'],
  ])('lists every view as a compact labeled row on %s, with no More menu or pill (hearsay-tools/squawk#5162)', (entry, label) => {
    renderShell(entry, { navigation: bundledNavigation() })
    const rows = within(nav()).getAllByRole('link')
    expect(rows.map((row) => row.textContent)).toEqual(['Needs you', 'Working', 'Finished', 'Git', 'GitHub', 'Automations', 'Skills', 'Workflows', 'Reports', 'Settings'])
    for (const row of rows) {
      expect(row.className.split(' ')).toEqual(expect.arrayContaining(['h-7', 'max-md:min-h-tap', 'text-[13px]']))
    }
    expect(within(nav()).getAllByRole('link', { current: 'page' }).map((row) => row.textContent)).toEqual([label])
    expect(within(nav()).queryByRole('button')).toBeNull()
    expect(nav().querySelector('[data-slot="view-tabs-overflow-active"]')).toBeNull()
  })

  it.each(['/p/default/new', '/p/acme/new'])('selects New task on %s with the current mark edge (hearsay-tools/squawk#4884)', (entry) => {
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

  it('links to the project Needs you page and keeps its count when selected', () => {
    renderShell('/p/acme/needs-you', { projectCounts: { needsYou: 2 } })
    const active = within(nav()).getByRole('link', { current: 'page' })
    expect(active.getAttribute('href')).toBe('/p/acme/needs-you')
    expect(active.textContent).toBe('Needs you2')
  })

  it('moves keyboard focus across the view row without changing routes', () => {
    renderShell('/p/acme/finished')
    const needsYou = within(nav()).getByRole('link', { name: 'Needs you' })
    const finished = within(nav()).getByRole('link', { name: 'Finished' })
    needsYou.focus()
    fireEvent.keyDown(needsYou, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'Working' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(finished)
    fireEvent.keyDown(finished, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'Git' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(finished)
    fireEvent.keyDown(finished, { key: 'End' })
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'Settings' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(needsYou)
    fireEvent.keyDown(needsYou, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'Settings' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    expect(document.activeElement).toBe(needsYou)
    expect(finished.getAttribute('aria-current')).toBe('page')
  })

  it('leaves the mobile drawer without a nav list, so only the desktop tab is selected (#621)', () => {
    renderShell('/p/acme/working')
    fireEvent.click(screen.getByRole('button', { name: /^Open projects/ }))
    const selected = document.querySelectorAll('nav[aria-label="Main"] a[aria-current="page"]')
    expect(selected).toHaveLength(1)
  })
})

describe('desktop sidebar scope on global routes (hearsay-tools/squawk#4881)', () => {
  const projectHeader = <div data-slot="project-header"><span data-slot="project-header-name">acme</span><span>main</span></div>
  const props: Partial<AppShellProps> = { projectHeader, repo: { name: 'acme', branch: 'main' }, sidebarProjectId: 'acme' }

  it.each(['/needs-you', '/working', '/finished', '/tools', '/settings/global/appearance', '/settings/global/agents'])(
    'names the workspace, no branch and no project shortcuts on %s (hearsay-tools/squawk#4947)',
    (entry) => {
      renderShell(entry, props)
      expect(sidebar().querySelector('[data-slot="project-header"]')).toBeNull()
      const header = sidebar().querySelector('[data-slot="workspace-header"]') as HTMLElement
      expect(header.textContent).toBe('WorkspaceAll projects')
      expect(sidebar().querySelector('[data-slot="sidebar-header"]')?.textContent).not.toContain('main')
      // The rail beside the sidebar switches projects, so no one project's views strip shows here.
      expect(sidebar().querySelector('[data-slot="sidebar-project-shortcuts"]')).toBeNull()
      expect(sidebar().querySelector('[data-slot="view-tabs"]')).toBeNull()
      expect(within(sidebar()).queryByRole('navigation', { name: 'Main' })).toBeNull()
    },
  )

  it.each([
    ['/needs-you', 'Needs you'],
    ['/working', 'Working'],
    ['/finished', 'Finished'],
    ['/tools', 'Tools'],
    ['/settings/global/agents', 'Global settings'],
  ])('lists workspace pages, not one project\'s tasks, under the Workspace header on %s (hearsay-tools/squawk#4913)', (entry, current) => {
    renderShell(entry, { ...props, taskQuickList: <p data-slot="acme-tasks">Tasks 4</p> })
    expect(sidebar().querySelector('[data-slot="task-quick-list"]')).toBeNull()
    expect(sidebar().querySelector('[data-slot="acme-tasks"]')).toBeNull()
    const workspace = within(sidebar()).getByRole('navigation', { name: 'Workspace' })
    const links = within(workspace).getAllByRole('link')
    expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Needs you', '/needs-you'],
      ['Working', '/working'],
      ['Finished', '/finished'],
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

  it.each(['/p/acme/needs-you', '/p/acme/working', '/p/acme/finished', '/p/acme/git'])('keeps the project task quick-list on the project route %s', (entry) => {
    renderShell(entry, { ...props, taskQuickList: <p data-slot="acme-tasks">Tasks 4</p> })
    expect(sidebar().querySelector('[data-slot="task-quick-list"] [data-slot="acme-tasks"]')).not.toBeNull()
    expect(within(sidebar()).queryByRole('navigation', { name: 'Workspace' })).toBeNull()
  })

  it.each([['/p/acme/needs-you', 'Needs you'], ['/p/acme/working', 'Working'], ['/p/acme/finished', 'Finished'], ['/p/acme/settings', 'Settings']])(
    'keeps the project header and its current tab on the project route %s',
    (entry, active) => {
      renderShell(entry, props)
      expect(sidebar().querySelector('[data-slot="project-header"]')?.textContent).toBe('acmemain')
      expect(sidebar().querySelector('[data-slot="workspace-header"]')).toBeNull()
      expect(within(nav()).getByRole('link', { current: 'page' }).getAttribute('aria-label')).toBe(active)
    },
  )
})

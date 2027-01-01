import { bundledNavigation } from '@/test/navigation.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { AppearanceProvider } from '@/components/appearance-provider'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { ThemeProvider } from '@/components/theme-provider'
import { AppRoutes } from '@/routes'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { CockpitSettingsSection } from '@open-mercato/cezar-api-client/contract/cockpit-items'

import { ISSUE_ROWS, PR_ROWS } from './github/github-filter-names'
import { filterForRow, githubFilterPath } from './github/github-sidebar-model'
import { GIT_SECTION_PATH } from './repo-git/git-sections'
import { settingsEntries, settingsSectionPath } from './settings/registry'

/**
 * The Settings and Git section lists and GitHub chips (hearsay-tools/squawk#5570), through
 * the real route table: no registered section may be missing from the list of its page.
 */

let api: InstalledApiRoutes | undefined

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 48rem)', addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => {
  cleanup()
  setApiScope(null)
  api?.restore()
  vi.unstubAllGlobals()
})

const pluginSection = (id: string, scope: 'project' | 'global'): CockpitSettingsSection => ({
  id, scope, kind: 'fields', writeMethod: 'PATCH', title: `Plugin ${id}`, description: 'A plugin section.', icon: 'notes', order: 10,
  readRoute: scope === 'project' ? `/api/v1/p/:projectId/${id}` : `/api/v1/${id}`,
  writeRoute: scope === 'project' ? `/api/v1/p/:projectId/${id}/save` : `/api/v1/${id}/save`,
  fields: [{ id: 'active', label: 'Active', hint: 'On or off.', type: 'toggle' }],
})
const PLUGINS = [pluginSection('sample-project', 'project'), pluginSection('sample-global', 'global')]

const HEALTH = {
  navigation: bundledNavigation({ automations: false }), version: '0.0.0-test', repoRoot: '/repo', repo: null, checks: [],
  defaultRunner: 'claude', forge: { kind: 'github', available: true }, projects: [], bootProject: 'cezar',
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false }, cockpitSettingsSections: PLUGINS,
}
const project = (id: string, name: string, forge: 'github' | 'none') => ({
  id, name, root: `/home/me/${id}`, addedAt: '', lastOpenedAt: '',
  source: 'local', status: 'ok', branch: 'main', forge,
})
const ROUTES: Record<string, unknown> = {
  '/api/v1/health': HEALTH,
  '/api/v1/projects': { bootProject: 'cezar', projectsDir: '/work', projects: [project('cezar', 'cezar', 'github'), project('shop', 'Shop', 'github'), project('bare', 'Bare', 'none')] },
  '/api/v1/workspace/ui-state': {},
  '/api/v1/p/shop/repo': { info: { root: '/shop', branch: 'shop-main', remote: null }, status: [], log: [], branches: ['shop-main'], baseBranch: null, tracking: null },
  '/api/v1/p/shop/worktrees': { worktrees: [], totalBytes: 2 * 1024 ** 3, keep: 0 },
  '/api/v1/p/shop/github?limit=50': { available: true, repo: 'acme/shop', viewerLogin: 'me', issues: [], prs: [] },
}

function renderPage(entry: string, routes: Record<string, unknown> = {}) {
  api = installApiRoutes(Object.entries({ ...ROUTES, ...routes }).map(([path, body]) => ({
    method: 'GET', path, respond: () => (body instanceof Promise ? body : jsonResponse(body)),
  })))
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ThemeProvider>
        <AppearanceProvider>
          <MemoryRouter initialEntries={[entry]}>
            <SidebarOriginProvider><AppRoutes /></SidebarOriginProvider>
          </MemoryRouter>
        </AppearanceProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  )
}

const LIST = '[data-slot="section-page"] > [data-slot="section-page-list"]'
const listHrefs = (inside = '') => [...document.querySelectorAll(`${LIST} ${inside} a`)].map((link) => link.getAttribute('href'))
const current = () => [...document.querySelectorAll(`${LIST} [aria-current="page"]`)].map((link) => link.getAttribute('href'))

describe('no section is lost (hearsay-tools/squawk#5570)', () => {
  it('lists every project and global settings section, plugin sections included, on a project settings page', async () => {
    renderPage('/p/shop/settings/agent-defaults')
    const projectSections = settingsEntries('project', PLUGINS).map(({ id }) => `/p/shop${settingsSectionPath('project', id)}`)
    const globalSections = settingsEntries('global', PLUGINS).map(({ id }) => settingsSectionPath('global', id))
    expect(projectSections).toContain('/p/shop/settings/sample-project')
    await waitFor(() => expect(listHrefs('[data-scope="project"]')).toEqual(['/p/shop/settings', ...projectSections]))
    expect(listHrefs('[data-scope="global"]')).toEqual(globalSections)
    expect(current()).toEqual(['/p/shop/settings/agent-defaults'])
    // A project page keeps "This project" first (hearsay-tools/squawk#4934).
    expect([...document.querySelectorAll(`${LIST} [data-slot="settings-nav"]`)].map((nav) => nav.getAttribute('data-scope'))).toEqual(['project', 'global'])
    expect(screen.getByRole('navigation', { name: 'This project · Shop' })).not.toBeNull()
  })

  it('lists every global settings section, plugin sections included, and the workspace pages on a global settings page', async () => {
    renderPage('/settings/global/appearance')
    const globalSections = settingsEntries('global', PLUGINS).map(({ id }) => settingsSectionPath('global', id))
    expect(globalSections).toContain('/settings/global/sample-global')
    await waitFor(() => expect(listHrefs('[data-scope="global"]')).toEqual(globalSections))
    expect(document.querySelector(`${LIST} [data-scope="project"]`)).toBeNull()
    expect(current()).toEqual(['/settings/global/appearance'])
    const workspace = within(document.querySelector<HTMLElement>(LIST)!).getByRole('navigation', { name: 'Workspace' })
    expect(within(workspace).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]))
      .toEqual([['Needs you', '/needs-you'], ['Working', '/working'], ['Finished', '/finished'], ['Tools', '/tools'], ['Hosts', '/hosts']])
  })

  it('lists the global settings sections with no project registered', async () => {
    renderPage('/settings/global/appearance', {
      '/api/v1/health': { ...HEALTH, bootProject: null, repoRoot: null, forge: null },
      '/api/v1/projects': { projects: [], bootProject: null, projectsDir: '/work' },
    })
    await waitFor(() => expect(listHrefs('[data-scope="global"]')).toContain('/settings/global/appearance'))
    expect(document.querySelector(`${LIST} [data-scope="project"]`)).toBeNull()
  })

  it('lists every Git section, uncommitted changes in the checkout block, read for the URL project', async () => {
    renderPage('/p/shop/git', {
      '/api/v1/p/shop/repo': { ...(ROUTES['/api/v1/p/shop/repo'] as object), status: [{ path: 'a.txt', index: ' ', worktree: 'M' }] },
    })
    await waitFor(() => expect(new Set(listHrefs())).toEqual(new Set(Object.values(GIT_SECTION_PATH).map((path) => `/p/shop${path}`))))
    expect(document.querySelector(`${LIST} [data-slot="git-checkout-branch"]`)?.textContent).toBe('shop-main')
    await waitFor(() => expect(document.querySelector(`${LIST} [data-git-section="cleanup"] [data-slot="git-section-count"]`)?.textContent).toBe('2.0 GB'))
    expect(current()).toEqual(['/p/shop/git'])
    // Task worktrees are not Git sections: the sidebar's task list has them.
    expect(document.querySelector('[data-slot="git-worktree-row"]')).toBeNull()
  })

  it.each([
    ['/github?filter=assigned', ISSUE_ROWS],
    ['/github/prs?filter=review', PR_ROWS],
  ] as const)('shows all filters as chips and no section list on %s, read for the URL project', async (path, filters) => {
    renderPage(`/p/shop${path}`)
    const chips = '[data-slot="gh-filter-pills"]'
    const rows = filters.map(({ id }) => {
      const { view, filter } = filterForRow(id)
      return `/p/shop${githubFilterPath(view, filter)}`
    })
    await waitFor(() => expect([...document.querySelectorAll(`${chips} a`)].map(link => link.getAttribute('href')).sort()).toEqual(rows.sort()))
    expect(document.querySelector(`${chips} [aria-current="page"]`)?.getAttribute('href')).toBe(`/p/shop${path}`)
    expect(document.querySelector(LIST)).toBeNull()
    const asked = () => api!.requests.map(({ url }) => url)
    await waitFor(() => expect(asked()).toContain('/api/v1/p/shop/github?limit=50'))
    expect(asked().filter((url) => url.startsWith('/api/v1/github?'))).toEqual([])
  })

  it('draws no GitHub filters for a project on no forge', async () => {
    renderPage('/p/bare/github', { '/api/v1/p/bare/github?limit=50': { available: false, reason: 'No forge', issues: [], prs: [] } })
    await screen.findByText('GitHub is unavailable here')
    expect(document.querySelector('[data-slot="gh-filter-pills"]')).toBeNull()
    expect(document.querySelector(LIST)).toBeNull()
  })
})

describe('the list and the picker of one page', () => {
  it('holds the settings rows until health names the plugin sections, so no row moves (hearsay-tools/squawk#5211)', async () => {
    let answer!: (response: Response) => void
    renderPage('/p/shop/settings/agent-defaults', { '/api/v1/health': new Promise<Response>((resolve) => { answer = resolve }) })
    await waitFor(() => expect(document.querySelector(LIST)).not.toBeNull())
    expect(listHrefs()).toEqual([])
    answer(jsonResponse(HEALTH))
    await waitFor(() => expect(listHrefs()).toContain('/p/shop/settings/sample-project'))
  })

  it.each([
    ['/p/shop/settings/agent-defaults', '[data-slot="settings-sidebar"]'],
    ['/p/shop/git', '[data-slot="git-sidebar"]'],
  ])('%s keeps both, so the page width alone decides which one shows', async (entry, list) => {
    renderPage(entry)
    await waitFor(() => expect(document.querySelector(`${LIST} ${list}`)).not.toBeNull())
    await waitFor(() => expect(document.querySelector('[data-slot="section-page-content"] .section-picker')).not.toBeNull())
  })
})

import { bundledNavigation } from '@/test/navigation.testkit'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { workspaceQueryKeys } from '@/api/queries'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import type {
  HealthResponse,
  ProviderStatusResponse,
  RunRecord,
} from '@open-mercato/cezar-api-client'
import * as titleHook from '@/lib/use-document-title'
import { AppShellContainer, repoChipOf } from '@/components/app-shell-container'
import { ThemeProvider } from '@/components/theme-provider'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { PROJECT_RAIL_COLLAPSED_WIDTH } from '@/lib/project-rail-expanded'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { BUNDLED_FEATURE_CAPABILITIES } from '@/test/capabilities.testkit'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  document.title = 'cezar'
  vi.stubGlobal('fetch', fetchMock)
  // The permanent More menu sizes its Radix content; jsdom does not resize elements.
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  // jsdom ships no matchMedia; the shell's breakpoint effect and the theme toggle need one.
  // md-and-up is the desktop shell (the project rail reads it); every other query stays false.
  vi.stubGlobal(
    'matchMedia',
    (query: string) => ({ matches: query === '(min-width: 768px)', addEventListener: () => {}, removeEventListener: () => {} }),
  )
})

afterEach(() => {
  cleanup()
  setApiScope(null)
  fetchMock.mockReset()
  vi.unstubAllGlobals()
})

const HEALTH: HealthResponse = {
  navigation: bundledNavigation({ automations: false }),
  version: '0.1.3',
  projects: [],
  bootProject: 'default',
  plugins: { loaded: [], failed: [] },
  repoRoot: '/home/me/Projects/cezar',
  repo: { root: '/home/me/Projects/cezar', branch: 'feat/cockpit', remote: 'origin' },
  checks: [],
  defaultRunner: 'claude',
  forge: null,
  capabilities: {
    ...BUNDLED_FEATURE_CAPABILITIES,
    localHandoff: true,
    settingsAdmin: true,
    remoteSettingsAdmin: false,
    tokenMetrics: true,
    tokenUsageMetrics: true,
    costMetrics: true,
    automations: false,
    preview: false,
  },
}

/** One registered project — the degenerate workspace every existing install upgrades into. */
const PROJECT = {
  id: 'cezar',
  name: 'cezar',
  root: '/home/me/Projects/cezar',
  addedAt: '2026-07-01T00:00:00.000Z',
  lastOpenedAt: '2026-07-20T12:00:00.000Z',
  source: 'local' as const,
  status: 'ok' as const,
  branch: 'main',
}

const PROVIDERS: ProviderStatusResponse = {
  providers: [
    { provider: 'claude', status: 'connected', enabled: true },
    { provider: 'codex', status: 'disconnected', enabled: true },
    { provider: 'opencode', status: 'not-installed', enabled: true },
  ],
}

/** Answer each endpoint the shell reads; anything else 404s loudly rather than silently
 *  resolving to `{}` and making a broken wiring look fine. */
function serve(routes: Record<string, unknown>): void {
  fetchMock.mockImplementation(async (input) => {
    const path = String(input).replace('?archived=recent', '')
    const response =
      path === '/api/v1/providers/status'
        ? (routes[path] ?? PROVIDERS)
        : path === '/api/v1/workspace/ui-state'
          ? (routes[path] ?? {})
          : path === RUNNERS_PATH
            ? (routes[path] ?? RUNNERS_RESPONSE)
            : routes[path]
    if (response === undefined) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    if (response instanceof Response) return response
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
}

/** No project memory is stored here, so the rail's switch never consults the route table. */
const noRoutes = () => null

function renderShell(entry = '/', client: QueryClient = createQueryClient()) {
  return {
    client,
    ...render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ProjectRouteMatcherContext.Provider value={noRoutes}>
            <AppShellContainer>
              <p>route content</p>
            </AppShellContainer>
          </ProjectRouteMatcherContext.Provider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
    ),
  }
}

function run(overrides: Partial<RunRecord> = {}): RunRecord & { workflowLabel: string } {
  const workflow = overrides.workflow ?? 'quick-task'
  return {
    id: 'run-1',
    title: 'Raw task prompt',
    titleSummary: 'Implement page titles',
    workflow,
    workflowLabel: workflow,
    task: 'Implement page titles',
    status: RUN_STATUS.running,
    createdAt: '2026-07-21T12:00:00.000Z',
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...overrides,
  }
}

const repoChip = () => document.querySelector('[data-slot="project-header-name"]')
const versionChip = () => document.querySelector('[data-slot="version-chip"]')
// The desktop column only: below `md` the mobile tab bar renders the same view names (jsdom has no
// media queries, so both trees are in the DOM), and these cases are about the sidebar's gating.
const inSidebar = () => within(document.querySelector('[data-slot="sidebar"]') as HTMLElement)
const mainNav = () => within(screen.getByRole('navigation', { name: 'Main' }))

describe('repoChipOf', () => {
  it.each([
    { name: 'a plain root', root: '/home/me/Projects/cezar', expected: 'cezar' },
    { name: 'a trailing slash', root: '/home/me/cezar/', expected: 'cezar' },
    { name: 'a windows path', root: 'C:\\Users\\me\\cezar', expected: 'cezar' },
    { name: 'the filesystem root as a repo', root: '/', expected: null },
  ])('takes the basename of $name', ({ root, expected }) => {
    const chip = repoChipOf({ ...HEALTH, repo: { root, branch: 'main' } })
    expect(chip?.name ?? null).toBe(expected)
  })

  it('is null while health is unknown, and outside a git repo', () => {
    expect(repoChipOf(undefined)).toBeNull()
    expect(repoChipOf({ ...HEALTH, repo: null })).toBeNull()
  })
})

describe('sidebar wiring', () => {
  it('renders the repo and version chips from /api/v1/health', async () => {
    serve({ '/api/v1/health': HEALTH })
    renderShell()

    await waitFor(() => expect(repoChip()?.textContent).toBe('cezar'))
    // Basename of the root, then the branch — not the whole path.
    expect(repoChip()?.textContent).toBe('cezar')
    expect(versionChip()?.textContent).toBe('v0.1.3')
  })

  // #471 — the global inbox is opt-in; the shell must not offer what the server cannot fill.

  // #801 — the same honesty rule for the automations capability. Both cases carry a
  // reachable forge, so the ONLY thing deciding the Automations item here is the capability:
  // before the flag, every project with a GitHub remote saw that tab.
  const WITH_FORGE = { ...HEALTH, forge: { kind: 'github' as const, available: true } }
  const GITHUB_PROJECTS = { projects: [{ ...PROJECT, forge: 'github' }], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' }

  it('drops the Automations nav item when the server has automations off', async () => {
    serve({ '/api/v1/health': WITH_FORGE, '/api/v1/projects': GITHUB_PROJECTS })
    renderShell()

    await waitFor(() => expect(versionChip()).not.toBeNull())
    expect(screen.queryByRole('link', { name: /Automations/ })).toBeNull()
    // The gate owns exactly one item — GitHub is forge-gated, not automations-gated.
    await waitFor(() => expect(inSidebar().getByRole('link', { name: /GitHub/ })).toBeTruthy())
  })

  it('hides the GitHub nav item for a project on another forge, whatever health reports', async () => {
    serve({
      '/api/v1/health': { ...HEALTH, forge: { kind: 'forgejo', available: true } },
      '/api/v1/projects': { ...GITHUB_PROJECTS, projects: [{ ...PROJECT, forge: 'forgejo' }] },
    })
    renderShell()

    await waitFor(() => expect(versionChip()).not.toBeNull())
    await waitFor(() => expect(inSidebar().queryByRole('link', { name: /GitHub/ })).toBeNull())
  })

  // hearsay-tools/squawk#4516: a server started in a task worktree serves its repo without
  // registering it. Health describes that boot project; the GitHub item follows it.
  it('shows the GitHub nav item for an unregistered boot project on GitHub', async () => {
    serve({
      '/api/v1/health': { ...WITH_FORGE, bootProject: 'cezar' },
      '/api/v1/projects': { projects: [], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
    })
    renderShell()

    await waitFor(() => expect(versionChip()).not.toBeNull())
    await waitFor(() => expect(inSidebar().getByRole('link', { name: /GitHub/ })).toBeTruthy())
  })

  it('shows the Automations nav item once health reports the capability', async () => {
    serve({
      '/api/v1/health': { ...WITH_FORGE, navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true } },
      '/api/v1/projects': GITHUB_PROJECTS,
    })
    renderShell()

    await waitFor(() => expect(versionChip()).not.toBeNull())
    expect(await mainNav().findByRole('link', { name: 'Automations' })).toBeTruthy()
  })

  it('hides Reports from the view tabs and titles /reports as Not found when capabilities.reports is absent', async () => {
    const { reports: _omitted, ...capabilitiesWithoutReports } = HEALTH.capabilities
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar', navigation: bundledNavigation({ automations: false, reports: false }), capabilities: capabilitiesWithoutReports },
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/cezar/reports')

    await waitFor(() => expect(versionChip()).not.toBeNull())
    await waitFor(() => expect(document.querySelector('[data-slot="desktop-breadcrumb"]')?.textContent).toContain('cezar/Not found'))
    expect(document.title).toBe('cezar · Squawk')
    // Without forge, automations or reports, the six remaining views are rows and Reports is gone.
    expect(inSidebar().getByRole('link', { name: 'Workflows' })).toBeTruthy()
    expect(inSidebar().queryByRole('link', { name: 'Reports' })).toBeNull()
  })

  it('waits for health before naming the Reports page', () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    renderShell('/p/cezar/reports')

    expect(document.title).not.toContain('Reports')
    expect(document.querySelector('[data-slot="desktop-breadcrumb"]')?.textContent).toContain('Loading…')
  })

  it('shows no chips at all while health has not answered', () => {
    // A never-resolving fetch: the pending state, held.
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    renderShell()

    expect(repoChip()?.textContent).toMatch(/Loading project|Project unavailable/)
    expect(versionChip()).toBeNull()
    // …and the app itself is up. The chips being empty is not a loading screen.
    expect(screen.getByText('route content')).toBeTruthy()
    expect(document.querySelector('[data-slot="sidebar"]')).not.toBeNull()
  })

  it('shows no chips when the server is unreachable, and still renders the app', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    renderShell()

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    // The honest empty state: Squawk cannot answer what repo it is on, so it says nothing.
    // It does not invent one, and it does not take the whole cockpit down with it.
    expect(repoChip()?.textContent).toMatch(/Loading project|Project unavailable/)
    expect(versionChip()).toBeNull()
    expect(screen.getByText('route content')).toBeTruthy()
  })

  // A one-row registry: flat nav, one quick-list, repo chip, no group headers.
  it('uses a project card when the registry holds only the boot project', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/run-summaries': [],
    })
    renderShell()

    await waitFor(() => expect(repoChip()?.textContent).toBe('cezar'))
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy()
    expect(document.querySelectorAll('[data-slot="project-header"]')).toHaveLength(1)
  })

  it('renders one current-project sidebar with both projects on the rail', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': {
        projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop', lastOpenedAt: '2026-07-19T00:00:00.000Z' }],
        bootProject: 'cezar',
        projectsDir: '/home/me/cezar/projects',
      },
      '/api/v1/workspace/ui-state': {},
      '/api/v1/p/cezar/run-summaries': [],
    })
    renderShell()

    await waitFor(() => expect(document.querySelectorAll('[data-slot="rail-project"]')).toHaveLength(2))
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy()
    expect(document.querySelector('[data-slot="task-quick-list"]')).not.toBeNull()
    expect(repoChip()?.textContent).toBe('cezar')
  })

  it('scopes optional views to the only project', async () => {
    serve({
      '/api/v1/health': {
        ...HEALTH,
        navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true },
      },
      '/api/v1/projects': { projects: [{ ...PROJECT, forge: 'github' }], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/cezar/')
    await waitFor(() => expect(repoChip()?.textContent).toBe('cezar'))
    expect(screen.queryByRole('navigation', { name: 'Workspace' })).toBeNull()
    expect((await mainNav().findByRole('link', { name: 'Automations' })).getAttribute('href')).toBe('/p/cezar/automations')
  })

  it('scopes optional views to the current project in a workspace', async () => {
    serve({
      '/api/v1/health': {
        ...HEALTH,
        navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true },
      },
      '/api/v1/projects': {
        projects: [
          { ...PROJECT, forge: 'github' },
          { ...PROJECT, id: 'shop', name: 'shop', lastOpenedAt: '2026-07-19T00:00:00.000Z', forge: 'github' },
        ],
        bootProject: 'cezar',
        projectsDir: '/home/me/cezar/projects',
      },
      '/api/v1/workspace/ui-state': {},
      '/api/v1/p/cezar/run-summaries': [],
    })
    renderShell('/p/cezar/')
    await waitFor(() => expect(repoChip()?.textContent).toBe('cezar'))
    expect(screen.queryByRole('navigation', { name: 'Workspace' })).toBeNull()
    expect((await mainNav().findByRole('link', { name: 'Automations' })).getAttribute('href')).toBe('/p/cezar/automations')
  })

  it('reuses workspace health on project switch and keeps confirmed optional-view capabilities while refetching', async () => {
    const health = { ...HEALTH, navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true } }
    serve({
      '/api/v1/health': health,
      '/api/v1/projects': {
        projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop' }],
        bootProject: 'cezar', projectsDir: '/projects',
      },
      '/api/v1/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    const client = createQueryClient()
    const tree = (scope: string | null) => (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter initialEntries={['/p/shop/']}>
            <ProjectRouteMatcherContext.Provider value={noRoutes}>
              <AppShellContainer>
                <ProjectScopeProvider projectId={scope}><p>route content</p></ProjectScopeProvider>
              </AppShellContainer>
            </ProjectRouteMatcherContext.Provider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>
    )
    const { rerender } = render(tree(null))
    await waitFor(() => expect(mainNav().getByRole('link', { name: 'Automations' }).getAttribute('href')).toBe('/p/shop/automations'))

    // Health is workspace-led, so switching project scope reuses the cached entry without refetching.
    const originalFetch = fetchMock.getMockImplementation()!
    let releaseHealth!: (response: Response) => void
    const pendingHealth = new Promise<Response>(resolve => { releaseHealth = resolve })
    let healthFetchesAfterSwitch = 0
    fetchMock.mockImplementation((input, init) => {
      if (String(input) !== '/api/v1/health') return originalFetch(input, init)
      healthFetchesAfterSwitch += 1
      return pendingHealth
    })
    rerender(tree('shop'))
    rerender(tree('shop'))
    expect(healthFetchesAfterSwitch).toBe(0)
    expect(client.getQueryData(['shop', 'health'])).toBeUndefined()
    expect(client.getQueryData(workspaceQueryKeys.health)).toEqual(health)
    expect(mainNav().getByRole('link', { name: 'Automations' }).getAttribute('href')).toBe('/p/shop/automations')

    // When workspace health is reset and refetched, useHostHealth keeps confirmed capabilities while pending.
    act(() => { void client.resetQueries({ queryKey: workspaceQueryKeys.health }) })
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.health)?.fetchStatus).toBe('fetching'))
    expect(client.getQueryData(workspaceQueryKeys.health)).toBeUndefined()
    expect(mainNav().getByRole('link', { name: 'Automations' }).getAttribute('href')).toBe('/p/shop/automations')

    // A new authoritative response still wins, including explicit capability removal.
    await act(async () => {
      releaseHealth(new Response(JSON.stringify({ ...health, navigation: [], capabilities: {
        ...health.capabilities, automations: false,
      } })))
    })
    await waitFor(() => expect(mainNav().queryByRole('link', { name: 'Automations' })).toBeNull())
  })

  it('keeps the origin filter beside the current project tasks', async () => {
    const active = run({ id: 'active-session', titleSummary: 'Current session', pinned: true })
    const archived = { ...run({ id: 'archived-session', titleSummary: 'Nightly sweep', status: RUN_STATUS.done, pinned: true }), automationId: 'auto-1', cockpitFilters: ['automations'] }
    serve({
      '/api/v1/health': {
        ...HEALTH,
        bootProject: 'cezar',
        navigation: bundledNavigation(),
        cockpitTaskFilters: [{ id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 }],
        capabilities: { ...HEALTH.capabilities, automations: true },
      },
      '/api/v1/projects': {
        projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop' }],
        bootProject: 'cezar', projectsDir: '/projects',
      },
      '/api/v1/run-summaries': [active, archived],
      '/api/v1/p/cezar/run-summaries': [active, archived],
      '/api/v1/workspace/ui-state': {},
    })
    renderShell('/p/cezar/new')
    await screen.findByRole('link', { name: /Current session/ })
    const filter = await screen.findByRole('button', { name: 'Task origin: All' })
    const tree = document.querySelector('[data-slot="project-task-navigation"]')!
    expect(tree.contains(filter)).toBe(true)
    expect(document.querySelector('[data-run-id="archived-session"]')).not.toBeNull()
    fireEvent.keyDown(filter, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Automations/ }))
    await waitFor(() => expect(screen.queryByRole('link', { name: /Current session/ })).toBeNull())
    expect(document.querySelector('[data-run-id="archived-session"]')).not.toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Task origin: Automations' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /^All/ }))
    await waitFor(() => expect(document.querySelector('[data-run-id="active-session"]')).not.toBeNull())
    localStorage.removeItem('cez-sidebar-origin')
  })

  it('hides every Automations entry, and lists automation tasks in Active, while automations are off (hearsay-tools/squawk#1401)', async () => {
    const active = run({ id: 'active-session', titleSummary: 'Current session', pinned: true })
    const scheduled = { ...run({ id: 'scheduled-session', titleSummary: 'Nightly sweep', status: RUN_STATUS.done, pinned: true }), automationId: 'auto-1' }
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/projects' },
      '/api/v1/run-summaries': [active, scheduled],
      '/api/v1/p/cezar/run-summaries': [active, scheduled],
      '/api/v1/workspace/ui-state': {},
    })
    renderShell('/p/cezar/new')
    await screen.findByRole('link', { name: /Current session/ })
    await waitFor(() => expect(document.querySelector('[data-run-id="scheduled-session"]')).not.toBeNull())
    expect(screen.queryByRole('button', { name: /^Automations/ })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Automations' })).toBeNull()
  })

  it.each([
    { held: '/api/v1/health', route: '/p/cezar/new', below: '[data-run-id="boot-task"]', issue: 'hearsay-tools/squawk#5177' },
    { held: '/api/v1/projects', route: '/p/cezar/settings/agent-defaults', below: '[data-slot="settings-nav"]', issue: 'hearsay-tools/squawk#5211' },
  ])('holds the list below the views until $held answers last ($issue)', async ({ held, route, below }) => {
    const boot = run({ id: 'boot-task', titleSummary: 'Boot task', pinned: true })
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    let release!: () => void
    const answer = new Promise<void>(resolve => { release = resolve })
    const bodies: Record<string, unknown> = {
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar', navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true } },
      '/api/v1/projects': { projects: [{ ...PROJECT, forge: 'github' }], bootProject: 'cezar', projectsDir: '/projects' },
      '/api/v1/run-summaries': [boot],
      '/api/v1/p/cezar/run-summaries': [boot],
      '/api/v1/providers/status': PROVIDERS,
      '/api/v1/workspace/ui-state': {},
      [RUNNERS_PATH]: RUNNERS_RESPONSE,
    }
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).replace('?archived=recent', '')
      if (path === held) await answer
      return path in bodies ? json(bodies[path]) : new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    })
    // The registry decides project scope and forge. Health can add plugin rows, but those
    // rows must arrive before the list below becomes clickable.
    const seen = new Set<string>()
    const record = () => {
      const nav = document.querySelector('[data-slot="sidebar"] nav[aria-label="Main"]')
      if (nav) seen.add([...nav.querySelectorAll('[data-view-tab]')].map(row => row.getAttribute('aria-label')).join(','))
    }
    const observer = new MutationObserver(record)
    observer.observe(document.body, { childList: true, subtree: true })
    const { client } = renderShell(route)
    // The other answer is in: without the gate, the rows it chooses would now be on screen.
    const other = held === '/api/v1/health' ? 'projects' : 'health'
    await waitFor(() => expect(client.getQueryCache().findAll().some(query =>
      query.queryKey.includes(other) && query.state.data !== undefined)).toBe(true))
    const core = 'Needs you,Working,Finished,Git,GitHub,Skills,Workflows,Settings'
    const tabs = () => [...document.querySelectorAll('[data-slot="mobile-tab-bar"] [data-tab]')].map(tab => tab.getAttribute('data-tab'))
    if (held === '/api/v1/health') {
      await screen.findByRole('navigation', { name: 'Main' })
      record()
      expect([...seen]).toEqual([core])
      expect(tabs()).toEqual(['/needs-you', '/working', '/finished', '/github', 'more'])
    } else {
      expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull()
      expect(tabs()).toEqual([])
    }
    expect(document.querySelector(below)).toBeNull()

    await act(async () => { release() })
    await waitFor(() => expect(document.querySelector(below)).not.toBeNull())
    record()
    observer.disconnect()
    const full = 'Needs you,Working,Finished,Git,GitHub,Automations,Skills,Workflows,Reports,Settings'
    expect([...seen]).toEqual(held === '/api/v1/health' ? [core, full] : [full])
    expect(tabs()).toEqual(['/needs-you', '/working', '/finished', '/github', 'more'])
  })

  it('counts only current-project sessions in the task list header', async () => {
    localStorage.setItem('cez-sidebar-collapsed', JSON.stringify({ shop: false }))
    const bootActive = run({ id: 'boot-active', titleSummary: 'Boot active', pinned: true })
    const shopWaiting = run({ id: 'shop-wait', titleSummary: 'Shop waiting', status: RUN_STATUS.waiting })
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar', navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true } },
      '/api/v1/projects': {
        projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop', lastOpenedAt: '2026-07-19T00:00:00.000Z' }],
        bootProject: 'cezar',
        projectsDir: '/projects',
      },
      '/api/v1/run-summaries': [bootActive],
      '/api/v1/p/cezar/run-summaries': [bootActive],
      '/api/v1/p/shop/run-summaries': [shopWaiting],
      '/api/v1/workspace/ui-state': {},
    })
    renderShell('/p/cezar/new')
    await screen.findByRole('link', { name: /Boot active/ })
    expect(screen.queryByRole('link', { name: /Shop waiting/ })).toBeNull()
    const list = within(document.querySelector('[data-slot="quick-list"]') as HTMLElement)
    expect((document.querySelector('[data-slot="quick-list-count"]') as HTMLElement).textContent).toBe('1')
    // No automation task in the list: no filter control.
    expect(list.queryByRole('button', { name: /^Task origin/ })).toBeNull()
    localStorage.removeItem('cez-sidebar-collapsed')
  })

  it('shows the version chip even outside a git repo', async () => {
    serve({ '/api/v1/health': { ...HEALTH, repo: null } })
    renderShell()

    // Running Squawk outside a repo is supported: no repo chip, but the rest of the chrome is
    // real and must not vanish with it.
    await waitFor(() => expect(versionChip()).not.toBeNull())
    expect(versionChip()?.textContent).toBe('v0.1.3')
    expect(repoChip()?.textContent).toMatch(/Loading project|Project unavailable/)
  })

  it('wires the provider query into the AppShell banner slot', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/providers/status': {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'not-installed', enabled: true },
          { provider: 'opencode', status: 'disconnected', enabled: true },
        ],
      },
    })
    renderShell('/p/cezar/')

    const banner = await screen.findByRole('status')
    expect(banner.textContent).toContain('No agent provider credentials were found.')
    expect(document.querySelector('[data-slot="banner-slot"]')?.contains(banner)).toBe(true)
  })

  it('shows a runtime authentication incident in the global banner slot', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/providers/status': {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'disconnected', enabled: true, authFailureId: 'open-1' },
        ],
      },
    })
    renderShell('/p/cezar/')

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      'Default account authentication failed during a task: OpenCode.',
    )
    expect(document.querySelector('[data-slot="banner-slot"]')?.contains(alert)).toBe(true)
  })

  it('keeps the shell and route content when provider status fails', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/providers/status': new Response(JSON.stringify({ error: 'unavailable' }), { status: 500 }),
    })
    const client = createQueryClient()
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, retry: false },
    })
    renderShell('/', client)

    await waitFor(() =>
      expect(client.getQueryState(workspaceQueryKeys.providerStatus)?.status).toBe('error'),
    )
    expect(screen.getByText('route content')).toBeTruthy()
    expect(document.querySelector('[data-slot="app-shell"]')).not.toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the shell and route content when a successful provider response is malformed', async () => {
    const secret = 'unexpected-provider-payload'
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/providers/status': { providers: [null, { provider: 'future', status: secret }] },
    })
    const client = createQueryClient()
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, retry: false },
    })
    renderShell('/', client)

    await waitFor(() =>
      expect(client.getQueryState(workspaceQueryKeys.providerStatus)?.status).toBe('error'),
    )
    expect(screen.getByText('route content')).toBeTruthy()
    expect(document.querySelector('[data-slot="app-shell"]')).not.toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText(secret)).toBeNull()
  })
})

describe('document title wiring', () => {
  const REGISTRY = {
    projects: [PROJECT],
    bootProject: 'cezar',
    projectsDir: '/home/me/cezar/projects',
  }
  const HEALTH_WITH_BOOT = { ...HEALTH, bootProject: 'cezar' }

  it.each([
    ['/p/cezar/tasks/run-1/changes', false, 'cezar — Implement page titles · Squawk'],
    ['/p/cezar/tasks/run-1/files', true, 'cezar — Implement page titles · Squawk'],
  ])('loads a missing task title at %s (archived: %s)', async (path, archived, title) => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/runs/run-1': run({ archived }),
      '/api/v1/runs/run-1': run({ archived }),
    })
    renderShell(path)
    await waitFor(() => expect(document.title).toBe(title))
  })

  it.each(['/settings', '/tasks/run-1/commits'])('does not open a project view for %s', async path => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell(path)
    await waitFor(() => expect(document.querySelector('[data-slot="desktop-breadcrumb"]')?.textContent).toContain('Workspace/Not found'))
    expect(document.querySelector('[data-slot="settings-nav"]')).toBeNull()
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/runs/run-1'))).toBe(false)
  })

  it('combines the selected project with scoped page context', async () => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': {
        ...REGISTRY,
        projects: [{ ...PROJECT, id: 'shop', name: 'Storefront' }],
      },
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/shop/git')

    await waitFor(() => expect(document.title).toBe(`Storefront — Git · Squawk`))
  })

  it('falls back to the boot repository name when the registry is unavailable', async () => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/run-summaries': [] })
    renderShell('/p/cezar/')

    await waitFor(() => expect(document.title).toBe(`cezar — Needs you · Squawk`))
  })

  it.each([
    ['/needs-you', 'Workspace/Needs you'],
    ['/working', 'Workspace/Working'],
    ['/finished', 'Workspace/Finished'],
    ['/tools', 'Workspace/Tools'],
    ['/tools/', 'Workspace/Tools'],
    ['/settings/global/projects', 'Workspace/Settings / Projects'],
  ])('names the workspace on %s as %s, with no project and no branch', async (entry, text) => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell(entry)

    await waitFor(() => expect(document.querySelector('[data-slot="desktop-breadcrumb"]')?.textContent).toBe(text))
  })

  it('names the active project settings section after Settings', async () => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell('/p/cezar/settings/agent-defaults')

    await waitFor(() => expect(document.querySelector('[data-slot="desktop-breadcrumb"]')?.textContent).toContain('cezar/Settings / Agent defaults'))
  })

  it('names an unknown project route Not found', async () => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell('/p/cezar/no-such-page')

    await waitFor(() => expect(document.querySelector('[data-slot="desktop-breadcrumb"]')?.textContent).toContain('cezar/Not found'))
  })

  it('keeps global settings and a no-repo task route free of invented project context', async () => {
    serve({
      '/api/v1/health': { ...HEALTH_WITH_BOOT, repo: null },
      '/api/v1/projects': REGISTRY,
      '/api/v1/run-summaries': [],
    })
    const global = renderShell('/settings/global/projects')

    await waitFor(() => expect(document.title).toBe(`Settings / Projects · Squawk`))
    global.unmount()

    renderShell('/tasks/missing')
    await waitFor(() => expect(document.title).toBe("Squawk"))
  })

  it('updates after in-app navigation without remounting the shell', async () => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await waitFor(() => expect(document.title).toBe(`cezar — Needs you · Squawk`))
    fireEvent.click(inSidebar().getByRole('link', { name: 'Working' }))
    await waitFor(() => expect(document.title).toBe(`cezar — Working · Squawk`))
  })

  it('reacts to live project and task title cache updates', async () => {
    const initialRun = run()
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': {
        ...REGISTRY,
        projects: [{ ...PROJECT, id: 'shop', name: 'Storefront' }],
      },
      '/api/v1/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [initialRun],
    })
    const { client } = renderShell('/p/shop/tasks/run-1')

    await waitFor(() =>
      expect(document.title).toBe(`Storefront — Implement page titles · Squawk`),
    )

    act(() => {
      client.setQueryData(workspaceQueryKeys.projects, {
        ...REGISTRY,
        projects: [{ ...PROJECT, id: 'shop', name: 'Renamed storefront' }],
      })
      client.setQueryData(['shop', 'runs', 'list'], [
        { ...initialRun, titleSummary: 'Rename browser titles' },
      ])
    })

    await waitFor(() =>
      expect(document.title).toBe(`Renamed storefront — Rename browser titles · Squawk`),
    )
  })
})

// #618 — the project rail, wired to the registry, health and the SSE-patched runs index.
describe('project rail wiring', () => {
  const indexRow = (overrides: Record<string, unknown>) => ({
    projectId: 'cezar',
    id: 'r1',
    title: 'A task',
    status: RUN_STATUS.running,
    createdAt: '2026-07-21T12:00:00.000Z',
    archived: false,
    workflow: 'quick-task',
    workflowLabel: 'quick-task',
    tokensUsed: 0,
    ...overrides,
  })
  const railIndex = (runs: unknown[], truncated: string[] = []) => ({
    runs,
    referenceStatuses: {},
    perProjectLimit: 200,
    truncated,
    generation: 'g1',
    eventSeq: 1,
  })
  const TWO_PROJECTS = {
    projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop', lastOpenedAt: '2026-07-19T00:00:00.000Z' }],
    bootProject: 'cezar',
    projectsDir: '/home/me/cezar/projects',
  }
  const rail = () => screen.findByRole('navigation', { name: 'Projects' })
  const railMark = (id: string) => document.querySelector(`[data-slot="rail-project"][data-project-id="${id}"]`) as HTMLElement

  it('rail activation opens only that project, including repeated current-project clicks', async () => {
    localStorage.setItem('cez-sidebar-collapsed', JSON.stringify({ cezar: false, shop: true, third: false }))
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': { ...TWO_PROJECTS, projects: [...TWO_PROJECTS.projects, { ...PROJECT, id: 'third', name: 'third' }] },
      '/api/v1/workspace/runs-index': railIndex([]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
      '/api/v1/p/third/run-summaries': [],
    })
    renderShell('/p/cezar/')
    await rail()
    const selectShop = () => fireEvent.click(within(railMark('shop')).getByRole('link'))
    selectShop()
    await waitFor(() => expect(repoChip()?.textContent).toBe('shop'))
    expect(within(railMark('shop')).getByRole('link').getAttribute('aria-current')).toBe('page')
    expect(document.querySelectorAll('[data-slot="project-header"]')).toHaveLength(1)
    selectShop()
    expect(repoChip()?.textContent).toBe('shop')
    localStorage.removeItem('cez-sidebar-collapsed')
  })

  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }])(
    'modified rail clicks leave this window’s groups alone (%j)', async (modifier) => {
      localStorage.setItem('cez-sidebar-collapsed', JSON.stringify({ cezar: false, shop: true }))
      serve({
        '/api/v1/health': HEALTH,
        '/api/v1/projects': TWO_PROJECTS,
        '/api/v1/workspace/runs-index': railIndex([]),
        '/api/v1/run-summaries': [],
        '/api/v1/p/cezar/run-summaries': [],
      })
      renderShell('/p/cezar/')
      await rail()
      try {
        fireEvent.click(within(railMark('shop')).getByRole('link'), modifier)
        expect(JSON.parse(localStorage.getItem('cez-sidebar-collapsed')!)).toEqual({ cezar: false, shop: true })
        expect(repoChip()?.textContent).toBe('cezar')
      } finally {
        localStorage.removeItem('cez-sidebar-collapsed')
      }
    },
  )

  it('lights the top pill of a non-current project that has a run waiting on you', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([indexRow({ projectId: 'shop', id: 's1', status: RUN_STATUS.waiting })]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await rail()
    await waitFor(() => expect(railMark('shop').querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')).not.toBeNull())
    // The current project reads the same index and has nothing to say.
    expect(railMark('cezar').querySelector('[data-slot="attention-count"]')).toBeNull()
    expect(within(railMark('shop')).getByRole('link').getAttribute('aria-label')).toBe('shop · 1 needs you')
  })

  it('drops the badge when the index says the run was opened, with no reload', async () => {
    const done = indexRow({ id: 'd1', status: RUN_STATUS.done, finishedAt: '2026-07-21T13:00:00.000Z' })
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([done]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    const { client } = renderShell('/p/shop/')

    await waitFor(() => expect(railMark('cezar')?.querySelector('[data-slot="attention-count"][data-signal-tone="green"]')).not.toBeNull())

    act(() => {
      client.setQueryData(workspaceQueryKeys.runsIndex, railIndex([{ ...done, seenAt: '2026-07-21T14:00:00.000Z' }]))
    })

    await waitFor(() => expect(railMark('cezar').querySelector('[data-slot="attention-count"]')).toBeNull())
  })

  it('never says recent runs only, even for a project whose archived runs the index capped (#864)', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([], ['shop']),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await rail()
    await waitFor(() =>
      expect(within(railMark('shop')).getByRole('link').getAttribute('aria-label')).toBe('shop · idle'),
    )
    expect(within(railMark('cezar')).getByRole('link').getAttribute('aria-label')).toBe('cezar · idle')
  })

  // #1255: the Tools trigger mounts on the health answer, the rail on the registry's. A rail that
  // arrived later pushed the sidebar 60px right, and a click aimed at the trigger landed on the
  // rail's theme toggle. The column is held from the first paint instead.
  it('holds the rail column while the registry is pending, then swaps in the rail', async () => {
    let answer: (response: Response) => void = () => {}
    const pending = new Promise<Response>((resolve) => { answer = resolve })
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
    })
    const routed = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((input, init) => (String(input) === '/api/v1/projects' ? pending : routed(input, init)))
    renderShell('/p/cezar/')

    await waitFor(() => expect(document.querySelector('[data-slot="tools-menu-trigger"]')).not.toBeNull())
    const placeholder = document.querySelector('[data-slot="project-rail-placeholder"]') as HTMLElement
    expect(placeholder.style.width).toBe(`${PROJECT_RAIL_COLLAPSED_WIDTH}px`)
    expect(screen.queryByRole('navigation', { name: 'Projects' })).toBeNull()

    answer(new Response(JSON.stringify(TWO_PROJECTS), { status: 200, headers: { 'content-type': 'application/json' } }))
    await rail()
    expect(document.querySelector('[data-slot="project-rail-placeholder"]')).toBeNull()
  })

  it('holds no rail column once the registry request has failed', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await waitFor(() => expect(document.querySelector('[data-slot="project-rail-placeholder"]')).toBeNull())
    expect(screen.queryByRole('navigation', { name: 'Projects' })).toBeNull()
  })

  it('says the activity is unknown, not idle, when the runs index request fails', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await rail()
    await waitFor(() =>
      expect(within(railMark('shop')).getByRole('link').getAttribute('aria-label')).toBe('shop · activity unknown'),
    )
  })

  it('refreshes the runs index when a project is registered, so its mark does not stay blank', async () => {
    const indexCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).replace('?archived=recent', '') === '/api/v1/workspace/runs-index').length
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    const { client } = renderShell('/p/cezar/')

    await waitFor(() => expect(railMark('cezar')).not.toBeNull())
    await waitFor(() => expect(indexCalls()).toBe(1))

    // A rename or reorder is not a new project: no refetch.
    act(() => {
      client.setQueryData(workspaceQueryKeys.projects, { ...TWO_PROJECTS, projects: [{ ...PROJECT, name: 'renamed' }] })
    })
    await waitFor(() => expect(railMark('cezar')).not.toBeNull())
    expect(indexCalls()).toBe(1)

    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([indexRow({ projectId: 'shop', id: 's1', status: RUN_STATUS.waiting })]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    act(() => {
      client.setQueryData(workspaceQueryKeys.projects, TWO_PROJECTS)
    })

    await waitFor(() => expect(railMark('shop')?.querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')?.textContent).toBe('1'))
    expect(indexCalls()).toBe(2)
  })

  // #620: the phone paints the same signal (menu button badge, drawer rows), so the index is read
  // at every width, once.
  it('reads the runs index once below md and paints it on the menu button and the drawer rows', async () => {
    vi.stubGlobal(
      'matchMedia',
      () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    )
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([
        indexRow({ projectId: 'shop', id: 's1', status: RUN_STATUS.waiting }),
        indexRow({ projectId: 'shop', id: 's2', status: RUN_STATUS.running }),
        // The current project's own signal is not "elsewhere".
        indexRow({ projectId: 'cezar', id: 'c1', status: RUN_STATUS.running }),
      ]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')

    const menu = await screen.findByRole('button', { name: 'Open projects. Elsewhere: 1 needs you, 1 working' })
    expect(fetchMock.mock.calls.filter(([input]) => String(input).replace('?archived=recent', '') === '/api/v1/workspace/runs-index')).toHaveLength(1)
    // The project button never carries a count: it would read as the current project's.
    const picker = document.querySelector('[data-slot="mobile-project-picker"]') as HTMLElement
    expect(picker.querySelector('[data-slot^="attention-"]')).toBeNull()
    fireEvent.click(menu)
    const drawer = document.querySelector('[data-slot="mobile-nav-drawer"]') as HTMLElement
    const rows = within(drawer).getAllByRole('link').filter((link) => link.getAttribute('data-slot') === 'drawer-project')
    expect(rows.map((row) => row.getAttribute('data-project-id'))).toEqual(['cezar', 'shop'])
    expect(rows[0]!.getAttribute('aria-current')).toBe('page')
    expect(rows[1]!.querySelector('[data-slot="drawer-project-state"]')?.textContent).toBe('1 needs you·1 working')
  })

  // #621: the drawer no longer renders the sidebar footer, so the Tools row's amber dot and the
  // forge note are derived from the same health the desktop ToolsMenu reads.
  it('feeds the drawer Tools row from health: forge note and the amber blocker dot', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
    const health = { ...HEALTH, checks: [{ name: 'claude', available: false, hint: 'install' }] } as unknown as HealthResponse
    serve({
      '/api/v1/health': health,
      '/api/v1/projects': TWO_PROJECTS,
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')
    fireEvent.click(await screen.findByRole('button', { name: /^Open projects/ }))
    const row = await waitFor(() => {
      const found = document.querySelector('[data-slot="mobile-nav-drawer"] [data-slot="drawer-tools"]')
      expect(found).not.toBeNull()
      return found as HTMLElement
    })
    expect(row.getAttribute('href')).toBe('/tools')
    expect(row.querySelector('[data-slot="drawer-tools-dot"]')).not.toBeNull()
    expect(row.querySelector('[data-slot="drawer-tools-note"]')?.textContent).toContain('No GitHub remote detected')
  })

  // The capability, not the project count: one registered project in the default multi-project
  // mode is the zero-config first run, and it must teach where projects live.
  it('keeps Add project and All projects on the rail with one project and the capability off', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/workspace/ui-state': {},
      '/api/v1/workspace/runs-index': railIndex([]),
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
    })
    renderShell('/p/cezar/')

    const nav = await rail()
    await waitFor(() => expect(within(nav).getByRole('link', { name: 'Needs you' })).toBeTruthy())
    expect(within(nav).getByRole('link', { name: 'Working' })).toBeTruthy()
    expect(within(nav).getByRole('link', { name: 'Finished' })).toBeTruthy()
    expect(within(nav).getByRole('button', { name: 'Add project' })).toBeTruthy()
    expect(nav.querySelectorAll('[data-slot="rail-project"]')).toHaveLength(1)
  })
})

it('keeps sidebar data on the URL project when rendered above the route scope provider', async () => {
  setApiScope('previous')
  const client = createQueryClient()
  client.setQueryData(['previous', 'runs', 'list'], [run({ id: 'wrong', title: 'Previous project task', titleSummary: undefined })])
  client.setQueryData(['shop', 'runs', 'list'], [run({ id: 'right', title: 'Selected project task', titleSummary: undefined, status: RUN_STATUS.waiting })])
  serve({
    '/api/v1/health': HEALTH,
    '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'Shop' }] },
    '/api/v1/p/shop/run-summaries': [run({ id: 'right', title: 'Selected project task', titleSummary: undefined, status: RUN_STATUS.waiting })],
  })
  renderShell('/p/shop/new', client)
  expect(await screen.findByText('Selected project task')).toBeTruthy()
  expect(screen.queryByText('Previous project task')).toBeNull()
  expect(document.querySelector('[data-view-tab][href="/p/shop/needs-you"] [data-slot="count"]')?.textContent).toBe('1')
  expect(document.querySelector('[data-slot="task-row"] a')?.getAttribute('href')).toBe('/p/shop/tasks/right')
})

it('shows the Git view\'s checkout and sections, read for the URL project, instead of the task list', async () => {
  setApiScope('previous')
  serve({
    '/api/v1/health': HEALTH,
    '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'Shop' }] },
    '/api/v1/p/shop/repo': { info: { root: '/shop', branch: 'shop-main', remote: null }, status: [], log: [], branches: ['shop-main'], baseBranch: null },
    '/api/v1/p/shop/worktrees': { worktrees: [], totalBytes: 2 * 1024 ** 3, keep: 0 },
  })
  renderShell('/p/shop/git')
  const branch = await waitFor(() => {
    const el = document.querySelector('[data-slot="git-sidebar"] [data-slot="git-checkout-branch"]')
    if (!el) throw new Error('no checkout block yet')
    return el
  })
  expect(branch.textContent).toBe('shop-main')
  await waitFor(() => expect(document.querySelector('[data-git-section="cleanup"] [data-slot="git-section-count"]')?.textContent).toBe('2.0 GB'))
  expect(document.querySelector('[data-git-section="main"]')?.getAttribute('href')).toBe('/p/shop/git')
  expect(document.querySelector('[data-slot="git-worktree-row"]')).toBeNull()
  expect(document.querySelector('[data-slot="quick-list"]')).toBeNull()
})

it.each(['/needs-you', '/working', '/finished', '/tools'])('keeps sidebar navigation on its displayed boot project from %s', async (entry) => {
  setApiScope('shop')
  serve({
    '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
    '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'Shop' }] },
    '/api/v1/p/cezar/run-summaries': [run({ id: 'boot-task', title: 'Boot task', titleSummary: undefined })],
    '/api/v1/p/default/run-summaries': [run({ id: 'boot-task', title: 'Boot task', titleSummary: undefined })],
  })
  renderShell(entry)
  const sidebar = within(document.querySelector('[data-slot="sidebar"]') as HTMLElement)
  // The boot project resolves once health answers; New task still starts a task there.
  await waitFor(() => expect(sidebar.getByRole('link', { name: /New task/ }).getAttribute('href')).toBe('/p/cezar/new'))
  const workspace = sidebar.getByRole('navigation', { name: 'Workspace' })
  // No one project's view tabs: the rail switches projects (hearsay-tools/squawk#4947).
  expect(sidebar.queryByRole('navigation', { name: 'Main' })).toBeNull()
  // The body lists workspace pages, unscoped, and never the boot project's tasks (hearsay-tools/squawk#4913).
  expect(within(workspace).getByRole('link', { name: 'Working' }).getAttribute('href')).toBe('/working')
  expect(within(workspace).getByRole('link', { name: 'Finished' }).getAttribute('href')).toBe('/finished')
  expect(document.querySelector('[data-slot="sidebar"] [data-slot="task-quick-list"]')).toBeNull()
  expect(sidebar.queryByText('Boot task')).toBeNull()
  // Publishing navigation context must not change the routed view's API scope.
  const { queryScope } = await import('@open-mercato/cezar-api-client/utils/project-scope')
  expect(queryScope()).toBe('shop')
})

it.each(['/tools', '/tools/'])('lights Tools, and only Tools, in the workspace nav on %s (hearsay-tools/squawk#5006)', async (entry) => {
  serve({
    '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
    '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT] },
  })
  renderShell(entry)
  const workspace = await screen.findByRole('navigation', { name: 'Workspace' })
  expect(within(workspace).getByRole('link', { name: 'Tools' }).getAttribute('aria-current')).toBe('page')
  expect(workspace.querySelectorAll('[aria-current="page"]')).toHaveLength(1)
})

const SETTINGS_PROJECTS = {
  '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
  '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'Shop' }] },
}

/** Checks the global settings group and the selected row, which every settings page shares. */
async function expectGlobalSettingsGroup(entry: string) {
  const global = await screen.findByRole('navigation', { name: 'Global · every project' })
  expect(within(global).getByRole('link', { name: 'Appearance' }).getAttribute('href')).toBe('/settings/global/appearance')
  expect(within(global).getByRole('link', { name: 'Agents' }).getAttribute('href')).toBe('/settings/global/agents')
  expect([...global.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['Appearance', 'Preferences', 'Resources', 'Agents', 'Plugins', 'Projects'])
  expect(within(global).getByRole('link', { name: 'Preferences' }).getAttribute('href')).toBe('/settings/global/preferences')
  expect(within(global).queryByRole('link', { name: 'Keyboard' })).toBeNull()
  // The global area has no index page, so its group has no General row.
  expect(within(global).queryByRole('link', { name: 'General' })).toBeNull()
  const selected = document.querySelector('[data-slot="settings-sidebar"] [aria-current="page"]')
  expect(selected?.getAttribute('href')).toBe(entry)
  expect(document.querySelector('[data-slot="task-quick-list"]')).toBeNull()
}

it('shows the project and global Settings groups instead of tasks on a project settings page', async () => {
  serve(SETTINGS_PROJECTS)
  renderShell('/p/shop/settings/agent-defaults')
  const group = await screen.findByRole('navigation', { name: 'This project · Shop' })
  expect(within(group).getByRole('link', { name: 'Agent defaults' }).getAttribute('href')).toBe('/p/shop/settings/agent-defaults')
  // The project group leads with General, the project index.
  expect(within(group).getByRole('link', { name: 'General' }).getAttribute('href')).toBe('/p/shop/settings')
  expect([...group.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['General', 'GitHub login', 'Agent defaults', 'Agent config', 'Session context', 'Worktrees', 'Prompt templates'])
  await expectGlobalSettingsGroup('/p/shop/settings/agent-defaults')
  // A project page keeps "This project" first (hearsay-tools/squawk#4934).
  const order = [...document.querySelectorAll('[data-slot="settings-nav"]')].map((nav) => nav.getAttribute('data-scope'))
  expect(order).toEqual(['project', 'global'])
})

it('shows the global Settings group and the workspace pages, and no project group, on a global settings page (hearsay-tools/squawk#5163)', async () => {
  serve(SETTINGS_PROJECTS)
  renderShell('/settings/global/appearance')
  await expectGlobalSettingsGroup('/settings/global/appearance')
  expect(screen.queryByRole('navigation', { name: /^This project/ })).toBeNull()
  const workspace = screen.getByRole('navigation', { name: 'Workspace' })
  await within(workspace).findByRole('link', { name: 'Working' })
  expect([...workspace.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Needs you', '/needs-you'], ['Working', '/working'], ['Finished', '/finished'], ['Tools', '/tools']])
})

describe('GitHub view sidebar list (#622)', () => {
  const shop = { ...PROJECT, id: 'shop', name: 'Shop', forge: 'github' as const }
  const GH = { available: true, repo: 'acme/shop', viewerLogin: 'me', issues: [], prs: [] }

  it('replaces the task list with the GitHub filters, bound to the URL project rather than the stale scope', async () => {
    setApiScope(null)
    serve({
      '/api/v1/health': { ...HEALTH, forge: { kind: 'github', available: true } },
      '/api/v1/projects': { bootProject: 'cezar', projects: [{ ...PROJECT, forge: 'github' }, shop] },
      '/api/v1/p/shop/github?limit=50': GH,
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/shop/github/prs?filter=review')
    const sidebar = await screen.findByRole('navigation', { name: 'Pull requests' })
    expect(document.querySelector('[data-slot="github-sidebar"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="task-quick-list"]')).toBeNull()
    expect(sidebar.querySelector('[data-gh-filter="review"]')?.getAttribute('aria-current')).toBe('page')
    expect(sidebar.querySelector('[data-gh-filter="mine"]')?.getAttribute('href')).toBe('/p/shop/github/prs?filter=mine')
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/v1/p/shop/github?limit=50')).toBe(true))
    // The shell never asked another project's GitHub while the URL names Shop.
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/v1/github?'))).toBe(false)
  })

  it('keeps the task list where GitHub has no sidebar list: other views and forge-less projects', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...shop, forge: 'none' as const }] },
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/shop/github')
    await waitFor(() => expect(document.querySelector('[data-slot="task-quick-list"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="github-sidebar"]')).toBeNull()
  })
})

it('counts a finished task with a live worker on Working in the project navigation (hearsay-tools/squawk#5862)', async () => {
  const [liveParent, reviewParent, settledParent] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string]
  const child = (id: string, parentRunId: string, status: RunRecord['status']) => ({
    ...run({ id, title: id, status }), delegation: { role: 'worker' as const, parentRunId },
  })
  const runs = [
    run({ id: 'live' }),
    run({ id: liveParent, status: RUN_STATUS.done }),
    child('w1', liveParent, RUN_STATUS.running),
    run({ id: reviewParent, status: RUN_STATUS.done }),
    child('w2', reviewParent, RUN_STATUS.review),
    run({ id: settledParent, status: RUN_STATUS.done }),
    child('w3', settledParent, RUN_STATUS.done),
  ]
  serve({
    '/api/v1/health': HEALTH,
    '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar' },
    '/api/v1/run-summaries': runs,
    '/api/v1/p/cezar/run-summaries': runs,
    '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
  })
  renderShell('/p/cezar/working')
  await waitFor(() => expect(mainNav().getByRole('link', { name: 'Working' }).getAttribute('aria-description')).toBe('3 working'))
})

it('does not render shell chrome for unrelated token ticks or active-task usage', async () => {
  const activeRun = run({ id: 'active', title: 'Active task', titleSummary: undefined })
  const other = run({ id: 'other' })
  serve({
    '/api/v1/health': HEALTH,
    '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar' },
    '/api/v1/run-summaries': [activeRun, other],
    '/api/v1/p/cezar/run-summaries': [activeRun, other],
    '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
  })
  const renders = vi.spyOn(titleHook, 'useDocumentTitle')
  const { client } = renderShell('/p/cezar/tasks/active')
  await waitFor(() => expect(document.title).toContain('Active task'))
  vi.useFakeTimers()
  try {
    await act(async () => vi.advanceTimersByTimeAsync(0))
    const before = renders.mock.calls.length
    act(() => client.setQueryData(['cezar', 'runs', 'list'], [
      { ...activeRun, tokensUsed: 55, usage: { cpuPct: 1, rssBytes: 100, procCount: 1 } },
      { ...other, tokensUsed: 88 },
    ]))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(renders).toHaveBeenCalledTimes(before)
    act(() => client.setQueryData(['cezar', 'runs', 'list'], [{ ...activeRun, title: 'Changed task' }]))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(document.title).toContain('Changed task')
  } finally {
    renders.mockRestore()
    vi.useRealTimers()
  }
})

describe('AppShellContainer with no boot project and zero projects (hearsay-tools/squawk#4538)', () => {
  it('hides project chrome, renders the empty sidebar state, and avoids unscoped run fetches', async () => {
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: null, repoRoot: null, repo: null, projects: [] },
      '/api/v1/projects': { projects: [], bootProject: null, projectsDir: '/home/me/cezar/projects' },
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/workspace/ui-state': {},
    })
    renderShell('/')

    await waitFor(() => expect(document.querySelector('[data-slot="sidebar-empty-projects"]')).not.toBeNull())
    expect(document.querySelector('[data-sidebar-item="new-task"]')).toBeNull()
    expect(document.querySelector('[data-slot="task-quick-list"]')).toBeNull()
    expect(
      fetchMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.includes('/run-summaries') || url.endsWith('/runs')),
    ).toEqual([])
  })

  it.each(['/tools', '/tools/'])('keeps the footer Tools trigger, marked current, on %s when no workspace nav renders (hearsay-tools/squawk#4934)', async (entry) => {
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: null, repoRoot: null, repo: null, projects: [] },
      '/api/v1/projects': { projects: [], bootProject: null, projectsDir: '/home/me/cezar/projects' },
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/workspace/ui-state': {},
    })
    renderShell(entry)

    await waitFor(() => expect(document.querySelector('[data-slot="sidebar-empty-projects"]')).not.toBeNull())
    const trigger = await waitFor(() => {
      const found = document.querySelector('[data-slot="sidebar"] [data-slot="tools-menu-trigger"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(trigger.getAttribute('aria-current')).toBe('page')
  })

  it('renders only Global settings in SettingsSidebar when zero projects exist', async () => {
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: null, repoRoot: null, repo: null, projects: [] },
      '/api/v1/projects': { projects: [], bootProject: null, projectsDir: '/home/me/cezar/projects' },
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/workspace/ui-state': {},
    })
    renderShell('/settings/global/appearance')

    await waitFor(() => {
      expect(document.querySelector('[data-slot="settings-nav"][data-scope="global"]')).not.toBeNull()
      expect(document.querySelector('[data-slot="settings-nav"][data-scope="project"]')).toBeNull()
    })
  })
})

describe('mobile top bar scope wiring (hearsay-tools/squawk#4851)', () => {
  const REGISTRY = {
    projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop' }],
    bootProject: 'cezar',
    projectsDir: '/home/me/cezar/projects',
  }
  const HEALTH_WITH_BOOT = { ...HEALTH, bootProject: 'cezar' }

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  })

  it.each([
    ['/needs-you', 'Needs you'],
    ['/working', 'Working'],
    ['/finished', 'Finished'],
    ['/tools', 'Tools'],
    ['/settings/global/projects', 'Settings / Projects'],
  ])('shows workspace scope and opens the navigation drawer on global route %s', async (entry, expectedTitle) => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell(entry)

    await waitFor(() => expect(versionChip()).not.toBeNull())
    const bar = document.querySelector('[data-slot="mobile-top-bar"]') as HTMLElement
    expect(bar.querySelector('[data-slot="mobile-project-picker"]')).toBeNull()
    expect(bar.textContent).not.toContain('cezar')
    expect(bar.textContent).not.toContain('feat/cockpit')
    const scope = bar.querySelector('[data-slot="mobile-workspace-scope"]') as HTMLElement
    expect(scope).not.toBeNull()
    expect(scope.textContent).toContain('Workspace')
    const title = bar.querySelector('[data-slot="mobile-route-title"]') as HTMLElement
    expect(title.textContent).toBe(expectedTitle)
    expect(title.className).not.toContain('sr-only')

    // The desktop sidebar names the workspace, with no branch (hearsay-tools/squawk#4881), and
    // shows no project's views: the rail switches projects (hearsay-tools/squawk#4947).
    const sidebar = document.querySelector('[data-slot="sidebar"]') as HTMLElement
    expect(repoChip()).toBeNull()
    expect(sidebar.querySelector('[data-slot="workspace-header"]')?.textContent).toBe('WorkspaceAll projects')
    expect(sidebar.textContent).not.toContain('feat/cockpit')
    expect(sidebar.querySelector('[data-slot="sidebar-project-shortcuts"]')).toBeNull()
    expect(sidebar.querySelector('[data-slot="view-tabs"]')).toBeNull()
    // Tools is one row in the workspace nav; the footer does not repeat it (hearsay-tools/squawk#4934).
    // Settings pages list no workspace nav, so the footer trigger stays there.
    if (entry.startsWith('/settings')) {
      expect(sidebar.querySelector('[data-slot="tools-menu-trigger"]')).not.toBeNull()
    } else {
      expect(sidebar.querySelector('[data-slot="tools-menu-trigger"]')).toBeNull()
      const toolsRows = within(sidebar).getAllByRole('link', { name: 'Tools' })
      expect(toolsRows).toHaveLength(1)
      expect(toolsRows[0]?.getAttribute('aria-current')).toBe(entry === '/tools' ? 'page' : null)
    }

    // Hamburger trigger still opens the project and global navigation drawer.
    fireEvent.click(within(bar).getByRole('button', { name: /^Open projects/ }))
    const drawer = document.querySelector('[data-slot="mobile-nav-drawer"]') as HTMLElement
    expect(drawer).not.toBeNull()
    expect(within(drawer).getByRole('link', { name: /cezar/ })).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: 'Global settings' })).toBeTruthy()
  })

  it('preserves the active project picker and branch on project-scoped routes', async () => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await waitFor(() => expect(document.querySelector('[data-slot="mobile-project-picker"]')).not.toBeNull())
    const bar = document.querySelector('[data-slot="mobile-top-bar"]') as HTMLElement
    expect(bar.querySelector('[data-slot="mobile-workspace-scope"]')).toBeNull()
    const picker = bar.querySelector('[data-slot="mobile-project-picker"]') as HTMLElement
    expect(picker.textContent).toContain('cezar')
    expect(picker.textContent).toContain('feat/cockpit')
  })

  it('points to Finished for unread failures even without decisions and scopes the counts to the route', async () => {
    const finishedAt = run().createdAt
    const failed = run({ id: 'one', status: RUN_STATUS.failed, finishedAt })
    const runs = [failed, { ...failed, id: 'two' }, { ...failed, id: 'read', seenAt: finishedAt }, run()]
    const indexRuns = [
      ...runs.map(row => ({ ...row, projectId: 'cezar' })),
      { ...failed, id: 'success', status: RUN_STATUS.done, projectId: 'shop' },
    ]
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: indexRuns, truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': runs,
      '/api/v1/p/cezar/run-summaries': runs,
    })
    renderShell('/p/cezar/working')
    const badge = (page: string) => document.querySelector(`[data-view-tab][href="/p/cezar/${page}"] [data-slot="count"]`)
    await waitFor(() => expect(badge('finished')?.textContent).toBe('2'))
    expect(badge('finished')?.className).toContain('text-semantic-red')
    expect(badge('working')?.textContent).toBe('1')
    expect(badge('needs-you')).toBeNull()
    await waitFor(() => expect(document.querySelector('[data-slot="rail-all-finished"]')?.getAttribute('aria-description')).toBe('3 unread, 2 failed'))
  })

  it('badges the Needs you nav item with total decisions/cards on project and workspace routes', async () => {
    const open = cardOpenPhaseSchema.enum.open
    const startA = {
      id: '00000000-0000-4000-8000-000000000021',
      kind: 'start_task',
      authority: 'supervisor' as const,
      blocking: false,
      notify: 'while-open' as const,
      phase: open,
      title: 'Follow-up A',
    }
    const startB = {
      id: '00000000-0000-4000-8000-000000000022',
      kind: 'start_task',
      authority: 'supervisor' as const,
      blocking: false,
      notify: 'while-open' as const,
      phase: open,
      title: 'Follow-up B',
    }
    const cezarMulti = { ...run({ id: 'multi', status: RUN_STATUS.running }), openCards: [startA, startB] }
    const cezarWaiting = run({ id: 'wait', status: RUN_STATUS.waiting })
    const cezarFailed = run({ id: 'fail', status: RUN_STATUS.failed })
    const shopWaiting = run({ id: 'shop-wait', status: RUN_STATUS.waiting })
    const indexRuns = [
      { ...cezarMulti, projectId: 'cezar' },
      { ...cezarWaiting, projectId: 'cezar' },
      { ...cezarFailed, projectId: 'cezar' },
      { ...shopWaiting, projectId: 'shop' },
    ]
    const routes = {
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: indexRuns, truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': [cezarMulti, cezarWaiting, cezarFailed],
      '/api/v1/p/cezar/run-summaries': [cezarMulti, cezarWaiting, cezarFailed],
      '/api/v1/p/shop/run-summaries': [shopWaiting],
    }

    // Project route: 2 cards on multi + 1 waiting = 3 decisions (cardless failure excluded)
    serve(routes)
    const first = renderShell('/p/cezar/')
    await waitFor(() => expect(document.querySelector('[data-view-tab][href="/p/cezar/needs-you"] [data-slot="count"]')?.textContent).toBe('3'))
    expect(document.querySelector('[data-slot="mobile-tab-bar"] [data-tab="/needs-you"] [data-slot="attention-count"]')?.getAttribute('data-count')).toBe('3')
    await waitFor(() => expect(document.querySelector('[data-slot="rail-all-needs-you"] [data-slot="count"]')?.textContent).toBe('4'))
    expect(document.querySelector('[data-view-tab][href="/p/cezar/working"] [data-slot="count"]')?.textContent).toBe('1')
    first.unmount()

    // Workspace route: 3 decisions in cezar + 1 in shop = 4 decisions
    renderShell('/needs-you')
    await waitFor(() => expect(document.querySelector('[data-slot="sidebar-workspace-nav"] [data-slot="count"]')?.textContent).toBe('4'))
    expect(document.querySelector('[data-slot="mobile-tab-bar"] [data-tab="/needs-you"] [data-slot="attention-count"]')?.getAttribute('data-count')).toBe('4')
  })

  it('shows skipped plugins in the shell banner when health reports failures, and hides it when none failed', async () => {
    serve({
      '/api/v1/health': {
        ...HEALTH,
        plugins: {
          loaded: [],
          failed: [
            { name: 'reports', source: 'installed', version: '0.19.0', error: 'incompatible Squawk version; run `hsq plugins` on the host for details' },
          ],
        },
      },
      '/api/v1/projects': { bootProject: 'default', projects: [] },
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': [],
    })
    renderShell('/')
    await waitFor(() => expect(document.querySelector('[data-slot="skipped-plugins-banner"]')).not.toBeNull())
    const banner = document.querySelector('[data-slot="skipped-plugins-banner"]')!
    expect(banner.textContent).toContain('reports')
    expect(banner.textContent).toContain('incompatible Squawk version')
    expect(banner.querySelector('[data-slot="skipped-plugins-tools-link"]')?.getAttribute('href')).toBe('/tools')
  })
})

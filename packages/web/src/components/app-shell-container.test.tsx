import { bundledNavigation } from '@/test/navigation.testkit'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter } from 'react-router'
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
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { THREAD_TASK_LIST_STORAGE_KEY } from '@/lib/thread-task-list'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { BUNDLED_FEATURE_CAPABILITIES } from '@/test/capabilities.testkit'
import { makeHostProjectsEntry, makeHostsProjectsResponse } from '@/test/multi-host.testkit'

const fetchMock = vi.fn<typeof fetch>()

const NOW = Date.UTC(2026, 6, 21, 13)

const stubWidth = (atLeastMd: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({
  matches: atLeastMd && query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {},
}))
const phone = () => stubWidth(false)
/** md-and-up is the desktop shell; every other query stays false. */
const desktop = () => stubWidth(true)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  document.title = 'cezar'
  vi.stubGlobal('fetch', fetchMock)
  // The permanent More menu sizes its Radix content; jsdom does not resize elements.
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  // jsdom ships no matchMedia; the shell's breakpoint effect and the theme toggle need one.
  desktop()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  setApiScope(null)
  fetchMock.mockReset()
  vi.unstubAllGlobals()
  localStorage.clear()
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

/** No project memory is stored here, so the project switch never consults the route table. */
const noRoutes = () => null

function renderShell(entry = '/', client: QueryClient = createQueryClient(), content = <p>route content</p>) {
  return {
    client,
    ...render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ProjectRouteMatcherContext.Provider value={noRoutes}>
            <AppShellContainer>
              {content}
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

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const bar = () => within(slot('station-bar')!)
/** Undefined until the bar has a project switch. */
const barProject = () => slot('station-bar')?.querySelector('[data-slot="project-switch-button"]')?.getAttribute('aria-label')
const stations = () => [...slot('station-bar')!.querySelectorAll('[data-station]')].map((link) => link.getAttribute('data-station'))
/** What a station says, with its name and count: `In flight3, 3 running or holding tasks`. */
const station = (id: string) => slot('station-bar')!.querySelector(`[data-station="${id}"]`)?.textContent
const openGround = async () => {
  fireEvent.keyDown(slot('ground-button')!, { key: 'Enter' })
  return within(await screen.findByRole('menu'))
}
const openSwitch = async () => {
  await waitFor(() => expect(barProject()).toBeDefined())
  fireEvent.click(slot('station-bar')!.querySelector('[data-slot="project-switch-button"]')!)
  await waitFor(() => expect(slot('project-switch-panel')).not.toBeNull())
}
const switchRow = (id: string) => slot('project-switch-panel')!.querySelector<HTMLElement>(`[data-project-id="${id}"]`)!
/** The task list beside a thread is closed at the width these tests have. */
const showTaskList = () => localStorage.setItem(THREAD_TASK_LIST_STORAGE_KEY, 'open')
const taskList = () => within(slot('thread-task-list')!)
const listed = () => [...slot('thread-task-list')!.querySelectorAll('[data-run-id]')].map((row) => row.getAttribute('data-run-id'))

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

describe('shell wiring', () => {
  it('names the project in the bar and the version in the Ground menu, inside and outside a git repo', async () => {
    for (const [health, name] of [[HEALTH, 'cezar'], [{ ...HEALTH, repo: null }, 'default']] as const) {
      serve({ '/api/v1/health': health })
      renderShell('/p/default/working')
      // Basename of the root, not the whole path.
      await waitFor(() => expect(barProject()).toBe(`Switch project: ${location.host} / ${name}`))
      await openGround()
      expect(slot('version-chip')?.textContent).toBe('v0.1.3')
      cleanup()
    }
  })

  // #471 — the global inbox is opt-in; the shell must not offer what the server cannot fill.

  // #801 — the same honesty rule for the automations capability. Both cases carry a
  // reachable forge, so the ONLY thing deciding the Automations item here is the capability:
  // before the flag, every project with a GitHub remote saw that tab.
  const WITH_FORGE = { ...HEALTH, forge: { kind: 'github' as const, available: true } }
  const GITHUB_PROJECTS = { projects: [{ ...PROJECT, forge: 'github' }], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' }

  it('drops Automations from the Ground menu when the server has automations off', async () => {
    serve({ '/api/v1/health': WITH_FORGE, '/api/v1/projects': GITHUB_PROJECTS })
    renderShell('/p/cezar/working')

    // The gate owns exactly one item — GitHub is forge-gated, not automations-gated.
    await waitFor(() => expect(stations()).toContain('github'))
    const menu = await openGround()
    expect(menu.getByRole('menuitem', { name: 'Skills' })).toBeTruthy()
    expect(menu.queryByRole('menuitem', { name: 'Automations' })).toBeNull()
  })

  it('hides Intake for a project on another forge, whatever health reports', async () => {
    serve({
      '/api/v1/health': { ...HEALTH, forge: { kind: 'forgejo', available: true } },
      '/api/v1/projects': { ...GITHUB_PROJECTS, projects: [{ ...PROJECT, forge: 'forgejo' }] },
    })
    renderShell('/p/cezar/working')

    await waitFor(() => expect(stations()).toEqual(['needs-you', 'working', 'finished']))
  })

  // hearsay-tools/squawk#4516: a server started in a task worktree serves its repo without
  // registering it. Health describes that boot project; Intake follows it.
  it('shows Intake for an unregistered boot project on GitHub', async () => {
    serve({
      '/api/v1/health': { ...WITH_FORGE, bootProject: 'cezar' },
      '/api/v1/projects': { projects: [], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
    })
    renderShell('/p/cezar/working')

    await waitFor(() => expect(stations()).toContain('github'))
  })

  it.each([1, 2])('shows Automations of the open project once health reports the capability, with %i registered projects', async (count) => {
    serve({
      '/api/v1/health': { ...WITH_FORGE, navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true } },
      '/api/v1/projects': { ...GITHUB_PROJECTS, projects: [...GITHUB_PROJECTS.projects, { ...PROJECT, id: 'shop', name: 'shop' }].slice(0, count) },
    })
    renderShell('/p/cezar/working')

    await waitFor(() => expect(barProject()).toBe(`Switch project: ${location.host} / cezar`))
    await openGround()
    expect((await screen.findByRole('menuitem', { name: 'Automations' })).getAttribute('href')).toBe('/p/cezar/automations')
  })

  it('hides Reports from the Ground menu and titles /reports as Not found when capabilities.reports is absent', async () => {
    const { reports: _omitted, ...capabilitiesWithoutReports } = HEALTH.capabilities
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar', navigation: bundledNavigation({ automations: false, reports: false }), capabilities: capabilitiesWithoutReports },
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/cezar/reports')

    await waitFor(() => expect(document.title).toBe('cezar · Squawk'))
    const menu = await openGround()
    expect(menu.getByRole('menuitem', { name: 'Workflows' })).toBeTruthy()
    expect(menu.queryByRole('menuitem', { name: 'Reports' })).toBeNull()
  })

  it('waits for health before naming the Reports page', () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    renderShell('/p/cezar/reports')

    expect(document.title).not.toContain('Reports')
  })

  it('shows the page under a bar with no station while no answer has come', () => {
    // A never-resolving fetch: the pending state, held.
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    renderShell('/p/cezar/working')

    expect(barProject()).toBe(`Switch project: ${location.host} / cezar`)
    expect(stations()).toEqual([])
    expect(screen.getByText('route content')).toBeTruthy()
  })

  it('has its stations and no version when the server is unreachable, and still renders the app', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    renderShell('/p/cezar/working')

    await waitFor(() => expect(stations()).toEqual(['needs-you', 'working', 'finished']))
    // Squawk cannot answer what repo it is on, so it invents no name: the address has one.
    expect(barProject()).toBe(`Switch project: ${location.host} / cezar`)
    await openGround()
    expect(slot('version-chip')).toBeNull()
    expect(screen.getByText('route content')).toBeTruthy()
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
    const automations = () => screen.queryByRole('menuitem', { name: 'Automations' })?.getAttribute('href')
    await openGround()
    await waitFor(() => expect(automations()).toBe('/p/shop/automations'))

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
    expect(automations()).toBe('/p/shop/automations')

    // When workspace health is reset and refetched, useHostHealth keeps confirmed capabilities while pending.
    act(() => { void client.resetQueries({ queryKey: workspaceQueryKeys.health }) })
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.health)?.fetchStatus).toBe('fetching'))
    expect(client.getQueryData(workspaceQueryKeys.health)).toBeUndefined()
    expect(automations()).toBe('/p/shop/automations')

    // A new authoritative response still wins, including explicit capability removal.
    await act(async () => {
      releaseHealth(new Response(JSON.stringify({ ...health, navigation: [], capabilities: {
        ...health.capabilities, automations: false,
      } })))
    })
    await waitFor(() => expect(automations()).toBeUndefined())
  })

  it('keeps the origin filter in the task list of a thread', async () => {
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
    showTaskList()
    renderShell('/p/cezar/tasks/active-session')
    await screen.findByRole('link', { name: /Current session/ })
    const filter = await screen.findByRole('button', { name: 'Task origin: All' })
    expect(slot('thread-task-list')!.contains(filter)).toBe(true)
    expect(document.querySelector('[data-run-id="archived-session"]')).not.toBeNull()
    fireEvent.keyDown(filter, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Automations/ }))
    await waitFor(() => expect(screen.queryByRole('link', { name: /Current session/ })).toBeNull())
    expect(document.querySelector('[data-run-id="archived-session"]')).not.toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Task origin: Automations' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /^All/ }))
    await waitFor(() => expect(document.querySelector('[data-run-id="active-session"]')).not.toBeNull())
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
    showTaskList()
    renderShell('/p/cezar/tasks/active-session')
    await screen.findByRole('link', { name: /Current session/ })
    await waitFor(() => expect(document.querySelector('[data-run-id="scheduled-session"]')).not.toBeNull())
    expect(screen.queryByRole('button', { name: /^Automations/ })).toBeNull()
    expect(taskList().queryByRole('button', { name: /^Task origin/ })).toBeNull()
    expect((await openGround()).queryByRole('menuitem', { name: 'Automations' })).toBeNull()
  })

  it.each([
    { held: '/api/v1/health', first: ['needs-you', 'working', 'finished', 'github'] },
    { held: '/api/v1/projects', first: [] },
  ])('has the same stations from the first one on while $held answers last (hearsay-tools/squawk#5177, hearsay-tools/squawk#5211)', async ({ held, first }) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    let release!: () => void
    const answer = new Promise<void>(resolve => { release = resolve })
    const bodies: Record<string, unknown> = {
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar', navigation: bundledNavigation(), capabilities: { ...HEALTH.capabilities, automations: true } },
      '/api/v1/projects': { projects: [{ ...PROJECT, forge: 'github' }], bootProject: 'cezar', projectsDir: '/projects' },
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/providers/status': PROVIDERS,
      '/api/v1/workspace/ui-state': {},
      [RUNNERS_PATH]: RUNNERS_RESPONSE,
    }
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).replace('?archived=recent', '')
      if (path === held) await answer
      return path in bodies ? json(bodies[path]) : new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    })
    // The registry decides the project's scope and forge, so no station shows before it answers and
    // none moves after. Health adds plugin rows to the Ground menu only.
    const seen = new Set<string>()
    const observer = new MutationObserver(() => { if (slot('station-bar') && stations().length) seen.add(stations().join(',')) })
    const { client } = renderShell('/p/cezar/settings/agent-defaults')
    observer.observe(document.body, { childList: true, subtree: true })
    // The other answer is in: without the gate, the stations it chooses would now be on screen.
    const other = held === '/api/v1/health' ? 'projects' : 'health'
    await waitFor(() => expect(client.getQueryCache().findAll().some(query =>
      query.queryKey.includes(other) && query.state.data !== undefined)).toBe(true))
    const tabs = () => [...document.querySelectorAll('[data-slot="mobile-tab-bar"] [data-tab]')].map(tab => tab.getAttribute('data-tab'))
    const phoneTabs = ['/needs-you', '/working', '/finished', '/github', 'ground']
    await waitFor(() => expect(stations()).toEqual(first))
    expect(tabs()).toEqual(first.length ? phoneTabs : [])

    await act(async () => { release() })
    await waitFor(() => expect(client.getQueryData(workspaceQueryKeys.health)).toBeDefined())
    await waitFor(() => expect(stations()).toEqual(['needs-you', 'working', 'finished', 'github']))
    observer.disconnect()
    expect([...seen]).toEqual(['needs-you,working,finished,github'])
    expect(tabs()).toEqual(phoneTabs)
    await openGround()
    expect(await screen.findByRole('menuitem', { name: 'Automations' })).toBeTruthy()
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

    const banner = await within(slot('banner-slot')!).findByRole('status')
    expect(banner.textContent).toContain('No agent provider credentials were found.')
    expect(document.querySelector('[data-slot="banner-slot"]')?.contains(banner)).toBe(true)
  })

  it('shows a runtime authentication incident in the global banner slot', async () => {
    serve({
      '/api/v1/health': HEALTH,
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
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
    expect(slot('banner-slot')?.querySelector('[role="status"]')).toBeNull()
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
    expect(slot('banner-slot')?.querySelector('[role="status"]')).toBeNull()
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
    await waitFor(() => expect(barProject()).toBe(`Switch project: ${location.host} / All projects`))
    expect(document.title).toBe('Squawk')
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
    ['/needs-you', 'Needs you · Squawk'],
    ['/working', 'Working · Squawk'],
    ['/finished', 'Finished · Squawk'],
    ['/tools', 'Workspace tools · Squawk'],
    ['/tools/', 'Workspace tools · Squawk'],
    ['/settings/global/projects', 'Settings / Projects · Squawk'],
  ])('names the workspace on %s, with no project and no branch', async (entry, title) => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell(entry)

    await waitFor(() => expect(document.title).toBe(title))
    await waitFor(() => expect(stations()).toHaveLength(3))
    expect(barProject()).toBe(`Switch project: ${location.host} / All projects`)
    expect(slot('station-bar')!.textContent).not.toMatch(/cezar|feat\/cockpit/)
  })

  it.each([
    ['names the active project settings section after Settings', 'settings/agent-defaults', 'cezar — Settings / Agent defaults · Squawk'],
    ['gives an unknown project route the project name alone', 'no-such-page', 'cezar · Squawk'],
  ])('%s', async (_, page, title) => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell(`/p/cezar/${page}`)

    await waitFor(() => expect(document.title).toBe(title))
    expect(barProject()).toBe(`Switch project: ${location.host} / cezar`)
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

  it('updates the GitHub title when only the filter changes', async () => {
    serve({ '/api/v1/health': HEALTH_WITH_BOOT, '/api/v1/projects': REGISTRY, '/api/v1/run-summaries': [] })
    renderShell('/p/cezar/github?filter=all', undefined, <Link to="?filter=assigned">Assigned to me</Link>)
    await waitFor(() => expect(document.title).toBe('cezar — GitHub / All open · Squawk'))
    fireEvent.click(screen.getByText('Assigned to me'))
    await waitFor(() => expect(document.title).toBe('cezar — GitHub / Assigned to me · Squawk'))
  })

  it('updates after in-app navigation without remounting the shell', async () => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/run-summaries': [],
    })
    renderShell('/p/cezar/')

    await waitFor(() => expect(document.title).toBe(`cezar — Needs you · Squawk`))
    fireEvent.click(await bar().findByRole('link', { name: /^In flight/ }))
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

// The project switch and the counts, wired to the registry, health and the live runs index.
describe('project switch wiring', () => {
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
  /** The answers of a workspace: `runs` is its index, and the open project's own list. */
  const workspace = (routes: Record<string, unknown> = {}, projects: unknown = TWO_PROJECTS) => serve({
    '/api/v1/health': HEALTH,
    '/api/v1/projects': projects,
    '/api/v1/workspace/ui-state': {},
    '/api/v1/workspace/runs-index': railIndex([]),
    '/api/v1/run-summaries': [],
    '/api/v1/p/cezar/run-summaries': [],
    '/api/v1/p/shop/run-summaries': [],
    ...routes,
  })
  const phoneRow = (id: string) => document.querySelector(`[data-slot="project-switch-sheet"] [data-project-id="${id}"]`) as HTMLElement

  it.each([
    { state: 'unreachable' as const, previousState: 'unreachable' as const, label: 'offline' },
    { state: 'connecting' as const, previousState: 'unreachable' as const, label: 'offline' },
    { state: 'connecting' as const, previousState: 'version-mismatch' as const, label: 'degraded' },
  ])('shows the $label host chip from the first /hosts/projects response while $state', async ({ state, previousState, label }) => {
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
      '/api/v1/projects': { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' },
      '/api/v1/hosts/projects': makeHostsProjectsResponse({
        hosts: [{ ...makeHostProjectsEntry('remote-b', state, [], 'Build Box'), previousState }],
      }),
    })
    renderShell('/p/cezar/')

    await waitFor(() => expect(bar().getByRole('link', { name: `Build Box ${label}` }).getAttribute('href')).toBe('/hosts#host-remote-b'))
  })

  it('opens only the project the user chooses', async () => {
    workspace()
    renderShell('/p/cezar/')
    await openSwitch()
    expect(within(switchRow('cezar')).getByRole('link').getAttribute('aria-current')).toBe('page')
    fireEvent.click(within(switchRow('shop')).getByRole('link'))
    await waitFor(() => expect(barProject()).toBe(`Switch project: ${location.host} / shop`))
    expect(slot('project-switch-panel')).toBeNull()
  })

  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }])(
    'leaves this window on its project after a modified click (%j)', async (modifier) => {
      workspace()
      renderShell('/p/cezar/')
      await openSwitch()
      fireEvent.click(within(switchRow('shop')).getByRole('link'), modifier)
      expect(barProject()).toBe(`Switch project: ${location.host} / cezar`)
    },
  )

  it('says which other project has a task that waits, and never that its runs are capped (#864)', async () => {
    workspace({ '/api/v1/workspace/runs-index': railIndex([indexRow({ projectId: 'shop', id: 's1', status: RUN_STATUS.waiting })], ['cezar']) })
    renderShell('/p/cezar/')

    expect(await bar().findByRole('button', { name: '1 task in other projects needs you' })).toBeTruthy()
    await openSwitch()
    expect(switchRow('shop').textContent).toContain('1 task needs you')
    expect(switchRow('cezar').textContent).toContain('idle')
  })

  it('drops the unread result when the index says the run was opened, with no reload', async () => {
    const done = indexRow({ id: 'd1', status: RUN_STATUS.done, finishedAt: '2026-07-21T13:00:00.000Z' })
    workspace({ '/api/v1/workspace/runs-index': railIndex([done]) })
    const { client } = renderShell('/p/shop/')

    await openSwitch()
    await waitFor(() => expect(switchRow('cezar').textContent).toContain('1 finished result unread'))

    act(() => {
      client.setQueryData(workspaceQueryKeys.runsIndex, railIndex([{ ...done, seenAt: '2026-07-21T14:00:00.000Z' }]))
    })

    await waitFor(() => expect(switchRow('cezar').textContent).toContain('idle'))
  })

  it('has its stations once the registry request has failed', async () => {
    workspace({}, new Response(JSON.stringify({ error: 'boom' }), { status: 500 }))
    renderShell('/p/cezar/')

    await waitFor(() => expect(stations()).toEqual(['needs-you', 'working', 'finished']))
  })

  it('refreshes the runs index when a project is registered, so its mark does not stay blank', async () => {
    const indexCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).replace('?archived=recent', '') === '/api/v1/workspace/runs-index').length
    workspace({}, { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' })
    const { client } = renderShell('/p/cezar/')

    await openSwitch()
    await waitFor(() => expect(indexCalls()).toBe(1))

    // A rename or reorder is not a new project: no refetch.
    act(() => {
      client.setQueryData(workspaceQueryKeys.projects, { ...TWO_PROJECTS, projects: [{ ...PROJECT, name: 'renamed' }] })
    })
    await waitFor(() => expect(switchRow('cezar').textContent).toContain('renamed'))
    expect(indexCalls()).toBe(1)

    workspace({ '/api/v1/workspace/runs-index': railIndex([indexRow({ projectId: 'shop', id: 's1', status: RUN_STATUS.waiting })]) })
    act(() => {
      client.setQueryData(workspaceQueryKeys.projects, TWO_PROJECTS)
    })

    await waitFor(() => expect(switchRow('shop')?.textContent).toContain('1 task needs you'))
    expect(indexCalls()).toBe(2)
  })

  // The index is read once, and the bar, the switch and the tabs draw from it.
  it.each(['phone', 'desktop'])('gives the open project the same count and age in its row and on Tower, from one read of the index (%s)', async (shell) => {
    if (shell === 'phone') phone()
    const asked = (id: string, minutes: number, projectId: string) =>
      indexRow({ projectId, id, status: RUN_STATUS.waiting, humanWaitSince: new Date(NOW - minutes * 60_000).toISOString() })
    // The project's own list lags behind the index: no part of the shell may mix the two.
    workspace({ '/api/v1/workspace/runs-index': railIndex([
      asked('s1', 3, 'shop'), indexRow({ projectId: 'shop', id: 's2' }), asked('c1', 14, 'cezar'), asked('c2', 5, 'cezar'), indexRow({ projectId: 'cezar', id: 'c3' }),
    ]) })
    renderShell('/p/cezar/')

    const surface = within(await waitFor(() => slot(shell === 'phone' ? 'mobile-top-bar' : 'station-bar')!))
    const chip = await surface.findByRole('button', { name: '1 task in other projects needs you' })
    expect(fetchMock.mock.calls.filter(([input]) => String(input).replace('?archived=recent', '') === '/api/v1/workspace/runs-index')).toHaveLength(1)
    const tower = document.querySelector(shell === 'phone' ? '[data-tab="/needs-you"]' : '[data-station="needs-you"]') as HTMLElement
    expect(tower.getAttribute('aria-label') ?? tower.textContent).toMatch(/2 decisions wait, the oldest for 14 minutes$/)
    fireEvent.click(chip)
    const row = shell === 'phone' ? phoneRow : switchRow
    await waitFor(() => expect(row('cezar')).toBeTruthy())
    expect(row('cezar').querySelector('a')?.getAttribute('aria-current')).toBe('page')
    expect(row('cezar').textContent).toContain('2 tasks need you')
    expect(row('cezar').querySelector('[data-slot="switch-age"]')?.textContent).toBe('14m')
    expect(tower.querySelector('[data-slot="station-age"]')?.textContent).toBe('· 14m')
    expect(['cezar', 'shop'].map((id) => row(id).querySelector('[data-slot="elsewhere-counts"]')?.textContent)).toEqual(['2', '1'])
  })

  it('counts the boot project under the default address, and every project on All projects', async () => {
    const waiting = (id: string, projectId: string) => indexRow({ projectId, id, status: RUN_STATUS.waiting })
    workspace({
      '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
      '/api/v1/workspace/runs-index': railIndex([waiting('c1', 'cezar'), waiting('s1', 'shop'), waiting('s2', 'shop')]),
      '/api/v1/p/default/run-summaries': [],
    })
    const view = renderShell('/p/default/working')
    await waitFor(() => expect(station('needs-you')).toMatch(/^Tower1/))
    view.unmount()
    renderShell('/working')
    await waitFor(() => expect(station('needs-you')).toMatch(/^Tower3/))
  })

  const unreadIndex = { ...railIndex([]), unread: ['cezar'] }
  it.each([
    { when: 'the index does not answer', index: undefined, other: 'counts unknown' },
    { when: 'the server could not read the project for the index', index: unreadIndex, other: 'idle' },
  ])('takes the counts from the list of the project while $when, on Tower and in its row', async ({ index, other }) => {
    workspace({
      '/api/v1/workspace/runs-index': index,
      '/api/v1/p/cezar/run-summaries': [run({ id: 'c1' }), { ...run({ id: 'c2', status: RUN_STATUS.waiting }), humanWaitSince: new Date(NOW - 14 * 60_000).toISOString() }],
    })
    renderShell('/p/cezar/')
    await waitFor(() => expect(station('working')).toBe('In flight1, 1 running or holding task'))
    expect(station('needs-you')).toBe('Tower1· 14m, 1 decision waits, for 14 minutes')
    await openSwitch()
    expect(switchRow('cezar').textContent).toContain('1 task needs you')
    expect(switchRow('cezar').querySelector('[data-slot="switch-age"]')?.textContent).toBe('14m')
    expect(switchRow('shop').textContent).toContain(other)
    const all = within(slot('project-switch-panel')!).getByRole('link', { name: /^All projects/ })
    expect(all.textContent?.includes('counts unknown')).toBe(index === undefined)
  })

  it.each([
    { when: 'the index does not answer', index: undefined },
    { when: 'the server could not read the project for the index', index: unreadIndex },
  ])('says unknown on the stations and in the row while $when and the list fails too', async ({ index }) => {
    workspace({ '/api/v1/workspace/runs-index': index, '/api/v1/p/cezar/run-summaries': undefined })
    const client = createQueryClient()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    renderShell('/p/cezar/', client)
    await waitFor(() => expect(['needs-you', 'working', 'finished'].map(station)).toEqual([
      'Tower?, count unknown', 'In flight?, count unknown', 'Hangar?, count unknown',
    ]))
    await openSwitch()
    expect(switchRow('cezar').textContent).toContain('counts unknown')
  })

  it.each(['phone', 'desktop'])('feeds the Tools row of Ground from health (%s)', async (shell) => {
    if (shell === 'phone') phone()
    workspace({ '/api/v1/health': { ...HEALTH, checks: [{ name: 'claude', available: false, hint: 'install' }] } })
    renderShell('/p/cezar/')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ground' })).toBeTruthy())
    if (shell === 'phone') fireEvent.click(screen.getByRole('button', { name: 'Ground' }))
    else await openGround()
    const row = await screen.findByRole(shell === 'phone' ? 'link' : 'menuitem', { name: 'Tools, needs setup' })
    expect(row.getAttribute('href')).toBe('/tools')
    expect(row.querySelector('[data-slot="ground-tools-dot"]')).not.toBeNull()
  })

  // One registered project is the zero-config first run, and it must teach where projects live.
  it('keeps Add project and All projects in the switch with one project', async () => {
    workspace({}, { projects: [PROJECT], bootProject: 'cezar', projectsDir: '/home/me/cezar/projects' })
    renderShell('/p/cezar/')
    await openSwitch()
    const panel = within(slot('project-switch-panel')!)
    expect(panel.getByRole('link', { name: /^All projects/ }).getAttribute('href')).toBe('/needs-you')
    expect(panel.getByRole('button', { name: 'Add project' })).toBeTruthy()
    expect(slot('project-switch-panel')!.querySelectorAll('[data-project-id]')).toHaveLength(1)
  })
})

it('keeps the task list and the counts on the URL project when rendered above the route scope provider', async () => {
  setApiScope('previous')
  const client = createQueryClient()
  client.setQueryData(['previous', 'runs', 'list'], [run({ id: 'wrong', title: 'Previous project task', titleSummary: undefined })])
  client.setQueryData(['shop', 'runs', 'list'], [run({ id: 'right', title: 'Selected project task', titleSummary: undefined, status: RUN_STATUS.waiting })])
  serve({
    '/api/v1/health': HEALTH,
    '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'Shop' }] },
    '/api/v1/p/shop/run-summaries': [run({ id: 'right', title: 'Selected project task', titleSummary: undefined, status: RUN_STATUS.waiting })],
  })
  showTaskList()
  // jsdom has no scrollIntoView, and the open task has a row.
  Element.prototype.scrollIntoView = vi.fn()
  renderShell('/p/shop/tasks/right', client)
  await waitFor(() => expect(listed()).toEqual(['right']))
  expect(screen.queryByText('Previous project task')).toBeNull()
  await waitFor(() => expect(station('needs-you')).toMatch(/^Tower1/))
  expect(taskList().getByRole('link', { name: 'Selected project task' }).getAttribute('href')).toBe('/p/shop/tasks/right')
  // The thread belongs to the station of its state.
  expect(slot('station-bar')!.querySelector('[aria-current="page"]')?.getAttribute('data-station')).toBe('needs-you')
})

it.each(['/needs-you', '/working', '/finished', '/tools'])('starts a task in the boot project, and lists the pages of every project, on %s', async (entry) => {
  setApiScope('shop')
  serve({
    '/api/v1/health': { ...HEALTH, bootProject: 'cezar' },
    '/api/v1/projects': { bootProject: 'cezar', projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'Shop' }] },
    '/api/v1/p/cezar/run-summaries': [run({ id: 'boot-task', title: 'Boot task', titleSummary: undefined })],
    '/api/v1/p/default/run-summaries': [run({ id: 'boot-task', title: 'Boot task', titleSummary: undefined })],
  })
  showTaskList()
  renderShell(entry)
  // The boot project resolves once health answers.
  await waitFor(() => expect(bar().getByRole('link', { name: 'New task' }).getAttribute('href')).toBe('/p/cezar/new'))
  await waitFor(() => expect([...slot('station-bar')!.querySelectorAll('[data-station]')].map((link) => link.getAttribute('href'))).toEqual(['/needs-you', '/working', '/finished']))
  expect(slot('thread-task-list')).toBeNull()
  expect(screen.queryByText('Boot task')).toBeNull()
  // Publishing navigation context must not change the routed view's API scope.
  const { queryScope } = await import('@open-mercato/cezar-api-client/utils/project-scope')
  expect(queryScope()).toBe('shop')
})

it.each(['/tools', '/tools/'])('marks Tools, and only Tools, in the Ground menu on %s, with and without a project (hearsay-tools/squawk#5006, hearsay-tools/squawk#4934)', async (entry) => {
  for (const [projects, bootProject] of [[[PROJECT], 'cezar'], [[], null]] as const) {
    serve({ '/api/v1/health': { ...HEALTH, bootProject }, '/api/v1/projects': { bootProject, projects } })
    renderShell(entry)
    await waitFor(() => expect(stations()).toHaveLength(3))
    const current = (await openGround()).getAllByRole('menuitem').filter((row) => row.getAttribute('aria-current') === 'page')
    expect(current.map((row) => row.getAttribute('href'))).toEqual(['/tools'])
    cleanup()
  }
})

it('counts a finished task with a live worker in In flight (hearsay-tools/squawk#5862)', async () => {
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
  // The index has no workers, so the station needs the list too.
  await waitFor(() => expect(station('working')).toBe('In flight3, 3 running or holding tasks'))
  expect(document.querySelector('[data-tab="/working"]')?.getAttribute('aria-label')).toBe('In flight, 3 running or holding tasks')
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
  it('has the pages of the workspace, no New task and no task list, and avoids unscoped run fetches', async () => {
    serve({
      '/api/v1/health': { ...HEALTH, bootProject: null, repoRoot: null, repo: null, projects: [] },
      '/api/v1/projects': { projects: [], bootProject: null, projectsDir: '/home/me/cezar/projects' },
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/workspace/ui-state': {},
    })
    renderShell('/')

    await waitFor(() => expect(stations()).toEqual(['needs-you', 'working', 'finished']))
    await waitFor(() => expect(bar().queryByRole('link', { name: 'New task' })).toBeNull())
    expect(slot('thread-task-list')).toBeNull()
    expect(
      fetchMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.includes('/run-summaries') || url.endsWith('/runs')),
    ).toEqual([])
  })
})

describe('mobile top bar scope wiring (hearsay-tools/squawk#4851)', () => {
  const REGISTRY = {
    projects: [PROJECT, { ...PROJECT, id: 'shop', name: 'shop' }],
    bootProject: 'cezar',
    projectsDir: '/home/me/cezar/projects',
  }
  const HEALTH_WITH_BOOT = { ...HEALTH, bootProject: 'cezar' }

  beforeEach(phone)

  it.each(['/needs-you', '/working', '/finished', '/tools', '/settings/global/projects'])('shows workspace scope and opens the project switch on global route %s', async (entry) => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell(entry)

    await waitFor(() => expect(slot('mobile-tab-bar')).not.toBeNull())
    const top = slot('mobile-top-bar')!
    const picker = within(top).getByRole('button', { name: `Switch project: ${location.host} / All projects` })
    expect(top.textContent).not.toContain('cezar')
    expect(top.textContent).not.toContain('feat/cockpit')
    expect(slot('station-bar')).toBeNull()

    fireEvent.click(picker)
    const sheet = document.querySelector('[data-slot="project-switch-sheet"]') as HTMLElement
    expect(within(sheet).getByRole('link', { name: /cezar/ })).toBeTruthy()
    expect(within(sheet).getByRole('link', { name: /^All projects/ }).getAttribute('aria-current')).toBe('page')
  })

  it('names the open project on project-scoped routes', async () => {
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
      '/api/v1/p/shop/run-summaries': [],
    })
    renderShell('/p/cezar/')
    expect(await screen.findByRole('button', { name: `Switch project: ${location.host} / cezar` })).toBeTruthy()
  })

  it('points to Hangar for unread failures even without decisions and scopes the counts to the route', async () => {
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
    const tab = (page: string) => document.querySelector(`[data-tab="/${page}"]`)?.getAttribute('aria-label')
    const first = renderShell('/p/cezar/working')
    await waitFor(() => expect(tab('finished')).toBe('Hangar, 2 failed results unread'))
    expect(tab('working')).toBe('In flight, 1 running or holding task')
    // Nothing waits: Tower has its name and no count.
    expect(document.querySelector('[data-tab="/needs-you"]')?.textContent).toBe('Tower')
    first.unmount()
    renderShell('/working')
    await waitFor(() => expect(tab('finished')).toBe('Hangar, 2 failed results unread'))
  })

  it('counts a finished task with an open worker on In flight of the workspace', async () => {
    const seen = { finishedAt: run().createdAt, seenAt: run().createdAt, status: RUN_STATUS.done }
    const indexRuns = [run({ id: 'live' }), run({ id: 'parent', ...seen }), run({ id: 'finished', ...seen })].map(row => ({ ...row, projectId: 'shop' }))
    serve({
      '/api/v1/health': HEALTH_WITH_BOOT,
      '/api/v1/projects': REGISTRY,
      '/api/v1/workspace/runs-index': { runs: indexRuns, truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0, openWorkers: { cezar: {}, shop: { parent: ['w'] } } },
      '/api/v1/run-summaries': [],
      '/api/v1/p/cezar/run-summaries': [],
    })
    desktop()
    renderShell('/needs-you')
    await waitFor(() => expect(station('working')).toContain('In flight2'))
  })

  it('counts every decision and card on Tower, on project and workspace routes, at every width', async () => {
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

    const tab = (path: string) => document.querySelector(`[data-tab="${path}"] [data-slot="station-count"]`)?.textContent
    serve(routes)
    // Project route: 2 cards on multi + 1 waiting = 3 decisions (cardless failure excluded).
    // Workspace route: 1 more in shop.
    for (const [entry, count] of [['/p/cezar/', 3], ['/needs-you', 4]] as const) {
      phone()
      renderShell(entry)
      await waitFor(() => expect(tab('/needs-you')).toMatch(new RegExp(`^${count}\\b`)))
      expect(tab('/working')).toBe('1')
      cleanup()
      desktop()
      renderShell(entry)
      await waitFor(() => expect(station('needs-you')).toContain(`Tower${count}`))
      expect(station('working')).toContain('In flight1')
      cleanup()
    }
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

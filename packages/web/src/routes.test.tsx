import { installApiRoutes, jsonResponse, pendingResponse } from '@/test/fetch-routes'
import { WORKSPACE_CONFIG } from '@/test/workspace-config.testkit'
import { automationsScreen, bundledNavigation } from '@/test/navigation.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRoutesFromElements, MemoryRouter, useLocation, useNavigate, type RouteObject } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cockpitScreenSchema, RESERVED_SCREEN_SEGMENTS } from '@open-mercato/cezar-api-client/contract/cockpit-items'

import { createQueryClient } from './api/query-client'
import { queryKeys, workspaceQueryKeys } from './api/queries'
import type { ProjectsResponse, WorkspaceUiState } from '@open-mercato/cezar-api-client'
import { AppearanceProvider } from './components/appearance-provider'
import { SidebarOriginProvider } from './components/sidebar-origin-filter'
import { ThemeProvider } from './components/theme-provider'
import { LAST_LOCATION_STORAGE_KEY } from './lib/last-location'
import { AppRoutes, appRouteTree, matchProjectRoute, pageTitleContext } from './routes'
import { resetDraft } from './routes/new-task-draft'

const loadScreen = vi.fn(async (url: string) => {
  if (url !== automationsScreen.entryUrl) throw new Error(url)
  return { default: () => <div>Fixture screen</div> }
})

vi.mock('./routes/plugin-screens/plugin-screen-host', async original => {
  const { PluginScreenHost } = await original<typeof import('./routes/plugin-screens/plugin-screen-host')>()
  return {
    PluginScreenHost: (props: React.ComponentProps<typeof PluginScreenHost>) => (
      <PluginScreenHost {...props} load={loadScreen} />
    ),
  }
})

// The `/` overview fetches `/api/v1/run-summaries` on mount. A never-answering fetch keeps every route
// honestly in its loading state — this file is about the URL map, not about data.
beforeEach(() => {
  loadScreen.mockClear()
  vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
  // The /new draft store is a module singleton by design — isolate it per test.
  resetDraft()
  // The remembered location is per-browser (localStorage), so it outlives a render otherwise.
  localStorage.clear()
})

// Explicit rather than relying on RTL's auto-cleanup, which only runs when vitest `globals` is on.
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

/** Seed the location this browser was last on — where the cockpit now remembers it. */
function rememberLocation(lastLocation: unknown): void {
  localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(lastLocation))
}

/** The boot project (multi-project spec, step 3.2) — what `/api/v1/health.bootProject` and
 *  `/api/v1/projects.bootProject` name, used for root landing. */
const BOOT = 'boot'

/** A full-enough `/api/v1/health` answer: the redirect gate reads `bootProject`, and the routes
 *  behind it (/new) read `capabilities` — a partial seed would crash what a real health
 *  payload never crashes. */
const HEALTH = {
  navigation: bundledNavigation(),
  cockpitScreens: [automationsScreen],
  version: '0.0.0-test',
  repoRoot: '/home/u/cezar',
  repo: null,
  checks: [],
  defaultRunner: 'claude',
  forge: null,
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, automations: false, activity: true },
  projects: [{ id: BOOT, name: 'cezar' }],
  bootProject: BOOT,
}

const REGISTRY: ProjectsResponse = {
  projects: [
    {
      id: BOOT,
      name: 'cezar',
      root: '/home/u/cezar',
      addedAt: '',
      lastOpenedAt: '',
      source: 'local',
      status: 'ok',
    },
    {
      id: 'other',
      name: 'other-repo',
      root: '/home/u/other',
      addedAt: '',
      lastOpenedAt: '',
      source: 'local',
      status: 'ok',
    },
  ],
  bootProject: BOOT,
  projectsDir: '~/cezar/projects',
}

/** The address bar, readable from assertions: MemoryRouter keeps its location internal, so the
 *  probe publishes it — that is how the tests prove params and query survive the redirects. */
function LocationProbe() {
  const location = useLocation()
  return (
    <div
      data-testid="location"
      data-pathname={location.pathname}
      data-search={location.search}
      data-hash={location.hash}
    />
  )
}

function ProjectNavigationProbe() {
  const navigate = useNavigate()
  return <button onClick={() => navigate('/p/other/finished')}>Switch project</button>
}

/** Cold-load the router at a URL, exactly as a pasted deep link would — under the same providers
 *  the app shell supplies. With `seed` (the default) the health and registry answers the redirect
 *  gates need are already cached, the way a warm app has them (plus the workspace UI-state the
 *  appearance provider reads);
 *  `seed: false` is the cold state where the boot id is still unknown. Passing `null` skips an
 *  individual seed so error and pending behavior can be exercised without replacing the shared
 *  harness. The remembered location is NOT seeded here — it is per-browser now, so
 *  `rememberLocation` writes it to localStorage instead. */
function renderAt(
  entry: string,
  {
    seed = true,
    health = HEALTH,
    registry = REGISTRY,
    uiState = {},
  }: {
    seed?: boolean
    health?: (Omit<typeof HEALTH, 'bootProject' | 'repoRoot'> & { bootProject: string | null; repoRoot: string | null }) | null
    registry?: ProjectsResponse | null
    uiState?: WorkspaceUiState | Record<string, unknown> | null
  } = {},
) {
  const client = createQueryClient()
  if (seed) {
    // `queryKeys.health` is workspace-led (`['workspace', 'health']`), shared by the root landing
    // gate and project routes.
    if (health !== null) client.setQueryData(queryKeys.health, health)
    if (registry !== null) client.setQueryData(workspaceQueryKeys.projects, registry)
    if (uiState !== null) client.setQueryData(workspaceQueryKeys.uiState, uiState)
  }
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <AppearanceProvider>
          <MemoryRouter initialEntries={[entry]}>
            <SidebarOriginProvider>
              <AppRoutes />
              <LocationProbe />
            </SidebarOriginProvider>
          </MemoryRouter>
        </AppearanceProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  )
  return client
}

function routeName(): string | null {
  const attr = document.querySelector('[data-route]')?.getAttribute('data-route')
  if (attr) return attr
  if (screen.queryByText('Loading decisions…')) return 'needs-you'
  return null
}

function currentPathname(): string | null {
  return screen.getByTestId('location').getAttribute('data-pathname')
}

function currentSearch(): string | null {
  return screen.getByTestId('location').getAttribute('data-search')
}

function currentHash(): string | null {
  return screen.getByTestId('location').getAttribute('data-hash')
}

describe('pageTitleContext', () => {
  it.each([
    ['/p/cezar/', 'Needs you'],
    ['/p/cezar/needs-you', 'Needs you'],
    ['/p/cezar/working', 'Working'],
    ['/p/cezar/finished', 'Finished'],
    ['/needs-you', 'Needs you'],
    ['/working', 'Working'],
    ['/finished', 'Finished'],
    ['/p/cezar/new', 'New task'],
    ['/new', null],
    ['/settings', null],
    ['/tasks/run-1', null],
    ['/p/cezar/git', 'Git'],
    ['/p/cezar/git/commits/abc123', 'Git'],
    ['/p/cezar/github/issues/543', 'GitHub / #543'],
    ['/p/cezar/skills', 'Skills'],
    ['/p/cezar/workflows/quick-task', 'Workflows'],
    ['/p/cezar/settings', 'Settings / General'],
    ['/p/cezar/settings/agent-defaults', 'Settings / Agent defaults'],
    ['/settings/global/projects', 'Settings / Projects'],
    ['/settings/global/preferences', 'Settings / Preferences'],
    // A section outside its own scope is not routed there, so it is not named.
    ['/p/cezar/settings/projects', 'Settings'],
    ['/settings/global/agent-defaults', 'Settings'],
  ])('labels %s as %s', (pathname, pageLabel) => {
    expect(pageTitleContext(pathname, bundledNavigation())).toEqual({ pageLabel, taskId: null })
  })

  it.each([
    '/p/cezar/tasks/run-1',
    '/p/cezar/tasks/run-1/changes',
    '/p/cezar/tasks/run-1/files',
    '/p/cezar/tasks/run-1/report',
    '/p/cezar/tasks/run-1/report/0b7f3c1e-1d2a-4c55-9a10-6f8e2b9c4d21',
    '/p/cezar/tasks/run-1/commits/abc123',
    '/p/cezar/tasks/run-1/pr/5',
    '/p/cezar/tasks/run-1/issue/7',
  ])('returns the task lookup key for %s', (pathname) => {
    expect(pageTitleContext(pathname)).toEqual({ pageLabel: null, taskId: 'run-1' })
  })

  it('does not invent a label for an unknown route', () => {
    expect(pageTitleContext('/p/cezar/not-a-route')).toEqual({ pageLabel: null, taskId: null })
  })
})

/** The URL contract from the spec's "Routing — every surface is a URL" section, now under the
 *  `/p/:projectId` prefix (multi-project spec, step 3.2). These paths are pasteable links;
 *  changing one breaks a teammate's bookmark, so the map is asserted URL-by-URL. */
const ROUTE_CASES: Array<[url: string, route: string]> = [
  ['/', 'needs-you'],
  ['/needs-you', 'needs-you'],
  ['/working', 'working'],
  ['/finished', 'finished'],
  // The real full-screen composer (R4 Step 1.1): the hero title is the page heading.
  ['/new', 'new'],
  // The real thread view (Step R3.1): with fetch never answering it is honestly loading.
  ['/tasks/abc123', 'task-thread'],
  // The real R5 tab routes: with fetch never answering they are honestly loading.
  ['/tasks/abc123/changes', 'task-changes'],
  ['/tasks/abc123/files', 'task-files'],
  // The reader of a worktree HTML file (hearsay-tools/cezarion#2400), and a report's tab
  // (hearsay-tools/squawk#4744).
  ['/tasks/abc123/report', 'task-report'],
  ['/tasks/abc123/report/0b7f3c1e-1d2a-4c55-9a10-6f8e2b9c4d21', 'task-report'],
  // The linked-item tabs (#692): with fetch never answering they are honestly loading.
  ['/tasks/abc123/pr/5', 'task-github-item'],
  ['/tasks/abc123/issue/7', 'task-github-item'],
  // The real repo view (R5 Step 1.7): with fetch never answering it is honestly loading —
  // and every segment is its own URL, commit deep links included.
  ['/git', 'repo-git'],
  ['/git/commits', 'repo-git'],
  ['/git/commits/abc1234', 'repo-git'],
  ['/git/branches', 'repo-git'],
  // The real GitHub tab (R6 Step 1.1): with fetch never answering every github URL is
  // honestly loading — lists and item deep links included.
  ['/github', 'github'],
  ['/github/prs', 'github'],
  ['/github/issues/42', 'github'],
  ['/github/prs/7', 'github'],
  // The real workflow builder (R6 Step 1.6): with fetch never answering both the list URL
  // and a named deep link are honestly loading.
  ['/workflows', 'workflows'],
  ['/workflows/ship-it', 'workflows'],
  ['/skills', 'skills'],
  // Project settings only (step 3.5) — appearance/notifications/resources/projects moved to
  // the unscoped `/settings/global/*` area, covered in its own describe below.
  ['/settings', 'settings'],
  ['/settings/agent-defaults', 'settings-agent-defaults'],
  ['/settings/agent-config', 'settings-agent-config'],
  ['/settings/worktrees', 'settings-worktrees'],
  ['/settings/prompt-templates', 'settings-prompt-templates'],
]

describe('scoped route map (/p/:projectId)', () => {
  it('opens shared workspace diagnostics without forcing a project redirect', async () => {
    renderAt('/tools')
    await waitFor(() => expect(routeName()).toBe('workspace-tools'))
  })
  it('opens workspace Needs you, Working, and Finished without forcing a project redirect', async () => {
    renderAt('/working')
    expect(currentPathname()).toBe('/working')
    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('global-working'))
    expect((await screen.findByRole('combobox', { name: 'In flight scope' })).getAttribute('data-value')).toBe('')
    cleanup()
    renderAt('/finished')
    expect(currentPathname()).toBe('/finished')
    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('global-finished'))
    cleanup()
    renderAt('/needs-you')
    expect(currentPathname()).toBe('/needs-you')
    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('needs-you'))
  })
  it(`/p/${BOOT}/ redirects to /p/${BOOT}/needs-you`, async () => {
    renderAt(`/p/${BOOT}/`)
    await vi.dynamicImportSettled()
    await waitFor(() => expect(currentPathname()).toBe(`/p/${BOOT}/needs-you`))
    expect(routeName()).toBe('needs-you')
  })
  for (const [url, route] of ROUTE_CASES) {
    it(`/p/${BOOT}${url} → ${route}`, async () => {
      renderAt(`/p/${BOOT}${url}`)
      await vi.dynamicImportSettled()
      await waitFor(() => expect(routeName()).toBe(route))
    })
  }

  // A task worktree never registers itself, so the registry has no row for the boot project;
  // the desktop title names it the way the sidebar header does, from the repo root (#622).
  it('names an unregistered boot project in the Settings title from its repo root', async () => {
    const health = { ...HEALTH, repo: { root: '/home/u/worktrees/a5523045', branch: 'main' } } as unknown as typeof HEALTH
    renderAt(`/p/${BOOT}/settings`, { health, registry: { ...REGISTRY, projects: [] } })
    const title = (await screen.findByRole('heading', { level: 1 })).textContent
    expect(title).toContain('a5523045')
    expect(title).not.toContain('this project')
  })

  // The tab lives in the path, so /tasks/:id/changes must not fall back to the thread.
  it('a task tab deep link renders the tab, not the thread', () => {
    renderAt(`/p/${BOOT}/tasks/abc123/changes`)
    expect(document.querySelector('[data-route="task-thread"]')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Loading task…' })).toBeNull()
  })

  // hearsay-tools/squawk#4726: the Overview tab owns every sub-path, so slices 8 and 9 add their
  // agent views without a route of their own.
  it('the Overview tab route accepts sub-paths', () => {
    for (const path of ['/tasks/abc123/overview', '/tasks/abc123/overview/agent/x', '/tasks/abc123/overview/worker/w1']) {
      expect(matchProjectRoute(`/p/${BOOT}${path}`)?.pattern).toBe('/tasks/:id/overview/*')
    }
  })

  it('Needs you replaces the Question route', () => {
    expect(matchProjectRoute(`/p/${BOOT}/tasks/abc123/needs-you`)?.pattern).toBe('/tasks/:id/needs-you')
    expect(matchProjectRoute(`/p/${BOOT}/tasks/abc123/question`)).toBeNull()
  })

  // MCP lives inside Agent config; Keyboard has no settings page.
  const unknown = [
    '/nope-404',
    '/tasks',
    '/activity',
    '/settings/nope',
    '/settings/mcp',
    '/settings/keyboard',
    '/tasks/abc123/nope',
    '/compare',
    '/compare/g1',
    '/inbox',
  ]
  for (const url of unknown) {
    it(`/p/${BOOT}${url} → the 404 route`, () => {
      renderAt(`/p/${BOOT}${url}`)
      expect(routeName()).toBe('not-found')
    })
  }

  // Step 4.1: the 404 has a way home, and its way home stays inside the active project
  // (the scope-aware Link).
  it('the 404 offers a back-to-tasks action scoped to the project', () => {
    renderAt(`/p/${BOOT}/definitely-not-a-route`)
    expect(routeName()).toBe('not-found')
    expect(screen.getByRole('link', { name: 'Back to tasks' }).getAttribute('href')).toBe(`/p/${BOOT}/`)
  })

  // The area rule (nav links, tab links…) — spot-checked through the Settings shell, whose
  // section links are plain flat `to`s routed through the scope-aware Link.
  it('navigation links generated inside a project carry its prefix', async () => {
    renderAt(`/p/${BOOT}/settings`)
    await waitFor(() => expect(document.querySelector('[data-slot="settings-index"]')).not.toBeNull())
    const link = document.querySelector('[data-slot="settings-index"] a[data-section="agent-defaults"]')
    expect(link?.getAttribute('href')).toBe(`/p/${BOOT}/settings/agent-defaults`)
  })

  it('remounts the same page and loads its new scope when the project param changes', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).replace('?archived=recent', '')
      if (path === `/api/v1/p/${BOOT}/run-summaries` || path === '/api/v1/p/other/run-summaries') {
        return new Response('[]', { headers: { 'content-type': 'application/json' } })
      }
      return new Promise<never>(() => {})
    })
    vi.stubGlobal('fetch', fetchMock)

    const client = createQueryClient()
    client.setQueryData(queryKeys.health, HEALTH)
    client.setQueryData(workspaceQueryKeys.projects, REGISTRY)
    render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <AppearanceProvider>
            <MemoryRouter initialEntries={[`/p/${BOOT}/finished`]}>
              <SidebarOriginProvider>
                <AppRoutes />
                <ProjectNavigationProbe />
              </SidebarOriginProvider>
            </MemoryRouter>
          </AppearanceProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    )

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([path]) => String(path) === `/api/v1/p/${BOOT}/run-summaries?archived=recent`)).toBe(true),
    )
    fireEvent.change(screen.getByLabelText('Search tasks'), { target: { value: 'stale filter' } })
    fireEvent.click(screen.getByRole('button', { name: 'Switch project' }))

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([path]) => String(path) === '/api/v1/p/other/run-summaries?archived=recent')).toBe(true),
    )
    expect((screen.getByLabelText('Search tasks') as HTMLInputElement).value).toBe('')
  })
})

/**
 * Global settings (step 3.5) — the one area OUTSIDE `/p/:projectId`. Two things must hold: the
 * URLs render without any project scope, and the sections that MOVED there keep their old
 * project-scoped URLs alive as redirects, so pre-split bookmarks still land.
 */
describe('the global settings area (/settings/global)', () => {
  const GLOBAL_CASES: Array<[string, string]> = [
    ['/settings/global/appearance', 'settings-global-appearance'],
    ['/settings/global/preferences', 'settings-global-preferences'],
    ['/settings/global/resources', 'settings-global-resources'],
    ['/settings/global/projects', 'settings-global-projects'],
    ['/settings/global/agents', 'settings-global-agents'],
    ['/settings/global/plugins', 'settings-global-plugins'],
  ]
  for (const [url, route] of GLOBAL_CASES) {
    it(`${url} → ${route}, unscoped`, async () => {
      renderAt(url)
      await vi.dynamicImportSettled()
      await waitFor(() => expect(routeName()).toBe(route))
      // Never redirected into a project: the pathname is the one that was asked for.
      expect(currentPathname()).toBe(url)
    })
  }

  it('/settings/global has no index page: it lands on Appearance', async () => {
    renderAt('/settings/global')
    await waitFor(() => expect(routeName()).toBe('settings-global-appearance'))
    expect(currentPathname()).toBe('/settings/global/appearance')
  })

  // The host resolves the whole subtree. The screen's own tests exercise each disabled mode.
  it.each(['automations', 'automations/new', 'automations/a-1', 'automations/a-1/log'])(
    'loads the registered screen for /%s even when its navigation is hidden', async path => {
      renderAt(`/p/${BOOT}/${path}`, { health: { ...HEALTH, navigation: bundledNavigation({ automations: false }) } })
      expect(screen.getByText('Loading Automations…')).toBeTruthy()
      expect(await screen.findByText('Fixture screen')).toBeTruthy()
      expect(currentPathname()).toBe(`/p/${BOOT}/${path}`)
    },
  )

  it('holds a new automation on a loading state until health answers', async () => {
    const path = `/p/${BOOT}/automations/new`
    const client = renderAt(path, { health: null })
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('Fixture screen')).toBeNull()
    expect(loadScreen).not.toHaveBeenCalled()

    act(() => { client.setQueryData(queryKeys.health, HEALTH) })
    expect(await screen.findByText('Fixture screen')).toBeTruthy()
    expect(loadScreen).toHaveBeenCalledWith(automationsScreen.entryUrl)
    expect(currentPathname()).toBe(path)
  })

  it('shows Not Found for a missing screen without requesting automations', async () => {
    renderAt(`/p/${BOOT}/automations/a-1/log`, { health: { ...HEALTH, cockpitScreens: [] } })
    expect(await screen.findByText('Page not found')).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/automations'))).toBe(false)
  })

  // A moved section's old URL, within the project.
  for (const id of ['appearance', 'preferences', 'resources']) {
    it(`/p/${BOOT}/settings/${id} carries query AND hash on the single hop`, async () => {
      renderAt(`/p/${BOOT}/settings/${id}?tab=x#anchor`)
      expect(currentPathname()).toBe(`/settings/global/${id}`)
      await waitFor(() => expect(routeName()).toBe(`settings-global-${id}`))
      expect(currentSearch()).toBe('?tab=x')
      expect(currentHash()).toBe('#anchor')
    })
  }
})

describe('workspace routing', () => {
  it.each([
    ...ROUTE_CASES.map(([path]) => path).filter(path => !['/', '/needs-you', '/working', '/finished'].includes(path)),
    '/tasks/11111111-2222-3333-4444-555555555555/files', '/p', '/settings/appearance',
    '/settings/skills', '/automations/new', '/definitely-not-a-route',
  ])('shows Not Found in place for %s without looking up a task owner', path => {
    rememberLocation({ projectId: 'other', pathname: '/p/other/tasks/run-1' })
    renderAt(`${path}?key=a%2Fb#section`)
    expect(routeName()).toBe('not-found')
    expect(currentPathname()).toBe(path)
    expect(currentSearch()).toBe('?key=a%2Fb')
    expect(currentHash()).toBe('#section')
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/runs'))).toBe(false)
  })

  it('opens a workspace plugin without a project prefix', async () => {
    const screenItem = { ...automationsScreen, scope: 'workspace' as const, route: '/workspace-plugin' }
    renderAt('/workspace-plugin/new', { health: { ...HEALTH, cockpitScreens: [screenItem] } })
    expect(await screen.findByText('Fixture screen')).toBeTruthy()
    expect(currentPathname()).toBe('/workspace-plugin/new')
  })

  it('restores the last settled project page from the exact bare root', () => {
    rememberLocation({
      projectId: 'other',
      pathname: '/p/other/tasks/run-1/changes',
      search: '?file=x',
      hash: '#L2',
    })
    renderAt('/')

    expect(currentPathname()).toBe('/p/other/tasks/run-1/changes')
    expect(currentSearch()).toBe('?file=x')
    expect(currentHash()).toBe('#L2')
    expect(routeName()).toBe('task-changes')
  })

  it('treats query or hash on / as an explicit boot-project URL', () => {
    rememberLocation({ projectId: 'other', pathname: '/p/other/tasks/run-1' })
    renderAt('/?shared=1#section')

    expect(currentPathname()).toBe('/p/boot/needs-you')
    expect(currentSearch()).toBe('?shared=1')
    expect(currentHash()).toBe('#section')
  })

  it.each([
    [
      'malformed',
      REGISTRY,
      { projectId: 'boot', pathname: '/p/other/tasks/run-1' },
    ],
    [
      'unknown',
      REGISTRY,
      { projectId: 'unknown', pathname: '/p/unknown/tasks/run-1' },
    ],
    [
      'missing',
      {
        ...REGISTRY,
        projects: [
          ...REGISTRY.projects,
          { ...REGISTRY.projects[1]!, id: 'gone', name: 'gone', status: 'missing' as const },
        ],
      },
      { projectId: 'gone', pathname: '/p/gone/tasks/run-1' },
    ],
  ])('falls back to the boot project for a %s saved location', async (_case, registry, lastLocation) => {
    rememberLocation(lastLocation)
    renderAt('/', { registry })

    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('needs-you'))
    expect(currentPathname()).toBe('/p/boot/needs-you')
  })

  it('restores a registered not-git project', async () => {
    rememberLocation({ projectId: 'other', pathname: '/p/other/finished' })
    renderAt('/', {
      registry: {
        ...REGISTRY,
        projects: REGISTRY.projects.map((project) =>
          project.id === 'other' ? { ...project, status: 'not-git' as const } : project,
        ),
      },
    })

    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('finished'))
    expect(currentPathname()).toBe('/p/other/finished')
  })

  // hearsay-tools/squawk#5453: /activity is removed, so a remembered Activity page always falls
  // back to the boot project home; /working is a core route and stays restorable even without Activity.
  const NO_ACTIVITY_HEALTH = { ...HEALTH, navigation: [], capabilities: { ...HEALTH.capabilities, activity: false } }
  it.each(['/p/other/activity', '/p/other/activity/', '/p/other/Activity'])(
    'falls back to the boot project for a removed remembered %s',
    async (pathname) => {
      rememberLocation({ projectId: 'other', pathname, search: '?x=1', hash: '#h' })
      renderAt('/', { health: NO_ACTIVITY_HEALTH })

      await vi.dynamicImportSettled()
      await waitFor(() => expect(routeName()).toBe('needs-you'))
      expect(currentPathname()).toBe('/p/boot/needs-you')
    },
  )

  it('restores a remembered Working page with query and hash even while Activity is absent', async () => {
    rememberLocation({ projectId: 'other', pathname: '/p/other/working', search: '?q=sse', hash: '#h' })
    renderAt('/', { health: NO_ACTIVITY_HEALTH })

    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('working'))
    expect(currentPathname()).toBe('/p/other/working')
    expect(currentSearch()).toBe('?q=sse')
    expect(currentHash()).toBe('#h')
  })

  it.each([
    ['the boot project', { projectId: 'boot', pathname: '/p/boot/tasks/run-1' }, '/p/boot/tasks/run-1'],
    ['another project', { projectId: 'other', pathname: '/p/other/tasks/run-1' }, '/p/boot/needs-you'],
  ])('with the registry unavailable, handles a saved location for %s', async (_case, lastLocation, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).replace('?archived=recent', '').startsWith('/api/v1/projects')) {
          return new Response(JSON.stringify({ error: 'down' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Promise<never>(() => {})
      }),
    )

    rememberLocation(lastLocation)
    renderAt('/', { registry: null })

    await waitFor(() => expect(currentPathname()).toBe(expected), { timeout: 4_000 })
  })

  it('keeps the quiet resolving surface while bare-root inputs are pending', () => {
    renderAt('/', { seed: false })

    expect(routeName()).toBe('scope-resolving')
    expect(currentPathname()).toBe('/')
  })

  it('uses the registry boot project when health fails instead of resolving forever', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).replace('?archived=recent', '').startsWith('/api/v1/health')) {
          return new Response(JSON.stringify({ error: 'down' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Promise<never>(() => {})
      }),
    )

    rememberLocation({ projectId: 'other', pathname: '/p/other/tasks/run-1' })
    renderAt('/', { health: null })

    await waitFor(() => expect(currentPathname()).toBe('/p/other/tasks/run-1'), {
      timeout: 4_000,
    })
    expect(routeName()).toBe('task-thread')
  })

  it('falls through the default alias when health and registry both fail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (
          String(input).replace('?archived=recent', '').startsWith('/api/v1/health') ||
          String(input).replace('?archived=recent', '').startsWith('/api/v1/projects')
        ) {
          return new Response(JSON.stringify({ error: 'down' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Promise<never>(() => {})
      }),
    )

    renderAt('/', { health: null, registry: null })

    await waitFor(
      () => {
        expect(currentPathname()).toBe('/p/default/needs-you')
        expect(routeName()).toBe('needs-you')
      },
      { timeout: 4_000 },
    )
  })

  it('delivers the prefill query into the composer', () => {
    renderAt('/p/boot/new?skill=om-code-review&ref=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F1')
    expect(currentPathname()).toBe(`/p/${BOOT}/new`)
    expect(routeName()).toBe('new')
    expect((screen.getByLabelText('Describe a task for the agent') as HTMLTextAreaElement).value).toBe(
      'https://github.com/o/r/pull/1',
    )
  })
})

/** `/p/default/…` is the reserved boot alias (never an allocated slug): it resolves to the boot
 *  project and normalizes to the real slug in the address bar. */
describe('the /p/default alias', () => {
  it('normalizes /p/default/tasks/x to /p/<boot>/tasks/x', () => {
    renderAt('/p/default/tasks/x')
    expect(routeName()).toBe('task-thread')
    expect(currentPathname()).toBe(`/p/${BOOT}/tasks/x`)
  })

  it('keeps the query while normalizing', () => {
    renderAt('/p/default/skills?skill=om-code-review')
    expect(currentPathname()).toBe(`/p/${BOOT}/skills`)
    expect(currentSearch()).toBe('?skill=om-code-review')
  })

  it('normalizes the bare /p/default to the boot project home', async () => {
    renderAt('/p/default')
    await vi.dynamicImportSettled()
    await waitFor(() => expect(routeName()).toBe('needs-you'))
    expect(currentPathname()).toBe(`/p/${BOOT}/needs-you`)
  })

  it('a registry error still resolves the alias via health instead of loading forever', async () => {
    // `/api/v1/projects` down, `/api/v1/health` already answered (it names the same boot slug): the
    // alias must not park on the quiet resolving screen for good — health is the fallback.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).replace('?archived=recent', '').startsWith('/api/v1/projects')) {
          return new Response(JSON.stringify({ error: 'down' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Promise<never>(() => {})
      }),
    )
    const client = createQueryClient()
    client.setQueryData(queryKeys.health, HEALTH)
    render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <AppearanceProvider>
            <MemoryRouter initialEntries={['/p/default/tasks/x']}>
              <SidebarOriginProvider>
                <AppRoutes />
                <LocationProbe />
              </SidebarOriginProvider>
            </MemoryRouter>
          </AppearanceProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    )
    // The client retries a 5xx once with ~1 s of backoff before erroring — give it room.
    await waitFor(() => expect(currentPathname()).toBe(`/p/${BOOT}/tasks/x`), { timeout: 4000 })
    expect(routeName()).toBe('task-thread')
  })

  it('with the registry errored and no health either, the alias mounts the scope rather than spin', async () => {
    // Nothing can name the real boot slug, but the server-side `default` alias answers every
    // `/api/v1/p/default/*` route as the boot project — mounting the routed view (whose own error
    // states are the honest surface) beats a permanent "Loading…".
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).replace('?archived=recent', '').startsWith('/api/v1/projects')) {
          return new Response(JSON.stringify({ error: 'down' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Promise<never>(() => {})
      }),
    )
    renderAt('/p/default', { seed: false })
    // The client retries a 5xx once with ~1 s of backoff before erroring — give it room.
    await waitFor(() => expect(routeName()).toBe('needs-you'), { timeout: 4000 })
    expect(currentPathname()).toBe('/p/default/needs-you')
  })
})

it.each(['default', BOOT])('keeps the failed project list stable on /p/%s/ until Tower retries', async project => {
  const projects = vi.fn(() => jsonResponse({ error: 'Unavailable' }, 403))
  const runs = vi.fn(() => jsonResponse([]))
  const api = installApiRoutes([
    { path: '/api/v1/projects', respond: projects },
    { path: '/api/v1/workspace/config', respond: () => jsonResponse(WORKSPACE_CONFIG) },
    { path: /^\/api\/v1\/p\/[^/]+\/run-summaries/, respond: runs },
  ], { unmatched: pendingResponse })
  try {
    renderAt(`/p/${project}/`, { registry: null, health: null })
    // The run list is read by the child, not the gate. Its mount must not retry the registry.
    await waitFor(() => expect(runs).toHaveBeenCalled())
    expect(projects).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert').textContent).toContain('Could not load decisions.')

    projects.mockImplementation(() => jsonResponse(REGISTRY))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('region', { name: 'No remaining decisions' })
    expect(currentPathname()).toBe(`/p/${BOOT}/needs-you`)
    expect(projects).toHaveBeenCalledTimes(2)
  } finally {
    api.restore()
  }
})

/** A deep link to a project this server never registered: the cockpit twin of the API's 404 —
 *  name the problem, list what IS registered, link out. */
describe('unknown project ids', () => {
  it('renders the not-registered screen with the registry list', () => {
    renderAt('/p/nope/tasks/x')
    expect(routeName()).toBe('unknown-project')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('nope')
    const links = Array.from(
      document.querySelectorAll('[data-slot="registered-projects"] a'),
    ).map((a) => a.getAttribute('href'))
    expect(links).toEqual([`/p/${BOOT}/`, '/p/other/'])
  })

  it('stays honestly resolving while the registry is still loading', () => {
    renderAt('/p/nope/tasks/x', { seed: false })
    expect(routeName()).toBe('scope-resolving')
  })
})

describe('/new query params', () => {
  const textarea = () =>
    screen.getByLabelText('Describe a task for the agent') as HTMLTextAreaElement

  it('renders an empty composer without params', () => {
    renderAt('/p/boot/new')
    expect(routeName()).toBe('new')
    expect(textarea().value).toBe('')
  })
})

describe('server with no boot project (hearsay-tools/squawk#4538)', () => {
  const NO_BOOT_HEALTH = { ...HEALTH, bootProject: null, repoRoot: null, projects: [] }
  const EMPTY_REGISTRY: ProjectsResponse = { projects: [], bootProject: null, projectsDir: '~/cezar/projects' }

  it('renders the empty no-projects state on bare / when zero projects are registered', () => {
    renderAt('/', { health: NO_BOOT_HEALTH, registry: EMPTY_REGISTRY })
    expect(routeName()).toBe('no-projects')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('No projects yet')
    expect(document.querySelector('[data-action="empty-open-local"]')).not.toBeNull()
    expect(document.querySelector('[data-action="empty-clone-github"]')).not.toBeNull()
    expect(document.querySelector('[data-action="empty-create-project"]')).not.toBeNull()
  })

  it('renders the empty no-projects state on /p/default when zero projects are registered', () => {
    renderAt('/p/default/', { health: NO_BOOT_HEALTH, registry: EMPTY_REGISTRY })
    expect(routeName()).toBe('no-projects')
  })

  it('redirects bare / to the first usable registered project when bootProject is null', () => {
    renderAt('/', {
      health: { ...NO_BOOT_HEALTH, projects: [{ id: 'other', name: 'other-repo' }] },
      registry: { projects: [REGISTRY.projects[1]!], bootProject: null, projectsDir: '~/cezar/projects' },
    })
    expect(currentPathname()).toBe('/p/other/needs-you')
  })

  it('shows the unknown-project screen with an Add a project link when zero projects exist', () => {
    renderAt('/p/missing/', { health: NO_BOOT_HEALTH, registry: EMPTY_REGISTRY })
    expect(routeName()).toBe('unknown-project')
    const link = screen.getByRole('link', { name: 'Add a project' })
    expect(link.getAttribute('href')).toBe('/')
  })
})

it('offers Retry on a cold project screen until health can confirm the screen is absent', async () => {
  const health = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ...HEALTH, navigation: [], cockpitScreens: [] }))
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => String(input).startsWith('/api/v1/health')
    ? health() : new Promise<never>(() => {}))
  renderAt('/p/boot/reports', { health: null })
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load page')
  expect(screen.queryByText('Page not found')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Page not found')
  expect(health).toHaveBeenCalledTimes(2)
})

describe('reserved plugin screen routes match static cockpit routes', () => {
  function firstSegment(path: string | undefined): string | null {
    if (!path || path === '*') return null
    const segment = path.replace(/^\/+/, '').split('/')[0]
    return segment || null
  }

  function staticSegments(routes: RouteObject[]): string[] {
    const projectLayout = routes.find((route) => route.path === '/p/:projectId')
    expect(projectLayout?.children?.length).toBeGreaterThan(0)
    const segments = new Set<string>()
    // A pathless layout route adds no segment of its own: its children sit at its parent's level.
    const add = (level: RouteObject[]) => {
      for (const route of level) {
        const seg = firstSegment(route.path)
        if (seg && seg !== 'p') segments.add(seg)
        if (route.path === undefined) add(route.children ?? [])
      }
    }
    add(routes)
    add(projectLayout?.children ?? [])
    return [...segments].sort()
  }

  it('refuses every static cockpit route segment and keeps the reserved list in sync', () => {
    const tree = createRoutesFromElements(appRouteTree().props.children)
    const segments = staticSegments(tree)
    expect(segments).toContain('needs-you')
    for (const segment of segments) {
      expect(cockpitScreenSchema.shape.route.safeParse(`/${segment}`).success, `/${segment} must be reserved`).toBe(false)
      expect(cockpitScreenSchema.shape.route.safeParse(`/${segment}/sub`).success, `/${segment}/sub must be reserved`).toBe(false)
    }
    expect([...RESERVED_SCREEN_SEGMENTS].sort()).toEqual(['api', ...segments].sort())
  })
})

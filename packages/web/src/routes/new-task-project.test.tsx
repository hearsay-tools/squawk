import type { RunnerSkill as Skill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type {
  HealthResponse,
  ProjectsResponse,
  ProviderStatusResponse,
  RepoResponse,
  WorkflowsResponse,
} from '@open-mercato/cezar-api-client'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { NewTaskPanelRouter } from '@/lib/new-task-panel'
import { AppRoutes } from '@/routes'

import { resetDraft } from './new-task-draft'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'

/**
 * The composer's project pill (multi-project spec, step 3.4).
 *
 * Rendered through the REAL `AppRoutes`, not the route component alone: the whole point of the
 * pill is that picking a project navigates, and everything downstream — the `/p/:projectId`
 * scope gate, the API prefix, the query keys, the per-project remount — hangs off that
 * navigation. Mounting `NewTaskRoute` directly would test a scope swap that never happens.
 *
 * The mocked server answers BOTH surfaces: the boot project's unscoped `/api/v1/*` (the step-3.1
 * invariant) and the second project's `/api/v1/p/other/*`. Each serves different skills, workflows
 * and config, so "re-resolves against the selected project" is provable from the UI, not just
 * from the request log.
 */

const BOOT = 'boot'
const OTHER = 'other'

beforeAll(() => {
  // cmdk scrolls the selected item into view; jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  resetDraft()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  resetToasts()
  resetDraft()
  vi.unstubAllGlobals()
})

// ---- fixtures --------------------------------------------------------------------------------

const HEALTH: HealthResponse = {
  version: '0.1.3',
  repoRoot: '/home/u/cezar',
  repo: { root: '/home/u/cezar', branch: 'main' },
  defaultRunner: 'claude',
  checks: [
    { name: 'claude', available: true, version: '2.0.44' },
    { name: 'git', available: true, version: '2.43.0' },
  ],
  forge: null,
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true, automations: false, preview: false },
  projects: [
    { id: BOOT, name: 'cezar' },
    { id: OTHER, name: 'shop-frontend' },
  ],
  bootProject: BOOT,
  plugins: { loaded: [], failed: [] },
}

const REGISTRY: ProjectsResponse = {
  projects: [
    {
      id: BOOT,
      name: 'cezar',
      root: '/home/u/cezar',
      addedAt: '',
      lastOpenedAt: '2026-07-20T10:00:00.000Z',
      source: 'local',
      status: 'ok',
      branch: 'main',
    },
    {
      id: OTHER,
      name: 'shop-frontend',
      root: '/home/u/shop-frontend',
      addedAt: '',
      lastOpenedAt: '2026-07-19T10:00:00.000Z',
      source: 'local',
      status: 'ok',
      branch: 'develop',
    },
  ],
  bootProject: BOOT,
  projectsDir: '~/cezar/projects',
}

const PROVIDERS: ProviderStatusResponse = {
  providers: [
    { provider: 'claude', status: 'connected', enabled: true },
    { provider: 'codex', status: 'disconnected', enabled: true },
    { provider: 'opencode', status: 'not-installed', enabled: true },
  ],
}

/** Each project ships its OWN skills — the pill's whole promise. */
const BOOT_SKILLS: Skill[] = [
  { id: 'om-fix', name: 'om-fix', description: 'Fix an issue end to end', path: '/p/om-fix.md', scope: 'repo' },
]
const OTHER_SKILLS: Skill[] = [
  { id: 'ship-storefront', name: 'ship-storefront', description: 'Deploy the storefront', path: '/p/ship.md', scope: 'repo' },
]

const BOOT_WORKFLOWS: WorkflowsResponse = {
  workflows: [{ name: 'quick-task', description: 'Single step', source: 'built-in', steps: [] }],
  issues: [],
}
const OTHER_WORKFLOWS: WorkflowsResponse = {
  workflows: [{ name: 'release-train', description: 'Cut a release', source: 'file', steps: [] }],
  issues: [],
}

const REPO: RepoResponse = {
  info: { root: '/home/u/cezar', branch: 'main' },
  status: [],
  log: [],
  branches: ['main'],
  baseBranch: null,
  tracking: null,
}
const OTHER_REPO: RepoResponse = {
  info: { root: '/home/u/shop-frontend', branch: 'develop' },
  status: [],
  log: [],
  branches: ['develop'],
  baseBranch: null,
  tracking: null,
}

// ---- harness ---------------------------------------------------------------------------------

type Recorded = { method: string; url: string; body?: unknown }
let requests: Recorded[]

/** The two-project workspace, served on both the unscoped and the `/api/v1/p/other` surface.
 *  `registry` narrows to a one-project workspace for the hidden-pill case. */
function serve({
  registry = REGISTRY,
  health = HEALTH,
}: {
  registry?: ProjectsResponse
  health?: HealthResponse
} = {}) {
  requests = []
  const json = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      requests.push({ method, url, body })

      // Workspace-level: never scoped (project-scope.ts `WORKSPACE_LEVEL`).
      const workspace: Record<string, unknown> = {
        'GET /api/v1/projects': registry,
        'GET /api/v1/health': health,
        'GET /api/v1/providers/status': PROVIDERS,
        [`GET ${RUNNERS_PATH}`]: RUNNERS_RESPONSE,
        // The rail's hand-picked order, opposite to registry order.
        'GET /api/v1/workspace/ui-state': { sidebar: { projectOrder: [OTHER, BOOT] } },
      }
      if (`${method} ${url}` in workspace) return json(workspace[`${method} ${url}`])

      // Split the scope off the path so each route is written once.
      const match = /^\/api\/v1\/p\/([^/]+)(\/.*)$/.exec(url)
      if (!match) return json({ error: `unmocked ${method} ${url}` }, 404)
      const [, projectScope, rest] = match
      const path = `/api/v1${rest}`
      const pick = <T,>(boot: T, other: T): T => (projectScope === OTHER ? other : boot)

      const project: Record<string, unknown> = {
        'GET /api/v1/health': health,
        'GET /api/v1/runner-skills?runner=claude': { runner: 'claude', skills: pick(BOOT_SKILLS, OTHER_SKILLS), problems: [], source: 'live' },
        'GET /api/v1/workflows': pick(BOOT_WORKFLOWS, OTHER_WORKFLOWS),
        'GET /api/v1/repo': pick(REPO, OTHER_REPO),
        'GET /api/v1/ui-state': {},
        'PUT /api/v1/ui-state': body ?? {},
        'GET /api/v1/config': {
          baseBranch: null,
          defaultRunner: 'claude',
          systemPrompt: null,
          // The Model pill's label is config-driven, so it proves the CONFIG re-resolved too.
          defaultModels: pick({ claude: 'sonnet' }, { claude: 'opus' }),
        },
      }
      if (`${method} ${path}` in project) return json(project[`${method} ${path}`])
      if (path === '/api/v1/runs' && method === 'POST') return json({ id: 'run-1' }, 201)
      return json({ error: `unmocked ${method} ${url}` }, 404)
    }),
  )
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}</output>
}

function renderAt(entry: string, client = createQueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <NewTaskPanelRouter>
          <AppRoutes />
          <LocationProbe />
          <Toaster />
        </NewTaskPanelRouter>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const textarea = () => screen.getByLabelText('Describe a task for the agent') as HTMLTextAreaElement
const projectPill = () => screen.getByRole('button', { name: 'Project' })
const sourcePill = () => screen.getByRole('button', { name: 'Choose a skill or workflow' })
const pathname = () => screen.getByTestId('location').textContent

/** The composer is only settled once the pickers resolved against the mounted scope. */
async function composerReady(sourceLabel = 'Skill') {
  await waitFor(() => {
    expect(sourcePill().textContent).toContain(sourceLabel)
    expect(textarea().disabled).toBe(false)
  })
}

/** Open the project pill and pick a project by id. */
async function switchProject(projectId: string) {
  fireEvent.click(projectPill())
  await screen.findByPlaceholderText('search projects…')
  fireEvent.click(document.querySelector(`[data-slot="project-option"][data-project-id="${projectId}"]`)!)
}

const sourceRefs = () =>
  [...document.querySelectorAll('[data-slot="source-option"]')].map((o) =>
    o.getAttribute('data-source-ref'),
  )

// ---- the pill itself -------------------------------------------------------------------------

describe('the new-task project pill', () => {
  it('is preselected from the URL scope and lists the registry in rail order with branches', async () => {
    serve()
    renderAt(`/p/${OTHER}/new`)
    await composerReady()

    expect(projectPill().textContent).toContain('shop-frontend')
    fireEvent.click(projectPill())
    await screen.findByPlaceholderText('search projects…')
    const options = () => [...document.querySelectorAll('[data-slot="project-option"]')]
    await waitFor(() => expect(options().map((o) => o.getAttribute('data-project-id'))).toEqual([OTHER, BOOT]))
    expect(options()[0]!.textContent).toContain('develop')
    // A query both match mid-string ranks them equal, so they keep the rail's order.
    fireEvent.change(screen.getByPlaceholderText('search projects…'), { target: { value: 'e' } })
    await waitFor(() => expect(options().map((o) => o.getAttribute('data-project-id'))).toEqual([OTHER, BOOT]))
  })

  it('stays hidden when the registry holds only the boot project', async () => {
    serve({
      registry: { ...REGISTRY, projects: [REGISTRY.projects[0]!] },
    })
    renderAt(`/p/${BOOT}/new`)
    await composerReady()
    expect(screen.queryByRole('button', { name: 'Project' })).toBeNull()
    expect(document.querySelector('[data-slot="source-pill"]')).not.toBeNull()
  })
})

// ---- scope swap ------------------------------------------------------------------------------

describe('switching project', () => {
  it('re-resolves the skills, workflows and config pickers against the new project', async () => {
    serve()
    renderAt(`/p/${BOOT}/new`)
    await composerReady()

    // The boot project reads the unscoped legacy surface (step 3.1) …
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')
    // A leading `null` is the "No skill" row; the built-in `quick-task` has no row of its own.
    expect(sourceRefs()).toEqual([null, 'om-fix'])
    fireEvent.keyDown(document.body, { key: 'Escape' })

    await switchProject(OTHER)
    await waitFor(() => expect(pathname()).toBe(`/p/${OTHER}/new`))
    await composerReady()

    // … and the second project reads its own, through the `/api/v1/p/<id>` prefix.
    for (const path of ['/runner-skills?runner=claude', '/workflows', '/config', '/repo']) {
      expect(requests.some((r) => r.url === `/api/v1/p/${OTHER}${path}`)).toBe(true)
    }
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')
    // Both pills read "Skill" until something is picked, so the catalog — not the label — is
    // what proves the swap re-resolved.
    await waitFor(() => expect(sourceRefs()).toEqual([null, 'ship-storefront', 'release-train']))

    // Config too: the Model pill's preset comes from the project's `defaultModels`.
    await waitFor(() =>
      expect(document.querySelector('[data-slot="model-pill"]')!.textContent).toContain('opus'),
    )
  })

  it('keeps drafts isolated per project — one composer never leaks into the other', async () => {
    serve()
    renderAt(`/p/${BOOT}/new`)
    await composerReady()
    fireEvent.change(textarea(), { target: { value: 'fix the cezar flake' } })

    await switchProject(OTHER)
    await composerReady()
    // The arriving project starts from ITS draft, which is empty — not the departing text.
    expect(textarea().value).toBe('')
    fireEvent.change(textarea(), { target: { value: 'ship the storefront' } })

    // Every routed project (including boot) gets its own suffixed key.
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${BOOT}`)!).text).toBe('fix the cezar flake')
      expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${OTHER}`)!).text).toBe(
        'ship the storefront',
      )
    })

    // Switching back restores what was typed there, untouched by the detour.
    await switchProject(BOOT)
    await waitFor(() => expect(pathname()).toBe(`/p/${BOOT}/new`))
    await composerReady()
    expect(textarea().value).toBe('fix the cezar flake')
  })

  it('submits to the SELECTED project and clears only that project’s draft text', async () => {
    serve()
    renderAt(`/p/${BOOT}/new`)
    await composerReady()
    fireEvent.change(textarea(), { target: { value: 'left behind in cezar' } })

    await switchProject(OTHER)
    await composerReady()
    fireEvent.change(textarea(), { target: { value: 'Ship the storefront' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    await waitFor(() =>
      expect(requests.some((r) => r.method === 'POST' && r.url === `/api/v1/p/${OTHER}/runs`)).toBe(true),
    )
    // The unscoped legacy endpoint must never see it — that would run the task in the wrong repo.
    expect(requests.some((r) => r.method === 'POST' && r.url === '/api/v1/runs')).toBe(false)
    const posted = requests.find((r) => r.method === 'POST' && r.url === `/api/v1/p/${OTHER}/runs`)
    expect((posted!.body as { task?: string }).task).toBe('Ship the storefront')

    // Started runs land on the selected project's thread URL, and the other draft is intact.
    await waitFor(() => expect(pathname()).toBe(`/p/${OTHER}/tasks/run-1`))
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${BOOT}`)!).text).toBe('left behind in cezar')
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${OTHER}`)!).text).toBe('')
  })

  it('migrates a pre-upgrade bare boot draft to the scoped key without overwriting an existing one', async () => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'saved before upgrade', planFirst: true }))
    serve()
    renderAt(`/p/${BOOT}/new`)
    await composerReady()

    expect(textarea().value).toBe('saved before upgrade')
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${BOOT}`)!)).toMatchObject({
      text: 'saved before upgrade',
      planFirst: true,
    })
    expect(localStorage.getItem('cez-new-task-draft')).toBeNull()

    // An existing project-scoped draft must never be overwritten by a stray bare key.
    cleanup()
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'stale legacy draft' }))
    renderAt(`/p/${BOOT}/new`)
    await composerReady()
    expect(textarea().value).toBe('saved before upgrade')
    expect(localStorage.getItem('cez-new-task-draft')).toBeNull()
  })

  it.each([
    { label: 'plain route', query: '', expectedSourceLabel: 'Skill', expectedSource: null },
    { label: 'metadata-only skill link', query: '?skill=om-fix', expectedSourceLabel: 'om-fix', expectedSource: { source: 'skill', ref: 'om-fix' } },
  ])('preserves and migrates a bare boot draft when /projects fails before /health answers ($label)', async ({
    query,
    expectedSourceLabel,
    expectedSource,
  }) => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'survived registry error', planFirst: true }))
    let resolveHealth!: () => void
    const healthGate = new Promise<void>((resolve) => { resolveHealth = resolve })
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/projects') return json({ error: 'registry unavailable' }, 500)
      if (url === '/api/v1/health') {
        await healthGate
        return json(HEALTH)
      }
      if (url === '/api/v1/providers/status') return json(PROVIDERS)
      if (url === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
      if (url === '/api/v1/workspace/ui-state') return json({ sidebar: { projectOrder: [OTHER, BOOT] } })
      if (url === `/api/v1/p/${BOOT}/runner-skills?runner=claude`) return json({ runner: 'claude', skills: BOOT_SKILLS, problems: [], source: 'live' })
      if (url === `/api/v1/p/${BOOT}/workflows`) return json(BOOT_WORKFLOWS)
      if (url === `/api/v1/p/${BOOT}/repo`) return json(REPO)
      if (url === `/api/v1/p/${BOOT}/ui-state`) return json({})
      if (url === `/api/v1/p/${BOOT}/config`) return json({ baseBranch: null, defaultRunner: 'claude', systemPrompt: null, defaultModels: { claude: 'sonnet' } })
      return json({ error: `unmocked ${url}` }, 404)
    }))

    const client = createQueryClient()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    renderAt(`/p/${BOOT}/new${query}`, client)
    // Composer mounts on /projects error while /health is still pending — must not clobber legacy draft.
    await waitFor(() => expect(textarea()).not.toBeNull())
    expect(localStorage.getItem(`cez-new-task-draft:${BOOT}`)).toBeNull()
    expect(JSON.parse(localStorage.getItem('cez-new-task-draft')!).text).toBe('survived registry error')

    resolveHealth()
    await composerReady(expectedSourceLabel)
    await waitFor(() => expect(textarea().value).toBe('survived registry error'))
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${BOOT}`)!)).toMatchObject({
      text: 'survived registry error',
      planFirst: true,
      ...(expectedSource !== null ? { source: expectedSource } : {}),
    })
    expect(localStorage.getItem('cez-new-task-draft')).toBeNull()
  })

  it('flushes a deferred non-boot deep-link draft once /health resolves and migrates the legacy boot draft', async () => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'boot legacy prompt', planFirst: true }))
    let resolveHealth!: () => void
    const healthGate = new Promise<void>((resolve) => { resolveHealth = resolve })
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/projects') return json({ error: 'registry unavailable' }, 500)
      if (url === '/api/v1/health') {
        await healthGate
        return json(HEALTH)
      }
      if (url === '/api/v1/providers/status') return json(PROVIDERS)
      if (url === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
      if (url === `/api/v1/p/${OTHER}/runner-skills?runner=claude`) return json({ runner: 'claude', skills: OTHER_SKILLS, problems: [], source: 'live' })
      if (url === `/api/v1/p/${OTHER}/workflows`) return json(OTHER_WORKFLOWS)
      if (url === `/api/v1/p/${OTHER}/repo`) return json(OTHER_REPO)
      if (url === `/api/v1/p/${OTHER}/ui-state`) return json({})
      if (url === `/api/v1/p/${OTHER}/config`) return json({ baseBranch: null, defaultRunner: 'claude', systemPrompt: null, defaultModels: { claude: 'opus' } })
      return json({ error: `unmocked ${url}` }, 404)
    }))

    const client = createQueryClient()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    renderAt(`/p/${OTHER}/new?ref=linked-task`, client)
    await waitFor(() => expect(textarea().value).toBe('linked-task'))
    expect(localStorage.getItem(`cez-new-task-draft:${OTHER}`)).toBeNull()

    resolveHealth()
    await composerReady()
    await waitFor(() => expect(localStorage.getItem(`cez-new-task-draft:${OTHER}`)).not.toBeNull())
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${OTHER}`)!).text).toBe('linked-task')
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${BOOT}`)!)).toMatchObject({
      text: 'boot legacy prompt',
      planFirst: true,
    })
    expect(localStorage.getItem('cez-new-task-draft')).toBeNull()
  })

  it.each([
    { label: 'resolves while away', remountBeforeHealth: false, query: '?ref=linked-boot-task', expectedText: 'linked-boot-task', expectedSource: null },
    { label: 'clean remount before health', remountBeforeHealth: true, query: '?skill=om-fix', expectedText: 'boot legacy prompt', expectedSource: { source: 'skill', ref: 'om-fix' } },
  ])('preserves a deferred boot deep-link overlay across unmount/remount ($label)', async ({
    remountBeforeHealth,
    query,
    expectedText,
    expectedSource,
  }) => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'boot legacy prompt', planFirst: true }))
    let resolveHealth!: () => void
    const healthGate = new Promise<void>((resolve) => { resolveHealth = resolve })
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/projects') return json({ error: 'registry unavailable' }, 500)
      if (url === '/api/v1/health') {
        await healthGate
        return json(HEALTH)
      }
      if (url === '/api/v1/providers/status') return json(PROVIDERS)
      if (url === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
      if (url === `/api/v1/p/${BOOT}/runner-skills?runner=claude`) return json({ runner: 'claude', skills: BOOT_SKILLS, problems: [], source: 'live' })
      if (url === `/api/v1/p/${BOOT}/workflows`) return json(BOOT_WORKFLOWS)
      if (url === `/api/v1/p/${BOOT}/repo`) return json(REPO)
      if (url === `/api/v1/p/${BOOT}/ui-state`) return json({})
      if (url === `/api/v1/p/${BOOT}/config`) return json({ baseBranch: null, defaultRunner: 'claude', systemPrompt: null, defaultModels: { claude: 'sonnet' } })
      if (url === `/api/v1/p/${OTHER}/runner-skills?runner=claude`) return json({ runner: 'claude', skills: OTHER_SKILLS, problems: [], source: 'live' })
      if (url === `/api/v1/p/${OTHER}/workflows`) return json(OTHER_WORKFLOWS)
      if (url === `/api/v1/p/${OTHER}/repo`) return json(OTHER_REPO)
      if (url === `/api/v1/p/${OTHER}/ui-state`) return json({})
      if (url === `/api/v1/p/${OTHER}/config`) return json({ baseBranch: null, defaultRunner: 'claude', systemPrompt: null, defaultModels: { claude: 'opus' } })
      return json({ error: `unmocked ${url}` }, 404)
    }))

    const client = createQueryClient()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    const first = renderAt(`/p/${BOOT}/new${query}`, client)
    await waitFor(() => expect(textarea()).not.toBeNull())
    expect(localStorage.getItem(`cez-new-task-draft:${BOOT}`)).toBeNull()

    // Navigate away before /health answers so boot's composer unmounts and drops its live listener.
    first.unmount()
    const away = renderAt(`/p/${OTHER}/new`, client)
    await waitFor(() => expect(textarea().value).toBe(''))
    if (remountBeforeHealth) {
      away.unmount()
      renderAt(`/p/${BOOT}/new`, client)
      await waitFor(() => expect(textarea()).not.toBeNull())
      resolveHealth()
    } else {
      resolveHealth()
      await waitFor(() => expect(localStorage.getItem(`cez-new-task-draft:${BOOT}`)).not.toBeNull())
      away.unmount()
      renderAt(`/p/${BOOT}/new`, client)
    }

    await composerReady(expectedSource ? 'om-fix' : 'Skill')
    await waitFor(() => expect(textarea().value).toBe(expectedText))
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${BOOT}`)!)).toMatchObject({
      text: expectedText,
      planFirst: true,
      source: expectedSource,
    })
    expect(localStorage.getItem('cez-new-task-draft')).toBeNull()
  })
})

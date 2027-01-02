import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workspaceQueryKeys } from '@/api/query-keys'
import { activityQueryKey, markActivityLost } from '@/api/activity-live'
import { ServerOfflineContext } from '@/api/server-connection'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { AppShell } from '@/components/app-shell'
import { ThemeProvider } from '@/components/theme-provider'
import { bundledNavigation } from '@/test/navigation.testkit'
import { StationPageContext } from '@/components/shell-contexts'
import { stationData } from '@/lib/station-data'
import { createQueryClient } from '@/api/query-client'
import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'
import { jsonResponse } from '@/test/fetch-routes'
import { makeHealthResponse, makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState, makeHostsProjectsResponse, makeHostsRunsIndexResponse, makeProject, makeProjectsResponse } from '@/test/multi-host.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { openHumanWait, summaryOf } from '@/test/run-summary-fixture'
import {
  ACTIVITY_WAIT_KIND,
  RUN_STATUS,
  iso,
  project,
  request,
  run,
  snapshot,
  worker,
} from './activity.testkit'
import { ProjectWorkingRoute } from './project-working-route'
import { WorkspaceWorkingRoute } from './workspace-working-route'

const live = vi.hoisted(() => ({ topics: [] as string[], reads: [] as string[] }))
vi.mock('@/api/ws', async (original) => ({
  ...(await original<typeof import('@/api/ws')>()),
  subscribeTopic: (topic: string) => {
    live.topics.push(topic)
    return () => undefined
  },
}))
vi.mock('@/api/live-reads', async (original) => ({
  ...(await original<typeof import('@/api/live-reads')>()),
  subscribeLiveRead: (read: { path: string }) => {
    live.reads.push(read.path)
    return () => undefined
  },
}))

const fetchMock = vi.fn<typeof fetch>()
const activityRequests = () =>
  fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/workspace/activity'))
const { activity: _activity, ...WITHOUT_ACTIVITY } = BUNDLED_FEATURE_CAPABILITIES

const A1 = run({ runId: 'a1', title: 'Porting upstream SSE' })
const A2 = run({
  runId: 'a2',
  title: 'Fixing flaky shard',
  status: RUN_STATUS.waiting,
  rung: 'needs-you',
  wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'question', question: 'Retry the shard?' } },
})
const G1 = run({
  runId: 'g1',
  title: 'Adding verdict schema',
  workers: [worker({ runId: 'g1-w1' }), worker({ runId: 'g1-w2' }), worker({ runId: 'g1-w3', status: RUN_STATUS.done, rung: 'done' })],
})
const ALPHA_PEER = request({ senderRunId: 'a1', recipientRunId: 'a2' })
const GAMMA_AWAY = request({ senderRunId: 'g1', recipientRunId: 'a1', recipientTitle: 'Porting upstream SSE' })

const SNAPSHOT = snapshot(
  project({ projectId: 'alpha', name: 'alpha', inReview: 1, tasks: [A1, A2], requests: [ALPHA_PEER] }),
  project({ projectId: 'beta', name: 'beta', loaded: false }),
  project({ projectId: 'gamma', name: 'gamma', tasks: [G1], requests: [GAMMA_AWAY] }),
  project({ projectId: 'delta', name: 'delta', inReview: 2 }),
  project({ projectId: 'eps', name: 'eps', unavailable: { status: 503, error: 'The run store is locked by another process.' } }),
  project({ projectId: 'zeta', name: 'zeta' }),
)

const registryEntry = (id: string) => ({
  id,
  name: id,
  root: `/work/${id}`,
  tags: [`${id}-tag`],
  addedAt: iso(-86_400_000),
  lastOpenedAt: iso(-60_000),
  source: 'local',
  status: 'ok',
})

const INDEX_RUNS = [
  { ...summaryOf({ id: 'a1', title: 'Porting upstream SSE', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a1', createdAt: iso(-10_000), tokensUsed: 0, archived: false, steps: [] } as never), projectId: 'alpha' },
  { ...summaryOf({ id: 'g1', title: 'Adding verdict schema', status: RUN_STATUS.running, workflow: 'quick-task', task: 'g1', createdAt: iso(-5_000), tokensUsed: 0, archived: false, steps: [] } as never), projectId: 'gamma' },
]

function serve({
  answers = {},
  body = SNAPSHOT,
  status = 200,
  pending = false,
  order = ['gamma', 'alpha'],
  capabilities = BUNDLED_FEATURE_CAPABILITIES as object,
  projectRuns = INDEX_RUNS.slice(0, 1) as unknown[],
  indexRuns = INDEX_RUNS as unknown[],
  unread = [] as string[],
  truncated = [] as string[],
}: {
  answers?: Record<string, unknown>
  body?: unknown
  status?: number
  pending?: boolean
  order?: string[]
  capabilities?: object
  projectRuns?: unknown[]
  indexRuns?: unknown[]
  unread?: string[]
  truncated?: string[]
} = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://cockpit.test')
    const path = url.pathname
    if (path in answers) return jsonResponse(answers[path])
    if (path === '/api/v1/health') return jsonResponse({ ...makeHealthResponse('alpha'), capabilities })
    if (path === '/api/v1/workspace/activity') {
      if (pending) return new Promise<Response>(() => undefined)
      const id = url.searchParams.get('project')
      return jsonResponse(id ? snapshot(...SNAPSHOT.projects.filter((p) => p.projectId === id)) : body, status)
    }
    if (path === '/api/v1/projects') {
      return jsonResponse({ projects: ['alpha', 'beta', 'gamma', 'delta', 'eps'].map(registryEntry), bootProject: 'alpha', projectsDir: '~/projects' })
    }
    if (path === '/api/v1/workspace/ui-state') return jsonResponse({ sidebar: { projectOrder: order } })
    if (path === '/api/v1/hosts/projects') return jsonResponse({ local: { projects: [], bootProject: 'alpha' }, hosts: [] })
    if (path === '/api/v1/workspace/runs-index') {
      return jsonResponse({ runs: indexRuns, referenceStatuses: {}, perProjectLimit: 200, truncated, unread, generation: 'g1', eventSeq: 1 })
    }
    if (path === '/api/v1/runners') return jsonResponse({ runners: [] })
    if (path.endsWith('/run-summaries')) return jsonResponse(projectRuns)
    return jsonResponse({ error: 'not found' }, 404)
  })
}

function ScopedWorking() {
  const { projectId = '' } = useParams()
  return (
    <ProjectScopeProvider projectId={projectId}>
      <ProjectWorkingRoute />
    </ProjectScopeProvider>
  )
}

function TaskThread() {
  const { projectId, id } = useParams()
  return <div>Task thread {projectId}/{id}</div>
}

function renderWorking(
  pathname = '/working',
  { health = BUNDLED_FEATURE_CAPABILITIES as 'pending' | object, client = createQueryClient(), zeroCount = false, shell = false, offline = false } = {},
) {
  if (health !== 'pending') seedHealthCapabilities(client, health)
  const routes = (
    <Routes>
      <Route path="/working" element={<WorkspaceWorkingRoute />} />
      <Route path="/p/:projectId/working" element={<ScopedWorking />} />
      <Route path="/p/:projectId/tasks/:id" element={<TaskThread />} />
    </Routes>
  )
  const tree = (lost: boolean) => <ServerOfflineContext.Provider value={lost}>
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[pathname]}>
        {shell && <Link to="/p/alpha/working">Go to alpha</Link>}
        {shell ? <ThemeProvider><AppShell navigation={bundledNavigation()} stationData={stationData(INDEX_RUNS)}>{routes}</AppShell></ThemeProvider> : routes}
      </MemoryRouter>
    </QueryClientProvider>
  </ServerOfflineContext.Provider>
  const view = render(tree(offline),
    zeroCount ? { wrapper: ({ children }) => (
      <StationPageContext.Provider value={{ data: stationData([]), unread: false, incomplete: false, scopeName: null, otherHosts: null }}>
        {children}
      </StationPageContext.Provider>
    ) } : {},
  )
  return { ...view, client, setOffline: (lost: boolean) => view.rerender(tree(lost)) }
}

const header = () => document.querySelector<HTMLElement>('[data-slot="page-shell-header"]')!
beforeEach(() => {
  live.topics.length = 0
  live.reads.length = 0
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Working routes — Activity capability gate & graceful degradation (hearsay-tools/squawk#5453)', () => {
  const VIEWS = [
    { name: 'project', entry: '/p/alpha/working' },
    { name: 'workspace', entry: '/working' },
  ] as const

  it.each(VIEWS)('$name: does not give an all-clear when the working list fails', async ({ entry }) => {
    serve({ status: 500 })
    renderWorking(entry, { zeroCount: true })
    expect(await screen.findByText(/Could not load live data/)).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Working')
  })

  it.each(VIEWS)('$name: waits for health without an Activity request or subscription', async ({ entry }) => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined))
    renderWorking(entry, { health: 'pending' })
    expect(await screen.findByText('Loading working tasks…')).toBeTruthy()
    expect(activityRequests()).toEqual([])
    expect(live).toEqual({ topics: [], reads: [] })
  })

  it.each(VIEWS)('$name: keeps list rows and names missing details with ZERO Activity HTTP/WS traffic when capabilities.activity is absent', async ({ name, entry }) => {
    serve({
      capabilities: WITHOUT_ACTIVITY,
      projectRuns: [summaryOf({ id: 'a1', title: 'Porting upstream SSE', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a1', createdAt: iso(-10_000), tokensUsed: 0, archived: false, steps: [] } as never)],
    })
    renderWorking(entry, { health: WITHOUT_ACTIVITY })
    expect(await screen.findByRole('heading', { level: 1, name: /^Working/ })).toBeTruthy()
    expect(await screen.findByText('Porting upstream SSE')).toBeTruthy()
    expect(screen.getByText(/Stages and last outputs are missing/)).toBeTruthy()
    expect(screen.queryByText('No stage')).toBeNull()
    expect(document.querySelector('[data-slot="flight-row"]')).not.toBeNull()
    expect(activityRequests()).toEqual([])
    expect(live.topics.filter((t) => t.startsWith('activity:'))).toEqual([])
    expect(live.reads.filter((p) => p.includes('/workspace/activity'))).toEqual([])
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull()
    if (name === 'workspace') {
      expect(screen.getByText('Adding verdict schema')).toBeTruthy()
    }
  })

  it.each([
    { entry: '/p/alpha/working', link: 'Porting upstream SSE', url: '/api/v1/workspace/activity?project=alpha', topic: 'activity:project:alpha' },
    { entry: '/working', link: 'Adding verdict schema', url: '/api/v1/workspace/activity', topic: 'activity:workspace' },
  ])('reads and subscribes to Activity in the scope of $entry', async ({ entry, link, url, topic }) => {
    serve()
    renderWorking(entry)
    expect(await screen.findByRole('link', { name: link })).toBeTruthy()
    expect(activityRequests()).toEqual([url])
    expect(live.topics.filter((t) => t.startsWith('activity:'))).toEqual([topic])
  })
})

describe('In flight reads', () => {
  it('names an unread project even with no working rows and never announces an empty page', async () => {
    serve({ body: snapshot(), indexRuns: [], unread: ['alpha'] })
    renderWorking('/working', { zeroCount: true })
    await screen.findByText('Could not read 1 project: alpha')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Working')
    expect(screen.queryByText('No tasks running or holding')).toBeNull()
    expect(await screen.findByText(/Some stages and last outputs are missing/)).toBeTruthy()
  })

  it.each([
    { entry: '/working', href: '/p/alpha/new' },
    { entry: '/p/gamma/working', href: '/p/gamma/new' },
  ])('offers New task on the empty page $entry, not when a filter hides the tasks', async ({ entry, href }) => {
    serve({ body: snapshot(), indexRuns: [], projectRuns: [] })
    renderWorking(entry, { zeroCount: true })
    await screen.findByText('No tasks running or holding')
    expect(screen.getByRole('link', { name: 'New task' }).getAttribute('href')).toBe(href)
    expect(screen.getByRole('link', { name: 'View finished' })).toBeTruthy()
    cleanup()
    serve()
    renderWorking(`${entry}?q=missing`)
    await screen.findByText('No matching tasks')
    expect(screen.queryByRole('link', { name: 'New task' })).toBeNull()
  })

  it('keeps new summaries in place while their first topic entries are in transit', async () => {
    serve({ body: snapshot(project({ projectId: 'gamma', tasks: [G1] }), project({ projectId: 'alpha' })) })
    const { client } = renderWorking('/working')
    await screen.findByText('gamma · Starting')
    const title = screen.getByText(A1.title)
    expect(screen.queryByText(/are missing/)).toBeNull()
    act(() => { client.setQueryData(activityQueryKey({ kind: 'workspace' }), snapshot(project({ projectId: 'alpha', tasks: [A1] }), project({ projectId: 'gamma', tasks: [G1] }))) })
    await screen.findByText('alpha · Starting')
    expect(screen.getByText(A1.title)).toBe(title)
    expect(screen.queryByText(/are missing/)).toBeNull()
  })

  it('distinguishes loading from missing data and keeps the summaries visible', async () => {
    serve({ pending: true })
    renderWorking('/working', { zeroCount: true })
    expect(await screen.findByText('Adding verdict schema')).toBeTruthy()
    expect(screen.getByText(/Loading stages/)).toBeTruthy()
    expect(screen.queryByText(/are missing/)).toBeNull()
    expect(screen.queryByText('Nothing in flight')).toBeNull()
  })

  it('applies new output without a reload or one request per row, then removes stale details on a failed read', async () => {
    serve()
    const { client } = renderWorking('/p/alpha/working')
    await screen.findByText('Starting')
    const key = activityQueryKey({ kind: 'project', projectId: 'alpha' })
    act(() => { client.setQueryData(key, snapshot(project({ projectId: 'alpha', tasks: [{ ...A1, outputs: ['Checking types'] }] }))) })
    expect(await screen.findByText('Checking types')).toBeTruthy()
    expect(activityRequests()).toHaveLength(1)
    serve({ status: 500 })
    await act(async () => { await client.refetchQueries({ queryKey: key }) })
    expect(await screen.findByText(/Live updates stopped/)).toBeTruthy()
    expect(screen.queryByText('Checking types')).toBeNull()
    expect(screen.getByText(A1.title)).toBeTruthy()
  })

  it('names a removed project and recovers when its next read succeeds', async () => {
    serve({ status: 404 })
    const { client } = renderWorking('/p/alpha/working', { zeroCount: true })
    expect(await screen.findByText('Could not read 1 project: alpha')).toBeTruthy()
    expect(screen.queryByText('Nothing in flight')).toBeNull()
    serve()
    await act(async () => { await client.refetchQueries({ queryKey: activityQueryKey({ kind: 'project', projectId: 'alpha' }) }) })
    expect(await screen.findByText('Starting')).toBeTruthy()
    expect(screen.queryByText(/Could not read/)).toBeNull()
  })

  it('searches project branches from the list rather than the live snapshot', async () => {
    serve({ projectRuns: [{ ...INDEX_RUNS[0], branch: 'feat/sse' }, INDEX_RUNS[1]] })
    renderWorking('/p/alpha/working?q=feat%2Fsse')
    await screen.findByText(A1.title)
    expect(screen.queryByText(G1.title)).toBeNull()
  })

  it('filters a project by URL, ignores retired columns, and clears the empty search', async () => {
    serve()
    renderWorking('/p/alpha/working?q=missing&columns=tokens')
    fireEvent.click(await screen.findByRole('button', { name: 'Clear filters' }))
    expect(await screen.findByText(A1.title)).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })
})

describe('WorkspaceWorkingRoute', () => {
  it('filters by tag and project without hiding project read failures', async () => {
    serve()
    renderWorking('/working?tag=alpha-tag&project=alpha')
    await screen.findByText(A1.title)
    expect(screen.queryByText(G1.title)).toBeNull()
    expect(await screen.findByText('Could not read 2 projects: beta, eps')).toBeTruthy()
  })

  it('names every unread project and ignores a retired grouping, with no controls in the header', async () => {
    serve()
    renderWorking('/working?group=project')
    await screen.findByText('Adding verdict schema')
    expect(await screen.findByText('Could not read 2 projects: beta, eps')).toBeTruthy()
    expect(within(header()).getByText('In flight · All projects')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Group by project' })).toBeNull()
    // The bar holds the one project switch and the one New task button.
    expect(within(header()).queryByRole('combobox')).toBeNull()
    expect(within(header()).queryByRole('link', { name: 'New task' })).toBeNull()
  })

  it('narrows workspace live Working rows via search and keeps unread project notices visible', async () => {
    serve({ unread: ['beta', 'unlisted-proj'] })
    renderWorking('/working')
    await screen.findByRole('link', { name: 'Porting upstream SSE' })
    expect(screen.getByRole('link', { name: 'Adding verdict schema' })).toBeTruthy()
    expect(document.querySelector('[data-slot="workspace-unread-notice"]')?.textContent).toContain('unlisted-proj')

    fireEvent.change(screen.getByLabelText('Search working tasks across projects'), { target: { value: 'verdict' } })
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Porting upstream SSE' })).toBeNull())
    expect(screen.getByRole('link', { name: 'Adding verdict schema' })).toBeTruthy()
  })

  it('excludes review, failed, and human-waiting Activity roots from /working?group=status and origin counts while keeping completed parents with live workers (B4)', async () => {
    const snap = snapshot(
      project({
        projectId: 'alpha',
        name: 'alpha',
        tasks: [
          run({ runId: 'live-1', title: 'Active worker run', status: RUN_STATUS.running, rung: 'running' }),
          run({
            runId: 'done-parent',
            title: 'Done parent with live child',
            status: RUN_STATUS.done,
            rung: 'done',
            workers: [worker({ runId: 'child-1' })],
          }),
          run({ runId: 'rev-1', title: 'Review root in activity', status: RUN_STATUS.review, rung: 'needs-review' }),
          run({ runId: 'fail-1', title: 'Failed root in activity', status: RUN_STATUS.failed, rung: 'failed' }),
          run({ runId: 'ask-1', title: 'Human-wait root in activity', status: RUN_STATUS.waiting, rung: 'needs-you' }),
        ],
      }),
    )
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse(snap)
      if (url.pathname === '/api/v1/projects') {
        return jsonResponse({ projects: [registryEntry('alpha')], bootProject: 'alpha', projectsDir: '~/projects' })
      }
      if (url.pathname === '/api/v1/hosts/projects') {
        return jsonResponse({ local: { projects: [registryEntry('alpha')], bootProject: 'alpha' }, hosts: [] })
      }
      if (url.pathname === '/api/v1/hosts/runs-index') {
        return jsonResponse({ hosts: [], runs: [], generation: 'g1', eventSeq: 1 })
      }
      if (url.pathname === '/api/v1/workspace/runs-index') {
        return jsonResponse({
          runs: [
            { ...summaryOf({ id: 'live-1', title: 'Active worker run', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a', createdAt: iso(-5_000), tokensUsed: 0, archived: false, steps: [] } as never), projectId: 'alpha' },
            { ...summaryOf({ id: 'done-parent', title: 'Done parent with live child', status: RUN_STATUS.done, workflow: 'quick-task', task: 'b', createdAt: iso(-4_000), tokensUsed: 0, archived: false, steps: [] } as never), projectId: 'alpha' },
            { ...summaryOf({ id: 'rev-1', title: 'Review root in activity', status: RUN_STATUS.review, workflow: 'quick-task', task: 'c', createdAt: iso(-3_000), tokensUsed: 0, archived: false, steps: [] } as never), projectId: 'alpha' },
            { ...summaryOf({ id: 'fail-1', title: 'Failed root in activity', status: RUN_STATUS.failed, workflow: 'quick-task', task: 'd', createdAt: iso(-2_000), tokensUsed: 0, archived: false, steps: [] } as never), projectId: 'alpha' },
            { ...toRunSummary({ id: 'ask-1', title: 'Human-wait root in activity', status: RUN_STATUS.waiting, workflow: 'quick-task', task: 'e', createdAt: iso(-1_000), tokensUsed: 0, archived: false, steps: [], waits: [openHumanWait()] } as never), projectId: 'alpha' },
          ],
          referenceStatuses: {},
          perProjectLimit: 200,
          truncated: [],
          unread: [],
          generation: 'g1',
          eventSeq: 1,
        })
      }
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({
        ...makeHealthResponse('alpha'),
        capabilities: BUNDLED_FEATURE_CAPABILITIES,
        cockpitTaskFilters: [{ id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 }],
      })
    })

    renderWorking('/working?group=status', { health: 'pending' })
    expect(await screen.findByText('Active worker run')).toBeTruthy()
    expect(await screen.findByText('Done parent with live child')).toBeTruthy()
    expect(screen.queryByText('Review root in activity')).toBeNull()
    expect(screen.queryByText('Failed root in activity')).toBeNull()
    expect(screen.queryByText('Human-wait root in activity')).toBeNull()
    // Origin "All" count reflects only the 2 true Working roots, never the 3 hidden Activity roots.
    await waitFor(() =>
      expect(document.querySelector('[data-slot="origin-filter"] [data-origin="all"]')?.textContent).toContain('2'),
    )
  })

  it('excludes review, failed, and human-waiting Activity roots from project Working origin counts (B4)', async () => {
    const snap = snapshot(
      project({
        projectId: 'alpha',
        name: 'alpha',
        tasks: [
          run({ runId: 'live-1', title: 'Active worker run', status: RUN_STATUS.running, rung: 'running' }),
          run({
            runId: 'done-parent',
            title: 'Done parent with live child',
            status: RUN_STATUS.done,
            rung: 'done',
            workers: [worker({ runId: 'child-1' })],
          }),
          run({ runId: 'rev-1', title: 'Review root in activity', status: RUN_STATUS.review, rung: 'needs-review' }),
          run({ runId: 'fail-1', title: 'Failed root in activity', status: RUN_STATUS.failed, rung: 'failed' }),
          run({ runId: 'ask-1', title: 'Human-wait root in activity', status: RUN_STATUS.waiting, rung: 'needs-you' }),
        ],
      }),
    )
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse(snap)
      if (url.pathname === '/api/v1/projects') {
        return jsonResponse({ projects: [registryEntry('alpha')], bootProject: 'alpha', projectsDir: '~/projects' })
      }
      if (url.pathname === '/api/v1/hosts/projects') {
        return jsonResponse({ local: { projects: [registryEntry('alpha')], bootProject: 'alpha' }, hosts: [] })
      }
      if (url.pathname === '/api/v1/hosts/runs-index') {
        return jsonResponse({ hosts: [], runs: [], generation: 'g1', eventSeq: 1 })
      }
      if (url.pathname === '/api/v1/p/alpha/run-summaries') {
        return jsonResponse([
          summaryOf({ id: 'live-1', title: 'Active worker run', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a', createdAt: iso(-5_000), tokensUsed: 0, archived: false, steps: [] } as never),
          summaryOf({ id: 'done-parent', title: 'Done parent with live child', status: RUN_STATUS.done, workflow: 'quick-task', task: 'b', createdAt: iso(-4_000), tokensUsed: 0, archived: false, steps: [] } as never),
          summaryOf({ id: 'rev-1', title: 'Review root in activity', status: RUN_STATUS.review, workflow: 'quick-task', task: 'c', createdAt: iso(-3_000), tokensUsed: 0, archived: false, steps: [] } as never),
          summaryOf({ id: 'fail-1', title: 'Failed root in activity', status: RUN_STATUS.failed, workflow: 'quick-task', task: 'd', createdAt: iso(-2_000), tokensUsed: 0, archived: false, steps: [] } as never),
          toRunSummary({ id: 'ask-1', title: 'Human-wait root in activity', status: RUN_STATUS.waiting, workflow: 'quick-task', task: 'e', createdAt: iso(-1_000), tokensUsed: 0, archived: false, steps: [], waits: [openHumanWait()] } as never),
        ])
      }
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({
        ...makeHealthResponse('alpha'),
        capabilities: BUNDLED_FEATURE_CAPABILITIES,
        cockpitTaskFilters: [{ id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 }],
      })
    })

    renderWorking('/p/alpha/working', { health: 'pending' })
    expect(await screen.findByRole('link', { name: 'Active worker run' })).toBeTruthy()
    expect(document.querySelector('[data-slot="origin-filter"] [data-origin="all"]')?.textContent).toContain('1')
    expect(screen.queryByText('Done parent with live child')).toBeNull()
  })

  it('ignores an unregistered URL origin filter on project Working once health answers', async () => {
    serve({
      projectRuns: [
        summaryOf({ id: 'a1', title: 'Porting upstream SSE', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a1', createdAt: iso(-10_000), tokensUsed: 0, archived: false, steps: [] } as never),
      ],
    })
    // Health has no registered plugin taskFilters (automations removed): ?origin=automations falls back to 'all'.
    renderWorking('/p/alpha/working?origin=automations', { health: 'pending' })
    expect(await screen.findByRole('link', { name: 'Porting upstream SSE' })).toBeTruthy()
  })

  it('includes remote work in the running group and totals with a link to its own host', async () => {
    const remoteAlpha = { ...registryEntry('r-alpha'), name: 'Remote Alpha' }
    const remoteBeta = { ...registryEntry('r-beta'), name: 'Remote Beta' }
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse(snapshot(...SNAPSHOT.projects.filter(item => item.loaded && !item.unavailable)))
      if (url.pathname === '/api/v1/projects') {
        return jsonResponse({ projects: [registryEntry('alpha')], bootProject: 'alpha', projectsDir: '~/projects' })
      }
      if (url.pathname === '/api/v1/workspace/runs-index') {
        return jsonResponse({
          runs: INDEX_RUNS,
          referenceStatuses: {},
          perProjectLimit: 200,
          truncated: [],
          unread: [],
          generation: 'g1',
          eventSeq: 1,
        })
      }
      if (url.pathname === '/api/v1/hosts/projects') {
        return jsonResponse({
          local: { projects: [registryEntry('alpha')], bootProject: 'alpha' },
          hosts: [{ id: 'h1', label: 'Build Box', state: 'connected', projects: [remoteAlpha, remoteBeta] }],
        })
      }
      if (url.pathname === '/api/v1/hosts/runs-index') {
        return jsonResponse({
          hosts: [{ id: 'h1', label: 'Build Box', state: 'connected', loaded: true, stale: false, truncated: [], referenceStatuses: {} }],
          runs: [
            { ...summaryOf({ id: 'ra-1', title: 'Remote alpha job', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a', createdAt: iso(-5_000), tokensUsed: 0, archived: false, steps: [] } as never), hostId: 'h1', projectId: 'r-alpha' },
            { ...summaryOf({ id: 'rb-1', title: 'Remote beta job', status: RUN_STATUS.done, workflow: 'quick-task', task: 'b', createdAt: iso(-4_000), tokensUsed: 0, archived: false, steps: [] } as never), hostId: 'h1', projectId: 'r-beta' },
          ],
          generation: 'g1',
          eventSeq: 1,
        })
      }
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({ ...makeHealthResponse('alpha'), capabilities: BUNDLED_FEATURE_CAPABILITIES, cockpitTaskFilters: [] })
    })

    renderWorking('/working?group=project', { shell: true })
    expect(await screen.findByText('Remote alpha job')).toBeTruthy()
    expect(screen.queryByText('Remote beta job')).toBeNull()
    expect(screen.getByText('Build Box · Remote Alpha')).toBeTruthy()
    expect(screen.getByText('Running · 3')).toBeTruthy()
    expect(screen.getByText('Remote alpha job').getAttribute('href')).toBe('/h/h1/p/r-alpha/tasks/ra-1')
    expectCounts(3)
  })
})

function expectCounts(count: number) {
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(`${count} tasks in flight`)
  expect(document.querySelector('[data-station="working"] [data-slot="station-count"]')?.textContent).toBe(String(count))
}

describe('Workspace count lifecycle', () => {
  it('clears the workspace count on switching to a project', async () => {
    serve({ body: snapshot(project({ projectId: 'alpha', tasks: [A1] })), indexRuns: INDEX_RUNS.slice(0, 1) })
    renderWorking('/working', { shell: true })
    await screen.findByText('1 task in flight')
    fireEvent.click(screen.getByRole('link', { name: 'Go to alpha' }))
    await screen.findByText('In flight · alpha')
    expectCounts(2)
  })

  it('keeps a finished parent without live details when the first read after reconnect fails', async () => {
    const parent = run({ ...A1, status: RUN_STATUS.done, rung: 'done', workers: [worker()], stage: 'verify', outputs: ['Checking types'] })
    const body = snapshot(project({ projectId: 'alpha', tasks: [parent] }))
    const client = createQueryClient()
    const key = activityQueryKey({ kind: 'workspace' })
    client.setQueryData(key, body)
    markActivityLost(client)
    serve({ status: 500, indexRuns: [{ ...INDEX_RUNS[0], status: parent.status }] })
    const { setOffline } = renderWorking('/working', { client, offline: true })
    await screen.findByText(parent.title)
    expect(screen.getByText('Last known tasks in flight')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-stage"]')).toBeNull()

    setOffline(false)
    await act(async () => { await client.refetchQueries({ queryKey: key }) })
    const notice = await screen.findByText(/Live updates stopped/)
    expect(screen.getByText(parent.title)).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-stage"]')).toBeNull()
    expect(screen.queryByText(/Checking types/)).toBeNull()

    serve({ body })
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    await screen.findByText('Verify')
    expect(screen.getByText(/Checking types/)).toBeTruthy()
    expect(screen.queryByText(/Live updates stopped/)).toBeNull()

    serve({ body: snapshot(project({ projectId: 'alpha' })) })
    await act(async () => { await client.refetchQueries({ queryKey: key }) })
    await waitFor(() => expect(screen.queryByText(parent.title)).toBeNull())
  })

  it('shows a finished parent from the index alone, and drops it when the index has no open worker', async () => {
    const root = { ...INDEX_RUNS[0]!, id: 'parent', title: 'Finished root', status: RUN_STATUS.done }
    const read = (openWorkers: object, eventSeq: number) => ({
      runs: [...INDEX_RUNS, root], referenceStatuses: {}, perProjectLimit: 200, truncated: [], generation: 'g1', eventSeq, openWorkers,
    })
    // Activity still has the worker after the index says that it settled.
    const body = snapshot(project({ projectId: 'alpha', tasks: [A1, { ...A1, runId: 'parent', title: root.title, status: RUN_STATUS.done, workers: [worker()] }] }), project({ projectId: 'gamma', tasks: [G1] }))
    serve({ body, indexRuns: [...INDEX_RUNS, root] })
    const client = createQueryClient()
    client.setQueryData(workspaceQueryKeys.runsIndex, read({ alpha: { parent: ['w'] }, gamma: {} }, 5))
    renderWorking('/working', { client, shell: true })
    await screen.findByText(root.title)
    expectCounts(3)
    act(() => { client.setQueryData(workspaceQueryKeys.runsIndex, read({ alpha: {}, gamma: {} }, 6)) })
    await waitFor(() => expect(screen.queryByText(root.title)).toBeNull())
    expectCounts(2)
  })

  it('counts parents through filters, partial and failed reads; restores the index on exit', async () => {
    const parent = { ...A1, runId: 'parent', title: 'Finished root', status: RUN_STATUS.done, workers: [worker()] }
    const body = snapshot(project({ projectId: 'alpha', tasks: [A1, parent] }), project({ projectId: 'gamma', tasks: [G1] }))
    serve({ body, indexRuns: [...INDEX_RUNS, { ...INDEX_RUNS[0], id: parent.runId, title: parent.title, status: parent.status }] })
    const { client, setOffline } = renderWorking('/working?project=alpha', { shell: true })
    await screen.findByText(parent.title)
    expectCounts(3)
    markActivityLost(client)
    setOffline(true)
    expect(screen.getByText('Last known tasks in flight')).toBeTruthy()
    expectCounts(3)
    setOffline(false)
    expect(screen.getByText('Loading stages and last outputs…')).toBeTruthy()
    expectCounts(3)
    fireEvent.change(screen.getByLabelText('Search working tasks across projects'), { target: { value: 'Porting' } })
    await waitFor(() => expect(screen.queryByText(parent.title)).toBeNull())
    expectCounts(3)
    const key = activityQueryKey({ kind: 'workspace' })
    act(() => { client.setQueryData(key, snapshot(...body.projects, project({ name: 'Unread', loaded: false }))) })
    await screen.findByText(/Could not read 1 project: Unread/)
    expectCounts(3)
    serve({ status: 500 })
    await act(async () => { await client.refetchQueries({ queryKey: key }) })
    await screen.findByText(/Live updates stopped/)
    expectCounts(3)
    act(() => { client.setQueryData(key, body) })
    await waitFor(() => expect(screen.queryByText(/Live updates stopped/)).toBeNull())
    expectCounts(3)
    fireEvent.click(screen.getByText(A1.title))
    await screen.findByText(/^Task thread/)
    expect(document.querySelector('[data-station="working"] [data-slot="station-count"]')?.textContent).toBe('2')
  })
})

describe('In flight scope and group address', () => {
  function pageWidth(width: number) {
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 900))
  }
  afterEach(() => vi.restoreAllMocks())

  it('uses the same host scope for marks, row groups and filters, even with no local projects', async () => {
    pageWidth(1440)
    const hosts = ['lab', 'box', 'old']
    const answers = {
      '/api/v1/projects': makeProjectsResponse([]),
      '/api/v1/hosts/projects': makeHostsProjectsResponse({ hosts: hosts.map(id => makeHostProjectsEntry(id, 'connected', [makeProject('alpha')])) }),
      '/api/v1/hosts/runs-index': makeHostsRunsIndexResponse({
        hosts: hosts.map(id => makeHostRunsIndexState(id, { stale: id === 'old' })),
        runs: [...hosts.map(id => makeHostRunEntry(id, 'alpha', 'a1', { title: `Task on ${id}` })),
          makeHostRunEntry('lab', 'alpha', 'a2', { title: 'Choose', status: RUN_STATUS.waiting })],
      }),
      '/api/v1/hosts/lab/api/v1/workspace/activity': snapshot(project({ projectId: 'alpha', tasks: [{ ...A1, stage: 'verify', outputs: ['Checked totals'] }] })),
      '/api/v1/hosts/box/api/v1/workspace/activity': snapshot(project({ projectId: 'alpha', tasks: [{ ...A1, stage: 'plan' }] })),
    }
    serve({ answers, body: snapshot(), indexRuns: [] })
    renderWorking('/working?flight=lab/alpha/a1', { shell: true })
    const dial = await screen.findByRole('group', { name: 'Tasks in flight' })
    const marks = within(dial)
    const lab = await marks.findByRole('button', { name: /Task on lab · lab · Verify/ })
    expectCounts(2)
    expect(screen.getByText('lab · alpha · Checked totals')).toBeTruthy()
    expect(marks.getAllByRole('button')).toEqual([lab])
    expect(screen.queryByText('Task on box')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Show all tasks/ }))
    await marks.findByRole('button', { name: /Task on box · box · Plan/ })
    expect(marks.getByRole('button', { name: /Choose · lab · No stage · Needs you/ })).toBeTruthy()
    expect(screen.getByText('Last known · 1')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Task on old' })).toBeNull()
    expect(marks.getAllByRole('button')).toHaveLength(3)
    expect(activityRequests().filter(path => path.includes('/hosts/')).sort()).toEqual([
      '/api/v1/hosts/box/api/v1/workspace/activity', '/api/v1/hosts/lab/api/v1/workspace/activity',
    ])
    fireEvent.change(screen.getByLabelText('Search working tasks across projects'), { target: { value: 'Task on box' } })
    await waitFor(() => expect(marks.getAllByRole('button')).toHaveLength(1))
    expect(marks.getByRole('button', { name: /Task on box/ })).toBeTruthy()
    expectCounts(2)
  })

  it.each(['/working', '/p/alpha/working'])('does not report an empty group while opening %s', async path => {
    serve({ pending: true })
    renderWorking(`${path}?flight=alpha/gone`)
    await screen.findByText('Loading stages and last outputs…')
    expect(screen.getByRole('button', { name: 'Show all tasks' }).textContent).not.toContain('0 tasks')
    expect(screen.queryByText('No matching tasks')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
  })

  it.each(['/working?flight=removed/gone', '/p/alpha/working?flight=gamma/g1'])(
    'counts an absent or out-of-scope project as empty: %s', async entry => {
      serve()
      renderWorking(entry)
      await screen.findByText('No matching tasks')
      expect(screen.getByText('0 tasks of a group')).toBeTruthy()
    },
  )

  it('keeps selection and the group but withholds all live facts until a new snapshot arrives', async () => {
    pageWidth(1440)
    serve()
    const { client, setOffline } = renderWorking('/working?flight=alpha/a1')
    const mark = await screen.findByRole('button', { name: /Porting upstream SSE/ })
    fireEvent.click(mark)
    const lock = await screen.findByRole('region', { name: 'Lock' })
    expect(within(lock).getByText('Requests')).toBeTruthy()
    const key = activityQueryKey({ kind: 'workspace' })
    const updatedAt = client.getQueryState(key)!.dataUpdatedAt
    markActivityLost(client)
    for (const lost of [true, false]) {
      setOffline(lost)
      expect(lock.textContent).toContain(lost ? 'Last known: Running' : 'Running')
      expect(screen.getByText('Task group')).toBeTruthy()
      expect(screen.getByText('State')).toBeTruthy()
      expect(screen.queryByText('No matching tasks')).toBeNull()
      expect(lock.textContent).not.toMatch(/Requests|Last output|Workers|current stage/)
      expect(document.querySelector('[data-slot="flight-stage"]')).toBeNull()
      expect(document.querySelector('[data-flight-key="alpha/a1"][aria-current="true"]')).toBeTruthy()
    }
    expect(screen.getByText('Loading stages and last outputs…')).toBeTruthy()
    client.setQueryData(key, SNAPSHOT, { updatedAt: updatedAt + 1 })
    await screen.findByText('1 task of a group')
    expect(within(lock).getByText('Requests')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-stage"]')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
    fireEvent.click(within(lock).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('region', { name: 'Lock' })).toBeNull()
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeTruthy()
  })

  it.each([true, false])('shows the first answer after a remount even if the clock moved back an hour (loss here: %s)', async here => {
    pageWidth(1440)
    serve({ pending: true })
    const client = createQueryClient()
    const key = activityQueryKey({ kind: 'workspace' })
    client.setQueryData(key, SNAPSHOT)
    const first = renderWorking('/working', { client })
    const dial = () => document.querySelector('[data-slot="flight-dial"]')
    await screen.findByRole('button', { name: /Porting upstream SSE/ })
    expect(dial()).toBeTruthy()
    if (here) {
      markActivityLost(client)
      first.setOffline(true)
    }
    first.unmount()
    if (!here) markActivityLost(client)
    await client.invalidateQueries({ queryKey: key })
    renderWorking('/working', { client })
    expect(screen.getByText('Loading stages and last outputs…')).toBeTruthy()
    expect(dial()?.querySelector('.flight-unstaged')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-stage"]')).toBeNull()
    const before = client.getQueryState(key)!.dataUpdatedAt
    vi.spyOn(Date, 'now').mockReturnValue(before - 3_600_000)
    client.setQueryData(key, SNAPSHOT)
    expect(client.getQueryState(key)!.dataUpdatedAt).toBe(before - 3_600_000)
    await waitFor(() => expect(document.querySelector('[data-slot="flight-stage"]')).toBeTruthy())
    expect(dial()).toBeTruthy()
  })

  it('shows the cached scope immediately on an ordinary remount', async () => {
    pageWidth(1440)
    serve()
    const first = renderWorking()
    await screen.findByRole('button', { name: /Porting upstream SSE/ })
    first.unmount()
    renderWorking('/working', { client: first.client })
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeTruthy()
    expect(activityRequests()).toHaveLength(1)
  })

  it.each(['alpha', 'beta', 'eps', 'delta'])('keeps an unknown group uncounted even with readable rows (%s)', async id => {
    serve({ indexRuns: INDEX_RUNS.slice(1), unread: ['alpha'], truncated: ['delta'] })
    renderWorking(`/working?flight=${id}/gone&flight=gamma/gone`)
    await screen.findByText('Some stages and last outputs are missing.')
    await waitFor(() => expect(screen.queryByText('Loading working tasks…')).toBeNull())
    expect(screen.getByText('Task group')).toBeTruthy()
    expect(screen.queryByText('No matching tasks')).toBeNull()
  })

  it('counts an empty group when only other projects are unread', async () => {
    serve({ indexRuns: INDEX_RUNS.slice(1), unread: ['alpha'] })
    renderWorking('/working?flight=gamma/gone')
    await screen.findByText('No matching tasks')
    expect(screen.getByText('0 tasks of a group')).toBeTruthy()
  })

  it.each(['alpha', 'gamma'])('checks the pinned project alone after losing a row with %s unread', async id => {
    pageWidth(1100)
    serve()
    const { client } = renderWorking()
    const mark = await screen.findByRole('button', { name: /Porting upstream SSE/ })
    fireEvent.click(mark)
    serve({ indexRuns: INDEX_RUNS.slice(1), unread: [id] })
    await act(() => client.refetchQueries({ queryKey: workspaceQueryKeys.runsIndex }))
    await screen.findByText(id === 'alpha' ? 'Could not confirm whether this task is still in flight.' : 'This task has left In flight.')
  })

  it('clears the group, facets and search from the filter bar with matching rows', async () => {
    serve()
    renderWorking('/working?project=alpha&q=Porting&flight=alpha/a1')
    await screen.findByRole('link', { name: A1.title })
    expect(screen.queryByRole('link', { name: G1.title })).toBeNull()
    fireEvent.click(document.querySelector('[data-action="clear-filters"]')!)
    await screen.findByRole('link', { name: G1.title })
    expect(screen.queryByRole('button', { name: /Show all tasks/ })).toBeNull()
    expect((screen.getByLabelText(/Search working tasks/) as HTMLInputElement).value).toBe('')
  })

  it('plots only visible live rows from a page width of 1100 and keeps an empty group clearable', async () => {
    pageWidth(1100)
    serve()
    renderWorking('/working?flight=alpha/a1&flight=gamma/gone')
    const dial = await screen.findByRole('group', { name: 'Tasks in flight' })
    await within(dial).findByRole('button', { name: /Porting upstream SSE/ })
    expect(within(dial).getAllByRole('button')).toHaveLength(1)
    const input = screen.getByLabelText('Search working tasks across projects')
    fireEvent.change(input, { target: { value: 'verdict' } })
    await screen.findByText('No matching tasks')
    expect(within(dial).queryByRole('button')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show all tasks, now 1 of a group' }).textContent).toBe('1 task of a group ')
    fireEvent.click(screen.getByRole('button', { name: /Show all tasks/ }))
    await within(dial).findByRole('button', { name: /Adding verdict schema/ })
    expect(within(dial).getAllByRole('button')).toHaveLength(1)
  })

  it('counts the tasks on the dial in the legend under it', async () => {
    pageWidth(1400)
    serve()
    renderWorking('/working?flight=alpha/a1')
    const dial = await screen.findByRole('group', { name: 'Tasks in flight' })
    await within(dial).findByRole('button', { name: /Porting upstream SSE/ })
    const legend = document.querySelector('[data-slot="flight-legend"]')!
    expect([...legend.querySelectorAll('dt')].map(term => [term.textContent, term.nextElementSibling?.textContent]))
      .toEqual([['Running', '1'], ['Holding', '0']])
  })

  it.each(['/p/alpha/working', '/working'])('marks a task that needs the user on the scope only, follows search and opens it: %s', async entry => {
    pageWidth(1400)
    const ask = summaryOf({ id: 'a2', title: 'Fixing flaky shard', status: RUN_STATUS.waiting, workflow: 'quick-task', task: 'a2', createdAt: iso(-60_000), tokensUsed: 0, archived: false, steps: [], waits: [openHumanWait()] } as never)
    serve({ projectRuns: [INDEX_RUNS[0], ask], indexRuns: [...INDEX_RUNS, { ...ask, projectId: 'alpha' }] })
    renderWorking(entry)
    const dial = await screen.findByRole('group', { name: 'Tasks in flight' })
    const mark = () => within(dial).queryByRole('button', { name: /^Fixing flaky shard .*Needs you/ })
    await waitFor(() => expect(mark()).not.toBeNull())
    expect(document.querySelector('[data-slot="flight-legend"] dl')!.textContent).toMatch(/^Needs you1Running\d/)
    expect(document.querySelector('[data-flight-key="alpha/a2"]')).toBeNull()
    const input = screen.getByLabelText(/^Search working tasks/)
    fireEvent.change(input, { target: { value: 'upstream' } })
    await waitFor(() => expect(mark()).toBeNull())
    fireEvent.change(input, { target: { value: 'flaky' } })
    await waitFor(() => expect(mark()).not.toBeNull())
    fireEvent.click(mark()!)
    expect(await screen.findByText('Task thread alpha/a2')).toBeTruthy()
  })

  it('narrows the list to a group of live tasks and restores the other rows', async () => {
    pageWidth(1400)
    // More tasks than the Land ring can show apart.
    const tasks = Array.from({ length: 30 }, (_, n) => run({ runId: `t${n}`, title: `Title ${n}`, stage: 'deliver' }))
    const indexRuns = tasks.map(t => ({ ...INDEX_RUNS[0]!, id: t.runId, title: t.title, titleSummary: t.title }))
    serve({ indexRuns: [...indexRuns, INDEX_RUNS[1]], body: snapshot(project({ projectId: 'alpha', tasks })) })
    renderWorking()
    const [group] = await screen.findAllByRole('button', { name: /tasks: Title/ })
    const members = group!.getAttribute('aria-label')!.match(/Title \d+/g)!
    expect(screen.getByRole('link', { name: G1.title })).toBeTruthy()
    fireEvent.click(group!)
    await screen.findByRole('button', { name: /Show all tasks/ })
    expect(screen.queryByRole('link', { name: G1.title })).toBeNull()
    expect([...document.querySelectorAll('[data-slot="flight-title"]')].map(link => link.textContent)).toEqual(members)
    fireEvent.click(screen.getByRole('button', { name: /Show all tasks/ }))
    await screen.findByRole('link', { name: G1.title })
  })

  it('keeps the project group on a narrow page and omits the dial', async () => {
    pageWidth(1099)
    serve()
    renderWorking('/p/alpha/working?flight=alpha/gone')
    await screen.findByText('No matching tasks')
    fireEvent.click(screen.getByRole('button', { name: /Show all tasks/ }))
    await screen.findByRole('link', { name: A1.title })
    expect(screen.queryByRole('group', { name: 'Tasks in flight' })).toBeNull()
  })

  it.each(['/working', '/p/alpha/working'])('clears both group and search on %s with one click', async path => {
    serve()
    renderWorking(`${path}?q=missing&flight=alpha/gone`)
    await screen.findByText('No matching tasks')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await screen.findByRole('link', { name: A1.title })
    expect(screen.queryByRole('button', { name: /Show all tasks/ })).toBeNull()
    expect((screen.getByLabelText(/Search working tasks/) as HTMLInputElement).value).toBe('')
  })

  it('puts known workspace tasks on the dashed ring without activity', async () => {
    pageWidth(1440)
    serve({ capabilities: WITHOUT_ACTIVITY })
    renderWorking('/working', { health: WITHOUT_ACTIVITY })
    await screen.findByRole('link', { name: A1.title })
    const dial = screen.getByRole('group', { name: 'Tasks in flight' })
    expect(dial.querySelector('.flight-unstaged')).toBeTruthy()
    expect(within(dial).getAllByRole('button', { name: /No stage/ })).toHaveLength(2)
  })
})

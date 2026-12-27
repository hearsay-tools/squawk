import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { activityQueryKey, useActivityLive } from '@/api/activity-live'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { StationPageContext } from '@/components/shell-contexts'
import { stationData } from '@/lib/station-data'
import { createQueryClient } from '@/api/query-client'
import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'
import { jsonResponse } from '@/test/fetch-routes'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { openOptions, optionValues, selectedValue } from '@/test/option-select.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { openHumanWait, summaryOf } from '@/test/run-summary-fixture'
import {
  ACTIVITY_WAIT_KIND,
  NOW,
  RUN_STATUS,
  iso,
  project,
  request,
  run,
  snapshot,
  worker,
} from '@/routes/activity/activity.testkit'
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
vi.mock('@/api/activity-live', async (original) => {
  const actual = await original<typeof import('@/api/activity-live')>()
  return { ...actual, useActivityLive: vi.fn(actual.useActivityLive) }
})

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
  root: `/home/me/${id}`,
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
  body = SNAPSHOT,
  status = 200,
  order = ['gamma', 'alpha'],
  capabilities = BUNDLED_FEATURE_CAPABILITIES as object,
  projectRuns = [] as unknown[],
  indexRuns = INDEX_RUNS as unknown[],
  unread = [] as string[],
}: {
  body?: unknown
  status?: number
  order?: string[]
  capabilities?: object
  projectRuns?: unknown[]
  indexRuns?: unknown[]
  unread?: string[]
} = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://cockpit.test')
    const path = url.pathname
    if (path === '/api/v1/health') return jsonResponse({ ...makeHealthResponse('alpha'), capabilities })
    if (path === '/api/v1/workspace/activity') {
      const id = url.searchParams.get('project')
      return jsonResponse(id ? snapshot(...SNAPSHOT.projects.filter((p) => p.projectId === id)) : body, status)
    }
    if (path === '/api/v1/projects') {
      return jsonResponse({ projects: ['alpha', 'beta', 'gamma', 'delta', 'eps'].map(registryEntry), bootProject: 'alpha', projectsDir: '~/projects' })
    }
    if (path === '/api/v1/workspace/ui-state') return jsonResponse({ sidebar: { projectOrder: order } })
    if (path === '/api/v1/workspace/runs-index') {
      return jsonResponse({ runs: indexRuns, referenceStatuses: {}, perProjectLimit: 200, truncated: [], unread, generation: 'g1', eventSeq: 1 })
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

function renderWorking(
  pathname = '/working',
  { health = BUNDLED_FEATURE_CAPABILITIES as 'pending' | object, client = createQueryClient(), zeroCount = false } = {},
) {
  if (health !== 'pending') seedHealthCapabilities(client, health)
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[pathname]}>
        <Routes>
          <Route path="/working" element={<WorkspaceWorkingRoute />} />
          <Route path="/p/:projectId/working" element={<ScopedWorking />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
    zeroCount ? { wrapper: ({ children }) => (
      <StationPageContext.Provider value={{ data: stationData([]), unread: false, incomplete: false, scopeName: null, otherHosts: null }}>
        {children}
      </StationPageContext.Provider>
    ) } : {},
  )
  return { ...view, client }
}

const SCOPE = 'Activity scope'
const header = () => document.querySelector<HTMLElement>('[data-slot="page-shell-header"]')!
const scopeTrigger = () => within(header()).getByRole('combobox', { name: SCOPE })
const panelIds = () => Array.from(document.querySelectorAll('[data-slot="activity-panel"]')).map((panel) => panel.getAttribute('data-project'))
const chip = (label: string) => document.querySelector(`[data-chip="${label}"]`)?.textContent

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
  vi.mocked(useActivityLive).mockClear()
})

describe('Working routes — Activity capability gate & graceful degradation (hearsay-tools/squawk#5453)', () => {
  const VIEWS = [
    { name: 'project', entry: '/p/alpha/working' },
    { name: 'workspace', entry: '/working' },
  ] as const

  it.each(VIEWS)('$name: does not give an all-clear when the working list fails', async ({ entry }) => {
    serve({ status: 500 })
    renderWorking(entry, { zeroCount: true })
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Working')
  })

  it.each(VIEWS)('$name: waits for health without an Activity request or subscription', async ({ entry }) => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined))
    renderWorking(entry, { health: 'pending' })
    expect(await screen.findByText('Loading working tasks…')).toBeTruthy()
    expect(activityRequests()).toEqual([])
    expect(live).toEqual({ topics: [], reads: [] })
  })

  it.each(VIEWS)('$name: renders Working table fallback with ZERO Activity HTTP/WS traffic when capabilities.activity is absent', async ({ name, entry }) => {
    serve({
      capabilities: WITHOUT_ACTIVITY,
      projectRuns: [summaryOf({ id: 'a1', title: 'Porting upstream SSE', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a1', createdAt: iso(-10_000), tokensUsed: 0, archived: false, steps: [] } as never)],
    })
    renderWorking(entry, { health: WITHOUT_ACTIVITY })
    expect(await screen.findByRole('heading', { level: 1, name: /^Working/ })).toBeTruthy()
    expect(await screen.findByText('Porting upstream SSE')).toBeTruthy()
    expect(document.querySelector('[data-slot="working-table-fallback"]')).not.toBeNull()
    expect(activityRequests()).toEqual([])
    expect(live.topics.filter((t) => t.startsWith('activity:'))).toEqual([])
    expect(live.reads.filter((p) => p.includes('/workspace/activity'))).toEqual([])
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull()
    if (name === 'workspace') {
      expect(screen.getByText('Adding verdict schema')).toBeTruthy()
    }
  })

  it('reads project Working through useActivityLive with project scope and workspace Working with workspace scope', async () => {
    serve()
    renderWorking('/p/alpha/working')
    expect(await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })).toBeTruthy()
    expect(vi.mocked(useActivityLive).mock.calls.some(([scope, enabled]) => scope.kind === 'project' && scope.projectId === 'alpha' && enabled === true)).toBe(true)

    cleanup()
    vi.mocked(useActivityLive).mockClear()
    renderWorking('/working')
    expect(await screen.findByRole('heading', { level: 3, name: 'Adding verdict schema' })).toBeTruthy()
    expect(vi.mocked(useActivityLive).mock.calls.some(([scope, enabled]) => scope.kind === 'workspace' && enabled === true)).toBe(true)
  })
})

describe('ProjectWorkingRoute', () => {
  it('renders live Activity rows, pulse, wait flow, and narrows live rows via search', async () => {
    const tasks = [
      run({
        runId: 'a',
        title: 'Porting upstream SSE',
        status: RUN_STATUS.waiting,
        rung: 'waiting-on-workers',
        wait: { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-1_000), detail: { owed: 1, total: 1, settled: 0, replies: true, recipientRunIds: ['b'] } },
      }),
      run({ runId: 'b', title: 'Implementing worker spawn', workers: [worker({ runId: 'w' })] }),
      run({ runId: 'd', title: 'Update waits docs', status: RUN_STATUS.queued, rung: 'queued' }),
    ]
    const projSnap = snapshot(project({ projectId: 'cezarion', name: 'cezarion', inReview: 3, tasks, requests: [request({ senderRunId: 'a', recipientRunId: 'b' })] }))
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse(projSnap)
      if (url.pathname.endsWith('/run-summaries')) {
        return jsonResponse([
          summaryOf({ id: 'a', title: 'Porting upstream SSE', status: RUN_STATUS.waiting, createdAt: iso(-5_000), workflow: 'quick-task', task: 'a', tokensUsed: 0, archived: false, steps: [] } as never),
          summaryOf({ id: 'b', title: 'Implementing worker spawn', status: RUN_STATUS.running, createdAt: iso(-4_000), workflow: 'quick-task', task: 'b', tokensUsed: 0, archived: false, steps: [] } as never),
          summaryOf({ id: 'd', title: 'Update waits docs', status: RUN_STATUS.queued, createdAt: iso(-3_000), workflow: 'quick-task', task: 'd', tokensUsed: 0, archived: false, steps: [] } as never),
        ])
      }
      if (url.pathname === '/api/v1/projects') return jsonResponse({ projects: [registryEntry('cezarion')], bootProject: 'cezarion', projectsDir: '~/projects' })
      return jsonResponse({ ...makeHealthResponse('cezarion'), capabilities: BUNDLED_FEATURE_CAPABILITIES })
    })

    renderWorking('/p/cezarion/working')
    expect(await screen.findByRole('heading', { level: 1, name: 'Working' })).toBeTruthy()
    expect(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent).toBe('In flight · cezarion')
    expect(await screen.findByRole('heading', { level: 3, name: 'Implementing worker spawn' })).toBeTruthy()
    expect(chip('Waiting outside')).toBe('1Waiting outside')
    expect(chip('Agents working')).toBe('2Agents workingon 1 line of work')
    expect(chip('Needs review')).toBe('3 need review')
    expect(screen.getByRole('link', { name: /3 need review/ }).getAttribute('href')).toBe('/p/cezarion/needs-you')
    expect(document.querySelector('[data-activity-card="d"]')).not.toBeNull()

    // Searching narrows the live Working rows and Waiting outside section.
    fireEvent.change(screen.getByLabelText('Search working tasks'), { target: { value: 'waits docs' } })
    await waitFor(() => expect(document.querySelector('[data-activity-card="b"]')).toBeNull())
    expect(document.querySelector('[data-activity-card="d"]')).not.toBeNull()
  })

  it('shows the headline of a new report on its live row without a reload or a request per row', async () => {
    const at = (offset: number, reportHeadline?: string) => ({
      ...snapshot(project({ projectId: 'alpha', tasks: [run({ runId: 'a', title: 'Porting upstream SSE', ...(reportHeadline ? { reportHeadline } : {}) }), run({ runId: 'b', title: 'Silent task' })] })),
      generatedAt: iso(offset),
    })
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse(at(0))
      if (url.pathname.endsWith('/run-summaries')) return jsonResponse([])
      return jsonResponse({ ...makeHealthResponse('alpha'), capabilities: BUNDLED_FEATURE_CAPABILITIES })
    })
    const { client } = renderWorking('/p/alpha/working')
    expect(await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })).toBeTruthy()
    const headlines = () => Array.from(document.querySelectorAll('[data-slot="task-report-headline"]')).map((line) => [line.closest('[data-activity-card]')?.getAttribute('data-activity-card'), line.textContent])
    expect(headlines()).toEqual([])

    for (const [index, headline] of ['Half done', 'All done'].entries()) {
      act(() => { client.setQueryData(activityQueryKey({ kind: 'project', projectId: 'alpha' }), at(1_000 * (index + 1), headline)) })
      await waitFor(() => expect(headlines()).toEqual([['a', headline]]))
    }
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/runs/'))).toEqual([])
  })

  it('recovers when a removed project snapshot is later replaced', async () => {
    const CLOCK = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    const clockText = () => /\d{2}:\d{2}:\d{2}/.exec(document.querySelector('[data-slot="activity-clock"]')?.getAttribute('title') ?? '')?.[0]
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse({ error: 'unknown project: alpha' }, 404)
      if (url.pathname.endsWith('/run-summaries')) return jsonResponse([])
      return jsonResponse({ ...makeHealthResponse('alpha'), capabilities: BUNDLED_FEATURE_CAPABILITIES })
    })
    const { client } = renderWorking('/p/alpha/working')
    expect(await screen.findByText('unknown project: alpha')).toBeTruthy()

    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') {
        return jsonResponse(snapshot(project({ projectId: 'alpha', tasks: [run({ runId: 'a', title: 'Porting upstream SSE' })] })))
      }
      return jsonResponse([])
    })
    await act(async () => {
      await client.refetchQueries({ queryKey: activityQueryKey({ kind: 'project', projectId: 'alpha' }) })
    })
    expect(await screen.findByText('Porting upstream SSE')).toBeTruthy()
    const clockNear = (at: number) => [-1_000, 0, 1_000].map((d) => CLOCK.format(at + d))
    expect(clockNear(NOW)).toContain(clockText())
  })
})

describe('WorkspaceWorkingRoute', () => {
  it('navigates between All projects (/working) and a project (/p/:id/working) via ScopeSwitch, groups by project, and shows notice panels + idle line', async () => {
    serve()
    renderWorking('/working')
    await screen.findByRole('heading', { level: 3, name: 'Adding verdict schema' })
    expect(within(header()).getByRole('heading', { level: 1, name: 'Working' })).toBeTruthy()
    expect(within(header()).getByText('In flight · All projects')).toBeTruthy()
    await waitFor(() => expect(panelIds()).toEqual(['beta', 'eps']))

    const idle = await screen.findByText(/more projects have no active work/)
    expect(idle.textContent).toBe('2 more projects have no active work: delta, zeta')
    expect(within(idle).getByRole('link', { name: 'delta' }).getAttribute('href')).toBe('/p/delta/working')
    expect(within(document.querySelector('[data-slot="activity-panel"][data-project="beta"]') as HTMLElement).getByRole('link', { name: 'Open project →' }).getAttribute('href')).toBe('/p/beta/needs-you')

    const toggle = screen.getByRole('button', { name: 'Group by project' })
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'))
    const workingGroups = Array.from(document.querySelectorAll('[data-slot="activity-working"] [data-slot="activity-project-group"]')).map((el) => el.getAttribute('data-project'))
    expect(workingGroups).toEqual(['gamma', 'alpha'])

    // ScopeSwitch navigates to /p/alpha/working and back to /working
    expect(selectedValue(scopeTrigger())).toBe('')
    await waitFor(async () => expect(await optionValues(SCOPE)).toContain('alpha'))
    await openOptions(scopeTrigger())
    const listbox = document.querySelector<HTMLElement>('[role="listbox"]')!
    fireEvent.keyDown(within(listbox).getByRole('option', { name: 'alpha' }), { key: 'Enter' })
    await waitFor(() => expect(within(header()).getByRole('heading', { level: 1, name: 'Working' })).toBeTruthy())
    expect(within(header()).getByText('In flight · alpha')).toBeTruthy()
  })

  it('narrows workspace live Working rows via search and keeps unread project notices visible', async () => {
    serve({ unread: ['beta', 'unlisted-proj'] })
    renderWorking('/working')
    await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })
    expect(screen.getByRole('heading', { level: 3, name: 'Adding verdict schema' })).toBeTruthy()
    expect(document.querySelector('[data-slot="workspace-unread-notice"]')?.textContent).toContain('unlisted-proj')

    fireEvent.change(screen.getByLabelText('Search working tasks across projects'), { target: { value: 'verdict' } })
    await waitFor(() => expect(screen.queryByRole('heading', { level: 3, name: 'Porting upstream SSE' })).toBeNull())
    expect(screen.getByRole('heading', { level: 3, name: 'Adding verdict schema' })).toBeTruthy()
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
    expect(await screen.findByRole('heading', { level: 3, name: 'Active worker run' })).toBeTruthy()
    expect(document.querySelector('[data-slot="origin-filter"] [data-origin="all"]')?.textContent).toContain('2')
  })

  it('ignores an unregistered URL origin filter on project Working once health answers', async () => {
    serve({
      projectRuns: [
        summaryOf({ id: 'a1', title: 'Porting upstream SSE', status: RUN_STATUS.running, workflow: 'quick-task', task: 'a1', createdAt: iso(-10_000), tokensUsed: 0, archived: false, steps: [] } as never),
      ],
    })
    // Health has no registered plugin taskFilters (automations removed): ?origin=automations falls back to 'all'.
    renderWorking('/p/alpha/working?origin=automations', { health: 'pending' })
    expect(await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })).toBeTruthy()
  })

  it('groups remote host working rows by project when /working?group=project is active', async () => {
    const remoteAlpha = { ...registryEntry('r-alpha'), name: 'Remote Alpha' }
    const remoteBeta = { ...registryEntry('r-beta'), name: 'Remote Beta' }
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/workspace/activity') return jsonResponse(SNAPSHOT)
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
            { ...summaryOf({ id: 'rb-1', title: 'Remote beta job', status: RUN_STATUS.running, workflow: 'quick-task', task: 'b', createdAt: iso(-4_000), tokensUsed: 0, archived: false, steps: [] } as never), hostId: 'h1', projectId: 'r-beta' },
          ],
          generation: 'g1',
          eventSeq: 1,
        })
      }
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({ ...makeHealthResponse('alpha'), capabilities: BUNDLED_FEATURE_CAPABILITIES, cockpitTaskFilters: [] })
    })

    renderWorking('/working?group=project')
    expect(await screen.findByText('Remote alpha job')).toBeTruthy()
    expect(await screen.findByText('Remote beta job')).toBeTruthy()
    const remoteLinks = Array.from(
      document.querySelectorAll('[data-slot="working-table-fallback"] [data-slot="task-group"] [data-slot="group-project-link"]'),
    )
    expect(remoteLinks.map((el) => el.textContent)).toEqual(['Remote Alpha', 'Remote Beta'])
    expect(remoteLinks.map((el) => el.getAttribute('href'))).toEqual([
      '/h/h1/p/r-alpha/working',
      '/h/h1/p/r-beta/working',
    ])
  })
})

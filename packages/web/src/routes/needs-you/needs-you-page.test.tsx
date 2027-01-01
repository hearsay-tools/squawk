// real-clock: fixed card timestamps, no assertions about age.
import type { ReactElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render as renderPage, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { makeHostRunSummary, makeHostsProjectsResponse } from '@/test/multi-host.testkit'
import { installApiRoutes, pendingResponse } from '@/test/fetch-routes'
import { mainQueryKeys } from '@/api/hosts'
import { activityQueryKey, markActivityLost, type ActivityScope } from '@/api/activity-live'
import { ServerOfflineContext } from '@/api/server-connection'
import { rememberThread } from '@/lib/last-thread'
import { stationData } from '@/lib/station-data'
import { StationPageContext, WorkspaceFlightCountContext, type StationPageContextValue } from '@/components/shell-contexts'
import { project, run, snapshot, worker } from '../working/activity.testkit'
import { NeedsYouPage, ProjectNeedsYouRoute, WorkspaceNeedsYouRoute } from './page'

function render(page: ReactElement, client = new QueryClient()) {
  return renderPage(page, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}

const activity = vi.hoisted(() => vi.fn((_scope: ActivityScope, _enabled?: boolean): {
  data?: ReturnType<typeof snapshot> | undefined; dataUpdatedAt: number
} => ({ dataUpdatedAt: 0 })))
vi.mock('@/api/activity-live', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/activity-live')>(), useActivityLive: activity,
}))
vi.mock('./today', () => ({ Today: () => null }))
const quickActionCalls = vi.hoisted(() => vi.fn())
vi.mock('@/components/peek-session', () => ({ PeekSession: () => null }))
vi.mock('./session', () => ({ PermissionDecisionRow: () => null }))
vi.mock('./state-decision', () => ({ StateDecision: ({ projectId, onResolved }: { projectId: string; onResolved: () => void }) => (
  <button onClick={onResolved}>Resolve {projectId}</button>
) }))
vi.mock('./card-decision', () => ({
  CardDecision: () => null,
  CardQuickAction: (props: { cardId?: string }) => {
    quickActionCalls(props.cardId)
    return <button type="button">Quick {props.cardId}</button>
  },
}))
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  quickActionCalls.mockReset()
  queries.useProjects.mockReset()
  activity.mockReset()
  queries.useRuns.mockReset()
  queries.useRunsIndex.mockReset()
  queries.useWorkspaceConfig.mockReset()
})

const review = makeHostRunSummary('same', { status: RUN_STATUS.review })
const failure = makeHostRunSummary('broken', { status: RUN_STATUS.failed })
const projects = [
  { id: 'one', name: 'First', runs: [review, failure] },
  { id: 'two', name: 'Second', runs: [review] },
]
function Search() {
  return <output>{useLocation().search}</output>
}

it('ignores a saved kind filter, separates matching IDs by project and advances across projects', () => {
  render(<MemoryRouter initialEntries={['/needs-you?kind=review']}>
    <NeedsYouPage projects={projects} workspace refresh={() => undefined} />
  </MemoryRouter>)
  expect(screen.queryByText('broken')).toBeNull()
  expect(screen.queryByRole('group', { name: 'Filter decisions' })).toBeNull()
  fireEvent.click(screen.getByText('Resolve one'))
  expect(screen.getByText('Resolve two')).toBeTruthy()
})

it('shows the code once on open and closed decisions, so matching names stay apart', () => {
  const first = { ...review, squawkCode: '0814' }
  const second = { ...review, id: 'other', squawkCode: '0712' }
  render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [first, second] }]} refresh={vi.fn()} /></MemoryRouter>)
  const [open, closed] = [...document.querySelectorAll<HTMLElement>('[data-slot="needs-you-row"]')]
  expect(within(open!).getByRole('button', { name: 'Copy @0814' })).toBeTruthy()
  expect(closed!.querySelectorAll('[data-slot="squawk-code"]')).toHaveLength(1)
  expect(closed!.querySelector('[data-slot="squawk-code"]')!.textContent).toBe('0712')
  expect(within(closed!).queryByRole('button', { name: /Copy/ })).toBeNull()
})

it('leaves an unknown filter and other parameters alone', async () => {
  render(<MemoryRouter initialEntries={['/needs-you?kind=bogus&keep=1']}>
    <Search />
    <NeedsYouPage projects={projects} workspace refresh={() => undefined} />
  </MemoryRouter>)
  expect(await screen.findByText('?kind=bogus&keep=1')).toBeTruthy()
  expect(screen.queryByText('broken')).toBeNull()
})

it('shows missing project names instead of a false empty state', () => {
  render(<MemoryRouter><NeedsYouPage projects={[]} workspace unread={['Alpha']} refresh={() => undefined} /></MemoryRouter>)
  expect(screen.getByRole('alert').textContent).toContain('Could not read 1 project')
  expect(screen.getByRole('alert').textContent).toContain('Alpha')
  expect(screen.queryByRole('heading', { name: 'Tasks in flight' })).toBeNull()
})

it.each([
  [0, 'Tower is not complete'],
  [2, '2 decisions need you'],
] as const)('keeps one unread-project notice before %i known decisions', (count, heading) => {
  const readable = projects.slice(0, count).map(project => ({ ...project, runs: [review] }))
  const context: StationPageContextValue = {
    data: stationData(readable.flatMap(project => project.runs)),
    unread: false, incomplete: true, scopeName: 'All projects', otherHosts: null,
  }
  render(<StationPageContext.Provider value={context}><MemoryRouter>
    <NeedsYouPage projects={readable} workspace unread={['Missing']} refresh={() => undefined} />
  </MemoryRouter></StationPageContext.Provider>)
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(heading)
  expect(document.querySelector('[data-slot="page-header-subtitle"]')).toBeNull()
  const notice = screen.getByRole('alert')
  expect(notice.textContent).toContain('Could not read 1 project: Missing')
  expect(within(notice).getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(document.querySelector('[data-slot="needs-you-page"]')?.firstElementChild).toBe(notice)
  if (count) expect(screen.getByText('Resolve one')).toBeTruthy()
})

it('links the complete empty workspace and project Needs you pages to Working in the same scope (hearsay-tools/squawk#5453)', () => {
  render(<MemoryRouter initialEntries={['/needs-you']}>
    <NeedsYouPage projects={[]} workspace refresh={() => undefined} />
  </MemoryRouter>)
  expect(screen.getByRole('heading', { name: 'Tasks in flight' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'View In Flight' }).getAttribute('href')).toBe('/working')
  cleanup()
  render(
    <MemoryRouter initialEntries={['/p/one/needs-you']}>
      <Routes>
        <Route path="/p/:projectId/needs-you" element={<NeedsYouPage projects={[]} refresh={() => undefined} />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(screen.getByRole('link', { name: 'View In Flight' }).getAttribute('href')).toBe('/p/one/working')
})

const queries = vi.hoisted(() => ({
  useHealth: () => ({ data: { capabilities: { activity: true } } }),
  useProjects: vi.fn(),
  useProjectRun: () => ({ data: undefined, isFetching: false, dataUpdatedAt: 0 }),
  useRuns: vi.fn(),
  useRunsIndex: vi.fn((): Record<string, unknown> => ({ data: undefined })),
  useWorkspaceConfig: vi.fn(),
}))
vi.mock('@/api/queries', () => queries)

it.each([
  { runs: [], title: 'Tower is not complete' },
  { runs: [review], title: '1 decision needs you' },
])('shows $title without a sentence when Tower configuration fails', ({ runs, title }) => {
  queries.useRunsIndex.mockReturnValue({ data: { runs } })
  queries.useProjects.mockReturnValue({ data: { projects } })
  queries.useWorkspaceConfig.mockReturnValue({ isError: true })
  const value = { data: stationData([...runs]), unread: false, incomplete: false, scopeName: 'All projects', otherHosts: null }
  render(<StationPageContext.Provider value={value}><MemoryRouter><WorkspaceNeedsYouRoute /></MemoryRouter></StationPageContext.Provider>)
  expect(screen.getByRole('alert').textContent).toContain('Could not load decisions.')
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(title)
  expect(document.querySelector('[data-slot="page-header-subtitle"]')).toBeNull()
})

it('moves from a failed workspace read to partial decisions and retries all sources', () => {
  const registry = vi.fn()
  const index = vi.fn()
  const config = vi.fn()
  queries.useProjects.mockReturnValue({ data: { projects }, refetch: registry })
  queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 4 } }, refetch: config })
  queries.useRunsIndex.mockReturnValueOnce({}).mockReturnValueOnce({ isError: true, refetch: index })
    .mockReturnValue({ data: { runs: [{ ...review, projectId: 'one' }, { ...failure, projectId: 'one' },
      { ...review, projectId: 'new' }], unread: ['two'] }, refetch: index })
  const route = () => <MemoryRouter><WorkspaceNeedsYouRoute /></MemoryRouter>
  const view = render(route())
  expect(screen.getByText('Loading decisions…')).toBeTruthy()
  expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
  view.rerender(route())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(registry).toHaveBeenCalledOnce()
  expect(index).toHaveBeenCalledOnce()
  expect(config).toHaveBeenCalledOnce()
  expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
  view.rerender(route())
  expect(screen.getByRole('alert').textContent).toContain('Second')
  expect(screen.getByText('Resolve one')).toBeTruthy()
  expect(screen.queryByText('broken')).toBeNull()
  expect(screen.getByText('new')).toBeTruthy()
})

it('keeps task decisions together, names each card, and mounts quick actions only for manual/merge_pr', () => {
  const open = cardOpenPhaseSchema.enum.open
  const qCard = {
    id: '00000000-0000-4000-8000-000000000011',
    kind: 'question',
    authority: 'supervisor' as const,
    blocking: true,
    notify: 'while-open' as const,
    phase: open,
    createdAt: '2026-12-10T10:00:00.000Z',
    title: 'Approval',
    preview: 'Deploy the mobile redesign to staging? (+1 more)',
  }
  const startA = {
    id: '00000000-0000-4000-8000-000000000012',
    kind: 'start_task',
    authority: 'supervisor' as const,
    blocking: false,
    notify: 'while-open' as const,
    phase: open,
    createdAt: '2026-12-10T10:01:00.000Z',
    title: 'Follow-up docs',
    preview: 'Update the mobile cockpit guide with screenshots.',
  }
  const manualCard = {
    id: '00000000-0000-4000-8000-000000000013',
    kind: 'manual',
    authority: 'supervisor' as const,
    blocking: false,
    notify: 'while-open' as const,
    phase: open,
    createdAt: '2026-12-10T10:02:00.000Z',
    title: 'Verify telemetry',
    preview: 'Check Grafana error rate after rollout.',
  }
  const runs = [
    makeHostRunSummary('q-task', { title: 'Roll out mobile UI', status: RUN_STATUS.waiting, openCards: [qCard] }),
    makeHostRunSummary('multi-task', { title: 'Post-release checklist', status: RUN_STATUS.running, openCards: [startA, manualCard] }),
  ]
  render(
    <MemoryRouter initialEntries={['/p/one/needs-you']}>
      <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={() => undefined} />
    </MemoryRouter>,
  )

  const groups = document.querySelectorAll('[data-slot="needs-you-group"]')
  expect(groups).toHaveLength(2)
  expect(groups[0]!.querySelectorAll('[data-slot="needs-you-row"]')).toHaveLength(1)
  expect(groups[1]!.querySelectorAll('[data-slot="needs-you-row"]')).toHaveLength(2)
  expect(within(groups[0] as HTMLElement).getByRole('link', { name: 'Open task' })).toBeTruthy()
  const questionRow = document.querySelector('[data-slot="needs-you-row"][data-kind="question"]') as HTMLElement
  expect(questionRow.getAttribute('data-required')).toBe('true')
  expect(questionRow.querySelector('[data-slot="pill"]')).toBeNull()
  expect(questionRow.textContent).not.toContain('Required')
  const frame = within(questionRow).getByRole('region', { name: 'Roll out mobile UI: Approval' })
  expect(within(frame).getByText('1 of 3')).toBeTruthy()
  expect(within(frame).queryByText('Optional')).toBeNull()
  expect(questionRow.querySelector('h2')?.textContent).toBe('Roll out mobile UI')
  expect(questionRow.querySelector('h3')?.textContent).toBe('Approval')
  expect(questionRow.getAttribute('data-active')).toBe('true')
  expect(questionRow.firstElementChild?.className).toContain('border-pending')

  // The task leads and the second line names the card
  const startRow = document.querySelector('[data-slot="needs-you-row"][data-kind="start_task"]') as HTMLElement
  expect(startRow.getAttribute('data-required')).toBeNull()
  expect(startRow.querySelector('[data-slot="needs-you-headline"]')?.textContent).toBe('Post-release checklist')
  expect(startRow.textContent).toContain('Follow-up docs')

  // No redundant Open button; CardQuickAction only mounts for manual/merge_pr (not question or start_task)
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  expect(quickActionCalls).toHaveBeenCalledTimes(1)
  expect(quickActionCalls).toHaveBeenCalledWith(manualCard.id)

  // Clicking a collapsed row opens a neutral frame for an optional decision
  fireEvent.click(within(startRow).getByRole('button', { expanded: false }))
  expect(startRow.getAttribute('data-active')).toBe('true')
  expect(startRow.firstElementChild?.className).toContain('border-border')
  const next = within(startRow).getByRole('region', { name: 'Post-release checklist: Follow-up docs' })
  expect(within(next).getByText('Optional')).toBeTruthy()
  expect(within(next).getByText('2 of 3')).toBeTruthy()
  expect(startRow.querySelector('[data-slot="needs-you-preview"]')).toBeNull()
})

it('omits a redundant position in the frame for one decision', () => {
  render(
    <MemoryRouter initialEntries={['/p/one/needs-you']}>
      <NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [review] }]} refresh={() => undefined} />
    </MemoryRouter>,
  )
  expect(document.querySelector('[data-slot="decision-frame"]')).not.toBeNull()
  expect(screen.queryByText('1 of 1')).toBeNull()
  expect(document.querySelector('[data-slot="tower-side"]')).toBeNull()
  expect(activity).not.toHaveBeenCalled()
})

describe('Tower scope', () => {
  const workspaceKey = activityQueryKey({ kind: 'workspace' })

  function live(...projects: ReturnType<typeof project>[]) {
    activity.mockReturnValue({ data: snapshot(...projects), dataUpdatedAt: 0 })
  }
  function match(runs: ReturnType<typeof makeHostRunSummary>[], projectId = 'one') {
    return project({ projectId, tasks: runs.map(item => run({ runId: item.id, status: item.status, stage: 'build', outputs: ['Checked totals'] })) })
  }
  function Location() {
    const location = useLocation()
    return <output>{location.pathname}{location.search}</output>
  }

  function runningTask(index: number, overrides: Partial<ReturnType<typeof makeHostRunSummary>> = {}) {
    const code = String(1000 + index).padStart(4, '0')
    const minute = String(index).padStart(2, '0')
    return makeHostRunSummary(`run-${index}`, {
      title: `Task ${index}`,
      squawkCode: code,
      status: RUN_STATUS.running,
      createdAt: `2026-12-17T09:${minute}:00.000Z`,
      startedAt: `2026-12-17T10:${minute}:00.000Z`,
      ...overrides,
    })
  }

  function waitingTask(index: number, overrides: Partial<ReturnType<typeof makeHostRunSummary>> = {}) {
    return runningTask(index, {
      squawkCode: String(5000 + index),
      status: RUN_STATUS.waiting,
      waitingOn: { kind: 'workers', count: 2 },
      ...overrides,
    })
  }

  it('shows one return link and the next timer without duplicating holding tasks', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    const timer = (minute: string) => waitingTask(Number(minute), { waitingOn: {
      kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: `2026-12-17T10:${minute}:00Z`,
    } })
    const runs = [failure, waitingTask(2), timer('15'), waitingTask(1), timer('12')]
    live(match(runs))
    rememberThread('one', failure)
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>)
    const back = screen.getByRole('link', { name: /Back to last task broken/ })
    expect(back.getAttribute('href')).toBe('/p/one/tasks/broken')
    for (const index of [1, 2, 12, 15]) {
      expect(screen.getAllByRole('button', { name: new RegExp(`^50${String(index).padStart(2, '0')} Task ${index} · `) })).toHaveLength(1)
    }
    expectInFlight(0, 4)
    const next = () => screen.queryByText('Next')?.nextElementSibling?.textContent
    expect(next()).toBe('5012 Task 12, in 12m')
    act(() => vi.advanceTimersByTime(12 * 60_000))
    expect(next()).toBe('5015 Task 15, in 3m')
    act(() => vi.advanceTimersByTime(3 * 60_000))
    expect(next()).toBeUndefined()
    expect(screen.queryByRole('heading', { name: 'Failed' })).toBeNull()
  })

  it.each([-5, 5])('counts Next to the server wake with a browser offset of %i minutes', offset => {
    vi.useFakeTimers()
    const generatedAt = '2026-12-17T10:30:00.000Z'
    vi.setSystemTime(Date.parse(generatedAt) + offset * 60_000)
    const runs = [
      waitingTask(2, { waitingOn: { kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: '2026-12-17T10:40:00Z' } }),
      waitingTask(3, { waitingOn: { kind: WAIT_KIND.timer, waitId: '833ab160-c878-410c-949a-0175fcfb1625', at: '2026-12-17T10:40:01.500Z' } }),
    ]
    activity.mockReturnValue({ data: { ...snapshot(match(runs)), generatedAt }, dataUpdatedAt: Date.now() })
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>)
    const next = () => screen.getByText('Next').nextElementSibling?.textContent
    expect(next()).toBe('5002 Task 2, in 10m')
    act(() => vi.advanceTimersByTime(9 * 60_000 + 1000))
    expect(next()).toBe('5002 Task 2, in 59s')
    act(() => vi.advanceTimersByTime(1000))
    expect(next()).toBe('5002 Task 2, in 58s')
    act(() => vi.advanceTimersByTime(57_000))
    expect(next()).toBe('5002 Task 2, in 1s')
    act(() => vi.advanceTimersByTime(1000))
    expect(next()).toBe('5003 Task 3, in 2s')
    act(() => vi.advanceTimersByTime(500))
    expect(next()).toBe('5003 Task 3, in 1s')
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByText('Next')).toBeNull()
  })

  it('keeps last known counts and Next, restoring summaries before activity catches up', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    const runs = [runningTask(1), waitingTask(12, { waitingOn: {
      kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: '2026-12-17T10:12:00Z',
    } })]
    const draw = (offline: boolean) => <MemoryRouter><ServerOfflineContext.Provider value={offline}>
      <NeedsYouPage workspace projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} />
    </ServerOfflineContext.Provider></MemoryRouter>
    const client = new QueryClient()
    const data = snapshot(match(runs))
    activity.mockReturnValue({ data, dataUpdatedAt: 0 })
    client.setQueryData(workspaceKey, data)
    markActivityLost(client)
    const view = render(draw(true), client)
    expect(screen.getByText('Last known')).toBeTruthy()
    expectInFlight(1, 1)
    expect(screen.getByText('Next').nextElementSibling?.textContent).toBe('5012 Task 12, in 12m')
    expect(dotsOf('running')).toHaveLength(0)
    view.rerender(draw(false))
    expect(screen.queryByText('Last known')).toBeNull()
    expect(dotsOf('running')).toHaveLength(1)
    expect(screen.getByText('No stage')).toBeTruthy()
    client.setQueryData(workspaceKey, data)
    view.rerender(draw(false))
    expect(dotsOf('running')).toHaveLength(1)
  })

  const ready = { id: 'one', offline: false, marks: 1 }
  const lost = { ...ready, offline: true, marks: 0 }
  const waiting = { ...lost, offline: false }
  const answer = { ...ready, answer: true }
  it.each([
    { order: 'ordinary remount', steps: [ready, null, ready] },
    { order: 'remount after loss', steps: [ready, lost, null, waiting, answer] },
    { order: 'loss on another page', steps: [ready, null, 'loss', waiting, answer] },
    { order: 'loss before first read', empty: true, steps: [lost, waiting, answer] },
    { order: 'answer during loss', steps: [ready, lost, { ...lost, answer: true }, ready] },
    { order: 'second loss', steps: [lost, answer, lost, waiting, answer] },
    { order: 'query removed and recreated', steps: [ready, lost, null, 'remove', answer] },
    { order: 'project changes during and after loss', steps: [
      lost, { ...lost, id: 'two', answer: true }, { ...ready, id: 'two' }, waiting, answer,
    ] },
  ] as const)('draws the project scope only with a current answer: $order', async scenario => {
    const { useActivityLive } = await vi.importActual<typeof import('@/api/activity-live')>('@/api/activity-live')
    activity.mockImplementation(useActivityLive)
    onTestFinished(installApiRoutes([{ path: /\/workspace\/activity/, respond: pendingResponse }]).restore)
    const client = new QueryClient()
    const runs = [runningTask(1)]
    const key = (projectId: string) => activityQueryKey({ kind: 'project', projectId })
    const feed = (id: string) => client.setQueryData(key(id), snapshot(match(runs, id)))
    if (!('empty' in scenario)) feed('one')
    feed('two')
    const view = render(<></>, client)
    let offline = false
    for (const step of scenario.steps) {
      if (!step) { view.rerender(<></>); continue }
      if (step === 'loss') { markActivityLost(client); continue }
      if (step === 'remove') { client.removeQueries({ queryKey: key('one') }); continue }
      if (step.offline && !offline) markActivityLost(client)
      offline = step.offline
      const { id, marks } = step
      if ('answer' in step) feed(id)
      view.rerender(<MemoryRouter><ServerOfflineContext.Provider value={offline}>
        <NeedsYouPage projects={[{ id, name: id, runs }]} refresh={vi.fn()} />
      </ServerOfflineContext.Provider></MemoryRouter>)
      expect(activity).toHaveBeenLastCalledWith({ kind: 'project', projectId: id }, true)
      expect(dotsOf('running')).toHaveLength(marks)
    }
  })

  it('restores the scope when the only change in the answer is the receipt time', async () => {
    const { useActivityLive } = await vi.importActual<typeof import('@/api/activity-live')>('@/api/activity-live')
    activity.mockImplementation(useActivityLive)
    const client = new QueryClient()
    const runs = [runningTask(1)]
    const data = snapshot(match(runs))
    const key = activityQueryKey({ kind: 'project', projectId: 'one' })
    client.setQueryData(key, data, { updatedAt: 10 })
    markActivityLost(client)
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>, client)
    expect(dotsOf('running')).toHaveLength(0)
    client.setQueryData(key, data, { updatedAt: 11 })
    await waitFor(() => expect(dotsOf('running')).toHaveLength(1))
  })

  it('shows the task code on Next on All projects', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    const runs = [runningTask(1, { title: 'Task 12' }), waitingTask(12, { waitingOn: {
      kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: '2026-12-17T10:12:00Z',
    } })]
    live(match(runs))
    render(<MemoryRouter><NeedsYouPage workspace projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>)
    expect(screen.getByText('Next').nextElementSibling?.textContent).toBe('5012 Task 12, in 12m')
  })

  it('updates usage-limit waits and removes the entire Next line at zero on a quiet page', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    const runs = [
      runningTask(1, { status: RUN_STATUS.waiting, autoResumeAt: '2026-12-17T10:12:00Z' }),
      waitingTask(2, { waitingOn: { kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: '2026-12-17T10:00:03Z' } }),
    ]
    live(match(runs))
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>)
    expect(screen.getByRole('button', { name: /Usage limit, resumes in 12m/ })).toBeTruthy()
    expect(screen.getByText('Next').nextElementSibling?.textContent).toBe('5002 Task 2, in 3s')
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.queryByText('Next')).toBeNull()
    act(() => vi.advanceTimersByTime(57_000))
    expect(screen.getByRole('button', { name: /Usage limit, resumes in 11m/ })).toBeTruthy()
  })

  function expectInFlight(running: number, holding: number) {
    const legend = document.querySelector('[data-slot="tower-scope-legend"]')!
    expect([...legend.querySelectorAll('dt')].map(term => [term.textContent, term.nextElementSibling?.textContent]))
      .toEqual([['Running', String(running)], ['Holding', String(holding)]])
  }
  const dotsOf = (state: 'running' | 'holding') => document.querySelectorAll(`[data-slot="flight-mark"][data-state="${state}"]`)

  function renderProjectRoute(projectId = 'one') {
    return render(
      <MemoryRouter initialEntries={[`/p/${projectId}/needs-you`]}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={<ProjectNeedsYouRoute />} />
        </Routes>
      </MemoryRouter>,
    )
  }

  it('plots only working roots and names the code, task, stage, state and output without a permanent label', () => {
    const runs = [
      runningTask(1, { squawkCode: '0814', title: 'Fix auth timeout' }),
      runningTask(2, { id: 'abcdef123456', squawkCode: undefined, title: 'Legacy run without code' }),
      runningTask(3, { squawkCode: '0815', archived: true, title: 'Archived running' }),
      runningTask(4, { squawkCode: '0816', delegation: { role: 'worker', parentRunId: 'run-1' }, title: 'Owned worker' }),
      makeHostRunSummary('queued-1', { squawkCode: '0817', status: RUN_STATUS.queued, title: 'Queued task' }),
      waitingTask(7, { squawkCode: '0820', title: 'Waiting task', waitingOn: { kind: 'workers', count: 1 } }),
      makeHostRunSummary('done-1', { squawkCode: '0818', status: RUN_STATUS.done, title: 'Done task' }),
      makeHostRunSummary('cancelled-1', { squawkCode: '0819', status: RUN_STATUS.cancelled, title: 'Cancelled task' }),
    ]
    live(match(runs))
    render(<MemoryRouter initialEntries={['/p/one/needs-you']}>
      <Location />
      <Routes>
        <Route path="/p/:projectId/needs-you" element={<NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} />} />
        <Route path="/p/:projectId/tasks/:id" element={<p>Thread</p>} />
      </Routes>
    </MemoryRouter>)
    expect(activity).toHaveBeenCalledWith({ kind: 'project', projectId: 'one' }, true)
    expectInFlight(2, 2)
    expect(dotsOf('running')).toHaveLength(2)
    expect(dotsOf('holding')).toHaveLength(2)
    const dial = screen.getByRole('group', { name: 'Tasks in flight' })
    expect(dial.style.width).toBe('304px')
    expect(dial.textContent).not.toContain('0814')
    expect(screen.getByRole('button', { name: /^0817 Queued task · Build · Holding · Queued · #1/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^0820 Waiting task .*Waiting for 1 worker/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^0814 Fix auth timeout · Build · Running · Checked totals/ }))
    expect(screen.getByText('/p/one/tasks/run-1')).toBeTruthy()
  })

  it('uses the workspace snapshot for finished parents and opens the actual project, regardless of parallel limits', () => {
    const runs = [{ ...runningTask(1), projectId: 'alpha' }, { ...runningTask(2), projectId: 'beta', status: RUN_STATUS.done }]
    queries.useProjects.mockReturnValue({ data: { projects: [] } })
    queries.useRunsIndex.mockReturnValue({ data: { runs } })
    queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 1 } } })
    const data = snapshot(match([runs[0]!], 'alpha'), project({ projectId: 'beta', tasks: [run({ runId: 'run-2', workers: [worker()] })] }))
    activity.mockReturnValue({ data, dataUpdatedAt: 0 })
    const publish = vi.fn()
    const draw = (offline: boolean) => <MemoryRouter initialEntries={['/needs-you']}>
      <WorkspaceFlightCountContext.Provider value={publish}><ServerOfflineContext.Provider value={offline}>
        <Location /><WorkspaceNeedsYouRoute />
      </ServerOfflineContext.Provider></WorkspaceFlightCountContext.Provider>
    </MemoryRouter>
    const client = new QueryClient()
    client.setQueryData(workspaceKey, data)
    // Tower can only be calm after it knows that no other host is saved.
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse())
    markActivityLost(client)
    const view = render(draw(true), client)
    expect(activity).toHaveBeenCalledWith({ kind: 'workspace' }, true)
    expectInFlight(1, 1)
    expect(publish).toHaveBeenLastCalledWith(2)
    view.rerender(draw(false))
    expectInFlight(1, 1)
    expect(publish).toHaveBeenLastCalledWith(2)
    client.setQueryData(workspaceKey, data)
    view.rerender(draw(false))
    fireEvent.click(screen.getByRole('button', { name: /^1002 Task 2 .*Holding/ }))
    expect(screen.getByText('/p/beta/tasks/run-2')).toBeTruthy()
  })

  it('marks the tasks that need the user, counts each task once and opens one', () => {
    const width = vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1400, 900))
    onTestFinished(() => width.mockRestore())
    const runs = [
      runningTask(1),
      waitingTask(2),
      waitingTask(3, { title: 'Reply to me', waitingOn: { kind: WAIT_KIND.human, shown: true } }),
      // In flight, with an optional card.
      runningTask(4, { title: 'Merge me', openCards: [{ id: 'merge', kind: 'merge_pr', title: 'Merge it', blocking: false, authority: 'operator', notify: 'while-open', phase: cardOpenPhaseSchema.enum.open, createdAt: '2026-12-17T10:00:00.000Z' }] }),
    ]
    live(match(runs))
    render(<MemoryRouter initialEntries={['/p/one/needs-you']}>
      <Location />
      <Routes>
        <Route path="/p/:projectId/needs-you" element={<NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} />} />
        <Route path="/p/:projectId/tasks/:id" element={<p>Thread</p>} />
      </Routes>
    </MemoryRouter>)
    expect(document.querySelector('[data-slot="tower-scope-legend"] dl')!.textContent).toBe('Needs you2Running1Holding1')
    const dial = screen.getByRole('group', { name: 'Tasks in flight' })
    expect(dial.querySelectorAll('[data-state="needs-you"]')).toHaveLength(2)
    expect(dial.querySelectorAll('[data-slot="flight-mark"]')).toHaveLength(4)
    fireEvent.click(screen.getByRole('button', { name: /^5003 Reply to me · Build · Needs you/ }))
    expect(screen.getByText('/p/one/tasks/run-3')).toBeTruthy()
  })

  it('explains the silent time under the scope only while a running task has one', () => {
    const runs = [runningTask(1), waitingTask(2)]
    const draw = () => <MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>
    const heard = (lastOutputAt: string) => live(project({ projectId: 'one', tasks: runs.map(item =>
      run({ runId: item.id, status: item.status, stage: 'build', lastOutputAt })) }))
    const silent = () => document.querySelector('[data-slot="silent-legend"]')?.textContent
    // The page keeps the clock of its first render: count from before it.
    const start = Date.now()
    heard(new Date(start).toISOString())
    const view = render(draw())
    expect(silent()).toBeUndefined()
    // The holding task is as old and is not counted: the sample is the running one's.
    heard(new Date(start - 12 * 60_000).toISOString())
    view.rerender(draw())
    expect(silent()).toBe('12mSilent for 10m or more')
    expectInFlight(1, 1)
  })

  it.each(['/p/one', ''])('opens all and only the members of a group under %s/working', prefix => {
    // More tasks than the Land ring can show apart.
    const runs = Array.from({ length: 30 }, (_, i) => runningTask(i))
    live(project({ projectId: 'one', tasks: runs.map(item => run({ runId: item.id, status: item.status, stage: 'deliver' })) }))
    render(<MemoryRouter initialEntries={[`${prefix}/needs-you`]}>
      <Location />
      <Routes>
        <Route path={`${prefix}/needs-you`} element={<NeedsYouPage workspace={!prefix} projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} />} />
        <Route path={`${prefix}/working`} element={<p>List</p>} />
      </Routes>
    </MemoryRouter>)
    expectInFlight(30, 0)
    const buttons = screen.getAllByRole('button', { name: /tasks: 10\d\d Task/ })
    const members = (button: HTMLElement) => Array.from(button.getAttribute('aria-label')!.matchAll(/Task (\d+) ·/g), m => `one/run-${m[1]}`)
    expect(buttons.flatMap(members).sort()).toEqual(runs.map(r => `one/${r.id}`).sort())
    const keys = members(buttons[0]!)
    fireEvent.click(buttons[0]!)
    const [path, search] = screen.getByRole('status').textContent!.split('?')
    expect(path).toBe(`${prefix}/working`)
    expect(new URLSearchParams(search).getAll('flight')).toEqual(keys)
  })

  describe('while the task list of a project is on its way', () => {
    const waiting = { ...review, projectId: 'one' }
    const index = (over: object = {}) => ({ data: { runs: [waiting], truncated: [], unread: [], ...over }, dataUpdatedAt: 20 })
    const setup = (list: Record<string, unknown>, read: Record<string, unknown>) => {
      queries.useRuns.mockReturnValue(list)
      queries.useRunsIndex.mockReturnValue(read)
      queries.useProjects.mockReturnValue({ data: { projects: [{ id: 'one', name: 'First' }] } })
      queries.useWorkspaceConfig.mockReturnValue({ data: undefined })
      renderProjectRoute('one')
    }

    it('shows the decisions that the bar counts', () => {
      setup({ data: undefined, isFetching: true, dataUpdatedAt: 0 }, index())
      expect(screen.queryByText('Loading decisions…')).toBeNull()
      expect(document.body.textContent).toContain('Ready for review')
    })

    it('adds a new decision to a saved list that is read again', () => {
      setup({ data: [], isFetching: true, dataUpdatedAt: 10 }, index())
      expect(document.body.textContent).toContain('Ready for review')
    })

    it('keeps a list that this visit has read, also while it is read again', () => {
      setup({ data: [], isFetching: true, isFetchedAfterMount: true, dataUpdatedAt: 10 }, index())
      expect(document.body.textContent).not.toContain('Ready for review')
    })

    it.each([
      ['the index has no decision', { runs: [] }],
      ['the index could not read the project', { unread: ['one'] }],
    ])('keeps loading when %s', (_name, over) => {
      setup({ data: undefined, isFetching: true, dataUpdatedAt: 0 }, index(over))
      expect(screen.getByText('Loading decisions…')).toBeTruthy()
    })
  })

  it('never renders the radar while loading or when runs, projects, or workspace config fails', () => {
    const refetchRuns = vi.fn()
    const refetchProjects = vi.fn()
    const refetchConfig = vi.fn()

    // Workspace config still loading on project page
    queries.useRuns.mockReturnValue({ data: [], isError: false, refetch: refetchRuns })
    queries.useProjects.mockReturnValue({ data: { projects: [{ id: 'one', name: 'First' }] }, isError: false, refetch: refetchProjects })
    queries.useWorkspaceConfig.mockReturnValue({ data: undefined, isError: false, refetch: refetchConfig })
    const view = renderProjectRoute('one')
    expect(screen.getByText('Loading decisions…')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Tasks in flight' })).toBeNull()

    // Workspace config errored on project page
    queries.useWorkspaceConfig.mockReturnValue({ data: undefined, isError: true, refetch: refetchConfig })
    view.rerender(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={<ProjectNeedsYouRoute />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetchRuns).toHaveBeenCalledOnce()
    expect(refetchProjects).toHaveBeenCalledOnce()
    expect(refetchConfig).toHaveBeenCalledOnce()

    // Project list unavailable on project page: the shell has the notice and the Retry
    queries.useProjects.mockReturnValue({ data: undefined, isError: true, isFetched: true, refetch: refetchProjects })
    queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 4 } }, isError: false, refetch: refetchConfig })
    view.rerender(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={<ProjectNeedsYouRoute />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('region', { name: 'No remaining decisions' })).toBeNull()
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()

    // Workspace config errored on workspace page
    cleanup()
    queries.useRunsIndex.mockReturnValue({ data: { runs: [], unread: [] }, isError: false, refetch: vi.fn() })
    queries.useProjects.mockReturnValue({ data: { projects: [] }, isError: false, refetch: vi.fn() })
    queries.useWorkspaceConfig.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() })
    render(<MemoryRouter initialEntries={['/needs-you']}><WorkspaceNeedsYouRoute /></MemoryRouter>)
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Tasks in flight' })).toBeNull()
  })

  it('keeps both counts without live data and only draws matching rows as either feed changes', () => {
    const first = runningTask(1)
    const second = waitingTask(2)
    const page = (runs: typeof first[]) => <MemoryRouter>
      <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} />
    </MemoryRouter>
    const view = render(page([first, second]))
    expectInFlight(1, 1)
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
    live(project({ projectId: 'one', loaded: false }))
    view.rerender(page([first, second]))
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeNull()
    live(match([first]))
    view.rerender(page([first, second]))
    expect(dotsOf('running')).toHaveLength(1)
    expect(dotsOf('holding')).toHaveLength(0)
    live(match([first, second]))
    view.rerender(page([second]))
    expectInFlight(0, 1)
    expect(dotsOf('running')).toHaveLength(0)
    expect(dotsOf('holding')).toHaveLength(1)
    view.rerender(page([]))
    expectInFlight(0, 0)
    expect(document.querySelector('[data-slot="flight-dial"]')).toBeTruthy()
    expect(dotsOf('holding')).toHaveLength(0)
  })
})

it.each([false, true])('keeps failure time and tone separate from an open card in both row states (workspace: %s)', workspace => {
  const finishedAt = '2026-12-10T11:00:00.000Z'
  const createdAt = '2026-12-10T10:00:00.000Z'
  const run = { ...failure, finishedAt, openCards: [{
    id: '00000000-0000-4000-8000-000000000014', kind: 'manual', title: 'Verify release', preview: 'Check the logs',
    authority: 'supervisor' as const, blocking: false, notify: 'while-open' as const, phase: cardOpenPhaseSchema.enum.open, createdAt,
  }] }
  render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [run] }]} workspace={workspace} refresh={vi.fn()} /></MemoryRouter>)
  const rows = [...document.querySelectorAll('[data-slot="needs-you-row"]')]
  expect(rows.map(row => row.getAttribute('data-kind'))).toEqual(['failed', 'manual'])
  expect(screen.queryByRole('heading', { name: 'Failed' })).toBeNull()
  const checkRows = (active: number) => {
    expect(rows[active]?.hasAttribute('data-active')).toBe(true)
    expect(rows.map(row => row.querySelector('[data-slot="decision-diamond"]')?.getAttribute('data-tone'))).toEqual(['danger', 'pending'])
    expect(rows.map(row => row.querySelector('time')?.dateTime)).toEqual([finishedAt, createdAt])
    expect(rows[0]?.querySelector('time')?.textContent).toMatch(/ ago$/)
    expect(rows[0]?.textContent).not.toContain('waiting')
    expect(rows[1]?.textContent).toContain('waiting')
  }
  checkRows(0)
  expect(screen.getByText('1 of 2')).toBeTruthy()
  fireEvent.click(rows[1]!.querySelector('[data-action="open-decision"]')!)
  checkRows(1)
  expect(screen.getByText('2 of 2')).toBeTruthy()
})

const humanWait = { status: RUN_STATUS.waiting, waitingOn: { kind: WAIT_KIND.human, shown: true } } as const
const states = [
  ['failed', { status: RUN_STATUS.failed }, 'finishedAt'],
  ['review', { status: RUN_STATUS.review }, 'finishedAt'],
  ['reply', humanWait, 'replySince'],
  ['question', { ...humanWait, hasHumanQuestion: true }, 'humanWaitSince'],
  ['permission', { status: RUN_STATUS.running, hasPendingPermission: true }, 'permissionSince'],
] as const

describe.each([false, true])('state times in Tower (workspace: %s)', workspace => {
  it.each(states)('keys and dates the %s row independently of the adjacent card', (kind, state, field) => {
    const startedAt = '2026-12-10T09:00:00.000Z'
    const cardTime = '2026-12-10T10:00:00.000Z'
    const next = '2026-12-10T11:00:00.000Z'
    const page = (createdAt: string, time?: string) => {
      const run = makeHostRunSummary('mixed', {
        ...state, startedAt, ...(time ? { [field]: time } : {}), squawkCode: '1234',
        openCards: [{ id: 'check', kind: 'manual', title: 'Check', authority: 'supervisor', blocking: true,
          notify: 'while-open', phase: cardOpenPhaseSchema.enum.open, createdAt }],
      })
      return <MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [run] }]} workspace={workspace} refresh={vi.fn()} /></MemoryRouter>
    }
    const activeTime = () => document.querySelector(`[data-kind="${kind}"][data-active] time`)?.getAttribute('datetime')
    const view = render(page(cardTime))
    expect(activeTime()).toBe(startedAt)
    expect(activeTime()).not.toBe(cardTime)
    view.rerender(page(next))
    expect(activeTime()).toBe(startedAt)
    expect(document.querySelector('[data-kind="manual"] time')?.getAttribute('datetime')).toBe(next)
    view.rerender(page(next, next))
    expect(screen.getByText(/This no longer needs you/)).toBeTruthy()
    fireEvent.click(document.querySelector(`[data-kind="${kind}"] [data-action="open-decision"]`)!)
    expect(activeTime()).toBe(next)
    view.rerender(page(cardTime, next))
    expect(activeTime()).toBe(next)
    view.rerender(page(cardTime, cardTime))
    expect(screen.getByText(/This no longer needs you/)).toBeTruthy()
  })

  it('shows calm Tower when only cardless failures remain', () => {
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [failure] }]} workspace={workspace} refresh={vi.fn()} /></MemoryRouter>)
    expect(screen.getByRole('region', { name: 'No remaining decisions' })).toBeTruthy()
    expect(screen.queryByText('broken')).toBeNull()
  })
})

it('counts and focuses only decisions, then shows the radar without a Failed section', () => {
  const both = projects.map(project => ({ ...project, runs: [failure, review] }))
  render(<MemoryRouter><NeedsYouPage projects={both} workspace refresh={vi.fn()} /></MemoryRouter>)
  const rows = () => [...document.querySelectorAll('[data-slot="needs-you-row"]')]
  expect(rows().map(row => row.getAttribute('data-kind'))).toEqual(['review', 'review'])
  expect(screen.getByText('1 of 2')).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'Failed' })).toBeNull()
  expect(document.activeElement).not.toBe(rows()[0])
  fireEvent.keyDown(document.body, { key: 'j' })
  expect(document.activeElement).toBe(rows()[1]?.querySelector('[data-slot="decision-frame"]'))
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(document.activeElement).toBe(rows()[0]?.querySelector('[data-slot="decision-frame"]'))
  fireEvent.click(screen.getByText('Resolve one'))
  expect(document.activeElement).toBe(rows()[0]?.querySelector('[data-slot="decision-frame"]'))
  fireEvent.click(screen.getByText('Resolve two'))
  expect(screen.getByRole('link', { name: 'View In Flight' })).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByRole('region', { name: 'No remaining decisions' }))
  expect(rows()).toHaveLength(0)
  expect(document.querySelector('[data-slot="needs-you-row"][data-active]')).toBeNull()
})


it('moves focus into a fresh frame on each of two J presses', () => {
  const runs = ['one', 'two', 'three'].map(id => makeHostRunSummary(id, { status: RUN_STATUS.review }))
  render(<MemoryRouter><NeedsYouPage projects={[{ id: 'a', name: 'A', runs }]} refresh={vi.fn()} /></MemoryRouter>)
  for (const name of ['two', 'three']) {
    fireEvent.keyDown(document.body, { key: 'j' })
    const frame = document.querySelector('[data-slot="decision-frame"]')
    expect(document.activeElement).toBe(frame)
    expect(frame?.querySelector('h2')?.textContent).toBe(name)
  }
})

it('excludes the last answer and opens a later decision without moving focus', () => {
  rememberThread('one', review)
  const page = (runs: typeof review[]) => <MemoryRouter>
    <button>Elsewhere</button><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} />
  </MemoryRouter>
  const view = render(page([review]))
  fireEvent.click(screen.getByText('Resolve one'))
  expect(screen.queryByText('Back to last task')).toBeNull()
  const control = screen.getByText('Elsewhere')
  control.focus()
  view.rerender(page([]))
  view.rerender(page([review]))
  expect(screen.getByText('Resolve one')).toBeTruthy()
  expect(document.activeElement).toBe(control)
})

it('omits the age of an undated card in the row and frame without replacing its selection', () => {
  const card = { kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', phase: cardOpenPhaseSchema.enum.open } as const
  const page = (startedAt: string) => {
    const run = makeHostRunSummary('release', { startedAt, openCards: [
      { ...card, id: 'one', title: 'Review', createdAt: '2026-12-10T11:00:00Z' },
      { ...card, id: 'two', title: 'Publish' },
    ] })
    return <MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [run] }]} refresh={vi.fn()} /></MemoryRouter>
  }
  const view = render(page('2026-12-10T09:00:00Z'))
  const rows = document.querySelectorAll('[data-slot="needs-you-row"]')
  const undated = rows[1]!
  expect(undated.textContent).toContain('Publish')
  expect(undated.querySelector('time')).toBeNull()
  expect(undated.textContent).not.toContain('waiting')
  fireEvent.click(undated.querySelector('[data-action="open-decision"]')!)
  const frame = undated.querySelector('[data-slot="decision-frame"]')!
  expect(frame.querySelector('time')).toBeNull()
  expect(frame.textContent).not.toContain('waiting')
  view.rerender(page('2026-12-10T10:00:00Z'))
  expect(document.querySelector('[data-slot="decision-frame"]')).toBe(frame)
  expect(rows[0]?.querySelector('time')?.dateTime).toBe('2026-12-10T11:00:00Z')
})

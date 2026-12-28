// real-clock: fixed card timestamps, no assertions about age.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { makeHostRunSummary } from '@/test/multi-host.testkit'
import { rememberThread } from '@/lib/last-thread'
import { stationData } from '@/lib/station-data'
import { StationPageContext, type StationPageContextValue } from '@/components/shell-contexts'
import { HOLDING_SLOTS, RUNNING_SLOTS } from './tower-scope'
import { NeedsYouPage, ProjectNeedsYouRoute, WorkspaceNeedsYouRoute } from './page'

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

it('qualifies matching open and closed names until the other task is archived, within one project', () => {
  const title = '1350: /apptension-sdlc:dev-flow Fix GitHub issue #1350: [Task]: Review the plan…'
  const first = { ...review, title, squawkCode: '0814' }
  const second = { ...review, id: 'other', titleSummary: '1350: review the plan…', squawkCode: '0712' }
  const page = (archived: boolean) => <MemoryRouter><NeedsYouPage projects={[
    { id: 'one', name: 'First', runs: [first, { ...second, archived }] },
    { id: 'two', name: 'Second', runs: [{ ...first, squawkCode: '9123' }] },
  ]} workspace refresh={vi.fn()} /></MemoryRouter>
  const view = render(page(false))
  expect(screen.getByText('@0814 · 1350: Review the plan…')).toBeTruthy()
  expect(screen.getByText('@0712 · 1350: review the plan…')).toBeTruthy()
  expect(screen.getByText('1350: Review the plan…')).toBeTruthy()
  view.rerender(page(true))
  expect(screen.queryByText(/@0814/)).toBeNull()
  expect(screen.getAllByText('1350: Review the plan…')).toHaveLength(2)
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
  expect(screen.getByRole('link', { name: "See what's in flight" }).getAttribute('href')).toBe('/working')
  cleanup()
  render(
    <MemoryRouter initialEntries={['/p/one/needs-you']}>
      <Routes>
        <Route path="/p/:projectId/needs-you" element={<NeedsYouPage projects={[]} refresh={() => undefined} />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(screen.getByRole('link', { name: "See what's in flight" }).getAttribute('href')).toBe('/p/one/working')
})

const queries = vi.hoisted(() => ({
  useProjects: vi.fn(),
  useRuns: vi.fn(),
  useRunsIndex: vi.fn(),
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
  expect(document.querySelector('[data-slot="tower-scope"]')).toBeNull()
  view.rerender(route())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(registry).toHaveBeenCalledOnce()
  expect(index).toHaveBeenCalledOnce()
  expect(config).toHaveBeenCalledOnce()
  expect(document.querySelector('[data-slot="tower-scope"]')).toBeNull()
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
  expect(document.querySelector('[data-slot="tower-scope"]')?.closest('[data-calm="false"]')).toBeTruthy()
})

describe('Tower scope', () => {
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

  it('puts the return link and three holds without a Failed section, soonest timers then oldest first', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    const timer = (minute: string) => waitingTask(Number(minute), { waitingOn: {
      kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: `2026-12-17T10:${minute}:00Z`,
    } })
    const runs = [failure, waitingTask(2), timer('15'), waitingTask(1), timer('12')]
    rememberThread('one', failure)
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>)
    const back = screen.getByRole('link', { name: /Back to broken/ })
    expect(back.getAttribute('href')).toBe('/p/one/tasks/broken')
    expect(back.textContent).toMatch(/failed/i)
    const holds = screen.getByRole('list', { name: 'Holding now' })
    expect(within(holds).getAllByRole('link').map(link => link.textContent)).toEqual([
      expect.stringMatching(/Task 12.*in 12m/), expect.stringMatching(/Task 15.*in 15m/), expect.stringMatching(/Task 1.*workers/i),
    ])
    expect(within(holds).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([12, 15, 1].map(index => `/p/one/tasks/run-${index}`))
    expect(holds.textContent).toContain('Monitoring, next checkin 12m')
    const next = () => screen.queryByText('Next')?.nextElementSibling?.textContent
    expect(next()).toBe('Task 12, in 12m')
    act(() => vi.advanceTimersByTime(12 * 60_000))
    expect(next()).toBe('Task 15, in 3m')
    act(() => vi.advanceTimersByTime(3 * 60_000))
    expect(next()).toBeUndefined()
    expect(screen.queryByRole('heading', { name: 'Failed' })).toBeNull()
  })

  it('updates usage-limit waits and removes the entire Next line at zero on a quiet page', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
    const runs = [
      runningTask(1, { status: RUN_STATUS.waiting, autoResumeAt: '2026-12-17T10:12:00Z' }),
      waitingTask(2, { waitingOn: { kind: WAIT_KIND.timer, waitId: '4c14a970-172a-47d7-af9b-18c087eadc2b', at: '2026-12-17T10:00:03Z' } }),
    ]
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={vi.fn()} /></MemoryRouter>)
    expect(screen.getByText('Usage limit, resumes in 12m')).toBeTruthy()
    expect(screen.getByText('Next').nextElementSibling?.textContent).toBe('Task 2, in 3s')
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.queryByText('Next')).toBeNull()
    act(() => vi.advanceTimersByTime(57_000))
    expect(screen.getByText('Usage limit, resumes in 11m')).toBeTruthy()
    expect(screen.getByTitle(/Usage limit, resumes in 11m/)).toBeTruthy()
  })

  function expectInFlight(running: number, holding: number) {
    const legend = document.querySelector('[data-slot="tower-scope-legend"]')!
    expect([...legend.querySelectorAll('dt')].map(term => [term.textContent, term.nextElementSibling?.textContent]))
      .toEqual([['Running', String(running)], ['Holding', String(holding)]])
  }
  const dotsOf = (state: 'running' | 'holding') => document.querySelectorAll(`[data-slot="tower-scope-dot"][data-state="${state}"]`)

  function renderProjectRoute(projectId = 'one') {
    return render(
      <MemoryRouter initialEntries={[`/p/${projectId}/needs-you`]}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={<ProjectNeedsYouRoute />} />
        </Routes>
      </MemoryRouter>,
    )
  }

  it('plots running tasks inside the dial and every other working root task on the orbit, names each link by code and title, and leaves out the rest', () => {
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
    render(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={
            <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} dotLimit={6} refresh={() => undefined} />
          } />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByRole('heading', { name: 'Tasks in flight' })).toBeTruthy()
    expectInFlight(2, 2)
    expect(screen.getByRole('link', { name: "See what's in flight" }).getAttribute('href')).toBe('/p/one/working')

    const dial = document.querySelector('[data-slot="tower-scope-dial"]')
    expect(dial?.getAttribute('aria-hidden')).toBe('true')
    expect(dial?.querySelector('[data-slot="tower-scope-ring-holding"]')).toBeTruthy()
    expect(dial?.querySelector('[data-slot="tower-scope-ring-outer"]')).toBeTruthy()
    expect(dial?.querySelector('[data-slot="tower-scope-ring-inner"]')).toBeTruthy()
    expect(dial?.querySelector('[data-slot="tower-scope-sweep"]')).toBeTruthy()
    expect(dial?.querySelector('[data-slot="tower-scope-center"]')).toBeTruthy()

    expect(screen.getByRole('list', { name: 'Tasks in flight' })).toBeTruthy()
    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(4)
    expect(dotsOf('running')).toHaveLength(2)
    expect(dotsOf('holding')).toHaveLength(2)

    const codedLink = screen.getByRole('link', { name: '0814 Fix auth timeout' })
    expect(codedLink.getAttribute('href')).toBe('/p/one/tasks/run-1')
    expect(within(codedLink).getByText('0814')).toBeTruthy()

    const legacyLink = screen.getByRole('link', { name: 'abcdef Legacy run without code' })
    expect(legacyLink.getAttribute('href')).toBe('/p/one/tasks/abcdef123456')
    expect(within(legacyLink).getByText('abcdef')).toBeTruthy()

    const queuedLink = screen.getByRole('link', { name: '0817 Queued #1 Queued task' })
    expect(queuedLink.getAttribute('data-state')).toBe('holding')
    expect(queuedLink.getAttribute('title')).toBe('0817 · Queued #1 · Queued task')
    expect(queuedLink.getAttribute('href')).toBe('/p/one/tasks/queued-1')
    expect(within(queuedLink).getByText('0817')).toBeTruthy()
    expect(codedLink.getAttribute('data-state')).toBe('running')
    expect(codedLink.getAttribute('title')).toBe('0814 · Fix auth timeout')

    expect(screen.getByRole('link', { name: '0820 Waiting for 1 worker Waiting task' }).getAttribute('data-state')).toBe('holding')

    expect(screen.queryByText('0815')).toBeNull()
    expect(screen.queryByText('0816')).toBeNull()
    expect(screen.queryByText('0818')).toBeNull()
    expect(screen.queryByText('0819')).toBeNull()
  })

  it('enforces the workspace ceiling on project pages and keeps counting overflow tasks in the description', () => {
    const runs = Array.from({ length: 6 }, (_, i) => runningTask(i + 1))
    queries.useRuns.mockReturnValue({ data: runs, isError: false, refetch: vi.fn() })
    queries.useProjects.mockReturnValue({ data: { projects: [{ id: 'one', name: 'First', maxParallel: 8 }] }, isError: false, refetch: vi.fn() })
    queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 4 } }, isError: false, refetch: vi.fn() })

    renderProjectRoute('one')

    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(4)
    expectInFlight(6, 0)
    expect(screen.getByText('Running').closest('div')?.textContent).toBe('Running6')
  })

  it('uses project maxParallel when lower than workspace max and inherits workspace max when unset', () => {
    const runs = Array.from({ length: 7 }, (_, i) => runningTask(i + 1))
    queries.useRuns.mockReturnValue({ data: runs, isError: false, refetch: vi.fn() })
    queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 5 } }, isError: false, refetch: vi.fn() })
    queries.useProjects.mockReturnValue({ data: { projects: [{ id: 'one', name: 'First', maxParallel: 2 }] }, isError: false, refetch: vi.fn() })

    const view = renderProjectRoute('one')
    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(2)

    queries.useProjects.mockReturnValue({ data: { projects: [{ id: 'one', name: 'First' }] }, isError: false, refetch: vi.fn() })
    view.rerender(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={<ProjectNeedsYouRoute />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(5)
  })

  it('caps workspace dots at workspace maxParallel and scopes each dot link to its own project', () => {
    const runs = [
      { ...runningTask(1, { squawkCode: '2001', title: 'Alpha job' }), projectId: 'alpha' },
      { ...runningTask(2, { squawkCode: '2002', title: 'Beta job' }), projectId: 'beta' },
      { ...runningTask(3, { squawkCode: '2003', title: 'Overflow job' }), projectId: 'beta' },
    ]
    queries.useProjects.mockReturnValue({
      data: { projects: [{ id: 'alpha', name: 'Alpha', maxParallel: 1 }, { id: 'beta', name: 'Beta', maxParallel: 1 }] },
      isError: false,
      refetch: vi.fn(),
    })
    queries.useRunsIndex.mockReturnValue({ data: { runs, unread: [] }, isError: false, refetch: vi.fn() })
    queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 2 } }, isError: false, refetch: vi.fn() })

    render(<MemoryRouter initialEntries={['/needs-you']}><WorkspaceNeedsYouRoute /></MemoryRouter>)

    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(2)
    expect(screen.getByRole('link', { name: '2001 Alpha job' }).getAttribute('href')).toBe('/p/alpha/tasks/run-1')
    expect(screen.getByRole('link', { name: '2002 Beta job' }).getAttribute('href')).toBe('/p/beta/tasks/run-2')
    expect(screen.queryByRole('link', { name: '2003 Overflow job' })).toBeNull()
    expectInFlight(3, 0)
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
    expect(document.querySelector('[data-slot="tower-scope"]')).toBeNull()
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
    expect(document.querySelector('[data-slot="tower-scope"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetchRuns).toHaveBeenCalledOnce()
    expect(refetchProjects).toHaveBeenCalledOnce()
    expect(refetchConfig).toHaveBeenCalledOnce()

    // Projects errored on project page
    queries.useProjects.mockReturnValue({ data: undefined, isError: true, refetch: refetchProjects })
    queries.useWorkspaceConfig.mockReturnValue({ data: { resources: { maxParallel: 4 } }, isError: false, refetch: refetchConfig })
    view.rerender(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={<ProjectNeedsYouRoute />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(document.querySelector('[data-slot="tower-scope"]')).toBeNull()

    // Workspace config errored on workspace page
    cleanup()
    queries.useRunsIndex.mockReturnValue({ data: { runs: [], unread: [] }, isError: false, refetch: vi.fn() })
    queries.useProjects.mockReturnValue({ data: { projects: [] }, isError: false, refetch: vi.fn() })
    queries.useWorkspaceConfig.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() })
    render(<MemoryRouter initialEntries={['/needs-you']}><WorkspaceNeedsYouRoute /></MemoryRouter>)
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(document.querySelector('[data-slot="tower-scope"]')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Tasks in flight' })).toBeNull()
  })

  it('adds and removes dots live as tasks start and finish while keeping existing dot slots stable', () => {
    const first = runningTask(1, { squawkCode: '3001', title: 'First running' })
    const second = runningTask(2, { squawkCode: '3002', title: 'Second running' })
    const renderWith = (runs: ReturnType<typeof makeHostRunSummary>[]) => (
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} dotLimit={4} refresh={() => undefined} />
      </MemoryRouter>
    )

    const view = render(renderWith([first]))
    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(1)
    const firstBefore = screen.getByRole('link', { name: '3001 First running' }).closest('li')!.style.getPropertyValue('--dot-x')

    view.rerender(renderWith([first, second]))
    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(2)
    expect(screen.getByRole('link', { name: '3001 First running' }).closest('li')!.style.getPropertyValue('--dot-x')).toBe(firstBefore)
    expect(screen.getByRole('link', { name: '3002 Second running' })).toBeTruthy()
    expectInFlight(2, 0)

    view.rerender(renderWith([first, { ...second, status: RUN_STATUS.waiting, waitingOn: { kind: 'workers', count: 1 } }]))
    expect(dotsOf('running')).toHaveLength(1)
    expect(screen.getByRole('link', { name: '3002 Waiting for 1 worker Second running' }).getAttribute('data-state')).toBe('holding')
    expectInFlight(1, 1)

    view.rerender(renderWith([first, { ...second, status: RUN_STATUS.done }]))
    expect(document.querySelectorAll('[data-slot="tower-scope-dot"]')).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /3002/ })).toBeNull()
    expectInFlight(1, 0)
  })

  it('says so when nothing is in flight', () => {
    render(<MemoryRouter><NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [] }]} refresh={() => undefined} /></MemoryRouter>)
    expectInFlight(0, 0)
    expect(document.querySelector('[data-slot="tower-scope-dots"]')).toBeNull()
    expect(screen.getByText('Running').closest('div')?.textContent).toBe('Running0')
    expect(screen.getByText('Holding').closest('div')?.textContent).toBe('Holding0')
  })

  it('plots holding tasks oldest first up to twelve, ignores the dot limit for them, and links the rest to Working', () => {
    const runs = [
      ...Array.from({ length: 3 }, (_, i) => runningTask(i + 1)),
      ...Array.from({ length: 14 }, (_, i) => waitingTask(i + 10, { title: `Holder ${i + 10}`, startedAt: `2026-12-16T10:${String(59 - i).padStart(2, '0')}:00.000Z` })),
    ]
    render(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <Routes>
          <Route path="/p/:projectId/needs-you" element={
            <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} dotLimit={2} refresh={() => undefined} />
          } />
        </Routes>
      </MemoryRouter>,
    )

    expect(dotsOf('running')).toHaveLength(2)
    expect(dotsOf('holding')).toHaveLength(12)
    expectInFlight(3, 14)
    expect(screen.getByText('Running').closest('div')?.textContent).toBe('Running3')
    const holdingEntry = screen.getByText('Holding').closest('div')!
    expect(holdingEntry.textContent).toBe('Holding14+2')
    const more = within(holdingEntry).getByRole('link', { name: '2 more holding tasks' })
    expect(more.getAttribute('href')).toBe('/p/one/working')
    // The two newest holders (started last) are the ones left off the orbit.
    expect(screen.queryByRole('link', { name: /Holder 10$/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /Holder 11$/ })).toBeNull()
    expect(screen.getByRole('link', { name: /Holder 12$/ })).toBeTruthy()
  })

  it('shows no +K link while every holding task is plotted', () => {
    const runs = Array.from({ length: 12 }, (_, i) => waitingTask(i + 1))
    render(
      <MemoryRouter initialEntries={['/p/one/needs-you']}>
        <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} dotLimit={2} refresh={() => undefined} />
      </MemoryRouter>,
    )
    expect(dotsOf('holding')).toHaveLength(12)
    expect(document.querySelector('[data-slot="tower-scope-more"]')).toBeNull()
  })

  it('keeps sweep rotation gated on prefers-reduced-motion: no-preference and stopped on reduce', () => {
    const css = readFileSync(resolve(import.meta.dirname, './tower-scope.css'), 'utf8')
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[^}]*\.tower-scope-sweep\s*\{[^}]*animation:/s)
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.tower-scope-sweep\s*\{[^}]*animation:\s*none/s)
  })

  it('places 16 running and 12 holding label boxes without overlap, inside the dial', () => {
    expect(RUNNING_SLOTS).toHaveLength(16)
    expect(HOLDING_SLOTS).toHaveLength(12)
    const dialRadius = 152
    // A four-digit code label measures about 40x19.
    for (const [width, height] of [[40, 19]] as const) {
      const boxes = [...RUNNING_SLOTS, ...HOLDING_SLOTS].map(slot => ({
        x1: slot.lx - width / 2, x2: slot.lx + width / 2, y1: slot.ly - height / 2, y2: slot.ly + height / 2,
      }))
      for (let i = 0; i < boxes.length; i += 1) {
        const a = boxes[i]!
        for (const x of [a.x1, a.x2]) for (const y of [a.y1, a.y2]) {
          expect(Math.hypot(x, y), `label ${i} leaves the dial for ${width}x${height}`).toBeLessThanOrEqual(dialRadius)
        }
        for (let j = i + 1; j < boxes.length; j += 1) {
          const b = boxes[j]!
          const gap = Math.max(a.x1 - b.x2, b.x1 - a.x2, a.y1 - b.y2, b.y1 - a.y2)
          expect(gap, `labels ${i} and ${j} overlap for ${width}x${height}`).toBeGreaterThan(0)
        }
      }
    }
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
  expect(screen.getByRole('link', { name: "See what's in flight" })).toBeTruthy()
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
  expect(screen.queryByText(/Back to same/)).toBeNull()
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

// real-clock: fixed timestamps, no assertions about wall-clock age.
import type { CockpitTaskFilterItem, RunSummary } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { StationPageContext } from '@/components/shell-contexts'
import { stationData } from '@/lib/station-data'
import { createQueryClient } from '@/api/query-client'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { ReferenceStatusRegistry } from '@/components/reference-status'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { makeHealthResponse, makeProject, makeProjectsResponse } from '@/test/multi-host.testkit'
import { summaryOf } from '@/test/run-summary-fixture'

import { WorkspaceFinishedRoute } from './global-tasks'
import { ProjectFinishedRoute } from './tasks-overview'

/**
 * The Finished page over both of its sources (hearsay-tools/squawk#5873). One cockpit with one
 * project answers either page's own reads, so each test states a behavior once and proves it for
 * the project and for the workspace. What only one page has stays in that page's own tests.
 */

const revisions = vi.hoisted(() => [] as unknown[])
vi.mock('@/components/task-list-items', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/task-list-items')>()
  return {
    ...actual,
    TaskListFocusBoundary(props: ComponentProps<typeof actual.TaskListFocusBoundary>) {
      revisions.push(props.revision)
      return <actual.TaskListFocusBoundary {...props} />
    },
  }
})

interface FinishedCase {
  name: string
  path: string
  page: ReactNode
  /** The request that brings this page its list. */
  listPath: RegExp
  searchLabel: string
  rowSlot: { desktop: string; phone: string }
}

const CASES: FinishedCase[] = [
  {
    name: 'project',
    path: '/p/acme/finished',
    page: <ProjectScopeProvider projectId="acme"><ProjectFinishedRoute /></ProjectScopeProvider>,
    listPath: /\/p\/acme\/run-summaries(\?|$)/,
    searchLabel: 'Search tasks',
    rowSlot: { desktop: 'task-summary-row', phone: 'task-card' },
  },
  {
    name: 'workspace',
    path: '/finished',
    page: <WorkspaceFinishedRoute />,
    listPath: /\/workspace\/runs-index(\?|$)/,
    searchLabel: 'Search tasks across projects',
    rowSlot: { desktop: 'global-task-row', phone: 'global-task-row' },
  },
]

const LOAD_ERROR = 'The list is unreadable'
const NIGHTLY: CockpitTaskFilterItem = { id: 'automations', label: 'Automations', emptyText: 'None here.', order: 10 }

const task = (id: string, title: string, hour: number, extra: Partial<RunSummary> = {}): RunSummary => {
  const at = `2026-12-17T${String(hour).padStart(2, '0')}:00:00.000Z`
  return {
    ...summaryOf({
      id, title, status: RUN_STATUS.done, workflow: 'quick-task', task: title,
      createdAt: at, finishedAt: at, seenAt: '2026-12-17T13:00:00.000Z', tokensUsed: 0, archived: false, steps: [],
    } as never),
    ...extra,
  }
}

/** One running task, three finished ones and one in the archive. */
const RUNS = [
  task('live', 'Still running', 12, { status: RUN_STATUS.running, finishedAt: undefined } as Partial<RunSummary>),
  task('new', 'Checkout fix', 11, { branch: 'feat/checkout' }),
  task('mid', 'Broken migration', 10, { status: RUN_STATUS.failed }),
  task('old', 'Nightly health', 9, { cockpitFilters: ['automations'] }),
  task('arch', 'Old release', 8, { archived: true }),
]

let api: InstalledApiRoutes | undefined
let runs: RunSummary[] = []

const change = (match: (run: RunSummary) => boolean, patch: Partial<RunSummary>) => {
  const changed = runs.filter(match)
  runs = runs.map((run) => (match(run) ? { ...run, ...patch } : run))
  return changed.length
}

/** A cockpit that keeps the writes it receives, so the next read shows them. */
function startCockpit(list: RunSummary[]) {
  runs = list
  api = installApiRoutes([
    { path: /\/p\/acme\/run-summaries(\?|$)/, respond: () => jsonResponse(runs) },
    {
      path: /\/workspace\/runs-index(\?|$)/,
      respond: () =>
        jsonResponse({
          runs: runs.map((run) => ({ ...run, projectId: 'acme' })),
          referenceStatuses: {}, perProjectLimit: 200, truncated: [], unread: [], generation: 'g1', eventSeq: 1,
        }),
    },
    {
      method: 'POST',
      path: /\/p\/acme\/runs\/(\w+)\/(archive|pin)$/,
      respond: ({ body }, match) => {
        change((run) => run.id === match![1], body as Partial<RunSummary>)
        return jsonResponse(runs.find((run) => run.id === match![1]))
      },
    },
    {
      method: 'POST',
      path: /\/p\/acme\/runs\/read-all/,
      respond: () => jsonResponse({ updated: change((run) => run.archived === false, { seenAt: '2026-12-17T13:00:00.000Z' }) }),
    },
    {
      method: 'POST',
      path: /\/p\/acme\/runs\/archive-finished/,
      respond: () => jsonResponse({ archived: change((run) => run.status !== RUN_STATUS.running, { archived: true }) }),
    },
    {
      path: /\/api\/v1\/health$/,
      respond: () => jsonResponse({ ...makeHealthResponse('acme'), cockpitTaskFilters: [NIGHTLY] }),
    },
    { path: /\/api\/v1\/projects$/, respond: () => jsonResponse(makeProjectsResponse([makeProject('acme', 'Acme')])) },
    { path: /\/api\/v1\/runners$/, respond: () => jsonResponse({ runners: [] }) },
    { path: /\/ui-state$/, respond: ({ method, body }) => jsonResponse(method === 'GET' ? {} : body) },
    { path: /./, respond: () => jsonResponse({ runs: [], nextCursor: null, truncated: [], hosts: [] }) },
  ])
}

const setDesktop = (desktop: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: desktop, media: query, addEventListener: () => {}, removeEventListener: () => {},
  }))

beforeEach(() => {
  localStorage.clear()
  setDesktop(true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  act(() => resetToasts())
  api?.restore()
  api = undefined
  revisions.length = 0
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each(CASES)('the Finished page of the $name', ({ path, page, listPath, searchLabel, rowSlot }) => {
  const open = (at = path, content = page) =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ReferenceStatusRegistry>
          <MemoryRouter initialEntries={[at]}>
            <SidebarOriginProvider>
              {content}
              <Toaster />
            </SidebarOriginProvider>
          </MemoryRouter>
        </ReferenceStatusRegistry>
      </QueryClientProvider>,
    )
  const rowIds = (slot = rowSlot.desktop) =>
    [...document.querySelectorAll(`[data-slot="${slot}"]`)].map((row) => row.getAttribute('data-run-id'))
  const rowOf = (id: string) =>
    document.querySelector<HTMLElement>(`[data-slot="${rowSlot.desktop}"][data-run-id="${id}"]`)!
  const tab = (view: 'active' | 'archived') =>
    document.querySelector<HTMLElement>(`[data-slot="overview-tab"][data-view="${view}"]`)!
  const groupToggle = (label: string) =>
    document.querySelector<HTMLElement>(`[data-bucket="${label}"] [data-slot="status-group-toggle"]`)!
  const search = (text: string) =>
    fireEvent.change(screen.getByRole('textbox', { name: searchLabel }), { target: { value: text } })
  const posts = () =>
    api!.requests.filter(({ method }) => method === 'POST').map(({ url, body }) => [url.replace(/^.*\/p\/acme/, ''), body])
  const emptyKind = () => document.querySelector('[data-slot="tasks-empty"]')?.getAttribute('data-empty-kind')

  it('lists finished tasks alone, newest first, under tabs that count each view', async () => {
    startCockpit(RUNS)
    open()
    expect(await screen.findByRole('heading', { level: 1, name: 'Finished' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Finished')
    expect(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent).toBe('Hangar')
    await waitFor(() => expect(rowIds()).toEqual(['new', 'old', 'mid']))
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Finished')
    expect(tab('active').textContent).toContain('3')
    expect(tab('active').getAttribute('aria-pressed')).toBe('true')
    expect(tab('archived').textContent).toContain('1')
    expect(document.querySelector('[data-bucket]')?.getAttribute('data-bucket')).toBe('Finished')

    fireEvent.click(tab('archived'))
    await waitFor(() => expect(rowIds()).toEqual(['arch']))
    expect(document.querySelector('[data-bucket]')?.getAttribute('data-bucket')).toBe('Archived')
    expect(screen.queryByRole('button', { name: /^Archive finished/ })).toBeNull()
  })

  it('searches by title and branch, and says when nothing matches', async () => {
    startCockpit(RUNS)
    open()
    await waitFor(() => expect(rowIds()).toHaveLength(3))
    search('migration')
    await waitFor(() => expect(rowIds()).toEqual(['mid']))
    search('feat/checkout')
    await waitFor(() => expect(rowIds()).toEqual(['new']))
    search('no such task')
    await waitFor(() => expect(emptyKind()).toBe('search-miss'))
    expect(screen.getByRole('heading', { level: 2, name: 'No matching tasks' })).toBeTruthy()
    // The search does not narrow the tabs or the bulk actions.
    expect(tab('active').textContent).toContain('3')
    expect(screen.getByRole('button', { name: 'Archive finished 3' })).toBeTruthy()
  })

  it('filters by origin, for the rows, the tabs and the bulk actions', async () => {
    startCockpit(RUNS)
    open()
    await waitFor(() => expect(rowIds()).toHaveLength(3))
    const chips = within(document.querySelector<HTMLElement>('[data-slot="origin-filter"]')!)
    fireEvent.click(chips.getByRole('button', { name: 'Automations 1' }))
    await waitFor(() => expect(rowIds()).toEqual(['old']))
    expect(tab('active').textContent).toContain('1')
    expect(tab('archived').textContent).toBe('Archived')
    expect(screen.getByRole('button', { name: 'Archive finished 1' })).toBeTruthy()
    expect(chips.getByRole('button', { name: 'Direct 2' })).toBeTruthy()
  })

  it('folds a group, opens it for a search and keeps the choice for the next visit', async () => {
    startCockpit(RUNS)
    open()
    await waitFor(() => expect(rowIds()).toHaveLength(3))
    fireEvent.click(groupToggle('Finished'))
    expect(rowIds()).toEqual([])
    search('migration')
    await waitFor(() => expect(rowIds()).toEqual(['mid']))
    search('')
    await waitFor(() => expect(rowIds()).toEqual([]))

    cleanup()
    open()
    await waitFor(() => expect(groupToggle('Finished').getAttribute('aria-expanded')).toBe('false'))
    // Each view has its own folds.
    fireEvent.click(tab('archived'))
    await waitFor(() => expect(rowIds()).toEqual(['arch']))
    fireEvent.click(tab('active'))
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }))
    await waitFor(() => expect(rowIds()).toHaveLength(3))
  })

  it('adds a column from the Columns menu and saves the choice', async () => {
    startCockpit(RUNS)
    open()
    await waitFor(() => expect(rowIds()).toHaveLength(3))
    expect(screen.queryByText('feat/checkout')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Branch' }))
    expect(await screen.findByText('feat/checkout')).toBeTruthy()
    await waitFor(() =>
      expect(api!.requests.filter(({ method, url }) => method === 'PUT' && url.endsWith('/workspace/ui-state'))).toHaveLength(1),
    )
  })

  it('marks every task read, then archives every finished one', async () => {
    startCockpit(RUNS.map(run => run.id === 'new' ? { ...run, seenAt: undefined } : run))
    open()
    await waitFor(() => expect(rowIds()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: /^Mark all read/ }))
    await waitFor(() => expect(posts().map(([url]) => url)).toEqual(['/runs/read-all']))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Mark all read/ })).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Archive finished 3' }))
    await waitFor(() => expect(posts().map(([url]) => url)).toEqual(['/runs/read-all', '/runs/archive-finished']))
    await waitFor(() => expect(emptyKind()).toBe('no-tasks'))
    expect(tab('archived').textContent).toContain('4')
  })

  it('archives one task from its row, and the archive then lists it without that button', async () => {
    startCockpit(RUNS)
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Archive Checkout fix' }))
    await waitFor(() => expect(rowIds()).toEqual(['old', 'mid']))
    expect(posts()).toEqual([['/runs/new/archive', { archived: true }]])
    expect(tab('active').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(tab('archived'))
    await waitFor(() => expect(rowIds()).toEqual(['new', 'arch']))
    expect(screen.queryByRole('button', { name: 'Archive Checkout fix' })).toBeNull()
  })

  it('archives a phone card with a swipe', async () => {
    startCockpit(RUNS)
    setDesktop(false)
    open()
    await waitFor(() => expect(rowIds(rowSlot.phone)).toEqual(['new', 'old', 'mid']))
    const card = document.querySelector(`[data-slot="${rowSlot.phone}"][data-run-id="mid"]`)!
    fireEvent.pointerDown(card, { pointerId: 1, clientX: 300, clientY: 40, button: 0 })
    fireEvent.pointerMove(card, { pointerId: 1, clientX: 288, clientY: 40 })
    fireEvent.pointerMove(card, { pointerId: 1, clientX: 50, clientY: 40 })
    fireEvent.pointerUp(card, { pointerId: 1, clientX: 50, clientY: 40 })
    await waitFor(() => expect(posts()).toEqual([['/runs/mid/archive', { archived: true }]]))
    await waitFor(() => expect(rowIds(rowSlot.phone)).toEqual(['new', 'old']))
  })

  it('pins a task to the top of Finished, and offers no pin in the archive', async () => {
    startCockpit(RUNS)
    open()
    await waitFor(() => expect(rowIds()).toHaveLength(3))
    fireEvent.click(within(rowOf('old')).getByRole('button', { name: 'Pin task' }))
    await waitFor(() => expect(rowIds()).toEqual(['old', 'new', 'mid']))
    expect(posts()).toEqual([['/runs/old/pin', { pinned: true }]])

    fireEvent.click(tab('archived'))
    await waitFor(() => expect(rowIds()).toEqual(['arch']))
    expect(within(rowOf('arch')).queryByRole('button', { name: /pin task/i })).toBeNull()
  })

  it('keeps every row model and group over a clock tick', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval')
    startCockpit(RUNS)
    open(`${path}?archived=1`)
    await waitFor(() => expect(rowIds()).toEqual(['arch']))
    const before = revisions.at(-1)
    revisions.length = 0
    const ticks = intervals.mock.calls.filter(([, ms]) => ms === 30_000).map(([tick]) => tick as () => void)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000)
    act(() => ticks.forEach((tick) => tick()))
    // The page rendered with the new time, over the same groups.
    expect(revisions.length).toBeGreaterThan(0)
    expect(revisions.every((revision) => revision === before)).toBe(true)
  })

  it.each([
    { at: '', kind: 'no-tasks', title: 'No finished tasks yet' },
    { at: '?archived=1', kind: 'archive', title: 'Nothing archived yet' },
  ])('says "$title" when the view has no task', async ({ at, kind, title }) => {
    startCockpit([])
    open(path + at)
    expect(await screen.findByRole('heading', { level: 2, name: title })).toBeTruthy()
    expect(emptyKind()).toBe(kind)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Finished')
  })

  it('shows a loading card and no empty state while the list is on its way', async () => {
    startCockpit(RUNS)
    let answer: (response: Response) => void = () => {}
    api!.prepend({ path: listPath, respond: () => new Promise<Response>((resolve) => { answer = resolve }) })
    open()
    expect(await screen.findByText('Loading tasks…')).toBeTruthy()
    expect(emptyKind()).toBeUndefined()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Finished')
    await act(async () => { answer(jsonResponse({ error: LOAD_ERROR }, 500)) })
  })

  it('does not give an all-clear when Hangar fails with a zero shell count', async () => {
    startCockpit([])
    api!.prepend({ path: listPath, respond: () => jsonResponse({ error: LOAD_ERROR }, 500) })
    const value = { data: stationData([]), unread: false, incomplete: false, scopeName: null, otherHosts: null }
    open(path, <StationPageContext.Provider value={value}>{page}</StationPageContext.Provider>)
    expect(await screen.findByText(LOAD_ERROR)).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Finished')
  })

  it('says why the list did not load, and loads it on Retry', async () => {
    startCockpit(RUNS)
    let broken = true
    api!.prepend({ path: listPath, respond: () => (broken ? jsonResponse({ error: LOAD_ERROR }, 500) : undefined) })
    open()
    expect(await screen.findByText(LOAD_ERROR)).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Finished')
    expect(rowIds()).toEqual([])
    broken = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(rowIds()).toEqual(['new', 'old', 'mid']))
  })
})

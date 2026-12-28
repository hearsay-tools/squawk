import { AUTOMATIONS_FILTER, ago, run, tableRow as detailedTableRow } from './tasks-overview.testkit'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { createPath, MemoryRouter, NavigationType, Router, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/query-keys'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { TaskQuickListContainer } from '@/components/task-quick-list'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { ProjectFinishedRoute } from '@/routes/tasks-overview'

afterEach(cleanup)

// Route checks preserve row inclusion in the selected representation.
const tableRow = (id: string) => detailedTableRow(id) ?? document.querySelector(`[data-slot="task-summary-row"][data-run-id="${id}"]`)

describe('ProjectFinishedRoute — wired to the app', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    cleanup()
    resetToasts()
    fetchMock.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function renderApp(runs: RunSummary[]) {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return new Response(JSON.stringify(runs), { status: 200 })
      if (url === '/api/v1/health') return new Response(JSON.stringify({ ...makeHealthResponse('boot'), capabilities: { automations: true }, cockpitTaskFilters: [AUTOMATIONS_FILTER] }), { status: 200 })
      if (url === '/api/v1/runs/archive-finished')
        return new Response(JSON.stringify({ archived: 1, ids: ['d1'], pinnedIds: [] }), { status: 200 })
      return new Response('[]', { status: 200 })
    })
    return render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <SidebarOriginProvider>
            {/* Sidebar and overview together: they must keep independent Finished/Archived state. */}
            <TaskQuickListContainer />
            <ProjectFinishedRoute />
            <Toaster />
          </SidebarOriginProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
  }

  function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  const sidebarFilter = () => document.querySelector('[data-slot="sidebar-origin-filter"]') as HTMLElement
  /** Picks an origin from the sidebar's filter menu. */
  const pickSidebarOrigin = async (origin: string) => {
    fireEvent.keyDown(sidebarFilter(), { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-slot="dropdown-menu-radio-item"]')).not.toBeNull())
    fireEvent.click(document.querySelector(`[data-slot="dropdown-menu-radio-item"][data-origin="${origin}"]`) as HTMLElement)
    await waitFor(() => expect(sidebarFilter().dataset.origin).toBe(origin))
  }
  const overviewTab = (view: string) =>
    document.querySelector(`[data-slot="overview-tab"][data-view="${view}"]`) as HTMLElement
  const sidebarRow = (id: string) => document.querySelector(`[data-slot="task-row"][data-run-id="${id}"]`)

  it('follows a link to a search that was typed and erased before the page wrote it (hearsay-tools/cezarion#1710)', async () => {
    let navigate!: ReturnType<typeof useNavigate>
    function Navigator() { navigate = useNavigate(); return null }
    fetchMock.mockImplementation(async () => json([run({ title: 'Needle' }), run({ id: 'r2', title: 'Haystack' })]))
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter><SidebarOriginProvider><Navigator /><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    const box = await screen.findByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement
    fireEvent.change(box, { target: { value: 'Needle' } })
    fireEvent.change(box, { target: { value: '' } })
    act(() => { void navigate({ search: '?q=Needle' }) })
    await waitFor(() => expect(box.value).toBe('Needle'))
  })

  it('drops a search still waiting for its debounce when the sidebar opens one section', async () => {
    let navigate!: ReturnType<typeof useNavigate>
    let search = ''
    function Navigator() { navigate = useNavigate(); search = useLocation().search; return null }
    fetchMock.mockImplementation(async () => json([run({ id: 'f1', title: 'Alpha' }), run({ id: 'f2', title: 'Beta' })]))
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter><SidebarOriginProvider><Navigator /><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    const box = await screen.findByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement
    vi.useFakeTimers()
    try {
      fireEvent.change(box, { target: { value: 'matches nothing' } })
      // The sidebar's "2 of 2" link, followed before the 250 ms search debounce fires.
      act(() => { void navigate('/?origin=direct&section=finished') })
      act(() => vi.advanceTimersByTime(250))
      expect(search).toBe('?origin=direct')
      expect(box.value).toBe('')
      expect(screen.queryAllByText('Alpha').length).toBeGreaterThan(0)
      expect(screen.queryAllByText('Beta').length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
      // The link saved folds for this list; later tests start with every group open.
      localStorage.clear()
    }
  })

  it('keeps a cleared search when the real debounced writer lands late (hearsay-tools/cezarion#2081)', async () => {
    // Hold the router commit, not the writer callback: the input must recognise the real
    // writer's echo after another keystroke. CI run 40763004045 attempt 1, job 123079799508
    // captured the archived view with q=done restored after Backspace.
    fetchMock.mockImplementation(async () => json([]))
    const navigator = { createHref: createPath, go: vi.fn(), push: vi.fn(), replace: vi.fn() }
    type Location = ComponentProps<typeof Router>['location']
    const client = createQueryClient()
    const tree = (location: Location, state?: unknown) => (
      <QueryClientProvider client={client}>
        <Router location={typeof location === 'string' ? location : { ...location, state }}
          navigator={navigator} navigationType={NavigationType.Replace}>
          <SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider>
        </Router>
      </QueryClientProvider>
    )
    const { rerender } = render(tree('/?archived=1'))
    const box = await screen.findByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement
    vi.useFakeTimers()
    try {
      fireEvent.change(box, { target: { value: 'Needle' } })
      act(() => vi.advanceTimersByTime(250))
      expect(navigator.replace).toHaveBeenCalledTimes(1)
      const [destination, state] = navigator.replace.mock.calls[0]!
      expect(destination.search).toBe('?archived=1&q=Needle')
      fireEvent.change(box, { target: { value: '' } })
      rerender(tree({ ...destination, key: 'late-query' }, state))
      expect(box.value).toBe('')
      expect(overviewTab('archived').getAttribute('aria-pressed')).toBe('true')
      act(() => vi.advanceTimersByTime(250))
      expect(navigator.replace).toHaveBeenCalledTimes(2)
      expect(navigator.replace.mock.calls[1]![0].search).toBe('?archived=1')
      // An external link still wins over the cleared input.
      rerender(tree({ pathname: '/', search: '?archived=1&q=Haystack', key: 'external' }))
      expect(box.value).toBe('Haystack')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the archived pages when the window is full, and pages older ones in (#864)', { timeout: 30_000 }, async () => {
    const window = Array.from({ length: 200 }, (_, i) => run({ id: `win-${i}`, archived: true, createdAt: ago(1_000_000 + i * 1000) }))
    const asked: string[] = []
    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      asked.push(url)
      if (url === '/api/v1/run-summaries?archived=recent') return json(window)
      if (url === '/api/v1/run-summaries/archived?limit=200') return json({ runs: window, nextCursor: 'c1', total: 201 })
      if (url === '/api/v1/run-summaries/archived?before=c1&limit=200') {
        return json({ runs: [run({ id: 'oldest', archived: true, createdAt: ago(9_000_000) })], nextCursor: null, total: 201 })
      }
      return json([])
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(overviewTab('archived').textContent).toBe('Archived · 200+'))
    // The Finished tab never asks for archived pages.
    expect(asked.some((url) => url.includes('/run-summaries/archived'))).toBe(false)
    fireEvent.click(overviewTab('archived'))
    await waitFor(() => expect(overviewTab('archived').textContent).toBe('Archived · 201'))
    fireEvent.click(await screen.findByRole('button', { name: 'Show older archived' }))
    await waitFor(() => expect(tableRow('oldest')).not.toBeNull())
    expect(screen.queryByRole('button', { name: 'Show older archived' })).toBeNull()
  })

  it('renders server-projected row labels on older archived pages without calling GET /automations (hearsay-tools/squawk#5460)', { timeout: 30_000 }, async () => {
    const window = Array.from({ length: 200 }, (_, i) => run({ id: `win-${i}`, archived: true, createdAt: ago(1_000_000 + i * 1000) }))
    const older = {
      ...run({ id: 'older-auto', archived: true, createdAt: ago(9_000_000) }),
      cockpitRowLabels: [{ id: 'automation', text: 'Nightly sweep', icon: 'zap', title: 'Automation: Nightly sweep', sidebarMark: true }],
    }
    const asked: string[] = []
    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      asked.push(url)
      if (url === '/api/v1/health') return json({ ...makeHealthResponse('boot'), capabilities: { automations: true } })
      if (url === '/api/v1/run-summaries?archived=recent') return json(window)
      if (url === '/api/v1/run-summaries/archived?limit=200') return json({ runs: window, nextCursor: 'c1', total: 201 })
      if (url === '/api/v1/run-summaries/archived?before=c1&limit=200') return json({ runs: [older], nextCursor: null, total: 201 })
      return json([])
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/?archived=1']}><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(overviewTab('archived').textContent).toBe('Archived · 201'))
    fireEvent.click(await screen.findByRole('button', { name: 'Show older archived' }))
    await waitFor(() => expect(tableRow('older-auto')).not.toBeNull())
    await waitFor(() => expect(tableRow('older-auto')!.textContent).toContain('Nightly sweep'))
    expect(asked.some((url) => url.includes('/automations'))).toBe(false)
  })

  it('keeps a tab switched while the typed search is still on its way to the URL (hearsay-tools/cezarion#1616)', async () => {
    renderApp([run({ id: 'act', title: 'Needle act', status: RUN_STATUS.done }), run({ id: 'arc', title: 'Needle arc', status: RUN_STATUS.done, archived: true })])
    await waitFor(() => expect(tableRow('act')).not.toBeNull())
    vi.useFakeTimers()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'Needle' } })
    fireEvent.click(overviewTab('archived'))
    expect(overviewTab('archived').getAttribute('aria-pressed')).toBe('true')
    // The search reaches the URL after its debounce; that write must not restore the old view,
    // not even for one render.
    const seen: (string | null)[] = []
    const observer = new MutationObserver(() => seen.push(overviewTab('archived').getAttribute('aria-pressed')))
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] })
    await act(() => vi.advanceTimersByTimeAsync(800))
    observer.disconnect()
    expect(seen.filter((pressed) => pressed !== 'true')).toEqual([])
    expect(overviewTab('archived').getAttribute('aria-pressed')).toBe('true')
    expect(tableRow('arc')).not.toBeNull()
  })

  it('keeps the sidebar origin filter and the table Finished/Archived tabs independent', async () => {
    renderApp([
      run({ id: 'act', status: RUN_STATUS.done, pinned: true }),
      run({ id: 'arc', status: RUN_STATUS.done, archived: true }),
      { ...run({ id: 'auto', status: RUN_STATUS.done, pinned: true }), automationId: 'auto-1', cockpitFilters: ['automations'] },
    ])
    await waitFor(() => expect(tableRow('act')).not.toBeNull())
    await waitFor(() => expect(sidebarFilter()).not.toBeNull())
    // Both lists hold every unarchived task, automation-created ones included.
    expect(sidebarRow('act')).not.toBeNull()
    expect(sidebarRow('auto')).not.toBeNull()
    expect(tableRow('auto')).not.toBeNull()
    expect(overviewTab('active').getAttribute('aria-pressed')).toBe('true')
    expect(sidebarFilter().dataset.origin).toBe('all')

    fireEvent.click(overviewTab('archived'))
    expect(overviewTab('archived').getAttribute('aria-pressed')).toBe('true')
    expect(sidebarFilter().dataset.origin).toBe('all')
    expect(tableRow('arc')).not.toBeNull()
    expect(tableRow('act')).toBeNull()
    expect(sidebarRow('act')).not.toBeNull()
    expect(sidebarRow('arc')).toBeNull()

    await pickSidebarOrigin('automations')
    expect(overviewTab('archived').getAttribute('aria-pressed')).toBe('true')
    expect(tableRow('arc')).not.toBeNull()
    expect(tableRow('act')).toBeNull()
    expect(sidebarRow('auto')).not.toBeNull()
    expect(sidebarRow('act')).toBeNull()
    expect(sidebarRow('arc')).toBeNull()

    await pickSidebarOrigin('direct')
    expect(overviewTab('archived').getAttribute('aria-pressed')).toBe('true')
    expect(tableRow('arc')).not.toBeNull()
    expect(sidebarRow('act')).not.toBeNull()
    expect(sidebarRow('auto')).toBeNull()
    localStorage.clear()
  })

  it('mounts the Finished/Archived tabs with the project name already before them (hearsay-tools/squawk#4433)', async () => {
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    let releaseProjects!: () => void
    const projectsHeld = new Promise<void>((resolve) => { releaseProjects = resolve })
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return json([run({ id: 'act', status: RUN_STATUS.done })])
      if (url === '/api/v1/health') return json({ ...makeHealthResponse('boot'), bootProject: 'boot', capabilities: { automations: true } })
      if (url === '/api/v1/projects') {
        await projectsHeld
        return json({
          projects: [{ id: 'boot', name: 'Alpha', root: '/alpha', addedAt: '2026-07-01T00:00:00.000Z', lastOpenedAt: '2026-07-20T12:00:00.000Z', source: 'local', status: 'ok' }],
          bootProject: 'boot',
          projectsDir: '/projects',
        })
      }
      return json([])
    })
    // Record each header state the tabs ever showed in: a tab painted before the name would move.
    const shown = new Set<string>()
    const observer = new MutationObserver(() => {
      if (overviewTab('archived')) shown.add(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent ?? 'no name')
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    try {
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
        </QueryClientProvider>,
      )
      await waitFor(() => expect(tableRow('act')).not.toBeNull())
      expect(document.querySelector('[data-slot="tasks-header-status"]')?.getAttribute('aria-busy')).toBe('true')
      expect(overviewTab('archived')).toBeNull()
      releaseProjects()
      await waitFor(() => expect(overviewTab('archived')).not.toBeNull())
      await waitFor(() => expect(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent).toBe('Hangar · Alpha'))
      expect([...shown]).toEqual(['Hangar · Alpha'])
      expect(document.querySelector('h1')?.textContent).toBe('Finished')
    } finally { observer.disconnect() }
  })

  it('mounts the origin chips with the Automations chip already among them (hearsay-tools/squawk#5177)', async () => {
    let releaseHealth!: () => void
    const healthHeld = new Promise<void>((resolve) => { releaseHealth = resolve })
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return json([run({ id: 'act', status: RUN_STATUS.done })])
      if (url === '/api/v1/health') {
        await healthHeld
        return json({ ...makeHealthResponse('boot'), bootProject: 'boot', capabilities: { automations: true }, cockpitTaskFilters: [AUTOMATIONS_FILTER] })
      }
      if (url === '/api/v1/projects') return json({ projects: [], bootProject: 'boot', projectsDir: '/projects' })
      return json([])
    })
    // Every chip set the page ever showed: a chip that lands later moves the ones after the search.
    const shown = new Set<string>()
    const chips = () => [...document.querySelectorAll('[data-slot="origin-filter"] [data-origin]')].map((chip) => (chip as HTMLElement).dataset.origin).join(',')
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-slot="origin-filter"]')) shown.add(chips())
    })
    observer.observe(document.body, { childList: true, subtree: true })
    try {
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
        </QueryClientProvider>,
      )
      await waitFor(() => expect(tableRow('act')).not.toBeNull())
      expect(document.querySelector('[data-slot="origin-filter"]')).toBeNull()
      await act(async () => { releaseHealth() })
      await waitFor(() => expect(chips()).toBe('all,direct,automations'))
      expect([...shown]).toEqual(['all,direct,automations'])
    } finally { observer.disconnect() }
  })

  it('keeps the origin strip hidden and coerces a saved origin URL to all when health fails or reports no filters (hearsay-tools/squawk#5459)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return json([run({ id: 'act', status: RUN_STATUS.done })])
      if (url === '/api/v1/health') return json({ error: 'health unreadable' }, 500)
      if (url === '/api/v1/projects') return json({ projects: [], bootProject: 'boot', projectsDir: '/projects' })
      return json([])
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/?origin=automations']}><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(tableRow('act')).not.toBeNull())
    expect(document.querySelector('[data-slot="origin-filter"]')).toBeNull()
  })

  it.each([
    ['a registry that fails and then never answers its retry', 'failing'],
    ['a registry without this project', 'unnamed'],
    ['a registry that never answers', 'silent'],
  ] as const)('still mounts the Finished/Archived tabs, without a name, for %s (hearsay-tools/squawk#4433)', async (_case, registry) => {
    let projectCalls = 0
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return json([run({ id: 'act', status: RUN_STATUS.done })])
      if (url === '/api/v1/health') return json({ ...makeHealthResponse('boot'), bootProject: 'boot', capabilities: { automations: true } })
      if (url === '/api/v1/projects') {
        projectCalls += 1
        if (registry === 'unnamed') return json({ projects: [], bootProject: 'other', projectsDir: '/projects' })
        if (registry === 'silent') return new Promise<Response>(() => undefined)
        // The first attempt fails; the retry hangs, as a stalled server would.
        return projectCalls === 1 ? json({ error: 'registry unreadable' }, 500) : new Promise<Response>(() => undefined)
      }
      return json([])
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    // bound: a silent registry holds the tabs for the header's 1 s scope wait.
    await waitFor(() => expect(overviewTab('archived')).not.toBeNull(), { timeout: 5_000 })
    expect(overviewTab('active')).not.toBeNull()
    expect(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent).toBe('Hangar')
  })

  it('keeps tabs that mounted after a failed registry answer in place when the retry brings the name (hearsay-tools/squawk#4433)', async () => {
    let projectCalls = 0
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return json([run({ id: 'act', status: RUN_STATUS.done })])
      if (url === '/api/v1/health') return json({ ...makeHealthResponse('boot'), bootProject: 'boot', capabilities: { automations: true } })
      if (url === '/api/v1/projects') {
        projectCalls += 1
        if (projectCalls === 1) return json({ error: 'registry unreadable' }, 500)
        return json({ projects: [{ id: 'boot', name: 'Alpha', root: '/alpha', addedAt: 'added', lastOpenedAt: 'opened', source: 'local', status: 'ok' }], bootProject: 'boot', projectsDir: '/projects' })
      }
      return json([])
    })
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter><SidebarOriginProvider><ProjectFinishedRoute /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(overviewTab('archived')).not.toBeNull())
    expect(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent).toBe('Hangar')
    // bound: TanStack's one retry waits 1 s before it asks again.
    await waitFor(() => expect(client.getQueryData(workspaceQueryKeys.projects)).toBeDefined(), { timeout: 5_000 })
    await act(async () => undefined)
    expect(overviewTab('archived')).not.toBeNull()
    // A name inserted before mounted tabs would move them under a tap.
    expect(document.querySelector('[data-slot="page-shell-header-eyebrow"]')?.textContent).toBe('Hangar')
  })

  it('adopts persisted workspace choices, updates optimistically, and reloads the server answer', async () => {
    let workspaceState = {
      taskTable: {
        expandedColumns: { branch: false },
        futureSibling: 'preserve',
      },
    }
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/workspace/ui-state') {
        if (init?.method === 'PUT') {
          workspaceState = { ...workspaceState, ...JSON.parse(String(init.body)) }
        }
        return json(workspaceState)
      }
      if (url === '/api/v1/run-summaries') return json([run({ id: 'persisted', branch: 'feat/persisted' })])
      return json({})
    })

    const first = render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <SidebarOriginProvider>
            <ProjectFinishedRoute />
          </SidebarOriginProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Columns' }))
    fireEvent.click(screen.getByRole('button', { name: 'Resource columns' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    const restore = await screen.findByRole('button', { name: 'Expand Branch column', pressed: false })
    restore.focus()
    fireEvent.click(restore)
    const fold = await screen.findByRole('button', { name: 'Fold Branch column', pressed: true })
    expect(document.activeElement).toBe(fold)
    const put = await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([path, options]) => String(path) === '/api/v1/workspace/ui-state' && options?.method === 'PUT',
      )
      if (!call) throw new Error('workspace PUT missing')
      return call
    })
    expect(JSON.parse(String(put[1]?.body))).toEqual({
      taskTable: {
        expandedColumns: { branch: true },
        futureSibling: 'preserve',
      },
    })
    expect(put[1]?.keepalive).toBe(true)

    first.unmount()
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <SidebarOriginProvider>
            <ProjectFinishedRoute />
          </SidebarOriginProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Columns' }))
    fireEvent.click(screen.getByRole('button', { name: 'Resource columns' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(await screen.findByRole('button', { name: 'Fold Branch column', pressed: true })).not.toBeNull()
  })

  it('posts to /api/v1/runs/archive-finished and refetches the authoritative list', async () => {
    renderApp([run({ id: 'd1', status: RUN_STATUS.done })])
    fireEvent.click(await screen.findByRole('button', { name: /Archive read results/ }))

    await waitFor(() => {
      const posted = fetchMock.mock.calls.find(([path]) => String(path) === '/api/v1/runs/archive-finished')
      expect(posted?.[1]?.method).toBe('POST')
      expect(JSON.parse(String(posted?.[1]?.body))).toEqual({ ids: ['d1'] })
    })
    // The doctrine: after the mutation, ask the endpoint again rather than trusting the cache.
    await waitFor(() => {
      const listFetches = fetchMock.mock.calls.filter(([path]) => String(path) === '/api/v1/run-summaries?archived=recent')
      expect(listFetches.length).toBeGreaterThan(1)
    })
  })

  it('archives a finished phone card with a swipe through the sidebar row archive, with Undo', async () => {
    // Below md: the list renders cards, and a finished card swipes.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }))
    fetchMock.mockImplementation(async (input) => {
      const url = String(input).replace('?archived=recent', '')
      if (url === '/api/v1/run-summaries') return json([run({ id: 'd1', title: 'Swipe me', status: RUN_STATUS.done })])
      if (url.endsWith('/runs/d1/archive')) return json({ ok: true })
      return json([])
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter><SidebarOriginProvider><ProjectFinishedRoute /><Toaster /></SidebarOriginProvider></MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(document.querySelector('[data-slot="task-card"][data-run-id="d1"]')).not.toBeNull())
    const card = document.querySelector('[data-slot="task-card"][data-run-id="d1"]')!
    fireEvent.pointerDown(card, { pointerId: 1, clientX: 300, clientY: 40, button: 0 })
    fireEvent.pointerMove(card, { pointerId: 1, clientX: 288, clientY: 40 })
    fireEvent.pointerMove(card, { pointerId: 1, clientX: 50, clientY: 40 })
    fireEvent.pointerUp(card, { pointerId: 1, clientX: 50, clientY: 40 })
    await waitFor(() => {
      const posted = fetchMock.mock.calls.find(([path]) => String(path).endsWith('/runs/d1/archive'))
      expect(posted?.[1]?.method).toBe('POST')
      expect(JSON.parse(String(posted?.[1]?.body))).toEqual({ archived: true })
    })
    expect(await screen.findByText('Archived "Swipe me"')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Undo' })).not.toBeNull()
  })

  it('keeps query and rows on archive failure and exposes a retryable action', async () => {
    const rows = [run({ id: 'failure', title: 'Keep me' })]
    renderApp(rows)
    await waitFor(() => expect(tableRow('failure')).not.toBeNull())
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'Keep' } })
    fetchMock.mockImplementation(async input => String(input).replace('?archived=recent', '').endsWith('archive-finished')
      ? json({ error: 'Archive unavailable. Try again.' }, 503)
      : json(String(input).includes('/run-summaries') ? rows : []))
    fireEvent.click(screen.getByRole('button', { name: 'Archive read results 1' }))
    expect(await screen.findByText(/Archive unavailable. Try again./)).not.toBeNull()
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/run-summaries')).length).toBeGreaterThan(1))
    expect(tableRow('failure')).not.toBeNull()
    expect((screen.getByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement).value).toBe('Keep')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Archive read results 1' }).hasAttribute('disabled')).toBe(false))
  })

  it('PATCHes a table rename to /api/v1/runs/:id and refetches the authoritative list', async () => {
    renderApp([run({ id: 'rn1', title: 'Old name', status: RUN_STATUS.done })])
    await waitFor(() => expect(tableRow('rn1')).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Columns' }))
    fireEvent.click(screen.getByRole('button', { name: 'Resource columns' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.click(within(tableRow('rn1') as HTMLElement).getByRole('button', { name: 'Rename task' }))
    const input = within(tableRow('rn1') as HTMLElement).getByLabelText('Task title')
    fireEvent.change(input, { target: { value: 'New name' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => {
      const patched = fetchMock.mock.calls.find(([path]) => String(path) === '/api/v1/runs/rn1')
      expect(patched?.[1]?.method).toBe('PATCH')
      expect(JSON.parse(String(patched?.[1]?.body))).toEqual({ title: 'New name' })
    })
    // Same doctrine as archive: the endpoint's answer is the truth — refetch, don't trust.
    await waitFor(() => {
      const listFetches = fetchMock.mock.calls.filter(([path]) => String(path) === '/api/v1/run-summaries?archived=recent')
      expect(listFetches.length).toBeGreaterThan(1)
    })
  })
})

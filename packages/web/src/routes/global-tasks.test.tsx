import { chooseAction, viewLink, archiveTotal } from './hangar.testkit'
import {
  RUN_STATUS,
  STEP_KIND,
  STEP_STATUS,
} from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import {
  WAIT_KIND,
} from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ProjectListEntry, RunIndexEntry } from '@open-mercato/cezar-api-client'
import { SidebarOriginProvider, useSidebarOrigin } from '@/components/sidebar-origin-filter'
import { workspaceQueryKeys } from '@/api/queries'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { answerFromRoutes, jsonResponse, type FetchRoute } from '@/test/fetch-routes'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'

import { WorkspaceFinishedRoute } from './global-tasks'
import { resolveConflictsPrompt } from './task-thread/run-actions'

/**
 * The global Tasks page, wired to stubbed `/api/v1/projects` + `/api/v1/workspace/runs-index`.
 *
 * The behaviors worth a DOM test rather than a unit one: the rows link into each task's OWN
 * project (this page renders outside every scope, so a scoped link would silently point at the
 * wrong repo), the tag chips are a real multi-select, and the truncation notice is not silent.
 */

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const PROJECTS: ProjectListEntry[] = [
  {
    id: 'api',
    name: 'API',
    root: '/repos/api',
    addedAt: '2026-07-01T10:00:00Z',
    lastOpenedAt: '2026-07-01T10:00:00Z',
    source: 'local',
    status: 'ok',
    tags: ['storefront'],
    repoUrl: 'https://github.com/acme/api',
  },
  {
    id: 'web',
    name: 'Web',
    repoUrl: 'https://github.com/acme/web',
    root: '/repos/web',
    addedAt: '2026-07-01T10:00:00Z',
    lastOpenedAt: '2026-07-01T10:00:00Z',
    source: 'local',
    status: 'ok',
    tags: ['storefront'],
  },
  {
    id: 'infra',
    name: 'Infra',
    root: '/repos/infra',
    addedAt: '2026-07-01T10:00:00Z',
    lastOpenedAt: '2026-07-01T10:00:00Z',
    source: 'local',
    status: 'ok',
  },
]

const RUNS: RunIndexEntry[] = ([
  {
    projectId: 'api',
    id: 'a1',
    title: 'Add checkout endpoint',
    status: RUN_STATUS.done,
    createdAt: '2026-07-14T09:00:00Z',
    archived: false,
    workflow: 'quick-task',
    workflowLabel: 'quick-task',
    tokensUsed: 0,
    branch: 'feat/checkout',
    // Several at once: opened on an issue, about one PR, having created another.
    pullRequestUrl: 'https://github.com/acme/api/pull/42',
    referencedPullRequestUrl: 'https://github.com/acme/api/pull/40',
    referencedIssueUrl: 'https://github.com/acme/api/issues/12',
    markerRefs: { pr: 40, issue: 12 },
  },
  {
    projectId: 'web',
    id: 'w1',
    title: 'Checkout page',
    status: RUN_STATUS.done,
    createdAt: '2026-07-14T10:00:00Z',
    archived: false,
    workflow: 'plan-first',
    workflowLabel: 'plan-first',
    tokensUsed: 0,
    issueNumber: 7,
    referencedIssueUrl: 'https://github.com/acme/web/issues/7',
  },
  {
    projectId: 'infra',
    id: 'i1',
    title: 'Bump the runner',
    status: RUN_STATUS.done,
    createdAt: '2026-07-14T08:00:00Z',
    archived: false,
    workflow: 'quick-task',
    workflowLabel: 'quick-task',
    tokensUsed: 0,
  },
] satisfies RunIndexEntry[]).map(run => ({ ...run, finishedAt: run.createdAt, seenAt: run.createdAt }))

let sent: { method: string; path: string; body?: unknown }[] = []

/** What a route sees of one request: the logged `path` is its `url`. */
type MockRequest = { method: string; url: string; body?: unknown }

/** The mock's index: what the next runs-index read answers. A read receipt or an archive replaces `rows`. */
type MockIndex = { rows: RunIndexEntry[] }

function stubFetch({
  runs = RUNS,
  projects = PROJECTS,
  truncated = [] as string[],
  indexStatus = 200,
  projectsStatus = 200,
  projectsAnswer,
  archiveStatus = 200,
  costMetrics = true,
  refStatus,
  indexStatuses,
  automations,
}: {
  runs?: RunIndexEntry[]
  projects?: ProjectListEntry[]
  truncated?: string[]
  indexStatus?: number
  projectsStatus?: number
  /** Holds the registry's answer until it resolves. */
  projectsAnswer?: Promise<void>
  archiveStatus?: number
  costMetrics?: boolean
  /** Per-project chip status, as the forge would answer it. Absent = the forge is unreachable,
   *  which is the only honest default here: no `gh`, no statuses, neutral chips. */
  refStatus?: Record<
    string,
    { prs?: Record<number, string>; issues?: Record<number, string>; conflicts?: number[] }
  >
  /** What the runs-index itself already knew — the free, no-round-trip path. */
  indexStatuses?: Record<string, { prs: Record<number, string>; issues: Record<number, string>; conflicts?: number[] }>
  /** Per-project automation definitions; set, the host also reports automations on (#1616). */
  automations?: Record<string, { id: string; name: string }[]>
} = {}) {
  sent = []
  seenAt = undefined
  // Stateful, like the real server: an archive really flips the flag, so the invalidation
  // refetch answers with the moved row rather than putting the old one back.
  const index: MockIndex = { rows: runs.map((run) => ({ ...run })) }
  let workspaceUiState: Record<string, unknown> = { taskTable: { expandedColumns: {} } }
  // Tried in order; a route without a method answers every method.
  const routes: FetchRoute<MockRequest>[] = [
    {
      method: 'GET',
      path: '/api/v1/runners',
      respond: () => jsonResponse(RUNNERS_RESPONSE),
    },
    {
      method: 'GET',
      path: '/api/v1/workspace/ui-state',
      respond: () => jsonResponse(workspaceUiState),
    },
    {
      method: 'PUT',
      path: '/api/v1/workspace/ui-state',
      respond: ({ body }) => {
        workspaceUiState = { ...workspaceUiState, ...(body as Record<string, unknown>) }
        return jsonResponse(workspaceUiState)
      },
    },
    // The FULL record, which this page's index row deliberately is not: the conflict panel's
    // action fetches it (per project, on open) to learn whether the task can be spoken to.
    { method: 'GET', path: /^\/api\/v1\/p\/([^/]+)\/runs\/([^/]+)$/, respond: (_request, match) => runDetail(index, match!) },
    // The automation definitions per project the origin line reads (#1616): 409 while a project
    // has none, as with automations off.
    {
      method: 'GET',
      path: /^\/api\/v1\/p\/([^/]+)\/automations(?:\?|$)/,
      respond: (_request, match) => automationDefinitions(automations?.[match![1]!]),
    },
    // The host's own answers: its connected provider, and the capability slice this page reads.
    {
      path: '/api/v1/providers/status',
      respond: () => jsonResponse({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] }),
    },
    // Only the slices `usageMetricVisibility` and the automation-name lookup read.
    {
      path: '/api/v1/health',
      respond: () =>
        jsonResponse({
          ...makeHealthResponse('api'),
          capabilities: { costMetrics, tokenUsageMetrics: true, automations: automations !== undefined },
          ...(automations !== undefined
            ? { cockpitTaskFilters: [{ id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 }] }
            : {}),
        }),
    },
    { method: 'POST', path: /^\/api\/v1\/p\/([^/]+)\/runs\/([^/]+)\/continue$/, respond: () => jsonResponse({ ok: true }) },
    { path: '/api/v1/projects', respond: async () => {
      await projectsAnswer
      return projectsStatus === 200
        ? jsonResponse({ projects, bootProject: 'api', projectsDir: '/repos' }) : jsonResponse({ error: 'registry unreadable' }, projectsStatus)
    } },
    {
      path: '/api/v1/workspace/runs-index',
      respond: () => {
        if (indexStatus !== 200) return jsonResponse({ error: 'workspace unreadable' }, indexStatus)
        return jsonResponse({
          runs: index.rows.map((run) => (seenAt === undefined ? run : { ...run, seenAt })),
          perProjectLimit: 200,
          truncated,
          // Statuses the server already had, riding along with the rows — see `indexedStatuses`.
          referenceStatuses: indexStatuses ?? {},
          generation: 'g1',
          eventSeq: 1,
        })
      },
    },
    {
      path: /^\/api\/v1\/p\/([^/]+)\/github\/ref-status/,
      respond: (_request, match) => {
        const answer = refStatus?.[match![1]!]
        // `recheckAfterMs` is the server's call on when to ask again — part of the shape, so the
        // fixture carries it.
        if (!answer) return jsonResponse({ available: false, reason: 'gh CLI not found', recheckAfterMs: 300_000 })
        return jsonResponse({
          available: true,
          prs: answer.prs ?? {},
          issues: answer.issues ?? {},
          ...(answer.conflicts ? { conflicts: answer.conflicts } : {}),
          recheckAfterMs: null,
        })
      },
    },
    {
      method: 'POST',
      path: /^\/api\/v1\/p\/([^/]+)\/runs\/([^/]+)\/(read|unread)$/,
      respond: (_request, match) => markReceipt(index, match!),
    },
    {
      method: 'POST',
      path: /^\/api\/v1\/p\/([^/]+)\/runs\/([^/]+)\/archive$/,
      respond: ({ body }, match) => setArchived(index, archiveStatus, match!, body),
    },
    {
      method: 'POST',
      path: /^\/api\/v1\/p\/([^/]+)\/runs\/([^/]+)\/pin$/,
      respond: ({ body }, match) => {
        const [, projectId, id] = match!
        const pinned = (body as { pinned: boolean }).pinned
        index.rows = index.rows.map((run) =>
          run.projectId === projectId && run.id === id ? { ...run, pinned } : run,
        )
        return jsonResponse(index.rows.find((run) => run.projectId === projectId && run.id === id))
      },
    },
    {
      method: 'POST',
      path: /^\/api\/v1\/p\/([^/]+)\/runs\/archive-finished$/,
      respond: ({ body }, match) => {
        const [, projectId] = match!
        const ids = (body as { results: { id: string }[] }).results.map(({ id }) => id)
        let archived = 0
        index.rows = index.rows.map((run) => {
          if (run.projectId === projectId && ids.includes(run.id) && !run.archived && (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled')) {
            archived += 1
            return { ...run, archived: true }
          }
          return run
        })
        return jsonResponse({ archived, ids, pinnedIds: [], receipts: Object.fromEntries(ids.map(id => [id, `receipt-${id}`])), skipped: [] })
      },
    },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input)
      const method = init.method ?? 'GET'
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body))
      sent.push({ method, path, body })
      return answerFromRoutes(routes, { method, url: path, body }, (request) =>
        jsonResponse({ error: `unexpected ${request.url}` }, 404),
      )
    }),
  )
}

/** The FULL record of one run, or 404 when the index has no such row. */
function runDetail(index: MockIndex, detail: RegExpExecArray): Response {
  const [, projectId, id] = detail
  const found = index.rows.find((run) => run.projectId === projectId && run.id === id)
  if (!found) return jsonResponse({ error: 'not found' }, 404)
  return jsonResponse({ ...found, task: found.title, tokensUsed: 0, steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 'sess-1' }] })
}

/** A project's automation definitions; 409 while it has none, as with automations off. */
function automationDefinitions(list: { id: string; name: string }[] | undefined): Response {
  if (!list) return jsonResponse({ error: 'automations are off' }, 409)
  return jsonResponse({ available: true, timeZone: 'UTC', scheduler: { state: 'idle' }, automations: list.map((entry) => ({ ...entry, counts: {} })) })
}

/** A read receipt: `read` stamps `seenAt`, `unread` drops it. It answers with the row, by id. */
function markReceipt(index: MockIndex, receipt: RegExpExecArray): Response {
  const [, projectId, id, route] = receipt
  index.rows = index.rows.map((run) => {
    if (run.projectId !== projectId || run.id !== id) return run
    if (route === 'unread') {
      const { seenAt: _dropped, ...rest } = run
      return rest
    }
    return { ...run, seenAt: '2026-07-14T12:00:00Z' }
  })
  return jsonResponse(index.rows.find((run) => run.id === id))
}

/** An archive request: refused with `archiveStatus` unless 200, else it sets the run's flag. */
function setArchived(index: MockIndex, archiveStatus: number, archive: RegExpExecArray, body: unknown): Response {
  if (archiveStatus !== 200) return jsonResponse({ error: 'still running' }, archiveStatus)
  const [, projectId, id] = archive
  const archived = (body as { archived: boolean }).archived
  index.rows = index.rows.map((run) =>
    run.projectId === projectId && run.id === id ? { ...run, archived } : run,
  )
  return jsonResponse(index.rows.find((run) => run.id === id))
}

function stubArchive(options: Parameters<typeof stubFetch>[0] = {}) {
  stubFetch({ ...options, runs: (options.runs ?? RUNS).map(run => ({ ...run, archived: true })) })
}

function renderPage(client = createQueryClient(), entry = '/finished') {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <SidebarOriginProvider>
          <WorkspaceFinishedRoute />
          <Toaster />
          <LocationProbe />
        </SidebarOriginProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** Makes the URL assertable — the filters ARE the URL, so this is the state under test. */
function LocationProbe() {
  const location = useLocation()
  return <span data-testid="search">{location.search}</span>
}

const search = () => screen.getByTestId('search').textContent ?? ''

/** Reads the sidebar's origin filter — the table must not write it. */
function SharedViewProbe() {
  const [origin] = useSidebarOrigin()
  return <span data-testid="shared-view">{origin}</span>
}

/** Set by the receipt test: what the index answers as `seenAt` on its NEXT read. */
let seenAt: string | undefined

const unreadMarkers = () => document.querySelectorAll('[data-slot="hangar-result-frame"][data-run-id], [data-slot="hangar-result-row"][data-run-id]')

const rowIds = () =>
  [...document.querySelectorAll('[data-slot="global-task-row"], [data-slot="hangar-read-row"]')].map(
    (row) => row.getAttribute('data-run-id') ?? '',
  )

describe('global tasks page', () => {
it('mounts row actions inside the Usage telemetry popover only when opened', async () => {
  stubArchive()
  renderPage(createQueryClient(), '/finished?archived=1')
  await screen.findByText('Bump the runner')
  const row = document.querySelector('[data-slot="global-task-row"][data-run-id="i1"]')!
  expect(document.querySelector('[data-slot="task-telemetry-popover"]')).toBeNull()
  const trigger = within(row as HTMLElement).getByRole('button', { name: 'Usage and telemetry for Bump the runner' })
  fireEvent.click(trigger)
  const popover = document.querySelector('[data-slot="task-telemetry-popover"]') as HTMLElement
  expect(popover.querySelector('[data-action="unarchive-run"]')).not.toBeNull()
  fireEvent.click(trigger)
  expect(document.querySelector('[data-slot="task-telemetry-popover"]')).toBeNull()
})

  it('lists every project’s tasks and links each into its OWN project', async () => {
    stubFetch()
    renderPage()

    await screen.findByText('Add checkout endpoint')
    expect(rowIds()).toEqual(['w1', 'a1', 'i1'])
    // The whole reason this page cannot use the scope-aware Link: each row leaves for a
    // different project.
    expect(screen.getByRole('link', { name: /Add checkout endpoint/ }).getAttribute('href')).toBe(
      '/p/api/tasks/a1',
    )
    expect(screen.getByRole('link', { name: /Checkout page/ }).getAttribute('href')).toBe(
      '/p/web/tasks/w1',
    )
  })

  it('filters by tag across projects, and toggles back off', async () => {
    stubFetch()
    renderPage()
    await screen.findByText('Add checkout endpoint')

    const storefront = screen.getByRole('button', { name: /storefront/ })
    fireEvent.click(storefront)
    // One tag, two repos — which is the entire point of tagging connected repositories.
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1']))
    expect(storefront.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(storefront)
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1', 'i1']))
  })

  it('finds the repos nobody has tagged yet', async () => {
    stubFetch()
    renderPage()
    await screen.findByText('Add checkout endpoint')

    fireEvent.click(screen.getByRole('button', { name: /Untagged/ }))
    await waitFor(() => expect(rowIds()).toEqual(['i1']))
  })

  it('ORs two tag chips rather than intersecting them', async () => {
    stubFetch({
      projects: [
        { ...PROJECTS[0]!, tags: ['storefront'] },
        { ...PROJECTS[1]!, tags: ['frontend'] },
        PROJECTS[2]!,
      ],
    })
    renderPage()
    await screen.findByText('Add checkout endpoint')

    fireEvent.click(screen.getByRole('button', { name: /storefront/ }))
    fireEvent.click(screen.getByRole('button', { name: /frontend/ }))
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1']))
  })

  it('searches across title, project and branch', async () => {
    stubFetch()
    renderPage()
    await screen.findByText('Add checkout endpoint')

    const search = screen.getAllByLabelText('Search tasks across projects')[0]!
    fireEvent.change(search, { target: { value: 'web checkout' } })
    await waitFor(() => expect(rowIds()).toEqual(['w1']))

    // The branch is searchable even when the row does not display it.
    expect(document.querySelector('[data-slot="hangar-read"]')!.textContent).not.toContain(
      'feat/checkout',
    )
    fireEvent.change(search, { target: { value: 'feat/checkout' } })
    await waitFor(() => expect(rowIds()).toEqual(['a1']))
  })

  it('groups by tag, fanning a task out under every tag its project carries', async () => {
    stubArchive({
      projects: [{ ...PROJECTS[0]!, tags: ['backend', 'storefront'] }, PROJECTS[1]!, PROJECTS[2]!],
    })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    fireEvent.click(within(screen.getByRole('group', { name: 'Group tasks by' })).getByText('Tag'))

    await waitFor(() => {
      const keys = [...document.querySelectorAll('[data-slot="task-group"]')].map((group) =>
        group.getAttribute('data-group-key'),
      )
      expect(keys).toEqual(['storefront', 'backend', ' untagged'])
    })
    // Every group keeps the same columns; only the first shows their names.
    expect([...document.querySelectorAll('[data-slot="task-table-head"]')].map((head) => head.classList.contains('sr-only'))).toEqual([false, true, true])
    const storefront = document.querySelector('[data-group-key="storefront"]')!
    expect(
      [...storefront.querySelectorAll('[data-slot="global-task-row"]')].map((row) =>
        row.getAttribute('data-run-id'),
      ),
    ).toEqual(['a1', 'w1'])
  })

  it('marks Reference auto-hidden in Columns when the visible tasks have no references', async () => {
    stubArchive({ runs: RUNS.filter((run) => run.id === 'i1') })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Bump the runner')
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }))
    const reference = screen.getByRole('checkbox', { name: /Reference/ }) as HTMLInputElement
    expect(reference.checked).toBe(false)
    expect(reference.disabled).toBe(true)
  })

  describe('filters live in the URL', () => {
    it('keeps grouping alone out of the filter badge and disclosure', async () => {
      stubArchive()
      renderPage(createQueryClient(), '/finished?group=project&archived=1')
      await screen.findByText('Add checkout endpoint')
      const toggle = screen.getByRole('button', { name: 'Filters' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(toggle.querySelector('[data-slot="filters-count"]')).toBeNull()
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(search()).toBe('?group=project&archived=1')
    })

    it('keeps the page scroll position when Filter opens above a visible row', async () => {
      stubFetch()
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter initialEntries={['/finished']}>
            <SidebarOriginProvider>
              <main data-slot="main"><WorkspaceFinishedRoute /></main>
            </SidebarOriginProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
      const item = (await screen.findByText('Checkout page')).closest<HTMLElement>('[data-task-item]')!
      const owner = screen.getByRole('main')
      const toggle = screen.getByRole('button', { name: 'Filter' })
      const expanded = () => toggle.getAttribute('aria-expanded')
      // jsdom has no layout. Opening the panel pushes the row down; scroll compensation would undo it.
      owner.scrollTop = 120
      owner.getBoundingClientRect = () => new DOMRect(0, 0, 600, 300)
      item.getBoundingClientRect = () => new DOMRect(0, 160 + (expanded() === 'true' ? 80 : 0) - owner.scrollTop, 600, 60)
      expect(expanded()).toBe('false')
      expect(item.getBoundingClientRect().top).toBe(40)
      fireEvent.click(toggle)
      expect(expanded()).toBe('true')
      expect(owner.contains(item)).toBe(true)
      expect(owner.scrollTop).toBe(120)
      expect(item.getBoundingClientRect().top).toBe(120)
    })

    it('keeps the facet panel behind a closed Filter toggle until something narrows the list', async () => {
      stubFetch()
      renderPage(createQueryClient(), '/finished')
      await screen.findByText('Add checkout endpoint')
      const toggle = screen.getByRole('button', { name: 'Filter' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(toggle.getAttribute('data-active')).toBe('false')
      expect(toggle.getAttribute('aria-controls')).toBe('global-tasks-filters')
      expect(document.querySelector('[data-route="global-finished"]')?.getAttribute('data-filter-details')).toBe('false')
      expect(toggle.querySelector('[data-slot="filters-count"]')).toBeNull()
    })

    it('opens and highlights Filter, with a count, when the URL restores a facet', async () => {
      stubFetch({ runs: RUNS.map((run) => (run.id === 'a1' ? { ...run, status: RUN_STATUS.failed } : run)) })
      renderPage(createQueryClient(), '/finished?status=failed&group=project')
      await screen.findByText('Add checkout endpoint')
      const toggle = screen.getByRole('button', { name: 'Filter' })
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      fireEvent.click(toggle)
      // Closed, it still counts the status filter, without the grouping.
      expect(toggle.getAttribute('data-active')).toBe('true')
      expect(toggle.querySelector('[data-slot="filters-count"]')?.textContent).toBe('1')
    })

    it('restores a filtered, grouped view from the query string alone', async () => {
      // The refresh case: a reload re-enters the route with only the URL to go on.
      stubArchive({ runs: RUNS.map((run) => (run.id === 'a1' ? { ...run, status: RUN_STATUS.failed } : run)) })
      renderPage(createQueryClient(), '/finished?tag=storefront&status=failed&group=tag&archived=1')
      await screen.findByText('Add checkout endpoint')

      expect(rowIds()).toEqual(['a1'])
      expect(
        screen.getByRole('button', { name: /storefront/ }).getAttribute('aria-pressed'),
      ).toBe('true')
      expect(
        within(screen.getByRole('group', { name: 'Group tasks by' }))
          .getByText('Tag')
          .getAttribute('aria-pressed'),
      ).toBe('true')
    })

    it('writes each facet into the URL as it is picked', async () => {
      stubArchive()
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')
      expect(search()).toBe('?archived=1')

      fireEvent.click(screen.getByRole('button', { name: /storefront/ }))
      await waitFor(() => expect(search()).toBe('?tag=storefront&archived=1'))

      fireEvent.click(
        within(screen.getByRole('group', { name: 'Group tasks by' })).getByText('Project'),
      )
      await waitFor(() => expect(search()).toBe('?tag=storefront&group=project&archived=1'))

      // Releasing the grouping drops the key rather than spelling out a default.
      fireEvent.click(
        within(screen.getByRole('group', { name: 'Group tasks by' })).getByText('Project'),
      )
      await waitFor(() => expect(search()).toBe('?tag=storefront&archived=1'))
    })

    it('carries the search box into the URL, debounced', async () => {
      stubFetch()
      renderPage()
      await screen.findByText('Add checkout endpoint')

      const box = screen.getAllByLabelText('Search tasks across projects')[0]!
      fireEvent.change(box, { target: { value: 'checkout' } })
      // Typed immediately, in the URL a beat later — a history write per keystroke is what
      // browsers rate-limit.
      expect((box as HTMLInputElement).value).toBe('checkout')
      await waitFor(() => expect(search()).toBe('?q=checkout'))
      expect(rowIds()).toEqual(['w1', 'a1'])
    })

    it('excludes grouping from the Clear badge', async () => {
      stubArchive()
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.click(screen.getByRole('button', { name: /storefront/ }))
      await waitFor(() => expect(screen.getByRole('button', { name: /^Clear/ }).textContent).toContain('(1)'))

      fireEvent.click(
        within(screen.getByRole('group', { name: 'Group tasks by' })).getByText('Tag'),
      )
      // Grouping changes layout, so the one tag remains the only filter.
      await waitFor(() => expect(screen.getByRole('button', { name: /^Clear/ }).textContent).toContain('(1)'))
    })

    it('clears the grouping too — Clear is the one way back to a plain list', async () => {
      stubArchive()
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      const groupBy = () => within(screen.getByRole('group', { name: 'Group tasks by' }))
      // Grouping alone, no filters: the button must still be offered.
      fireEvent.click(groupBy().getByText('Project'))
      await waitFor(() => expect(search()).toBe('?group=project&archived=1'))
      const clear = await screen.findByRole('button', { name: /^Clear/ })
      expect(clear.textContent).toBe('Clear')

      fireEvent.click(clear)
      await waitFor(() => expect(search()).toBe('?archived=1'))
      await waitFor(() => {
        // Back to the default: the sidebar's status groups (hearsay-tools/cezarion#1616).
        expect(document.querySelectorAll('[data-slot="task-group"]')).toHaveLength(0)
        expect([...document.querySelectorAll('[data-slot="task-status-group"]')].map((group) => group.getAttribute('data-bucket')))
          .toEqual(['Archived'])
      })
    })

    it('empties the URL when the filters are cleared', async () => {
      stubFetch()
      renderPage()
      await screen.findByText('Add checkout endpoint')

      fireEvent.click(screen.getByRole('button', { name: /storefront/ }))
      await waitFor(() => expect(search()).toBe('?tag=storefront'))

      fireEvent.click(screen.getByRole('button', { name: /^Clear/ }))
      await waitFor(() => expect(search()).toBe(''))
      expect(rowIds()).toEqual(['w1', 'a1', 'i1'])
    })

    it('keeps archived rows grouped by project', async () => {
      stubArchive()
      renderPage(createQueryClient(), '/finished?archived=1&group=project')
      await waitFor(() => expect(rowIds()).toHaveLength(3))
      const groups = document.querySelectorAll('[data-slot="task-group"]')
      expect(groups).toHaveLength(3)
      for (const [project, id] of [['api', 'a1'], ['web', 'w1'], ['infra', 'i1']] as const) {
        const group = document.querySelector(`[data-slot="task-group"][data-group-key="${project}"]`)!
        expect(group.querySelector('[data-slot="group-project-link"]')?.getAttribute('href')).toBe(`/p/${project}/finished`)
        expect([...group.querySelectorAll('[data-slot="global-task-row"]')].map(row => row.getAttribute('data-run-id'))).toEqual([id])
      }
    })

    it('adds and removes the archived flag, leaving active as the bare default', async () => {
      stubFetch({ runs: RUNS.map((run) => (run.id === 'i1' ? { ...run, archived: true } : run)) })
      renderPage()
      await screen.findByText('Add checkout endpoint')
      // Active is the default, so a normal link carries no key for it.
      expect(search()).toBe('')

      fireEvent.click(viewLink('archived'))
      await waitFor(() => expect(search()).toBe('?archived=1'))
      await waitFor(() => expect(rowIds()).toEqual(['i1']))

      fireEvent.click(viewLink('active'))
      await waitFor(() => expect(search()).toBe(''))
      await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1']))
    })

    it('keeps the local workspace when changing view and toggling a filter', async () => {
      stubFetch()
      renderPage(createQueryClient(), '/finished?scope=local')
      fireEvent.click(await screen.findByRole('button', { name: /storefront/ }))
      await waitFor(() => expect(search()).toBe('?tag=storefront&scope=local'))
      fireEvent.click(viewLink('archived'))
      await waitFor(() => expect(search()).toBe('?tag=storefront&archived=1&scope=local'))
    })

    it('keeps the view alongside the filters rather than dropping one for the other', async () => {
      stubFetch()
      renderPage(createQueryClient(), '/finished?archived=1')
      // The chips come from the registry, so wait for it rather than for the URL, which is
      // already what it will be.
      const storefront = await screen.findByRole('button', { name: /storefront/ })
      expect(search()).toBe('?archived=1')

      // A filter change re-encodes the whole state; the view must survive it, and vice versa.
      fireEvent.click(storefront)
      await waitFor(() => expect(search()).toBe('?tag=storefront&archived=1'))

      fireEvent.click(viewLink('active'))
      await waitFor(() => expect(search()).toBe('?tag=storefront'))
    })

    it('shows archived rows from the URL without changing the sidebar filter', async () => {
      stubFetch({ runs: RUNS.map((run) => (run.id === 'i1' ? { ...run, archived: true } : run)) })
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter initialEntries={['/finished?archived=1']}>
            <SidebarOriginProvider>
              <WorkspaceFinishedRoute />
              <SharedViewProbe />
            </SidebarOriginProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      )

      await screen.findByText('Bump the runner')
      expect(rowIds()).toEqual(['i1'])
      expect(archiveTotal()?.textContent).toBe('Archived 1')
      expect(screen.getByTestId('shared-view').textContent).toBe('all')
    })

    it('keeps the untagged bucket readable in a shared link', async () => {
      stubFetch()
      renderPage()
      await screen.findByText('Add checkout endpoint')

      fireEvent.click(screen.getByRole('button', { name: /Untagged/ }))
      await waitFor(() => expect(search()).toBe('?untagged=1'))
      expect(rowIds()).toEqual(['i1'])
    })
  })

  it('releases the grouping when its button is pressed again', async () => {
    stubArchive()
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    const groupBy = () => within(screen.getByRole('group', { name: 'Group tasks by' }))
    // No "None" button to hunt for — the pressed one is the off switch.
    expect(groupBy().queryByText('None')).toBeNull()

    fireEvent.click(groupBy().getByText('Project'))
    await waitFor(() =>
      expect(document.querySelectorAll('[data-slot="task-group"]').length).toBeGreaterThan(1),
    )
    expect(groupBy().getByText('Project').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(groupBy().getByText('Project'))
    await waitFor(() => {
      // Released: back to the sidebar's status groups (hearsay-tools/cezarion#1616).
      expect(document.querySelectorAll('[data-slot="task-group"]')).toHaveLength(0)
      expect(document.querySelectorAll('[data-slot="task-status-group"]').length).toBeGreaterThan(0)
    })
    expect(groupBy().getByText('Project').getAttribute('aria-pressed')).toBe('false')
  })

  it('shows the PR / issue chip each task actually references', async () => {
    stubArchive()
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    // `a1` carries several — the plural case has its own test; here, the strongest leads.
    const prs = screen.getAllByRole('link', { name: /pull request #\d+ for Add checkout endpoint/ })
    expect(prs[0]!.getAttribute('href')).toBe('/p/api/tasks/a1/pr/42')
    expect(prs[0]!.getAttribute('target')).toBeNull()
    expect(prs[0]!.textContent).toContain('#42')

    const issue = screen.getByRole('link', { name: /issue #7 for Checkout page/ })
    expect(issue.getAttribute('href')).toBe('/p/web/tasks/w1/issue/7')
    expect(issue.textContent).toContain('#7')
  })

  it('lists tasks before the projects answer, and links a reference only when its repository is known', async () => {
    let answer = () => {}
    stubArchive({ projectsAnswer: new Promise(resolve => { answer = resolve }) })
    const client = createQueryClient()
    renderPage(client, '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')
    const row = document.querySelector<HTMLElement>('[data-slot="global-task-row"][data-run-id="a1"]')!
    const own = () => row.querySelector('[data-slot="pr-chip"]')!
    expect(own().textContent).toContain('#42')
    fireEvent.click(within(row).getByRole('button', { name: /Show all \d+ references/ }))
    await screen.findByText('References')
    expect([...document.querySelectorAll('a[data-slot$="-chip"]')].map(link => link.getAttribute('href'))).toEqual([])

    await act(async () => answer())
    await waitFor(() => expect(own().getAttribute('href')).toBe('/p/api/tasks/a1/pr/42'))
    expect(screen.getByText('References')).toBeTruthy()

    // A later read that has not answered takes neither the rows nor the links away.
    stubArchive({ projectsAnswer: new Promise(() => {}) })
    act(() => { void client.invalidateQueries({ queryKey: workspaceQueryKeys.projects }) })
    await waitFor(() => expect(client.isFetching({ queryKey: workspaceQueryKeys.projects })).toBe(1))
    expect(own().getAttribute('href')).toBe('/p/api/tasks/a1/pr/42')
    expect(screen.queryByText('Loading tasks…')).toBeNull()
  })

  it('keeps the tasks when the projects cannot be read, links references to GitHub, and recovers on Retry', async () => {
    stubArchive({ projectsStatus: 500 })
    const client = createQueryClient()
    renderPage(client, '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')
    const own = () => document.querySelector('[data-slot="global-task-row"][data-run-id="a1"] [data-slot="pr-chip"]')!
    // The first attempt failed and the automatic retry can still answer: no link that changes later.
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.projects)?.fetchFailureCount).toBe(1))
    expect(own().getAttribute('href')).toBeNull()

    const notice = await screen.findByText(/^Project names, tags and links can be incomplete, .*registry unreadable/, {}, { timeout: 4000 })
    expect(own().getAttribute('href')).toBe('https://github.com/acme/api/pull/42')

    stubArchive()
    fireEvent.click(within(notice.parentElement!).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(own().getAttribute('href')).toBe('/p/api/tasks/a1/pr/42'))
    expect(screen.queryByText(/^Project names, tags and links can be incomplete/)).toBeNull()
  })

  it('keeps the loaded tasks when a later read of them fails and the projects never answered', async () => {
    stubArchive({ projectsStatus: 500 })
    const client = createQueryClient()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    renderPage(client, '/finished?archived=1')
    await screen.findByText(/^Project names, tags and links can be incomplete/)
    const loaded = rowIds()
    expect(loaded).toContain('a1')

    stubArchive({ projectsStatus: 500, indexStatus: 500 })
    await act(async () => { await client.invalidateQueries({ queryKey: workspaceQueryKeys.runsIndex }) })
    await waitFor(() => expect(document.body.textContent).toMatch(/task list could not be read again|Tasks across projects did not load/))
    expect(rowIds()).toEqual(loaded)
    expect(screen.getByText(/^The task list could not be read again, so it can be old: /)).toBeTruthy()
  })

  it('shows every reference a task has, not just the strongest', async () => {
    stubArchive()
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    const row = document.querySelector('[data-slot="global-task-row"][data-run-id="a1"]')!
    // The row itself paints the STRONGEST one — the width belongs to the task title — and the
    // rest are one hover away behind the `+N`.
    expect([...row.querySelectorAll('a[data-slot$="-chip"]')].map((chip) => chip.getAttribute('href'))).toEqual([
      '/p/api/tasks/a1/pr/42',
    ])
    expect(row.querySelector('[data-slot="reference-overflow"]')?.textContent).toBe('+2')
  })

  it('collapses a pathological pile of references into a named +N', async () => {
    stubArchive({
      runs: [
        {
          ...RUNS[0]!,
          // Four distinct references — one past what the cell paints.
          pullRequestUrl: 'https://github.com/acme/api/pull/42',
          referencedPullRequestUrl: 'https://github.com/acme/api/pull/40',
          referencedIssueUrl: 'https://github.com/acme/api/issues/12',
          issueNumber: 99,
          markerRefs: { pr: 40, issue: 12 },
        },
      ],
    })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    expect(document.querySelectorAll('a[data-slot$="-chip"]')).toHaveLength(1)
    const overflow = screen.getByRole('button', { name: /Show all 4 references/ })
    expect(overflow.textContent).toBe('+3')

    // Collapsed, never unreachable: opening it lists EVERY reference as a real link.
    fireEvent.click(overflow)
    const list = await screen.findByText('References')
    const chips = [...list.parentElement!.querySelectorAll('[data-slot$="-chip"]')]
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      '#42',
      '#40',
      '#12',
      '#99',
    ])
    expect(chips[2]!.getAttribute('href')).toBe('/p/api/tasks/a1/issue/12')
    // Known only by number, but the project's own repo makes it a real link too — every
    // reference in the list is clickable, and each own-repo one opens the task's item tab (#692).
    expect(chips[3]!.getAttribute('href')).toBe('/p/api/tasks/a1/issue/99')
  })

  it('links a reference known only by number, from the project’s own repo', async () => {
    stubArchive({ runs: [{ ...RUNS[0]!, pullRequestUrl: undefined, referencedPullRequestUrl: undefined, referencedIssueUrl: undefined, markerRefs: undefined, prNumber: 5127 }] })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    const chip = document.querySelector('[data-slot="pr-chip"]')!
    expect(chip.tagName).toBe('A')
    expect(chip.getAttribute('href')).toBe('/p/api/tasks/a1/pr/5127')
  })

  it('opens the in-app item tab for a number-only reference even when its project has no known repo', async () => {
    // A number-only reference is the project's own by construction (#692), and the item tab needs
    // no repo URL — the old inert text was only there to avoid a link to an invented GitHub URL.
    stubArchive({
      projects: PROJECTS.map((project) => ({ ...project, repoUrl: undefined })),
      runs: [{ ...RUNS[0]!, pullRequestUrl: undefined, referencedPullRequestUrl: undefined, referencedIssueUrl: undefined, markerRefs: undefined, prNumber: 5127 }],
    })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    const chip = document.querySelector('[data-slot="pr-chip"]')!
    expect(chip.tagName).toBe('A')
    expect(chip.getAttribute('href')).toBe('/p/api/tasks/a1/pr/5127')
  })

  it('paints chips from the INDEX, without waiting on a ref-status answer', async () => {
    // The statuses ride along with the rows that carry the references, so the chips are coloured
    // in the same paint as the table rather than a round trip later. `refStatus` is deliberately
    // left unset: the lazy route answers "gh CLI not found" here, so a coloured chip can ONLY
    // have come from the index. (The refresh request still goes out — this removes the wait
    // before first paint, not the cadence that keeps a status current.)
    stubArchive({ indexStatuses: { api: { prs: { 42: 'merged' }, issues: {}, conflicts: [42] } } })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    await waitFor(() =>
      expect(document.querySelector('[data-slot="pr-chip"]')?.getAttribute('data-status')).toBe('merged'),
    )
    expect(document.querySelector('[data-slot="pr-chip"]')?.getAttribute('data-conflicting')).toBe('true')
  })

  it('still asks about references the index had nothing warm for', async () => {
    // Cache-only on the server means a cold reference is simply absent — the lazy route stays the
    // thing that actually goes and looks.
    stubArchive({
      indexStatuses: { api: { prs: { 42: 'merged' }, issues: {} } },
      refStatus: { web: { issues: { 7: 'open' } } },
    })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Checkout page')

    await waitFor(() =>
      expect(
        document.querySelector('[data-run-id="w1"] [data-slot="issue-chip"]')?.getAttribute('data-status'),
      ).toBe('open'),
    )
  })

  it('paints each chip with the state of the thing it points at', async () => {
    // The whole point of the feature: a row's `#42` says whether that PR is merged, red, or
    // waiting on a human — without opening it.
    stubArchive({
      refStatus: {
        api: { prs: { 42: 'merged', 40: 'checks-failing' }, issues: { 12: 'completed' } },
        web: { issues: { 7: 'open' } },
      },
    })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    await waitFor(() => {
      expect(document.querySelector('[data-slot="pr-chip"]')?.getAttribute('data-status')).toBe('merged')
    })
    // The web row's issue belongs to ANOTHER project — its status must come from that project's
    // answer, not from whichever one the page happens to be standing in.
    const webRow = document.querySelector('[data-run-id="w1"]')
    expect(webRow?.querySelector('[data-slot="issue-chip"]')?.getAttribute('data-status')).toBe('open')
  })

  it('asks each project once, for both kinds at a time', async () => {
    stubArchive({ refStatus: { api: { prs: { 42: 'ready' } } } })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    await waitFor(() => {
      expect(sent.filter((request) => request.path.includes('/github/ref-status')).length).toBeGreaterThan(0)
    })
    const asked = sent.filter((request) => request.path.includes('/github/ref-status'))
    // Two projects hold references (api, web); infra's row has none, so it is never asked.
    expect(asked.length).toBe(2)
    const api = asked.find((request) => request.path.includes('/p/api/'))!
    // Sorted, so re-sorting or re-filtering the table hits the same cache entry.
    expect(api.path).toContain('prs=40%2C42')
    expect(api.path).toContain('issues=12')
  })

  it('paints a conflict here exactly as the task’s own page does, and offers the same fix', async () => {
    // The inconsistency this closes: the chip was already the shared component, but the ACTION
    // was the task page's alone — so the same pull request offered a way out on one screen and
    // not on the other. The record the delivery needs is fetched here, per project, and only once
    // the panel is open: this page's index row is deliberately too slim to answer it.
    stubArchive({ refStatus: { api: { prs: { 42: 'ready', 40: 'ready' }, conflicts: [42] } } })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    const chip = await waitFor(() => {
      const found = document.querySelector('[data-slot="pr-chip"][data-conflicting="true"]')
      if (!found) throw new Error('the chip has not learned about the conflict yet')
      return found as HTMLElement
    })

    fireEvent.focus(chip)
    const button = await waitFor(() => screen.getByRole('button', { name: 'Resolve conflicts' }))
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))
    fireEvent.click(button)

    // Into the RUN'S OWN project — `queryScope()` would have named the boot project here, which
    // is the whole reason this page sends through the project-explicit seam.
    await waitFor(() => {
      const posted = sent.find((request) => request.method === 'POST' && request.path.includes('/continue'))
      expect(posted?.path).toBe('/api/v1/p/api/runs/a1/continue')
      expect(posted?.body).toMatchObject({ text: resolveConflictsPrompt(42) })
    })
  })

  it('leaves every chip neutral when the forge cannot be reached', async () => {
    // "We could not ask" must never be paintable as "nothing is wrong".
    stubArchive()
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    expect(document.querySelector('[data-slot="pr-chip"]')?.getAttribute('data-status')).toBeNull()
  })

  describe('the +N reference list', () => {
    const manyRefs = () => [
      {
        ...RUNS[0]!,
        pullRequestUrl: 'https://github.com/acme/api/pull/42',
        referencedPullRequestUrl: 'https://github.com/acme/api/pull/40',
        referencedIssueUrl: 'https://github.com/acme/api/issues/12',
        markerRefs: { pr: 40, issue: 12 },
      },
    ]
    const overflow = () => screen.getByRole('button', { name: /Show all 3 references/ })
    const listed = () =>
      [...document.querySelectorAll('[data-slot="reference-overflow-list"] [data-slot$="-chip"]')]

    it('opens on hover, and stays open while the pointer travels into it', async () => {
      stubArchive({ runs: manyRefs() })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.pointerEnter(overflow(), { pointerType: 'mouse' })
      await waitFor(() => expect(listed()).toHaveLength(3))

      // Leaving the trigger starts a close; entering the list cancels it, which is the only way
      // the links are reachable at all.
      vi.useFakeTimers()
      fireEvent.pointerLeave(overflow(), { pointerType: 'mouse' })
      const list = document.querySelector('[data-slot="reference-overflow-list"]')!
      fireEvent.pointerEnter(list, { pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(350))
      vi.useRealTimers()
      expect(listed()).toHaveLength(3)
    })

    it('closes once the pointer leaves both', async () => {
      stubArchive({ runs: manyRefs() })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.pointerEnter(overflow(), { pointerType: 'mouse' })
      await waitFor(() => expect(listed()).toHaveLength(3))

      fireEvent.pointerLeave(overflow(), { pointerType: 'mouse' })
      await waitFor(() => expect(listed()).toHaveLength(0))
    })

    it('ignores the hover a TAP fires, so touch gets one clean open from the click', async () => {
      // A tap fires `pointerenter` before `click`. Without the guard the list would open under
      // the finger and then be toggled shut again by the click that follows.
      stubArchive({ runs: manyRefs() })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.pointerEnter(overflow(), { pointerType: 'touch' })
      expect(listed()).toHaveLength(0)

      fireEvent.click(overflow())
      await waitFor(() => expect(listed()).toHaveLength(3))
    })

    it('opens on click for the keyboard too', async () => {
      stubArchive({ runs: manyRefs() })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.click(overflow())
      await waitFor(() => expect(listed()).toHaveLength(3))
    })
  })

  describe('cost, CPU and memory', () => {
    it('shows the live sample and the cost of an archived task that still runs', async () => {
      stubFetch({
        runs: [
          {
            ...RUNS[0]!,
            status: RUN_STATUS.running,
            archived: true,
            costUsd: 0.31,
            usage: { cpuPct: 84, rssBytes: 612 * 1024 * 1024, procCount: 3 },
          },
        ],
      })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for Add checkout endpoint' }))
      const popover = document.querySelector('[data-slot="task-telemetry-popover"]') as HTMLElement
      expect(within(popover).getByText('$0.31')).toBeTruthy()
      const cpu = popover.querySelector('[data-usage="cpu"]')!
      expect(cpu.textContent).toBe('84%')
      expect(cpu.getAttribute('data-usage-kind')).toBe('live')
      expect(popover.querySelector('[data-usage="mem"]')!.textContent).toBe('612 MB')
    })

    it('falls back to the persisted peak once the run is finished', async () => {
      // The live sample stops existing with the process tree; without the peaks a finished row
      // could say nothing at all about what it took to run.
      stubArchive({
        runs: [{ ...RUNS[2]!, peakRssBytes: 900 * 1024 * 1024, peakProcCount: 4 }],
      })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Bump the runner')

      fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for Bump the runner' }))
      const popover = document.querySelector('[data-slot="task-telemetry-popover"]') as HTMLElement
      const mem = popover.querySelector('[data-usage="mem"]')!
      expect(mem.textContent).toBe('peak 900 MB')
      expect(mem.getAttribute('data-usage-kind')).toBe('peak')
      // CPU has no persisted peak, so it says nothing rather than inventing one.
      expect(popover.querySelector('[data-usage="cpu"]')!.getAttribute('data-usage-kind')).toBe(
        'none',
      )
    })

    it('never paints a finished run’s stale sample as live', async () => {
      stubArchive({
        runs: [
          {
            ...RUNS[2]!,
            status: RUN_STATUS.done,
            usage: { cpuPct: 99, rssBytes: 1024, procCount: 1 },
          },
        ],
      })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Bump the runner')

      fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for Bump the runner' }))
      expect(document.querySelector('[data-usage="cpu"]')!.getAttribute('data-usage-kind')).toBe(
        'none',
      )
    })

    it('drops the Cost column when the host hides cost metrics', async () => {
      stubArchive({ costMetrics: false, runs: [{ ...RUNS[0]!, costUsd: 0.31 }] })
      renderPage(createQueryClient(), '/finished?archived=1')
      await screen.findByText('Add checkout endpoint')

      fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for Add checkout endpoint' }))
      const popover = document.querySelector('[data-slot="task-telemetry-popover"]') as HTMLElement
      expect(within(popover).queryByText('Cost')).toBeNull()
      expect(within(popover).queryByText('$0.31')).toBeNull()
      expect(screen.getByRole('button', { name: 'Usage and telemetry for Add checkout endpoint' }).textContent).not.toContain('$0.31')
    })
  })

  describe('read / unread', () => {
    // A finished, unopened task — the state the marker exists for.
    const unreadRun = () => [
      { ...RUNS[2]!, status: RUN_STATUS.done, finishedAt: '2026-07-14T09:00:00Z', seenAt: undefined },
    ]

    it('marks a task read in its OWN project, clearing the unread marker', async () => {
      stubFetch({ runs: unreadRun() })
      renderPage()
      await screen.findByText('Bump the runner')
      expect(unreadMarkers()).toHaveLength(1)

      fireEvent.click(screen.getByRole('button', { name: 'Mark read' }))

      await waitFor(() =>
        expect(sent.find((request) => request.method === 'POST')?.path).toBe(
          '/api/v1/p/infra/runs/i1/read',
        ),
      )
      await waitFor(() => expect(unreadMarkers()).toHaveLength(0))
    })

    it('takes the receipt back again', async () => {
      stubFetch({
        runs: [{ ...unreadRun()[0]!, seenAt: '2026-07-14T09:00:01Z' }],
      })
      renderPage()
      await screen.findByText('Bump the runner')
      expect(unreadMarkers()).toHaveLength(0)

      await chooseAction('Bump the runner', 'Mark unread')

      await waitFor(() =>
        expect(sent.find((request) => request.method === 'POST')?.path).toBe(
          '/api/v1/p/infra/runs/i1/unread',
        ),
      )
      await waitFor(() => expect(unreadMarkers()).toHaveLength(1))
    })

    it('is absent where there is no read state to change', async () => {
      // A cancelled task is never unread: you stopped it yourself, so there is no receipt to take.
      stubFetch({ runs: [{ ...RUNS[0]!, status: RUN_STATUS.cancelled, finishedAt: RUNS[0]!.createdAt }] })
      renderPage()
      await screen.findByText('Add checkout endpoint')

      fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Add checkout endpoint' }), { key: 'Enter' })
      const menu = within(await screen.findByRole('menu'))
      expect(menu.queryByRole('menuitem', { name: /Mark/ })).toBeNull()
    })
  })

  it.each([true, false])('archives a finished task in its OWN project and drops it from Finished (desktop: %s)', async (desktop) => {
    if (!desktop) vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }))
    stubFetch()
    renderPage()
    await screen.findByText('Bump the runner')

    await chooseAction('Bump the runner', 'Archive')

    // The request names the run's own project, not the boot one.
    await waitFor(() =>
      expect(sent.find((request) => request.method === 'POST')).toEqual({
        method: 'POST',
        path: '/api/v1/p/infra/runs/i1/archive',
        body: { archived: true, expectedResult: expect.any(String) },
      }),
    )
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1']))
  })

  it('restores an archived task from the archive', async () => {
    stubFetch({ runs: RUNS.map((run) => (run.id === 'i1' ? { ...run, archived: true } : run)) })
    renderPage()
    await screen.findByText('Add checkout endpoint')

    fireEvent.click(viewLink('archived'))
    await waitFor(() => expect(rowIds()).toEqual(['i1']))

    fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for Bump the runner' }))
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="task-telemetry-popover"] [data-action="unarchive-run"]')!)
    await waitFor(() =>
      expect(sent.find((request) => request.method === 'POST')?.body).toEqual({ archived: false }),
    )
    await waitFor(() => expect(rowIds()).toEqual([]))
  })

  it('puts a refused archive back and shows the server’s reason', async () => {
    stubFetch({ archiveStatus: 409 })
    renderPage()
    await screen.findByText('Bump the runner')

    await chooseAction('Bump the runner', 'Archive')

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('still running'))
    // Rolled back: the row is still in the Finished list.
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1', 'i1']))
  })

  it('picks up a read receipt made elsewhere, without a page refresh', async () => {
    // The reported bug: open an unread task from here, come back, and it was still bold until a
    // refresh. `useMarkRunSeen` invalidates the workspace index (queries.test.tsx pins that);
    // this is the other half — an invalidated index really is re-read when the page remounts.
    const unread: RunIndexEntry = {
      ...RUNS[2]!,
      status: RUN_STATUS.done,
      finishedAt: '2026-07-14T09:00:00Z',
      seenAt: undefined,
    }
    stubFetch({ runs: [unread] })
    const client = createQueryClient()
    const { unmount } = renderPage(client)
    await waitFor(() => expect(unreadMarkers()).toHaveLength(1))

    // The thread stamps the receipt server-side and invalidates the index.
    seenAt = '2026-07-14T09:00:01Z'
    await act(async () => {
      await client.invalidateQueries({ queryKey: workspaceQueryKeys.runsIndex })
    })
    unmount()

    renderPage(client)
    await waitFor(() => expect(unreadMarkers()).toHaveLength(0))
  })

  it('offers a project filter and keeps project names linked to their own page', async () => {
    stubArchive()
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Add checkout endpoint')

    expect(document.querySelector('[data-slot="facet-project"]')).not.toBeNull()
    expect(screen.getByRole('link', { name: 'API' }).getAttribute('href')).toBe('/p/api/')

    // Grouping by project turns each heading into the same door.
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Group tasks by' })).getByText('Project'),
    )
    await waitFor(() =>
      expect(
        document.querySelector('[data-slot="group-project-link"]')?.getAttribute('href'),
      ).toBe('/p/api/finished'),
    )
  })

  it('says which projects the index had to cap instead of showing a short list silently', async () => {
    stubFetch({ truncated: ['api'] })
    renderPage()

    // #864: the cap bounds archived tasks only; every active task is listed.
    const notice = await screen.findByText(/the newest 200 archived tasks per project/)
    // Named by its registry name, not its slug.
    expect(notice.textContent).toContain('API')
    expect(notice.textContent).toContain('older archived tasks')
  })

  it('points at Settings when the workspace has no tags at all', async () => {
    stubFetch({ projects: PROJECTS.map((project) => ({ ...project, tags: undefined })) })
    renderPage()

    const hint = await screen.findByText(/Tag connected repositories in/)
    // …and it is a real door, not a sentence naming a place the reader has to go find.
    expect(
      hint.querySelector('a[href="/settings/global/projects"]')?.textContent,
    ).toBe('Settings → Projects')
  })

  it('renders the server’s error rather than an empty table when the tasks cannot be read', async () => {
    stubFetch({ indexStatus: 500 })
    renderPage()

    // The query retries a 5xx once with a backoff, so this settles later than the happy paths.
    expect(
      await screen.findByText('Tasks across projects did not load', {}, { timeout: 5000 }),
    ).toBeTruthy()
  })

  it.each(['index', 'registry'])('keeps a loaded page through failed later reads of the %s, until Retry brings a fresh list', async (source) => {
    const down = () => stubFetch(source === 'index' ? { indexStatus: 500 } : { projectsStatus: 500 })
    stubFetch()
    const client = createQueryClient()
    renderPage(client)
    await screen.findByText('Bump the runner')

    expect(document.querySelector('[data-slot="archive-read-results"]')).not.toBeNull()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    for (let read = 0; read < 2; read += 1) {
      down()
      await act(async () => { await client.invalidateQueries() })
      expect(await screen.findByText(/^The task list could not be read again, so it can be old: /)).toBeTruthy()
      expect(screen.queryByText('Tasks across projects did not load')).toBeNull()
      expect(rowIds()).toEqual(['w1', 'a1', 'i1'])
      expect(document.querySelector('[data-slot="hangar-view-link"]')).not.toBeNull()
      expect(document.querySelector('[data-slot="archive-read-results"]')).toBeNull()
    }

    stubFetch({ runs: RUNS.filter(run => run.id !== 'a1') })
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="workspace-unread-notice"]')!).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'i1']))
    await waitFor(() => expect(screen.queryByText(/could not be read again/)).toBeNull())
    expect(document.querySelector('[data-slot="archive-read-results"]')).not.toBeNull()
  })
})

it('hides indexed workers while preserving parked-parent waiting phases', async () => {
  const runs = [
    { ...RUNS[0]!, id: 'worker', archived: true, delegation: { role: 'worker' as const, parentRunId: '10000000-0000-4000-8000-000000000001' } },
    // An index row carries its summary's `waitingOn` and `waitWakePending` (hearsay-tools/cezarion#1301).
    { ...RUNS[0]!, id: 'parked', archived: true, status: RUN_STATUS.waiting, delegation: { role: 'root' as const }, waitingOn: { kind: 'workers' as const, count: 0 } },
    { ...RUNS[0]!, id: 'wake-pending', archived: true, status: RUN_STATUS.waiting, delegation: { role: 'root' as const }, waitWakePending: true as const },
  ]
  stubFetch({ runs }); renderPage(createQueryClient(), '/finished?archived=1')
  await waitFor(() => expect(document.querySelector('[data-slot="global-task-row"][data-run-id="parked"]')).not.toBeNull())
  expect(document.querySelector('[data-slot="global-task-row"][data-run-id="worker"]')).toBeNull()
  expect(screen.queryByText('Worker')).toBeNull()
  for (const phase of ['parked', 'wake-pending']) {
    const row = document.querySelector(`[data-slot="global-task-row"][data-run-id="${phase}"]`)
    expect(row?.textContent).toContain(phase === 'parked' ? 'Waiting for workers' : 'Resuming')
  }
})

it('shows a parked parent human question from the slim workspace index', async () => {
  stubFetch({ runs: [{ ...RUNS[0]!, id: 'asking-parent', archived: true, status: RUN_STATUS.waiting, delegation: { role: 'root' }, waitingOn: { kind: WAIT_KIND.human } }] })
  renderPage(createQueryClient(), '/finished?archived=1')
  await waitFor(() => expect(document.querySelector('[data-slot="global-task-row"][data-run-id="asking-parent"]')).not.toBeNull())
  const row = document.querySelector('[data-slot="global-task-row"][data-run-id="asking-parent"]')
  expect(row?.textContent).toContain('Needs you')
  expect(row?.textContent).not.toContain('Waiting for workers')
})


it('leaves New task to the bar', async () => {
  stubFetch()
  renderPage()
  await screen.findByText('Add checkout endpoint')
  expect(screen.queryByRole('link', { name: 'New task' })).toBeNull()
})


it('renders a parent request-wait as a global-task-row and hides the worker', async () => {
  stubFetch({
    runs: [
      {
        ...RUNS[0]!,
        id: 'parent-wait',
        title: 'Parent wait',
        archived: true,
        status: RUN_STATUS.waiting,
        delegation: { role: 'root' },
        waitingOn: { kind: 'workers', count: 0, replies: true },
      },
      {
        ...RUNS[0]!,
        id: 'request-wait',
        title: 'Worker wait',
        archived: true,
        status: RUN_STATUS.waiting,
        delegation: { role: 'worker', parentRunId: '10000000-0000-4000-8000-000000000001' },
        waitingOn: { kind: 'workers', count: 0, replies: true },
      },
    ],
  })
  renderPage(createQueryClient(), '/finished?archived=1')
  await waitFor(() => expect(document.querySelector('[data-slot="global-task-row"][data-run-id="parent-wait"]')).not.toBeNull())
  const row = document.querySelector('[data-slot="global-task-row"][data-run-id="parent-wait"]')
  expect(row?.textContent).toContain('Waiting for worker replies')
  expect(row?.textContent).not.toContain('Needs you')
  expect(document.querySelector('[data-slot="global-task-row"][data-run-id="request-wait"]')).toBeNull()
})

describe('global tasks — status groups and origin (hearsay-tools/cezarion#1616)', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const automated: RunIndexEntry = {
    ...RUNS[2]!,
    projectId: 'web',
    id: 'nightly-run',
    title: 'Nightly health',
    automationId: 'health',
    cockpitFilters: ['automations'],
    cockpitRowLabels: [{ id: 'automation', text: 'health', icon: 'zap', title: 'Automation: health', sidebarMark: true, searchText: 'health' }],
    status: RUN_STATUS.done,
    createdAt: '2026-07-14T07:00:00Z',
  }
  const rowLabelBadges = () => [...document.querySelectorAll('[data-slot="global-task-row"] [data-slot="task-row-label"]')].map((line) => line.textContent)
  const projectBadges = () => [...document.querySelectorAll('[data-slot="global-task-row"] [data-slot="task-project"]')].map((line) => line.textContent)

  it('groups the archive, and filters by origin through the URL', async () => {
    stubArchive({ runs: [...RUNS, automated], automations: {} })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Nightly health')
    const row = document.querySelector('[data-slot="global-task-row"][data-run-id="nightly-run"]')!
    const project = row.querySelector('[data-slot="task-project"]')!
    expect(row.querySelector('[data-slot="task-meta-line"]')!.contains(project)).toBe(true)
    expect(row.querySelector('[data-task-control="title"]')!.parentElement!.contains(project)).toBe(false)
    expect([...document.querySelectorAll('[data-slot="task-status-group"]')].map((group) => group.getAttribute('data-bucket')))
      .toEqual(['Archived'])
    const chips = within(document.querySelector('[data-slot="origin-filter"]') as HTMLElement)
    expect(chips.getByRole('button', { name: 'Automations 1' })).toBeTruthy()

    fireEvent.click(chips.getByRole('button', { name: 'Automations 1' }))
    await waitFor(() => expect(search()).toBe('?archived=1&origin=automations'))
    expect(rowIds()).toEqual(['nightly-run'])
    // Origin survives the switch back to results.
    fireEvent.click(viewLink('active'))
    await waitFor(() => expect(search()).toBe('?origin=automations'))
  })

  it('hides the origin filter strip and lists every task when no plugin filters are registered (hearsay-tools/squawk#5459)', async () => {
    stubFetch({ runs: [...RUNS, automated] })
    renderPage(createQueryClient(), '/finished?origin=automations')
    await screen.findByText('Nightly health')
    expect(document.querySelector('[data-slot="origin-filter"]')).toBeNull()
    expect(rowIds()).toContain('nightly-run')
    expect(rowIds()).toContain('a1')
  })

  it('keeps a linked Automations origin in the URL while another filter changes with automations off (hearsay-tools/squawk#1401)', async () => {
    stubFetch({ runs: [...RUNS, automated] })
    renderPage(createQueryClient(), '/finished?origin=automations')
    await screen.findByText('Nightly health')
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks across projects' }), { target: { value: 'runner' } })
    await waitFor(() => expect(search()).toContain('q=runner'))
    expect(search()).toContain('origin=automations')
  })

  it('shows automatic project badge on every row and automation badge only on automation tasks', async () => {
    stubArchive({ runs: [RUNS[0]!, automated] })
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Nightly health')
    const projectOf = (id: string) => PROJECTS.find((entry) => entry.id === id)!.name
    // The direct task is newer than the automation one.
    expect(projectBadges()).toEqual([projectOf('api'), projectOf('web')])
    expect(rowLabelBadges()).toEqual(['health'])
    expect(document.querySelector('[data-slot="global-tasks-table"]')?.textContent).not.toContain('Direct task')
  })

  it('renders server-projected row labels without calling GET /automations, and searches them', async () => {
    const labeled: RunIndexEntry = {
      ...automated,
      cockpitRowLabels: [{
        id: 'automation',
        text: 'Daily project health',
        icon: 'zap',
        title: 'Automation: Daily project health',
        sidebarMark: true,
        searchText: 'Daily project health',
      }],
    }
    stubArchive({ runs: [RUNS[0]!, labeled], automations: {} })
    renderPage(createQueryClient(), '/finished?archived=1')
    await waitFor(() => expect(rowLabelBadges()[0]).toBe('Daily project health'))
    expect(sent.some((request) => request.path.includes('/automations'))).toBe(false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks across projects' }), { target: { value: 'daily project' } })
    await waitFor(() => expect(rowIds()).toEqual(['nightly-run']))
    // The facet counts read the same match as the list. The menu measures itself and scrolls its
    // selection into view (cmdk); jsdom has neither.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    Element.prototype.scrollIntoView = vi.fn()
    try {
      fireEvent.click(document.querySelector('[data-slot="facet-project"]') as HTMLElement)
      const option = await waitFor(() => {
        const found = document.querySelector('[data-testid="facet-project-menu"] [data-slot="facet-option"][data-value="web"]')
        expect(found).not.toBeNull()
        return found as HTMLElement
      })
      expect(option.textContent).toMatch(/1$/)
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it('keeps tasks with equal ids from two projects apart', async () => {
    stubFetch({ runs: [{ ...RUNS[2]!, projectId: 'api', id: 'same', groupId: 'g' }, { ...RUNS[2]!, projectId: 'infra', id: 'same', groupId: 'g' }] })
    renderPage()
    await waitFor(() => expect(rowIds()).toEqual(['same', 'same']))
    expect([...document.querySelectorAll('[data-slot="hangar-read-row"]')].map((row) => row.getAttribute('data-project')).sort()).toEqual(['api', 'infra'])
  })

  it('keeps the project filter visible with multiple selections across origin changes', async () => {
    stubFetch({ runs: [...RUNS, automated], automations: {} })
    renderPage(createQueryClient(), '/finished?project=api&project=web&origin=direct')
    await waitFor(() => expect(rowIds()).toEqual(['w1', 'a1']))
    expect(document.querySelector('[data-slot="facet-project"]')).not.toBeNull()
    fireEvent.click(within(document.querySelector('[data-slot="origin-filter"]') as HTMLElement).getByRole('button', { name: /^All/ }))
    await waitFor(() => expect(search()).toBe('?project=api&project=web'))
    expect(rowIds()).toEqual(['w1', 'a1', 'nightly-run'])
  })

  it('previews a row in the Usage popover with Open task in its own project', async () => {
    stubArchive({ runs: [{ ...RUNS[2]!, reportHeadline: 'The runner is on the new image' }] })
    renderPage(createQueryClient(), '/finished?archived=1')
    fireEvent.click(await screen.findByRole('button', { name: 'Usage and telemetry for Bump the runner' }))
    const preview = document.querySelector('[data-slot="task-preview"]') as HTMLElement
    expect(within(preview).getByText('The runner is on the new image')).toBeTruthy()
    expect(within(preview).getByRole('link', { name: 'Open task: Bump the runner' }).getAttribute('href')).toBe('/p/infra/tasks/i1')
    expect(sent.filter((request) => request.path.startsWith('/api/v1/p/infra/runs/i1/'))).toEqual([])
  })

  it('folds a group per view and reveals matches during a search', async () => {
    stubArchive()
    renderPage(createQueryClient(), '/finished?archived=1')
    await screen.findByText('Bump the runner')
    fireEvent.click(screen.getByRole('button', { name: 'Archived 3' }))
    expect(rowIds()).toEqual([])
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks across projects' }), { target: { value: 'runner' } })
    await waitFor(() => expect(rowIds()).toEqual(['i1']))
    expect(screen.getByRole('button', { name: 'Archived 1' }).getAttribute('aria-expanded')).toBe('true')
  })
})

it('supports pinning, column selection, and scoped bulk actions on Global Tasks', async () => {
  localStorage.clear()
  const runs: RunIndexEntry[] = [
    { ...RUNS[0]!, status: RUN_STATUS.done, finishedAt: RUNS[0]!.createdAt, seenAt: RUNS[1]!.createdAt },
    { ...RUNS[1]!, status: RUN_STATUS.done, finishedAt: RUNS[1]!.createdAt, seenAt: RUNS[1]!.createdAt },
    { ...RUNS[2]!, status: RUN_STATUS.done, finishedAt: RUNS[2]!.createdAt, seenAt: RUNS[1]!.createdAt },
  ]
  stubFetch({
    runs,
    projects: [PROJECTS[0]!, { ...PROJECTS[1]!, tags: ['Storefront'] }, PROJECTS[2]!],
  })
  renderPage()
  await screen.findByText('Add checkout endpoint')

  // Pin a task in its own project.
  await chooseAction('Add checkout endpoint', 'Pin')
  await waitFor(() =>
    expect(sent.some((request) => request.method === 'POST' && request.path === '/api/v1/p/api/runs/a1/pin')).toBe(true),
  )

  // Column selection in the archive adds the Branch column via workspace ui-state.
  cleanup()
  stubArchive({ runs })
  renderPage(createQueryClient(), '/finished?archived=1')
  await screen.findByText('Add checkout endpoint')
  fireEvent.click(screen.getByRole('button', { name: 'Columns' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Branch' }))
  await waitFor(() => expect(screen.getByText('feat/checkout')).toBeTruthy())

  cleanup()
  stubFetch({
    runs: runs.map(run => ({ ...run, seenAt: undefined })),
    projects: [PROJECTS[0]!, { ...PROJECTS[1]!, tags: ['Storefront'] }, PROJECTS[2]!],
  })
  renderPage()
  await screen.findByText('Add checkout endpoint')
  // Filter to the storefront tag (api + web, excluding infra); bulk actions scope to storefront only.
  fireEvent.click(screen.getByRole('button', { name: /storefront/ }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Mark all read 2' })).toBeTruthy())
  expect(screen.queryByRole('button', { name: /^Archive read results/ })).toBeNull()

  // The same search narrows both bulk actions.
  fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks across projects' }), { target: { value: 'endpoint' } })
  await waitFor(() => expect([...unreadMarkers()].map(row => row.getAttribute('data-run-id'))).toEqual(['a1']))

  fireEvent.click(screen.getByRole('button', { name: 'Mark all read 1' }))
  await waitFor(() => {
    expect(sent.filter((request) => request.path.endsWith('/read')).map((request) => request.path)).toEqual(['/api/v1/p/api/runs/a1/read'])
  })

  await screen.findByRole('button', { name: 'Archive read results 1' })
  fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks across projects' }), { target: { value: '' } })
  fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 2' }))
  await waitFor(() => {
    const archivePaths = sent.filter((request) => request.path.endsWith('/runs/archive-finished')).map((request) => request.path).sort()
    expect(archivePaths).toEqual(['/api/v1/p/api/runs/archive-finished', '/api/v1/p/web/runs/archive-finished'])
  })
})

it('keeps task row telemetry accessible after a group move and a filter round trip', async () => {
  localStorage.clear()
  stubArchive()
  const client = createQueryClient()
  renderPage(client, '/finished?tasks=flat&group=status&archived=1')
  await screen.findByText('Bump the runner')
  const row = () => document.querySelector<HTMLElement>('[data-slot="global-task-row"][data-run-id="i1"]')!
  fireEvent.click(within(row()).getByRole('button', { name: 'Usage and telemetry for Bump the runner' }))
  expect(document.querySelector('[data-slot="task-telemetry-popover"]')).not.toBeNull()
  act(() => client.setQueryData(workspaceQueryKeys.runsIndex, (previous: { runs: RunIndexEntry[] }) => ({ ...previous, runs: previous.runs.map((run) => (run.id === 'i1' ? { ...run, status: RUN_STATUS.failed } : run)) })))
  await waitFor(() => expect(row().closest('[data-group-key]')?.getAttribute('data-group-key')).toBe('failed'))
  const input = screen.getByRole('textbox', { name: 'Search tasks across projects' })
  fireEvent.change(input, { target: { value: 'Checkout' } })
  await waitFor(() => expect(row()).toBeNull())
  expect(search()).toContain('tasks=flat')
  fireEvent.change(input, { target: { value: '' } })
  await waitFor(() => expect(row()).not.toBeNull())
  fireEvent.click(within(row()).getByRole('button', { name: 'Usage and telemetry for Bump the runner' }))
  expect(document.querySelector('[data-slot="task-telemetry-popover"]')).not.toBeNull()
})

it('associates summary cells with their headers in DOM order', async () => {
  localStorage.clear()
  stubArchive()
  renderPage(createQueryClient(), '/finished?archived=1')
  await screen.findByText('Bump the runner')
  const table = document.querySelector<HTMLElement>('[data-slot="global-task-row"][data-run-id="i1"]')!.closest('[role="table"]')!
  const headers = [...table.querySelectorAll('[role="columnheader"]')].map((cell) => cell.textContent)
  const row = table.querySelector('[data-run-id="i1"]')!
  const cells = [...row.querySelectorAll(':scope > [role="cell"]')].map((cell) => cell.getAttribute('data-column-id'))
  expect(headers.map((header, index) => [header, cells[index]])).toEqual([
    ['Squawk', 'squawk'], ['Task', 'task'], ['Workflow', 'workflow'], ['Changes', 'diff'],
    ['Reference', 'reference'], ['Usage', 'usage'], ['Started', 'started'],
  ])
})

it('sorts pinned tasks first without grouping results from an old grouped link', async () => {
  localStorage.clear()
  stubFetch({
    runs: [
      { ...RUNS[0]!, id: 'a-unpinned', title: 'Unpinned API task', pinned: false },
      { ...RUNS[0]!, id: 'a-pinned', title: 'Pinned API task', pinned: true },
    ],
  })
  renderPage(createQueryClient(), '/finished?group=project')
  await screen.findByText('Pinned API task')
  expect(screen.queryByRole('group', { name: 'Group tasks by' })).toBeNull()
  expect(document.querySelector('[data-slot="task-group"]')).toBeNull()
  expect(rowIds()).toEqual(['a-pinned', 'a-unpinned'])
})

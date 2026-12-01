// real-clock: component tests use Testing Library waitFor with real timers.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Profiler } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { HostProjectsEntry, HostRunsIndexState, HostRunIndexEntry, ProjectListEntry, RunIndexEntry } from '@open-mercato/cezar-api-client'
import { __clearRememberedStatusesForTests } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { RUNS_INDEX_QUERY_KEY } from '@/api/runs-index-sync'
import { ListViewProvider } from '@/components/list-view'
import { ReferenceStatusRegistry } from '@/components/reference-status'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import {
  jsonResponse, makeHealthResponse, makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState,
  makeHostRunSummary, makeHostsProjectsResponse, makeHostsRunsIndexResponse, makeProject, makeProjectsResponse,
} from '@/test/multi-host.testkit'
import { GlobalTasksRoute } from './global-tasks'

interface Fixture {
  localProjects?: ProjectListEntry[]; localRuns?: RunIndexEntry[]; hostProjects?: HostProjectsEntry[]
  hostStates?: HostRunsIndexState[]; hostRuns?: HostRunIndexEntry[]; holdHostsProjects?: Promise<void>
  failPaths?: Record<string, { status: number; body: unknown }>; hostPrefix?: string | null; initialEntry?: string
}

function mountAllTasks(fixture: Fixture) {
  const requests: Array<{ method: string; url: string }> = []
  const localProjects = fixture.localProjects ?? [makeProject('shared', 'Shared', { repoUrl: 'https://github.com/acme/shared' })]
  if (fixture.hostPrefix) initHostContext({ pathname: `/h/${fixture.hostPrefix}/tasks` })
  const exactGet: Record<string, () => unknown> = {
    '/api/v1/hosts/projects': () => makeHostsProjectsResponse({ localProjects, hosts: fixture.hostProjects ?? [] }),
    '/api/v1/hosts/runs-index': () => makeHostsRunsIndexResponse({ hosts: fixture.hostStates ?? [], runs: fixture.hostRuns ?? [] }),
  }
  const suffixGet: Array<[string, () => unknown]> = [
    ['/api/v1/projects', () => makeProjectsResponse(localProjects)],
    ['/api/v1/health', () => makeHealthResponse(localProjects[0]?.id ?? null)],
    ['/api/v1/runners', () => ({ runners: [] })],
    ['/api/v1/workspace/ui-state', () => ({ taskTable: { expandedColumns: {} } })],
    ['/api/v1/workspace/runs-index', () => ({ runs: fixture.localRuns ?? [], perProjectLimit: 200, truncated: [], referenceStatuses: {}, generation: 'g1', eventSeq: 1 })],
  ]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    requests.push({ method, url })
    const fail = fixture.failPaths?.[url]
    if (fail) return jsonResponse(fail.body, fail.status)
    if (url === '/api/v1/hosts/projects' && fixture.holdHostsProjects) await fixture.holdHostsProjects
    const exact = exactGet[url]
    if (exact) return jsonResponse(exact())
    const suffix = suffixGet.find(([end]) => url.endsWith(end))
    if (suffix) return jsonResponse(suffix[1]())
    if (url.includes('/github/ref-status')) return jsonResponse({ available: true, prs: {}, issues: {}, recheckAfterMs: null })
    return jsonResponse(method === 'POST' ? { ...makeHostRunSummary('r1', { archived: true, pinned: true }), ok: true, count: 1 } : {})
  }))
  const client = createQueryClient()
  const onRender = vi.fn()
  render(
    <QueryClientProvider client={client}><ReferenceStatusRegistry><MemoryRouter initialEntries={[fixture.initialEntry ?? '/tasks']}><ListViewProvider>
      <Profiler id="all-tasks" onRender={onRender}><GlobalTasksRoute /></Profiler><Toaster />
    </ListViewProvider></MemoryRouter></ReferenceStatusRegistry></QueryClientProvider>,
  )
  return { client, requests, onRender }
}

beforeEach(() => { resetHostContextForTests() })
afterEach(() => { act(() => resetToasts()); cleanup(); resetHostContextForTests(); __clearRememberedStatusesForTests(); vi.unstubAllGlobals() })

describe('GlobalTasksRoute multi-host merge, actions, states, and preservation', () => {
  it('merges colliding (projectId, runId) across local and two hosts with plain <a> links, HostBadge, ref statuses, and per-host row/bulk routing', async () => {
    const sharedProj = makeProject('shared', 'Shared', { repoUrl: 'https://github.com/acme/shared' })
    const done = { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' } as const
    const { requests } = mountAllTasks({
      localProjects: [sharedProj],
      localRuns: [{ projectId: 'shared', ...makeHostRunSummary('same-run', { ...done, title: 'Local task' }) }],
      hostProjects: [
        makeHostProjectsEntry('lab-a', 'connected', [sharedProj], 'Lab A'),
        makeHostProjectsEntry('lab-b', 'connected', [sharedProj], 'Lab B'),
        makeHostProjectsEntry('lab-off', 'unreachable', [sharedProj], 'Lab Off'),
      ],
      hostStates: [
        makeHostRunsIndexState('lab-a', { label: 'Lab A', referenceStatuses: { shared: { prs: { 77: 'merged' }, issues: {} } } }),
        makeHostRunsIndexState('lab-b', { label: 'Lab B' }),
        makeHostRunsIndexState('lab-off', { label: 'Lab Off', state: 'unreachable', loaded: true, stale: true }),
      ],
      hostRuns: [
        makeHostRunEntry('lab-a', 'shared', 'same-run', { ...done, title: 'Lab A task', pullRequestUrl: 'https://github.com/acme/shared/pull/77' }),
        makeHostRunEntry('lab-b', 'shared', 'same-run', { ...done, title: 'Lab B task' }),
        makeHostRunEntry('lab-off', 'shared', 'same-run', { ...done, title: 'Lab Off task' }),
      ],
      failPaths: { '/api/v1/hosts/lab-b/api/v1/p/shared/runs/read-all': { status: 503, body: { code: 'host-unreachable', error: 'tunnel dropped' } } },
    })
    await waitFor(() => expect(document.querySelectorAll('[data-slot="global-task-row"]')).toHaveLength(4))
    const localRow = document.querySelector('[data-slot="global-task-row"]:not([data-host-id])') as HTMLElement
    expect(localRow.querySelector('a[data-task-control="title"]')?.getAttribute('href')).toBe('/p/shared/tasks/same-run')
    const labARow = document.querySelector('[data-slot="global-task-row"][data-host-id="lab-a"]') as HTMLElement
    expect(within(labARow).getByText('Lab A')).toBeTruthy()
    expect(labARow.querySelector('a[data-task-control="title"]')?.getAttribute('href')).toBe('/h/lab-a/p/shared/tasks/same-run')
    await waitFor(() => expect(requests.some((r) => r.url.startsWith('/api/v1/hosts/lab-a/api/v1/p/shared/github/ref-status'))).toBe(true))
    expect(document.body.textContent).not.toMatch(/sshAlias|installId/)

    fireEvent.click(labARow.querySelector('[data-slot="pin-toggle"]') as HTMLButtonElement)
    await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.url === '/api/v1/hosts/lab-a/api/v1/p/shared/runs/same-run/pin')).toBe(true))
    expect(document.querySelector('[data-slot="global-bulk-excluded-hosts"]')?.textContent).toContain('Lab Off')
    fireEvent.click(screen.getAllByRole('button', { name: /Mark all read/i })[0]!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Lab B'))
    expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(0)
    expect(requests.some((r) => r.url === '/api/v1/p/shared/runs/read-all')).toBe(true)
    expect(requests.some((r) => r.url === '/api/v1/hosts/lab-a/api/v1/p/shared/runs/read-all')).toBe(true)
    expect(requests.some((r) => r.url === '/api/v1/hosts/lab-b/api/v1/p/shared/runs/read-all')).toBe(true)
    expect(requests.some((r) => r.url.includes('/api/v1/hosts/lab-off/'))).toBe(false)
  })

  it('keeps ?host= narrowed while discovery is pending, then renders stale/offline/connecting/loading states and drops removed ?host=', async () => {
    const proj = makeProject('p1', 'App', { repoUrl: 'https://github.com/acme/app' })
    let releaseDiscovery!: () => void
    const holdHostsProjects = new Promise<void>((resolve) => { releaseDiscovery = resolve })
    const { requests } = mountAllTasks({
      initialEntry: '/tasks?host=removed-host',
      holdHostsProjects,
      localProjects: [proj],
      localRuns: [{ projectId: 'p1', ...makeHostRunSummary('local-done', { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z', title: 'Local task' }) }],
      hostProjects: [
        makeHostProjectsEntry('stale-h', 'unreachable', [proj], 'Stale Box'),
        makeHostProjectsEntry('down-h', 'unreachable', null, 'Down Box'),
        makeHostProjectsEntry('conn-h', 'connecting', null, 'Conn Box'),
        makeHostProjectsEntry('load-h', 'connected', [proj], 'Loading Box'),
      ],
      hostStates: [
        makeHostRunsIndexState('stale-h', { label: 'Stale Box', state: 'unreachable', loaded: true, stale: true }),
        makeHostRunsIndexState('down-h', { label: 'Down Box', state: 'unreachable', loaded: false, stale: true }),
        makeHostRunsIndexState('conn-h', { label: 'Conn Box', state: 'connecting', loaded: false, stale: true }),
        makeHostRunsIndexState('load-h', { label: 'Loading Box', state: 'connected', loaded: false, stale: false }),
      ],
      hostRuns: [makeHostRunEntry('stale-h', 'p1', 'r1', { title: 'Cached stale task', pullRequestUrl: 'https://github.com/acme/app/pull/5' })],
    })
    await waitFor(() => expect(requests.some((r) => r.url.endsWith('/api/v1/workspace/runs-index'))).toBe(true))
    expect(document.querySelectorAll('[data-slot="global-task-row"]')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /Archive finished/i })).toBeNull()
    releaseDiscovery()
    await waitFor(() => expect(screen.getByText('Cached stale task')).toBeTruthy())
    expect(screen.getByText('Local task')).toBeTruthy()
    const staleRow = document.querySelector('[data-slot="global-task-row"][data-host-id="stale-h"]') as HTMLElement
    expect(staleRow.getAttribute('data-host-stale')).toBe('true')
    expect(within(staleRow).getByText('Stale')).toBeTruthy()
    const statusText = document.querySelector('[data-slot="global-hosts-status"]')?.textContent ?? ''
    expect(statusText).toContain('Down Box')
    expect(statusText).toContain('No tasks loaded yet.')
    expect(statusText).not.toMatch(/Offline —|Connecting —|Paused —/)
    expect(statusText).toContain('Loading Box')
    expect(requests.some((r) => r.url.includes('/api/v1/hosts/stale-h/'))).toBe(false)
  })

  it.each([
    { label: 'zero saved hosts at root', hostPrefix: null },
    { label: 'host-prefixed All tasks (/h/lab-a)', hostPrefix: 'lab-a' },
  ])('$label renders no host badge/facet/strip and never fetches /api/v1/hosts/runs-index', async ({ hostPrefix }) => {
    const { client, requests, onRender } = mountAllTasks({
      hostPrefix,
      localRuns: [{ projectId: 'shared', ...makeHostRunSummary('r1', { title: 'Only task' }) }],
      hostProjects: [],
    })
    await waitFor(() => expect(screen.getByText('Only task')).toBeTruthy())
    expect(document.querySelector('[data-slot="host-badge"]')).toBeNull()
    expect(document.querySelector('[data-slot="global-hosts-status"]')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Host$/i })).toBeNull()
    expect(requests.some((r) => r.url.startsWith('/api/v1/hosts/runs-index'))).toBe(false)
    onRender.mockClear()
    await act(async () => { await client.refetchQueries({ queryKey: RUNS_INDEX_QUERY_KEY, exact: true }) })
    expect(onRender).not.toHaveBeenCalled()
  })
})

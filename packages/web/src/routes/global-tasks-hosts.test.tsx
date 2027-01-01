// real-clock: component tests use Testing Library waitFor with real timers.
import { chooseAction } from './hangar.testkit'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { HostsRunsIndexResponse } from '@open-mercato/cezar-api-client'
import { reconcileMainHosts } from '@/api/global-host-events'
import { applyHostsIndexBatch, applyHostsIndexUsage } from '@/api/runs-index-cache'
import { HOSTS_RUNS_INDEX_QUERY_KEY, RUNS_INDEX_QUERY_KEY } from '@/api/runs-index-sync'
import { resetToasts } from '@/components/ui/toaster'
import { resetHostContextForTests } from '@/lib/host-context'
import * as hostSearchLib from '@/lib/host-search'
import { jsonResponse } from '@/test/multi-host.testkit'
import { deliverQueries } from '@/test/deliver-queries'
import {
  makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState, makeHostRunSummary, makeProject, mountAllTasks,
} from './global-tasks-hosts.testkit'

beforeEach(() => { resetHostContextForTests() })
afterEach(() => { act(() => resetToasts()); cleanup(); resetHostContextForTests(); vi.unstubAllGlobals() })

describe('WorkspaceFinishedRoute multi-host merge, actions, states, and preservation', () => {
  it('merges colliding (projectId, runId) across local and two hosts with plain <a> links, host names, ref statuses, and per-host row/bulk routing', async () => {
    const sharedProj = makeProject('shared', 'Shared', { repoUrl: 'https://github.com/acme/shared' })
    const done = { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' } as const
    const { requests } = mountAllTasks({
      localProjects: [sharedProj],
      localRuns: [{ projectId: 'shared', ...makeHostRunSummary('unread', { ...done, seenAt: undefined }) }, { projectId: 'shared', ...makeHostRunSummary('same-run', { ...done, title: 'Local task' }) }],
      hostProjects: [
        makeHostProjectsEntry('lab-a', 'connected', [sharedProj], 'Lab A'),
        makeHostProjectsEntry('lab-b', 'connected', [sharedProj], 'Lab B'),
        makeHostProjectsEntry('lab-off', 'unreachable', [sharedProj], 'Lab Off'),
      ],
      hostStates: [
        makeHostRunsIndexState('lab-a', { label: 'Lab A', referenceStatuses: { shared: { prs: { 77: 'ready' }, issues: {}, conflicts: [77] } } }),
        makeHostRunsIndexState('lab-b', { label: 'Lab B' }),
        makeHostRunsIndexState('lab-off', { label: 'Lab Off', state: 'unreachable', loaded: true, stale: true }),
      ],
      hostRuns: [
        ...['lab-a', 'lab-b', 'lab-off'].map(host => makeHostRunEntry(host, 'shared', 'unread', { ...done, seenAt: undefined })),
        makeHostRunEntry('lab-a', 'shared', 'same-run', { ...done, title: 'Lab A task', pullRequestUrl: 'https://github.com/acme/shared/pull/77' }),
        makeHostRunEntry('lab-b', 'shared', 'same-run', { ...done, title: 'Lab B task' }),
        makeHostRunEntry('lab-off', 'shared', 'same-run', { ...done, title: 'Lab Off task' }),
      ],
      holdPaths: { '/api/v1/hosts/lab-a/api/v1/p/shared/github/ref-status?prs=77': new Promise<void>(() => {}) },
      failPaths: { '/api/v1/hosts/lab-b/api/v1/p/shared/runs/unread/read': { status: 503, body: { code: 'host-unreachable', error: 'tunnel dropped' } } },
    })
    await waitFor(() => expect(document.querySelectorAll('[data-slot="hangar-read-row"]')).toHaveLength(4))
    const localRow = document.querySelector('[data-slot="hangar-read-row"]:not([data-host-id])') as HTMLElement
    expect(localRow.querySelector('a[data-task-control="title"]')?.getAttribute('href')).toBe('/p/shared/tasks/same-run')
    const labARow = document.querySelector('[data-slot="hangar-read-row"][data-host-id="lab-a"]') as HTMLElement
    expect(within(labARow).getByText('Lab A')).toBeTruthy()
    expect(labARow.querySelector('a[data-task-control="title"]')?.getAttribute('href')).toBe('/h/lab-a/p/shared/tasks/same-run')
    await waitFor(() => expect(requests.some((r) => r.url.startsWith('/api/v1/hosts/lab-a/api/v1/p/shared/github/ref-status'))).toBe(true))
    expect(labARow.textContent).toContain('PR #77 merge conflicts')
    expect(document.body.textContent).not.toMatch(/sshAlias|installId/)

    await chooseAction('Lab A task', 'Pin')
    await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.url === '/api/v1/hosts/lab-a/api/v1/p/shared/runs/same-run/pin')).toBe(true))
    expect(document.querySelector('[data-slot="global-bulk-excluded-hosts"]')?.textContent).toContain('Lab Off')
    fireEvent.click(screen.getAllByRole('button', { name: /Mark all read/i })[0]!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Lab B'))
    expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(0)
    expect(requests.some((r) => r.url === '/api/v1/p/shared/runs/unread/read')).toBe(true)
    expect(requests.some((r) => r.url === '/api/v1/hosts/lab-a/api/v1/p/shared/runs/unread/read')).toBe(true)
    expect(requests.some((r) => r.url === '/api/v1/hosts/lab-b/api/v1/p/shared/runs/unread/read')).toBe(true)
    expect(requests.some((r) => r.url.includes('/api/v1/hosts/lab-off/'))).toBe(false)
  })

  it('keeps ?host= narrowed while discovery is pending, then renders stale/offline/connecting/loading states and drops removed ?host=', async () => {
    const proj = makeProject('p1', 'App', { repoUrl: 'https://github.com/acme/app' })
    let releaseDiscovery!: () => void
    const holdHostsProjects = new Promise<void>((resolve) => { releaseDiscovery = resolve })
    const { requests } = mountAllTasks({
      initialEntry: '/finished?host=removed-host',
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
    expect(document.querySelectorAll('[data-slot="hangar-read-row"]')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /Archive read results/i })).toBeNull()
    releaseDiscovery()
    await waitFor(() => expect(screen.getByText('Cached stale task')).toBeTruthy())
    expect(screen.getByText('Local task')).toBeTruthy()
    const staleRow = document.querySelector('[data-slot="hangar-read-row"][data-host-id="stale-h"]') as HTMLElement
    expect(staleRow.getAttribute('data-host-stale')).toBe('true')
    expect(within(staleRow).getByText('host is offline')).toBeTruthy()
    const statusText = document.querySelector('[data-slot="global-hosts-status"]')?.textContent ?? ''
    expect(statusText).toContain('Down Box')
    expect(statusText).toContain('No tasks loaded yet.')
    expect(statusText).not.toMatch(/Offline —|Connecting —|Paused —/)
    expect(statusText).toContain('Loading Box')
    expect(requests.some((r) => r.url.includes('/api/v1/hosts/stale-h/'))).toBe(false)
  })

  it('offers one Undo for the answers of two hosts, names the failed project and skips the offline host', async () => {
    const project = makeProject('shared', 'Shared')
    const hosts = ['first', 'second', 'offline']
    const { requests } = mountAllTasks({
      localRuns: [{ projectId: 'shared', ...makeHostRunSummary('same') }],
      hostProjects: hosts.map(id => makeHostProjectsEntry(id, id === 'offline' ? 'unreachable' : 'connected', [project], id)),
      hostStates: hosts.map(id => makeHostRunsIndexState(id, { label: id, stale: id === 'offline' })),
      hostRuns: hosts.map(id => makeHostRunEntry(id, 'shared', 'same', { title: `Result on ${id}` })),
      failPaths: { '/api/v1/hosts/second/api/v1/p/shared/runs/archive-finished': { status: 503, body: { error: 'Write refused' } } },
      archiveAnswer: ids => jsonResponse({ archived: 1, ids, pinnedIds: ids, receipts: Object.fromEntries(ids.map(id => [id, `receipt-${id}`])), skipped: [] }),
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 3' }))
    const undo = await screen.findByRole('button', { name: 'Undo' })
    const notice = document.querySelector('[data-slot="toast"]')?.textContent
    expect(notice).toMatch(/Archived 2 tasks.*second.*Shared.*Write refused/)
    expect(screen.getByText('Result on second')).toBeTruthy()
    expect(document.querySelector('[data-slot="global-bulk-excluded-hosts"]')?.textContent).toContain('offline')
    fireEvent.click(undo)
    const paths = ['', '/api/v1/hosts/first'].flatMap(prefix => ['archive-finished', 'same/archive'].map(path => `${prefix}/api/v1/p/shared/runs/${path}`))
    await waitFor(() => expect(requests.filter(r => r.method === 'POST').map(r => r.url).sort()).toEqual([
      ...paths, '/api/v1/hosts/second/api/v1/p/shared/runs/archive-finished',
    ].sort()))
  })

  it('batches a long list in order and keeps the first answer for Undo when the next batch fails', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `task${i}`)
    const batches: string[][] = []
    let answer!: (response: Response) => void
    const { requests } = mountAllTasks({
      localRuns: ids.map(id => ({ ...makeHostRunSummary(id), projectId: 'shared' })),
      archiveAnswer: batch => {
        batches.push(batch)
        if (batches.length === 1) return new Promise<Response>(resolve => { answer = resolve })
        return jsonResponse({ error: 'Last batch failed' }, 503)
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 1001' }))
    expect(document.querySelector('[data-slot="task-list-items"][data-virtualized="true"]')).toBeTruthy()
    await waitFor(() => expect(batches).toHaveLength(1))
    expect(batches[0]).toHaveLength(1000)
    const first = batches[0]![0]!
    await act(async () => answer(jsonResponse({ archived: 1, ids: [first], pinnedIds: [first], receipts: { [first]: 'receipt-1' }, skipped: [] })))
    const undo = await screen.findByRole('button', { name: 'Undo' })
    expect(batches.map(batch => batch.length)).toEqual([1000, 1])
    expect(batches.flat().sort()).toEqual(ids.sort())
    expect(document.querySelector('[data-slot="toast"]')?.textContent).toMatch(/Archived 1 task.*Shared.*Last batch failed/)
    fireEvent.click(undo)
    await waitFor(() => expect(requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual(
      ['archive-finished', 'archive-finished', `${first}/archive`].map(path => `/api/v1/p/shared/runs/${path}`),
    ))
  })

  it('queues one slice read per touched host after a bulk sweep without overwriting restored or late-arriving rows (Class A)', async () => {
    const proj = makeProject('p1', 'App')
    const done = { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' } as const
    let releaseSlowHost!: () => void
    const slowUrl = '/api/v1/hosts/lab-b/api/v1/p/p1/runs/archive-finished'
    const hostStates = [makeHostRunsIndexState('lab-a', { label: 'Lab A' }), makeHostRunsIndexState('lab-b', { label: 'Lab B' })]
    const { client, requests } = mountAllTasks({
      localProjects: [proj],
      hostProjects: [makeHostProjectsEntry('lab-a', 'connected', [proj], 'Lab A'), makeHostProjectsEntry('lab-b', 'connected', [proj], 'Lab B')],
      hostStates,
      hostRuns: [makeHostRunEntry('lab-a', 'p1', 'a-restored', { ...done, title: 'Restored during sweep' }), makeHostRunEntry('lab-b', 'p1', 'b-done', { ...done, title: 'Archived on B' })],
      hostSliceResponder: (hostId) => hostId === 'lab-a'
        ? { hosts: [hostStates[0]!], runs: [makeHostRunEntry('lab-a', 'p1', 'a-restored', { ...done, archived: false }), makeHostRunEntry('lab-a', 'p1', 'a-new', { ...done, archived: false })], eventSeq: 12 }
        : { hosts: [hostStates[1]!], runs: [makeHostRunEntry('lab-b', 'p1', 'b-done', { ...done, archived: true })], eventSeq: 12 },
      holdPaths: { [slowUrl]: new Promise<void>((resolve) => { releaseSlowHost = resolve }) },
    })
    await waitFor(() => expect(screen.getByText('Restored during sweep')).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: /Archive read results/i })[0]!)
    await waitFor(() => expect(requests.some((r) => r.url === slowUrl)).toBe(true))
    await act(async () => { releaseSlowHost() })

    await waitFor(() => expect(requests.filter((r) => r.url.startsWith('/api/v1/hosts/runs-index?hostId=')).map((r) => r.url)).toEqual([
      '/api/v1/hosts/runs-index?hostId=lab-a', '/api/v1/hosts/runs-index?hostId=lab-b',
    ]))
    const finalRuns = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.runs ?? []
    expect(finalRuns.find((r) => r.id === 'a-restored')?.archived).toBe(false)
    expect(finalRuns.find((r) => r.id === 'a-new')?.archived).toBe(false)
    expect(finalRuns.find((r) => r.id === 'b-done')?.archived).toBe(true)
  })

  it('surfaces failed host discovery with a Retry action in the status strip and recovers on retry (P5)', async () => {
    const proj = makeProject('p1', 'App')
    mountAllTasks({
      localProjects: [proj],
      localRuns: [{ projectId: 'p1', ...makeHostRunSummary('local-1', { title: 'Local task' }) }],
      hostProjects: [makeHostProjectsEntry('lab-a', 'connected', [proj], 'Lab A')],
      hostStates: [makeHostRunsIndexState('lab-a', { label: 'Lab A' })],
      hostRuns: [makeHostRunEntry('lab-a', 'p1', 'remote-1', { title: 'Recovered remote task' })],
      failOncePaths: { '/api/v1/hosts/projects': { status: 503, body: { error: 'host registry unavailable' } } },
    })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('host registry unavailable'))
    expect(screen.getByText('Local task')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Retry$/i }))
    await waitFor(() => expect(screen.getByText('Recovered remote task')).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    { label: 'zero saved hosts at root', hostPrefix: null },
    { label: 'main server with saved hosts', hostPrefix: null, local: true },
    { label: 'host-prefixed Finished (/h/lab-a)', hostPrefix: 'lab-a' },
  ])('$label renders no host badge/facet/strip and never fetches /api/v1/hosts/runs-index', async ({ hostPrefix, local }) => {
    const { client, requests, onRender } = mountAllTasks({
      hostPrefix,
      ...(local ? { initialEntry: '/finished?scope=local&host=lab-a' } : {}),
      localRuns: [{ projectId: 'shared', ...makeHostRunSummary('r1', { title: 'Only task' }) }],
      hostProjects: local ? [makeHostProjectsEntry('lab-a', 'connected', [makeProject('shared')])] : [],
    })
    await waitFor(() => expect(screen.getByText('Only task')).toBeTruthy())
    expect(document.querySelector('[data-slot="host-badge"]')).toBeNull()
    expect(document.querySelector('[data-slot="global-hosts-status"]')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Host$/i })).toBeNull()
    expect(requests.some((r) => r.url.startsWith('/api/v1/hosts/runs-index'))).toBe(false)
    onRender.mockClear()
    await deliverQueries(() => client.refetchQueries({ queryKey: RUNS_INDEX_QUERY_KEY, exact: true }))
    expect(onRender).not.toHaveBeenCalled()
  })

  it('filters extra /api/v1/hosts/runs-search hits by facets/view, keeps answer-time exclusions across host filter changes, drops newly indexed hits, and normalizes unknown ?host=', async () => {
    const p1 = makeProject('p1', 'App')
    const p2 = makeProject('p2', 'Other')
    using selectSpy = vi.spyOn(hostSearchLib, 'selectExtraHostSearchHits')
    const liveRun = makeHostRunEntry('lab-a', 'p1', 'live-hit', { title: 'Needle live row' })
    const extraRun = makeHostRunEntry('lab-a', 'p1', 'old-hit', { title: 'Needle beyond window', archived: false })
    const { client, requests } = mountAllTasks({
      initialEntry: '/finished?q=needle&host=removed-host&project=lab-a/p1',
      localProjects: [p1],
      hostProjects: [
        makeHostProjectsEntry('lab-a', 'connected', [p1, p2], 'Lab A'),
        makeHostProjectsEntry('lab-off', 'unreachable', null, 'Lab Off'),
      ],
      hostStates: [
        makeHostRunsIndexState('lab-a', { label: 'Lab A' }),
        makeHostRunsIndexState('lab-off', { label: 'Lab Off', state: 'unreachable', loaded: false, stale: true }),
      ],
      hostRuns: [liveRun],
      hostSearchResponses: {
        needle: {
          runs: [
            liveRun,
            extraRun,
            makeHostRunEntry('lab-a', 'p2', 'other-proj-hit', { title: 'Needle other project', archived: false }),
            makeHostRunEntry('lab-a', 'p1', 'archived-hit', { title: 'Needle archived', archived: true }),
          ],
          truncated: [{ hostId: 'lab-a', projectId: 'p1' }],
          unanswered: [{ hostId: 'lab-off', label: 'Lab Off', state: 'unreachable', reason: 'not-connected' }],
        },
      },
    })
    await waitFor(() => expect(document.querySelector('[data-slot="host-search-extra-row"][data-run-id="old-hit"]')).not.toBeNull())
    const extraRow = document.querySelector('[data-slot="host-search-extra-row"][data-run-id="old-hit"]') as HTMLAnchorElement
    expect(extraRow.getAttribute('href')).toBe('/h/lab-a/p/p1/tasks/old-hit')
    expect(extraRow.textContent).toContain('Needle beyond window')
    expect(extraRow.textContent).toContain('Lab A')
    expect(extraRow.querySelector('button')).toBeNull()
    expect(document.querySelector('[data-slot="host-search-extra-row"][data-run-id="other-proj-hit"]')).toBeNull()
    expect(document.querySelector('[data-slot="host-search-extra-row"][data-run-id="archived-hit"]')).toBeNull()
    expect(document.querySelector('[data-slot="host-search-unanswered"]')?.textContent).toBe('Not searched: Lab Off (offline).')
    expect(document.querySelector('[data-slot="host-search-truncated"]')?.textContent).toBe('More matches in App (Lab A). Type more to narrow them.')
    expect(document.querySelector('[data-slot="global-tasks-truncated"]')).toBeNull()
    expect(requests.some((r) => r.url === '/api/v1/hosts/runs-search?q=needle')).toBe(true)

    // Usage ticks, row deletes, and subsequent host filter changes must not re-run extra-hit selection or revive deleted rows.
    const callsAfterSearch = selectSpy.mock.calls.length
    const curIndex = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)!
    const afterUsage = applyHostsIndexUsage(curIndex, 'lab-a', 'p1', { 'live-hit': { cpuPct: 10, rssBytes: 1024, procCount: 1 } })
    act(() => client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, afterUsage))
    const afterDelete = applyHostsIndexBatch(afterUsage, [
      { type: 'change', change: { type: 'deleted', hostId: 'lab-a', project: 'p1', seq: 11, id: 'live-hit' } },
    ]).index
    act(() => client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, afterDelete))
    await waitFor(() => expect(document.querySelector('[data-slot="hangar-read-row"][data-run-id="live-hit"]')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: /Filter by host/i }))
    fireEvent.click(await screen.findByRole('option', { name: /Lab A/i }))
    expect(document.querySelector('[data-slot="host-search-extra-row"][data-run-id="live-hit"]')).toBeNull()
    expect(selectSpy).toHaveBeenCalledTimes(callsAfterSearch)

    // When an extra hit enters the live index via delta, its duplicate read-only link drops immediately.
    const afterEnter = applyHostsIndexBatch(afterDelete, [
      { type: 'change', change: { type: 'run', hostId: 'lab-a', project: 'p1', seq: 12, run: extraRun } },
    ]).index
    act(() => client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, afterEnter))
    await waitFor(() => expect(document.querySelector('[data-slot="host-search-extra-row"][data-run-id="old-hit"]')).toBeNull())
    expect(document.querySelector('[data-slot="hangar-read-row"][data-run-id="old-hit"]')).not.toBeNull()
  })

  it('unions live hosts cockpitTaskFilters sorted by (order, id) and scopes mixed-plugin bulk actions to matching hosts', async () => {
    const proj = makeProject('p1', 'App')
    const done = { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' } as const
    const autoFilter = { id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 }
    const nightlyFilter = { id: 'nightly', label: 'Nightly', emptyText: 'No nightly tasks.', order: 5 }
    const { requests } = mountAllTasks({
      localProjects: [proj],
      localTaskFilters: [autoFilter],
      hostTaskFilters: { 'lab-a': [nightlyFilter], 'lab-b': [] },
      localRuns: [{ ...makeHostRunSummary('local-auto', { ...done, title: 'Local auto', cockpitFilters: ['automations'] }), projectId: 'p1' }],
      hostProjects: [
        makeHostProjectsEntry('lab-a', 'connected', [proj], 'Lab A'),
        makeHostProjectsEntry('lab-b', 'connected', [proj], 'Lab B'),
      ],
      hostStates: [
        makeHostRunsIndexState('lab-a', { label: 'Lab A' }),
        makeHostRunsIndexState('lab-b', { label: 'Lab B' }),
      ],
      hostRuns: [
        makeHostRunEntry('lab-a', 'p1', 'a-nightly', { ...done, title: 'Lab A nightly', cockpitFilters: ['nightly'] }),
        makeHostRunEntry('lab-b', 'p1', 'b-direct', { ...done, title: 'Lab B direct' }),
      ],
    })
    const filter = await screen.findByRole('button', { name: /^Filter$/ })
    if (filter.getAttribute('aria-expanded') === 'false') fireEvent.click(filter)
    await waitFor(() => {
      const chips = [...document.querySelectorAll('[data-slot="origin-filter"] [data-origin]')].map((el) => el.getAttribute('data-origin'))
      expect(chips).toEqual(['all', 'direct', 'nightly', 'automations'])
    })
    fireEvent.click(within(document.querySelector('[data-slot="origin-filter"]') as HTMLElement).getByRole('button', { name: 'Nightly 1' }))
    await waitFor(() => expect(screen.getByText('Lab A nightly')).toBeTruthy())
    expect(screen.queryByText('Lab B direct')).toBeNull()
    expect(screen.queryByText('Local auto')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Archive read results 1' }))
    await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.url === '/api/v1/hosts/lab-a/api/v1/p/p1/runs/archive-finished')).toBe(true))
    expect(requests.some((r) => r.method === 'POST' && r.url.includes('/lab-b/') && r.url.endsWith('/archive-finished'))).toBe(false)
    expect(requests.some((r) => r.method === 'POST' && r.url === '/api/v1/p/p1/runs/archive-finished')).toBe(false)
  })

  it('coerces an unavailable saved origin for extra remote search hits and recovers failed remote health on reconciliation', async () => {
    const proj = makeProject('p1', 'App')
    const nightlyFilter = { id: 'nightly', label: 'Nightly', emptyText: 'No nightly tasks.', order: 5 }
    const extraRun = makeHostRunEntry('lab-a', 'p1', 'old-hit', { title: 'Archived needle match', createdAt: '2026-10-01T10:00:00Z' })
    const { client } = mountAllTasks({
      localProjects: [proj],
      hostTaskFilters: { 'lab-a': [nightlyFilter] },
      failOncePaths: { '/api/v1/hosts/lab-a/api/v1/health': { status: 502, body: { error: 'transient gateway error' } } },
      hostProjects: [makeHostProjectsEntry('lab-a', 'connected', [proj], 'Lab A')],
      hostStates: [makeHostRunsIndexState('lab-a', { label: 'Lab A' })],
      hostRuns: [makeHostRunEntry('lab-a', 'p1', 'live-hit', { title: 'Live hit' })],
      hostSearchResponses: { needle: { runs: [extraRun], truncated: [], unanswered: [] } },
      initialEntry: '/finished?origin=missing&q=needle',
    })
    // Initial health fails transiently on lab-a -> no filters -> ?origin=missing coerces to All so extra hit renders.
    await waitFor(() => expect(document.querySelector('[data-slot="host-search-extra-row"][data-run-id="old-hit"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="origin-filter"]')).toBeNull()

    // Later host reconciliation invalidates host health and recovers lab-a's nightly filter chip.
    await act(async () => { await Promise.all(reconcileMainHosts(client, false)) })
    const filter = await screen.findByRole('button', { name: /^Filter$/ })
    if (filter.getAttribute('aria-expanded') === 'false') fireEvent.click(filter)
    await waitFor(() => {
      const chips = [...document.querySelectorAll('[data-slot="origin-filter"] [data-origin]')].map((el) => el.getAttribute('data-origin'))
      expect(chips).toEqual(['all', 'direct', 'nightly'])
    })
  })
})

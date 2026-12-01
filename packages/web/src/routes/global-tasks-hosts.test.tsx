// real-clock: component tests use Testing Library waitFor with real timers.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { HostsRunsIndexResponse } from '@open-mercato/cezar-api-client'
import { __clearRememberedStatusesForTests } from '@/api/queries'
import { HOSTS_RUNS_INDEX_QUERY_KEY, RUNS_INDEX_QUERY_KEY } from '@/api/runs-index-sync'
import { resetToasts } from '@/components/ui/toaster'
import { resetHostContextForTests } from '@/lib/host-context'
import {
  makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState, makeHostRunSummary, makeProject, mountAllTasks,
} from './global-tasks-hosts.testkit'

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

  it('patches only request-time runIds and origin when a bulk sweep settles after concurrent deltas or origin switch (P2)', async () => {
    const proj = makeProject('p1', 'App')
    const done = { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' } as const
    let releaseSlowHost!: () => void
    const slowUrl = '/api/v1/hosts/lab-b/api/v1/p/p1/runs/archive-finished'
    const { client, requests } = mountAllTasks({
      initialEntry: '/tasks?origin=direct',
      automations: true,
      localProjects: [proj],
      hostProjects: [
        makeHostProjectsEntry('lab-a', 'connected', [proj], 'Lab A'),
        makeHostProjectsEntry('lab-b', 'connected', [proj], 'Lab B'),
      ],
      hostStates: [makeHostRunsIndexState('lab-a', { label: 'Lab A' }), makeHostRunsIndexState('lab-b', { label: 'Lab B' })],
      hostRuns: [
        makeHostRunEntry('lab-a', 'p1', 'a-old', { ...done, title: 'Lab A direct done' }),
        makeHostRunEntry('lab-a', 'p1', 'a-auto', { ...done, automationId: 'nightly', title: 'Lab A auto done' }),
        makeHostRunEntry('lab-b', 'p1', 'b-old', { ...done, title: 'Lab B direct done' }),
      ],
      holdPaths: { [slowUrl]: new Promise<void>((resolve) => { releaseSlowHost = resolve }) },
    })
    await waitFor(() => expect(screen.getByText('Lab A direct done')).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: /Archive finished/i })[0]!)
    await waitFor(() => expect(requests.some((r) => r.url === slowUrl)).toBe(true))

    // While lab-b's request is still in flight, a new terminal task arrives on fast lab-a AND the user switches origin to Automations.
    act(() => {
      client.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, (cur) => cur && ({
        ...cur,
        runs: [...cur.runs, makeHostRunEntry('lab-a', 'p1', 'a-new', { ...done, title: 'Lab A late arrival' })],
      }))
    })
    const originFilter = document.querySelector('[data-slot="origin-filter"]') as HTMLElement
    fireEvent.click(within(originFilter).getByRole('button', { name: /Automations/i }))
    await act(async () => { releaseSlowHost() })

    await waitFor(() => {
      const runs = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.runs ?? []
      expect(runs.find((r) => r.id === 'a-old')?.archived).toBe(true)
      expect(runs.find((r) => r.id === 'b-old')?.archived).toBe(true)
    })
    const finalRuns = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.runs ?? []
    expect(finalRuns.find((r) => r.id === 'a-new')?.archived).toBe(false)
    expect(finalRuns.find((r) => r.id === 'a-auto')?.archived).toBe(false)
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

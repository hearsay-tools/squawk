import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ProjectsResponse, RunsIndexResponse } from '@open-mercato/cezar-api-client'

import { createQueryClient } from '@/api/query-client'
import { mainQueryKeys } from '@/api/hosts'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { applyHostsIndexBatch, applyHostsIndexUsage } from '@/api/runs-index-cache'
import { RUNS_INDEX_RECONCILE_HOLD_MS } from '@/api/runs-index-sync'
import {
  makeHostProjectsEntry,
  makeHostRunEntry,
  makeHostRunsIndexState,
  makeHostRunSummary,
  makeHostsProjectsResponse,
  makeHostsRunsIndexResponse,
  makeProject,
} from '@/test/multi-host.testkit'
import { useWorkspaceSignals } from './use-workspace-signals'

const project = (id: string) => ({ id, name: id, root: `/repos/${id}`, status: 'ok' })
const INDEX: RunsIndexResponse = {
  runs: [
    { projectId: 'a', id: 'a1', title: 'a1', status: RUN_STATUS.running, createdAt: '2026-01-02', archived: false, workflow: 'quick-task', workflowLabel: 'Quick task', tokensUsed: 0 },
    { projectId: 'b', id: 'b1', title: 'b1', status: RUN_STATUS.running, createdAt: '2026-01-01', archived: false, workflow: 'quick-task', workflowLabel: 'Quick task', tokensUsed: 0 },
  ] as RunsIndexResponse['runs'],
  referenceStatuses: {}, perProjectLimit: 200, truncated: ['b'], generation: 'g1', eventSeq: 0,
}

const HEALTH = { bootProject: 'a', capabilities: {} }

let client: QueryClient
/** What `GET /workspace/projects` answers: the registry ids of the moment. */
let registry: string[]
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
const indexReads = () => vi.mocked(fetch).mock.calls.filter(([path]) => String(path).includes('/workspace/runs-index'))
const setRegistry = (ids: string[]) => act(() => {
  registry = ids
  client.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, (current) => ({ ...current!, projects: ids.map(project) } as ProjectsResponse))
})

beforeEach(() => {
  vi.useFakeTimers()
  registry = ['a', 'b']
  vi.stubGlobal('fetch', vi.fn(async (path: string) => new Response(JSON.stringify(
    String(path).includes('/workspace/runs-index') ? INDEX
      : String(path).includes('/workspace/projects') ? { projects: registry.map(project), bootProject: 'a' }
        : String(path).endsWith('/health') ? HEALTH : {},
  ))))
  client = createQueryClient()
  client.setQueryData(queryKeys.health, HEALTH)
  client.setQueryData(workspaceQueryKeys.projects, { projects: registry.map(project), bootProject: 'a' })
  client.setQueryData(workspaceQueryKeys.runsIndex, INDEX)
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('useWorkspaceSignals: registry id-set changes (hearsay-tools/cezarion#2729)', () => {
  it('a new project id reconciles the index once, after the hold', async () => {
    renderHook(() => useWorkspaceSignals(), { wrapper })
    await act(async () => vi.advanceTimersByTimeAsync(0))
    const before = indexReads().length
    setRegistry(['a', 'b', 'c'])
    await act(async () => vi.advanceTimersByTimeAsync(RUNS_INDEX_RECONCILE_HOLD_MS))
    expect(indexReads().length).toBe(before + 1)
  })

  it('a removed project id drops its rows with no request', async () => {
    renderHook(() => useWorkspaceSignals(), { wrapper })
    await act(async () => vi.advanceTimersByTimeAsync(0))
    const before = indexReads().length
    setRegistry(['a'])
    // TanStack notifies observers on its next tick.
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(client.getQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex)?.runs.map((row) => row.id)).toEqual(['a1'])
    expect(client.getQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex)?.truncated).toEqual([])
    await act(async () => vi.advanceTimersByTimeAsync(RUNS_INDEX_RECONCILE_HOLD_MS * 2))
    expect(indexReads().length).toBe(before)
  })

  it('a reorder or rename is not a registry change', async () => {
    renderHook(() => useWorkspaceSignals(), { wrapper })
    await act(async () => vi.advanceTimersByTimeAsync(0))
    const before = indexReads().length
    setRegistry(['b', 'a'])
    await act(async () => vi.advanceTimersByTimeAsync(RUNS_INDEX_RECONCILE_HOLD_MS * 2))
    expect(indexReads().length).toBe(before)
  })
})

it('keeps the shell observer quiet when token and usage fields change', async () => {
  const render = vi.fn(() => useWorkspaceSignals())
  const { result } = renderHook(render, { wrapper })
  await act(async () => vi.advanceTimersByTimeAsync(0))
  const before = render.mock.calls.length
  const signals = result.current?.signals
  act(() => client.setQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex, (current) => ({
    ...current!, runs: current!.runs.map((row) => ({ ...row, tokensUsed: 99, usage: { cpuPct: 20, rssBytes: 1024, procCount: 1 } })),
  })))
  await act(async () => vi.advanceTimersByTimeAsync(0))
  expect(render).toHaveBeenCalledTimes(before)
  expect(result.current?.signals).toBe(signals)
  act(() => client.setQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex, (current) => ({
    ...current!, runs: current!.runs.map((row) => ({ ...row, archived: true })),
  })))
  await act(async () => vi.advanceTimersByTimeAsync(0))
  expect(result.current?.signals?.get('a')?.inMotion).toBe(0)
  expect(render.mock.calls.length).toBeGreaterThan(before)
})

describe('useWorkspaceSignals: remote host signals (hearsay-tools/squawk#4541)', () => {
  it('makes no hosts runs-index request with zero saved hosts', async () => {
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({ localProjects: [makeProject('a')] }))
    const { result } = renderHook(() => useWorkspaceSignals(), { wrapper })
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(result.current?.hostSignals).toBeUndefined()
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('/hosts/runs-index'))).toBe(false)
  })

  it('tracks connected host needs-you counts, stays quiet on host-usage ticks, and drops stale hosts', async () => {
    const hostsProjects = makeHostsProjectsResponse({
      localProjects: [makeProject('a')],
      hosts: [makeHostProjectsEntry('alpha', 'connected', [makeProject('api', 'API')], 'Alpha')],
    })
    const initialHostsIndex = makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('alpha', { state: 'connected', loaded: true, stale: false })],
      runs: [makeHostRunEntry('alpha', 'api', 'r1', { status: RUN_STATUS.running })],
    })
    client.setQueryData(mainQueryKeys.hostsProjects, hostsProjects)
    client.setQueryData(mainQueryKeys.hostsRunsIndex, initialHostsIndex)

    const render = vi.fn(() => useWorkspaceSignals())
    const { result } = renderHook(render, { wrapper })
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(result.current?.hostSignals?.byHost.get('alpha')?.get('api')?.inMotion).toBe(1)

    // Usage tick produces zero extra renders and keeps object reference.
    const rendersBeforeUsage = render.mock.calls.length
    const snapBeforeUsage = result.current?.hostSignals
    act(() => client.setQueryData(mainQueryKeys.hostsRunsIndex, applyHostsIndexUsage(initialHostsIndex, 'alpha', 'api', {
      r1: { cpuPct: 12, rssBytes: 2048, procCount: 1 },
    })))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(render).toHaveBeenCalledTimes(rendersBeforeUsage)
    expect(result.current?.hostSignals).toBe(snapBeforeUsage)

    // Host task asks a question -> needsYou rises to 1.
    const withAsk = applyHostsIndexBatch(initialHostsIndex, [
      { type: 'change', change: { type: 'run', hostId: 'alpha', project: 'api', seq: 11, run: makeHostRunSummary('r1', { status: RUN_STATUS.waiting }) } },
    ]).index
    act(() => client.setQueryData(mainQueryKeys.hostsRunsIndex, withAsk))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(result.current?.hostSignals?.byHost.get('alpha')?.get('api')?.needsYou).toBe(1)

    // Stale host's rows are excluded from counts.
    act(() => client.setQueryData(mainQueryKeys.hostsRunsIndex, {
      ...withAsk,
      hosts: [makeHostRunsIndexState('alpha', { state: 'unreachable', loaded: true, stale: true })],
    }))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(result.current?.hostSignals?.byHost.has('alpha')).toBe(false)
    expect(result.current?.hostSignals?.knownHosts.has('alpha')).toBe(false)
  })
})

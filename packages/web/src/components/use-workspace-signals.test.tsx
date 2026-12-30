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
  makeHostsSignalsResponse,
  makeHealthResponse,
  makeProject,
} from '@/test/multi-host.testkit'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { useWorkspaceSignals } from './use-workspace-signals'

const project = (id: string) => ({ id, name: id, root: `/repos/${id}`, status: 'ok' })
const INDEX: RunsIndexResponse = {
  runs: [
    { projectId: 'a', id: 'a1', title: 'a1', status: RUN_STATUS.running, createdAt: '2026-01-02', archived: false, workflow: 'quick-task', workflowLabel: 'Quick task', tokensUsed: 0 },
    { projectId: 'b', id: 'b1', title: 'b1', status: RUN_STATUS.running, createdAt: '2026-01-01', archived: false, workflow: 'quick-task', workflowLabel: 'Quick task', tokensUsed: 0 },
  ] as RunsIndexResponse['runs'],
  referenceStatuses: {}, perProjectLimit: 200, truncated: ['b'], generation: 'g1', eventSeq: 0,
}

const HEALTH = makeHealthResponse('a')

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
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 3) })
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

afterEach(() => { cleanup(); resetHostContextForTests(); vi.unstubAllGlobals(); vi.useRealTimers() })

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

it('counts a finished task with an open worker apart from the signals, until the worker settles', async () => {
  const parent = { ...INDEX.runs[0]!, id: 'a2', status: RUN_STATUS.done, seenAt: '2026-01-02', finishedAt: '2026-01-02' }
  client.setQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex, { ...INDEX, runs: [...INDEX.runs, parent], openWorkers: { a: { a2: ['w'] }, b: {} } })
  const { result } = renderHook(() => useWorkspaceSignals(), { wrapper })
  await act(async () => vi.advanceTimersByTimeAsync(0))
  const signals = result.current?.signals
  // The chip for other projects, the rail and the notifications read `signals`.
  expect(signals?.get('a')?.inMotion).toBe(1)
  expect(result.current?.workerParents).toEqual(new Map([['a', 1]]))
  act(() => client.setQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex, (current) => ({ ...current!, openWorkers: { a: {}, b: {} } })))
  await act(async () => vi.advanceTimersByTimeAsync(0))
  expect(result.current?.workerParents).toEqual(new Map())
  expect(result.current?.signals).toBe(signals)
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
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('/hosts/signals'))).toBe(false)
  })

  it('reads GET /api/v1/hosts/signals under /h/<hostId>/ and stays quiet when polled counts do not change', async () => {
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    try {
      initHostContext({ pathname: '/h/alpha/p/a/' })
      const initialSignals = makeHostsSignalsResponse({
        localKnown: true,
        localSignals: { cezar: { needsYou: 2, failedUnread: 0, inMotion: 0, finishedUnread: 0 } },
        hosts: [
          { id: 'alpha', state: 'connected', known: true, signals: {} },
          { id: 'beta', state: 'connected', known: true, signals: { web: { needsYou: 0, failedUnread: 0, inMotion: 1, finishedUnread: 0 } } },
        ],
      })
      let responseBody = initialSignals
      let signalsFetches = 0
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input)
        if (path === '/api/v1/hosts/signals') {
          signalsFetches += 1
          return new Response(JSON.stringify(responseBody), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify(
          path.includes('/workspace/runs-index') ? INDEX
            : path.includes('/workspace/projects') ? { projects: registry.map(project), bootProject: 'a' }
              : path.endsWith('/health') ? HEALTH : {},
        ))
      }))

      const render = vi.fn(() => useWorkspaceSignals())
      const { result } = renderHook(render, { wrapper })
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(signalsFetches).toBe(1)
      expect(result.current?.hostSignals?.local?.known).toBe(true)
      expect(result.current?.hostSignals?.local?.byProject.get('cezar')?.needsYou).toBe(2)
      expect(result.current?.hostSignals?.byHost.get('beta')?.get('web')?.inMotion).toBe(1)

      // Unchanged 5 s poll keeps identical snapshot reference and triggers zero extra renders.
      const rendersBefore = render.mock.calls.length
      const snapBefore = result.current?.hostSignals
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(signalsFetches).toBe(2)
      expect(render).toHaveBeenCalledTimes(rendersBefore)
      expect(result.current?.hostSignals).toBe(snapBefore)

      // Changed count on next 5 s poll updates snapshot.
      responseBody = makeHostsSignalsResponse({
        localKnown: true,
        localSignals: { cezar: { needsYou: 3, failedUnread: 0, inMotion: 0, finishedUnread: 0 } },
        hosts: [
          { id: 'alpha', state: 'connected', known: true, signals: {} },
          { id: 'beta', state: 'connected', known: true, signals: { web: { needsYou: 0, failedUnread: 0, inMotion: 1, finishedUnread: 0 } } },
        ],
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(signalsFetches).toBe(3)
      expect(result.current?.hostSignals?.local?.byProject.get('cezar')?.needsYou).toBe(3)
    } finally {
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })
})

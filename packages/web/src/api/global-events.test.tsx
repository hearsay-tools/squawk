import { useNewTaskOptions } from './cockpit-new-task-options'
import { QueryClientProvider, QueryObserver, type QueryClient } from '@tanstack/react-query'
import { openHumanWait } from '@/test/run-summary-fixture'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import { Profiler, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createUsageStore, type UsageStore } from './events'
import { GlobalEventsProvider, onWorkspaceEvent, REPO_BRANCHES_COALESCE_MS, useGlobalEvents, useRunUsage, useUsage } from './global-events'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { isRunListed } from './project-runs'
import { BesideProjectScope } from './project-scope-context'
import { createQueryClient } from './query-client'
import { mainQueryKeys } from './hosts'
import { makeHostProjectsEntry, makeHostsProjectsResponse, makeProject } from './hosts-sync.testkit'
import { resyncLive } from './live-coordinator'
import { runsIndexSync } from './runs-index-sync'
import { setApiTransport, type ApiTransport } from './transport'
import { queryKeys, useCockpitTaskItems, useHealth, useProjectRun, useRun, useRunRelationships, useRuns, useProjectRuns, useProjects, useProviderStatus, workspaceQueryKeys } from './queries'
import { TaskQuickList } from '../components/task-quick-list'
import { TaskBadges } from '../routes/task-thread/run-header'
import { seedHealthCapabilities } from '@/test/capabilities.testkit'
import { RunNotifications } from '../components/run-notifications'
import { TasksOverview } from '../routes/tasks-overview-harness.testkit'
import type { ApiRun, ProviderStatusResponse, RunRecord, RunsIndexResponse, RunSummary } from '@open-mercato/cezar-api-client'

// Reducer/lifecycle tests control named frames at the adapter seam. Actual ownership and
// finite fallback are tested in live-coordinator and the browser suite.
vi.mock('./live-workspace-source', () => ({ LiveWorkspaceSource: class {
  constructor(url: string, options: EventSourceInit) {
    return typeof globalThis.EventSource === 'function' ? new globalThis.EventSource(url, options) : { readyState: 2, addEventListener() {}, close() {} }
  }
} }))

/**
 * jsdom ships no EventSource at all (it is not in its supported-API set), so there is nothing to
 * spy on — the stub *is* the test double. Same lesson as `matchMedia` in the theme tests: stub the
 * missing global with something controllable rather than skip the behavior that depends on it.
 *
 * It implements only what the hook touches, and adds the levers the hook cannot: emit a message,
 * complete the connection, drop it the two ways a real one drops.
 */
class FakeEventSource {
  static instances: FakeEventSource[] = []
  static get last(): FakeEventSource {
    const instance = FakeEventSource.instances.at(-1)
    if (!instance) throw new Error('no EventSource was constructed')
    return instance
  }

  /** CONNECTING, as a real one starts. */
  readyState = 0
  closeCount = 0
  private readonly listeners = new Map<string, Set<(event: Event) => void>>()

  constructor(readonly url: string, readonly init?: EventSourceInit) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(name: string, fn: (event: Event) => void): void {
    const set = this.listeners.get(name) ?? new Set()
    set.add(fn)
    this.listeners.set(name, set)
  }

  removeEventListener(name: string, fn: (event: Event) => void): void {
    this.listeners.get(name)?.delete(fn)
  }

  close(): void {
    this.readyState = 2
    this.closeCount += 1
  }

  private dispatch(name: string, event: Event): void {
    // act() because a handler writes to the query cache, which re-renders subscribers.
    act(() => {
      for (const fn of this.listeners.get(name) ?? []) fn(event)
    })
  }

  // ---- levers -----------------------------------------------------------------------------

  /** The server accepted the stream. */
  open(): void {
    this.readyState = 1
    this.dispatch('open', new Event('open'))
  }

  /** One `event:`/`data:` frame. */
  emit(name: string, data: string): void {
    this.dispatch(name, new MessageEvent(name, { data }))
  }

  /** A dropped connection the browser will retry on its own. */
  drop(): void {
    this.readyState = 0
    this.dispatch('error', new Event('error'))
  }

  /** A connection the browser gave up on — what a non-2xx from a restarting server produces. */
  fail(): void {
    this.readyState = 2
    this.dispatch('error', new Event('error'))
  }
}

function runRecord(id: string, over: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    title: id,
    workflow: 'quick-task',
    task: 'do it',
    status: RUN_STATUS.running,
    createdAt: '2026-07-14T10:00:00.000Z',
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...over,
  }
}

const SAMPLE = { cpuPct: 12, rssBytes: 1024, procCount: 3 }

/** The boot project's id, as `GET /api/v1/health` reports it (`bootProject`). Unscoped, the
 *  workspace stream's filter compares every stamp against it. */
const BOOT = 'boot'

const CONNECTED_PROVIDERS: ProviderStatusResponse = {
  providers: [
    { provider: 'claude', status: 'connected', enabled: true },
    { provider: 'codex', status: 'connected', enabled: false },
    { provider: 'opencode', status: 'connected', enabled: true },
  ],
}

/** The workspace stream's process-wide frame number (hearsay-tools/cezarion#2730). Every helper
 *  frame takes the next one, so a test sees contiguous numbers unless it skips one on purpose. */
let frameSeq = 0

/** The digest a server computes is opaque; this one changes exactly when the fields the
 *  relationships route renders change, which is all the refresher compares. */
function relationshipsDigestOf(record: RunRecord): string {
  return JSON.stringify([record.status, record.currentStepId, record.delegation])
}

/** A `run-summary` frame as the summary-mode workspace stream sends it: the record's list row,
 *  its project stamp, the next `seq` and the relationships digest. */
function stampedRun(record: RunRecord, project = BOOT, seq = ++frameSeq): string {
  return JSON.stringify({ project, seq, run: toRunSummary(record), relationships: relationshipsDigestOf(record) })
}

/** The stream's `ready`: its generation and the last frame number before this connection. The
 *  runs index applies only frames of a known generation (hearsay-tools/cezarion#2729). */
function streamReady(generation = 'g1'): string {
  return JSON.stringify({ generation, seq: frameSeq })
}

/** A numbered `run-deleted` frame. */
function stampedDeleted(id: string, project = BOOT, seq = ++frameSeq): string {
  return JSON.stringify({ project, seq, id })
}

let client: QueryClient
let usage: UsageStore
let fetchMock: ReturnType<typeof vi.fn<ApiTransport>>

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

/** Mount the stream and hand back the levers. */
function mount() {
  const view = renderHook(() => useGlobalEvents(usage), { wrapper })
  return { ...view, source: FakeEventSource.last }
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function summariesJson(runs: readonly RunRecord[]): Response {
  return json(runs.map(toRunSummary))
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

beforeEach(() => {
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  // No fetch: every query here is seeded via setQueryData, and an invalidate of a query nothing
  // observes never fetches. A stub that threw would be noise; one that answered would let a
  // refetch, rather than the reducer under test, be what put data in the cache.
  fetchMock = vi.fn<ApiTransport>()
  setApiTransport(fetchMock)
  client = createQueryClient()
  usage = createUsageStore()
  // What the app's first health fetch establishes: which project this unscoped cockpit IS.
  // Without it every stamped frame is dropped (see the scoping describe below).
  client.setQueryData(queryKeys.health, { bootProject: BOOT })
  setVisibility('visible')
})

afterEach(() => {
  cleanup()
  setApiScope(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('useGlobalEvents — connection', () => {
  it('opens exactly one stream, at /api/v1/workspace/events in summary mode', () => {
    mount()
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(FakeEventSource.last.url).toBe('/api/v1/workspace/events?runs=summary')
    expect(FakeEventSource.last.init).toEqual({ withCredentials: true })
  })

  it('closes the stream on unmount', () => {
    const { unmount, source } = mount()
    expect(source.closeCount).toBe(0)

    unmount()

    // A dropped reference is a leaked socket *and* a leaked retry loop: EventSource reconnects on
    // its own forever, so nothing but close() ends it.
    expect(source.closeCount).toBe(1)
    expect(source.readyState).toBe(2)
  })

  it('does not construct an EventSource where there is none', () => {
    // Prerender, or any jsdom test that renders <App/> without this stub. The guard is the reason
    // those don't explode.
    vi.stubGlobal('EventSource', undefined)
    expect(() => renderHook(() => useGlobalEvents(usage), { wrapper })).not.toThrow()
    expect(FakeEventSource.instances).toHaveLength(0)
  })
})

describe('useGlobalEvents — project details that git answers late (hearsay-tools/squawk#5800)', () => {
  const { branch: _, ...entry } = makeProject('web')
  const waiting = { bootProject: BOOT, projectsDir: '/repos', projects: [{ ...entry, detailsPending: true }] }
  const arrived = { ...waiting, projects: [{ ...entry, branch: 'feature/late' }] }

  /** The project's name and branch beside the stream, over a registry whose reads the test answers in turn. */
  function mountProject() {
    const reads: ReturnType<typeof deferredResponse>[] = []
    setApiTransport(async (url) => {
      if (!url.endsWith('/projects')) return new Promise<Response>(() => {})
      const read = deferredResponse()
      reads.push(read)
      return read.promise
    })
    const Project = () => {
      useGlobalEvents(usage)
      const project = useProjects().data?.projects[0]
      return <><p data-slot="name">{project?.name}</p><p data-slot="detail">{project?.branch ?? (project?.detailsPending ? 'Loading…' : null)}</p></>
    }
    const view = render(<QueryClientProvider client={client}><Project /></QueryClientProvider>)
    const text = (slot: string) => view.container.querySelector(`[data-slot="${slot}"]`)?.textContent
    const answer = (index: number, body: unknown) => act(async () => reads[index]!.resolve(json(body)))
    const showsBranch = async (read = 1) => {
      await waitFor(() => expect(reads).toHaveLength(read + 1))
      await answer(read, arrived)
      await waitFor(() => expect(text('detail')).toBe('feature/late'))
      expect(text('name')).toBe(entry.name)
    }
    return { source: FakeEventSource.last, reads, text, answer, showsBranch }
  }
  /** The server sends its first ping only after its listeners are attached. */
  const attach = (source: FakeEventSource) => { source.open(); source.emit('ping', '') }

  it('names the project while they are missing, and shows them on project-updated', async () => {
    const { source, reads, text, answer, showsBranch } = mountProject()
    await answer(0, waiting)
    await waitFor(() => expect(text('name')).toBe(entry.name))
    expect(text('detail')).toBe('Loading…')
    attach(source)
    await waitFor(() => expect(reads).toHaveLength(2))
    await answer(1, waiting)
    expect(text('detail')).toBe('Loading…')
    source.emit('project-updated', JSON.stringify({ id: 'web' }))
    await showsBranch(2)
  })

  it('reads again when the event arrives during the first read', async () => {
    const { source, reads, answer, showsBranch } = mountProject()
    attach(source)
    await waitFor(() => expect(reads).toHaveLength(2)) // the page load and the first attachment
    source.emit('project-updated', JSON.stringify({ id: 'web' }))
    await waitFor(() => expect(reads).toHaveLength(3))
    await answer(1, waiting)
    await showsBranch(2)
  })

  it.each(['before', 'after'])('reads again when the event was sent to nobody, and the first read lands %s the stream attaches', async (order) => {
    const { source, answer, showsBranch } = mountProject()
    if (order === 'before') await answer(0, waiting)
    attach(source)
    if (order === 'after') await answer(0, waiting)
    await showsBranch()
  })

  it('reads a complete registry once more at the first attachment, and no more after a reconnect than the reconnect itself', async () => {
    const { source, reads, text, answer } = mountProject()
    await answer(0, arrived)
    attach(source)
    await waitFor(() => expect(reads).toHaveLength(2))
    await answer(1, arrived)
    expect(text('detail')).toBe('feature/late')
    source.drop()
    attach(source)
    await waitFor(() => expect(reads).toHaveLength(3))
    await answer(2, arrived)
    source.emit('ping', '')
    await act(async () => {})
    expect(reads).toHaveLength(3)
  })
})

describe('useGlobalEvents — archived run bursts (#657)', () => {
  it('keeps recovery stale when the last list observer unmounts during recovery', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const a = runRecord('a')
    const b = runRecord('b')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b])
    const list = renderHook(() => useRuns(), { wrapper })
    const first = deferredResponse()
    const second = deferredResponse()
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValue(second.promise)
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...a }, { ...b }])
    act(() => vi.advanceTimersByTime(50))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 42 }))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)

    list.unmount()
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    renderHook(() => useRuns(), { wrapper })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => second.resolve(summariesJson([{ ...a, archived: true }, { ...b, tokensUsed: 42 }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
  })

  it('keeps a dirty inactive list stale after query reset', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...run }])
    act(() => vi.advanceTimersByTime(50))
    await act(async () => { await client.resetQueries({ queryKey: queryKeys.runs.list(), exact: true }) })
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)

    const fresh = deferredResponse()
    fetchMock.mockReturnValue(fresh.promise)
    renderHook(() => useRuns(), { wrapper })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => fresh.resolve(summariesJson([{ ...run, archived: true }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
  })

  it('does not settle dirty recovery with a list GET started before the archive', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const a = runRecord('a')
    const b = runRecord('b')
    const old = deferredResponse()
    const fresh = deferredResponse()
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b])
    fetchMock.mockReturnValueOnce(old.promise).mockReturnValue(fresh.promise)
    renderHook(() => useRuns(), { wrapper })
    const { source } = mount()
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, { ...b, seenAt: '2026-09-28T01:00:00.000Z' }])
    source.emit('run-summary', stampedRun({ ...b, seenAt: '2026-09-28T01:00:00.000Z', tokensUsed: 42 }))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => old.resolve(summariesJson([a, b])))
    await act(async () => fresh.resolve(summariesJson([{ ...a, archived: true }, b])))
    act(() => vi.advanceTimersByTime(50))
    await act(async () => {})
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })

  it('retains dirty recovery across query recreation until REST succeeds', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...run }])
    act(() => vi.advanceTimersByTime(50))
    client.removeQueries({ queryKey: queryKeys.runs.list(), exact: true })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)

    const fresh = deferredResponse()
    fetchMock.mockReturnValue(fresh.promise)
    renderHook(() => useRuns(), { wrapper })
    await act(async () => fresh.resolve(summariesJson([{ ...run, archived: true }])))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
    source.emit('run-summary', stampedRun({ ...run, archived: true, status: RUN_STATUS.done }))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps dirty recovery after a failed fetch until a later fetch succeeds', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    const a = runRecord('a')
    const b = runRecord('b')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b])
    renderHook(() => useRuns(), { wrapper })
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...a }, { ...b }])
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)

    const fresh = deferredResponse()
    fetchMock.mockReturnValue(fresh.promise)
    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 42 }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => fresh.resolve(summariesJson([{ ...a, archived: true }, b])))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })

  it('restarts recovery once for a new ambiguous archive while an older recovery runs', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const a = runRecord('a')
    const b = runRecord('b')
    const c = runRecord('c')
    const first = deferredResponse()
    const second = deferredResponse()
    const trailing = deferredResponse()
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b, c])
    renderHook(() => useRuns(), { wrapper })
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValue(trailing.promise)
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...a }, b, c])
    act(() => vi.advanceTimersByTime(50))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    source.emit('run-summary', stampedRun({ ...c, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, { ...b, seenAt: '2026-09-28T01:00:00.000Z' }, c])
    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 42 }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 43 }))
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await act(async () => first.resolve(summariesJson([a, b, c])))
    await act(async () => second.resolve(summariesJson([{ ...a, archived: true }, b, { ...c, archived: true }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.filter(run => run.archived)).toHaveLength(2)
    // The token update overlapped the replacement GET, so it also needs a trailing snapshot.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    await act(async () => trailing.resolve(summariesJson([{ ...a, archived: true }, { ...b, tokensUsed: 43 }, { ...c, archived: true }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[1]?.tokensUsed).toBe(43)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })

  it('refetches an inactive list after a later SSE patches an ambiguous archive', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const a = runRecord('a')
    const b = runRecord('b')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...a }, { ...b }])
    source.emit('run-summary', stampedRun({ ...a, status: RUN_STATUS.done, archived: true }))
    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 42 }))
    act(() => vi.advanceTimersByTime(50))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(false)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)

    const fresh = deferredResponse()
    fetchMock.mockReturnValue(fresh.promise)
    renderHook(() => useRuns(), { wrapper })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => fresh.resolve(summariesJson([{ ...a, status: RUN_STATUS.done, archived: true }, { ...b, tokensUsed: 42 }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
  })

  it('follows an overlapping recovery GET with one trailing fetch for later SSE writes', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const a = runRecord('a')
    const b = runRecord('b')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b])
    renderHook(() => useRuns(), { wrapper })
    const fresh = deferredResponse()
    const trailing = deferredResponse()
    fetchMock.mockReturnValueOnce(fresh.promise).mockReturnValue(trailing.promise)
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...a }, { ...b }])
    act(() => vi.advanceTimersByTime(50))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    for (let tokensUsed = 40; tokensUsed <= 42; tokensUsed++) {
      source.emit('run-summary', stampedRun({ ...b, tokensUsed }))
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[1]?.tokensUsed).toBe(42)
    // Recovery captured its snapshot before the live updates. Its success must not
    // settle recovery with b's old value or start one request per intervening event.
    await act(async () => fresh.resolve(summariesJson([{ ...a, archived: true }, b])))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    await act(async () => trailing.resolve(summariesJson([{ ...a, archived: true }, { ...b, tokensUsed: 42 }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[1]?.tokensUsed).toBe(42)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)

    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 43 }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['before the recovery is over', false],
    ['before the first recovery read starts', true],
  ])('settles a recovery with a newer read when a task starts %s', async (_name, early) => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const a = runRecord('a')
    const b = runRecord('b')
    const started = runRecord('started')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [a, b])
    renderHook(() => useRuns(), { wrapper })
    const reads: ReturnType<typeof deferredResponse>[] = []
    fetchMock.mockImplementation(() => {
      reads.push(deferredResponse())
      return reads.at(-1)!.promise
    })
    const { source } = mount()
    const listed = vi.fn()
    const start = () => act(async () => { void isRunListed(client, BOOT, 'started').then(listed) })
    source.emit('run-summary', stampedRun({ ...a, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...a }, { ...b }])
    if (early) await start()
    act(() => vi.advanceTimersByTime(50))
    if (!early) await start()
    source.emit('run-summary', stampedRun({ ...b, tokensUsed: 42 }))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[1]?.tokensUsed).toBe(42)

    // Every read but the last one began before the event, and has the old list.
    for (let read = 0; read < reads.length; read++) {
      const latest = [{ ...a, archived: true }, { ...b, tokensUsed: 42 }, started]
      const last = read === reads.length - 1 && read > 0
      await act(async () => reads[read]!.resolve(summariesJson(last ? latest : [a, b, started])))
    }
    expect(listed).toHaveBeenCalledExactlyOnceWith(true)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
    const list = client.getQueryData<ApiRun[]>(queryKeys.runs.list())
    expect(list?.map(({ id }) => id)).toEqual(['a', 'b', 'started'])
    expect(list?.[0]?.archived).toBe(true)
    expect(list?.[1]?.tokensUsed).toBe(42)
  })

  it('stops watching dirty list writes after the stream unmounts', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1')
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source, unmount } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...run, tokensUsed: 1 }])
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    unmount() // flushes the ambiguous archive, then removes the cache subscription
    invalidate.mockClear()

    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...run, tokensUsed: 2 }])

    expect(invalidate).not.toHaveBeenCalled()
  })

  it('keeps a structurally equal unarchive returned by REST after the event', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    const response = deferredResponse()
    fetchMock.mockReturnValue(response.promise)
    client.setQueryData<RunSummary[]>(queryKeys.runs.list(), [toRunSummary(run)])
    const original = client.getQueryData(queryKeys.runs.list())
    const count = client.getQueryState(queryKeys.runs.list())?.dataUpdateCount
    renderHook(() => useRuns(), { wrapper })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true, archivedAt: '2026-09-28T00:00:00.000Z' }))

    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    await act(async () => response.resolve(summariesJson([{ ...run }])))
    expect(client.getQueryState(queryKeys.runs.list())?.dataUpdateCount).toBe((count ?? 0) + 1)
    expect(client.getQueryData(queryKeys.runs.list())).toBe(original)
    act(() => vi.advanceTimersByTime(50))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(false)
  })

  it('does not apply a queued archive to a recreated list query', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    const list = [run]
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), list)
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.removeQueries({ queryKey: queryKeys.runs.list(), exact: true })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), list)

    act(() => vi.advanceTimersByTime(50))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(false)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
  })

  it('keeps a later live update after replacement and reconciles the list once', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.running })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{ ...run, archived: true, title: 'REST title' }])
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    source.emit('run-summary', stampedRun({ ...run, archived: true, status: RUN_STATUS.done, title: 'Worker finished' }))
    act(() => vi.advanceTimersByTime(100))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]).toMatchObject({
      status: RUN_STATUS.done, title: 'Worker finished',
    })
    expect(invalidate.mock.calls.filter(([filter]) => filter?.exact === true &&
      JSON.stringify(filter.queryKey) === JSON.stringify(queryKeys.runs.list()))).toHaveLength(1)
  })

  it('does not resurrect a row absent from a newer REST list', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.setQueryData(queryKeys.runs.list(), [])

    act(() => vi.advanceTimersByTime(50))

    expect(client.getQueryData(queryKeys.runs.list())).toEqual([])
  })

  it('does not reverse an unarchive returned by newer REST', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    client.setQueryData(queryKeys.runs.list(), [{ ...run, title: 'Renamed after unarchive', archived: false }])

    act(() => vi.advanceTimersByTime(50))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]).toMatchObject({
      title: 'Renamed after unarchive', archived: false,
    })
  })

  it('reconciles a pre-event REST response that lands after the archive frame', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    const stale = deferredResponse()
    const fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    renderHook(() => useRuns(), { wrapper })
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) }) // starts before the event
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true }))

    await act(async () => stale.resolve(summariesJson([{ ...run, tokensUsed: 42 }])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.tokensUsed).toBe(42)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => fresh.resolve(summariesJson([{ ...run, archived: true, tokensUsed: 42 }])))

    await waitFor(() => expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]).toMatchObject({
      archived: true, tokensUsed: 42,
    }))
  })

  it('renders the actual overview once for a parent-and-worker archive burst', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const runs: RunRecord[] = []
    for (let p = 0; p < 12; p++) {
      const parent = runRecord(`parent-${p}`, { status: RUN_STATUS.done })
      runs.push(parent)
      for (let w = 0; w < 4; w++) {
        const id = `worker-${p}-${w}`
        runs.push(runRecord(id, {
          status: RUN_STATUS.running,
          delegation: {
            role: 'worker', parentRunId: parent.id, permissions: [],
            workspace: {
              ownerRunId: id, resourceId: id, kind: 'owned-isolated', path: `/managed/${id}`,
              branch: `cez/${id}`, baselineSha: 'a'.repeat(40),
            },
          },
        }))
      }
    }
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), runs)
    let overviewCommits = 0
    function LiveOverview() {
      useGlobalEvents(usage)
      const list = useRuns()
      return <MemoryRouter><Profiler id="overview" onRender={() => { overviewCommits++ }}>
        <TasksOverview runs={list.data} view="active" onViewChange={() => undefined}
          onArchiveRead={() => undefined}
          onRename={() => undefined} />
      </Profiler></MemoryRouter>
    }
    render(<QueryClientProvider client={client}><LiveOverview /></QueryClientProvider>)
    const baseline = overviewCommits

    for (const run of runs) FakeEventSource.last.emit('run-summary', stampedRun({ ...run, archived: true }))
    await act(async () => {})
    expect(overviewCommits).toBe(baseline)
    await waitFor(() => expect(overviewCommits - baseline).toBeGreaterThanOrEqual(1))
    expect(overviewCommits - baseline).toBeLessThanOrEqual(2)
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.filter(run => run.archived)).toHaveLength(60)
  })

  it('commits one list update and one subscriber render for 60 archived run frames', async () => {
    // A background tab may pause animation frames. The bounded timer must still flush the burst.
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const original = Array.from({ length: 60 }, (_, i) => runRecord(`run-${i}`, { status: RUN_STATUS.done }))
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), original)
    let listWrites = 0
    const unsubscribe = client.getQueryCache().subscribe(event => {
      if (event.type === 'updated' && JSON.stringify(event.query.queryKey) === JSON.stringify(queryKeys.runs.list())) listWrites++
    })
    let renders = 0
    renderHook(() => {
      useGlobalEvents(usage)
      const runs = useRuns()
      renders++
      return runs.data
    }, { wrapper })
    const baseline = renders

    for (const run of original) {
      FakeEventSource.last.emit('run-summary', stampedRun({ ...run, archived: true, archivedAt: '2026-09-28T00:00:00.000Z' }))
    }
    await act(async () => {})
    expect(listWrites).toBe(0)
    expect(renders).toBe(baseline)

    await waitFor(() => expect(listWrites).toBe(1))
    await waitFor(() => expect(renders - baseline).toBe(1))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.every(run => run.archived)).toBe(true)
    unsubscribe()
  })

  it('keeps detail permission updates immediate while the archived list waits', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    client.setQueryData(queryKeys.runs.detail('r1'), { ...run, finishBlocked: null })
    const { source, unmount } = mount()

    source.emit('run-summary', stampedRun({ ...run, archived: true }))

    // The detail drops its verdict at once; the record itself comes from its own GET, never
    // from the summary (hearsay-tools/cezarion#2730).
    expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeUndefined()
    expect(client.getQueryState(queryKeys.runs.detail('r1'))?.isInvalidated).toBe(true)
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(false)
    unmount()
  })

  it('flushes an archived update before a later deletion so the row cannot return', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()

    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    source.emit('run-deleted', stampedDeleted(run.id, BOOT))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])
    act(() => vi.advanceTimersByTime(50))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])
    // The deletion took the queued update with it: the frame finds nothing left to discard, so
    // nothing marks the whole list for a refetch.
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })

  it('writes queued events to their receipt-time project keys across a scope switch', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    client.setQueryData<ApiRun[]>(['default', 'runs', 'list'], [])
    client.setQueryData<ApiRun[]>(['other-project', 'runs', 'list'], [])
    const { source, unmount } = mount()

    source.emit('run-summary', stampedRun(runRecord('boot-run', { archived: true }), BOOT))
    setApiScope('other-project')
    source.emit('run-summary', stampedRun(runRecord('other-run', { archived: true }), 'other-project'))
    unmount() // cleanup must commit pending updates, not leave stale cache behind

    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])?.map(run => run.id)).toEqual(['boot-run'])
    expect(client.getQueryData<ApiRun[]>(['other-project', 'runs', 'list'])?.map(run => run.id)).toEqual(['other-run'])
  })

  it('flushes pending archived list events before reconnect reconciliation', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.open()

    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    source.drop()
    source.open()

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
  })

  it('flushes a hidden tab on return before its authoritative reconciliation', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()

    setVisibility('hidden')
    source.emit('run-summary', stampedRun({ ...run, archived: true }))
    setVisibility('visible')

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
  })

  it('does not overwrite a newer authoritative archived row when the burst flushes', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const run = runRecord('r1', { status: RUN_STATUS.done })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [run])
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...run, archived: true, archivedAt: '2026-09-28T00:00:00.000Z' }))

    // The mutation's authoritative refetch may finish before the animation frame.
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [{
      ...run, title: 'Server-renamed title', archived: true, archivedAt: '2026-09-28T00:00:00.000Z',
    }])
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.archived).toBe(true)
    act(() => vi.advanceTimersByTime(50))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.title).toBe('Server-renamed title')
  })

  it('applies later updates to an already archived live worker with the same archivedAt', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const worker = runRecord('worker', {
      status: RUN_STATUS.running, archived: true, archivedAt: '2026-09-28T00:00:00.000Z',
    })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [worker])
    const { source } = mount()

    source.emit('run-summary', stampedRun({ ...worker, status: RUN_STATUS.done, title: 'Worker finished' }))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.status).toBe('done')
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.title).toBe('Worker finished')
  })
})

describe('useGlobalEvents — back/forward cache', () => {
  // jsdom has no PageTransitionEvent; a plain Event with `persisted` defined is what the
  // handler reads either way.
  function firePageShow(persisted: boolean): void {
    const event = new Event('pageshow')
    Object.defineProperty(event, 'persisted', { value: persisted })
    act(() => {
      window.dispatchEvent(event)
    })
  }

  it('retains the adapter subscription on pagehide for coordinator restoration', () => {
    const { source } = mount()

    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })

    // This fake is the named-event adapter. The real coordinator must retain the
    // subscription while closing its wire demand (global-events-lifecycle.test.tsx).
    expect(source.closeCount).toBe(0)
  })

  it('does not reconstruct the adapter when the document is restored from bfcache', () => {
    mount()

    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    firePageShow(true)

    expect(FakeEventSource.instances).toHaveLength(1)
    expect(FakeEventSource.last.url).toBe('/api/v1/workspace/events?runs=summary')
  })

  it('does nothing on the pageshow of a normal load', () => {
    mount()

    firePageShow(false)

    expect(FakeEventSource.instances).toHaveLength(1)
  })
})

/** A delegation parent's id: the worker's slim delegation names its parent by UUID. */
const PARENT_ID = '7d4b2f0e-3c1a-4e5b-9f6d-2a8c0b1e4d3f'

function workerRecord(parentRunId: string, id = 'worker'): RunRecord {
  return runRecord(id, {
    delegation: { role: 'worker', parentRunId, permissions: [],
      workspace: { ownerRunId: id, resourceId: id, kind: 'owned-isolated', path: `/${id}`, branch: id, baselineSha: 'a'.repeat(40) } },
  })
}

describe('useGlobalEvents — run events', () => {
  it('upserts a run into the list cache without refetching', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.queued })))

    // A list row is the summary of the streamed record (#817), never the record itself.
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([
      toRunSummary(runRecord('r1', { status: RUN_STATUS.queued })),
    ])
    // The whole point: a live run emits constantly, and none of it may become HTTP traffic.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches an observed detail at once, then at most one trailing fetch per 400 ms under a burst (D1)', async () => {
    vi.useFakeTimers()
    try {
      const run = { ...runRecord('r1', { status: RUN_STATUS.waiting }), finishBlocked: null }
      client.setQueryData<ApiRun>(queryKeys.runs.detail('r1'), run)
      fetchMock.mockImplementation(async () => json(run))
      renderHook(() => useRun('r1'), { wrapper })
      const { source } = mount()
      const detailGets = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/runs/r1')).length

      source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.waiting })))
      // About one round trip after the event, not after the burst settles.
      expect(detailGets()).toBe(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
      // That fetch started after the latest event, so its verdict stands.
      expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeNull()
      for (let i = 1; i < 20; i++) {
        source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.waiting, tokensUsed: i })))
        await act(async () => { await vi.advanceTimersByTimeAsync(20) })
        // Every later event hides Finish until a fetch started after it answers.
        if (i < 19) expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeUndefined()
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      // 400 ms of sustained events: the immediate fetch plus one trailing fetch.
      expect(detailGets()).toBe(2)
      expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a fetch in flight at an event, never restores its verdict, and follows it with one fetch', async () => {
    const key = queryKeys.runs.detail('r1')
    const before = { ...runRecord('r1', { status: RUN_STATUS.running }), finishBlocked: null, usage: SAMPLE }
    const stale = deferredResponse()
    const fresh = deferredResponse()
    client.setQueryData<ApiRun>(key, before)
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    const { result } = renderHook(() => useRun('r1'), { wrapper })
    const { source } = mount()
    void client.refetchQueries({ queryKey: key })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.waiting, tokensUsed: 42 })))
    // The verdict is gone at once; the record stays the last fetched one, never the summary.
    expect(client.getQueryData<ApiRun>(key)).toMatchObject({ status: RUN_STATUS.running, tokensUsed: 0, usage: SAMPLE })
    expect(client.getQueryData<ApiRun>(key)?.finishBlocked).toBeUndefined()
    // The fetch in flight is kept, not cancelled and not doubled.
    expect(client.getQueryState(key)?.fetchStatus).toBe('fetching')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => stale.resolve(json({ ...before, status: RUN_STATUS.waiting, finishBlocked: null })))
    // It started before the event: its record lands, its verdict does not.
    await waitFor(() => expect(client.getQueryData<ApiRun>(key)?.status).toBe('waiting'))
    expect(client.getQueryData<ApiRun>(key)?.finishBlocked).toBeUndefined()

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => fresh.resolve(json({ ...before, status: RUN_STATUS.waiting, finishBlocked: 'Wait for the worker.' })))
    await waitFor(() => expect(client.getQueryData<ApiRun>(key)?.finishBlocked).toBe('Wait for the worker.'))
    expect(result.current.isError).toBe(false)
  })

  it('keeps today\'s trailing parent refresh for a worker event while the parent fetch is in flight', async () => {
    const key = queryKeys.runs.detail(PARENT_ID)
    const before = { ...runRecord(PARENT_ID, { status: RUN_STATUS.running }), finishBlocked: null, usage: SAMPLE }
    const stale = deferredResponse()
    const fresh = deferredResponse()
    client.setQueryData<ApiRun>(key, before)
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    const { result } = renderHook(() => useRun(PARENT_ID), { wrapper })
    const { source } = mount()
    void client.refetchQueries({ queryKey: key })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(client.getQueryState(key)?.fetchStatus).toBe('fetching')

    source.emit('run-summary', stampedRun(workerRecord(PARENT_ID)))

    // A cancelled fetch must not become an error (the run-detail error flash), and cancelling
    // must not roll back the last successful GET's usage sample.
    await act(async () => {})
    expect(result.current.isError).toBe(false)
    expect(client.getQueryState(key)?.status).toBe('success')
    expect(client.getQueryState(key)?.fetchStatus).toBe('idle')
    expect(client.getQueryData<ApiRun>(key)).toMatchObject({ id: PARENT_ID, usage: SAMPLE, status: RUN_STATUS.running })
    expect(client.getQueryData<ApiRun>(key)?.finishBlocked).toBeUndefined()
    await act(async () => stale.resolve(json({ ...before, finishBlocked: null })))
    expect(client.getQueryData<ApiRun>(key)?.finishBlocked).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => fresh.resolve(json({ ...before, status: RUN_STATUS.waiting, finishBlocked: 'Wait for the worker.' })))
    await waitFor(() => expect(client.getQueryData<ApiRun>(key)?.finishBlocked).toBe('Wait for the worker.'))
    expect(result.current.isError).toBe(false)
  })

  it('cancels pending detail refreshes when the event provider unmounts', async () => {
    vi.useFakeTimers()
    try {
      client.setQueryData<ApiRun>(queryKeys.runs.detail('r1'), { ...runRecord('r1'), finishBlocked: null })
      const invalidate = vi.spyOn(client, 'invalidateQueries')
      const { source, unmount } = mount()
      source.emit('run-summary', stampedRun(runRecord('r1')))
      unmount()
      invalidate.mockClear()
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      expect(invalidate).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('an own event during initial loading keeps the load, drops its verdict and fetches once more', async () => {
    const stale = deferredResponse()
    const fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValue(fresh.promise)
    renderHook(() => useRun('r1'), { wrapper })
    const { source } = mount()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.waiting })))
    // No summary seeds the detail; the initial load stays pending, not error.
    expect(client.getQueryData(queryKeys.runs.detail('r1'))).toBeUndefined()
    expect(client.getQueryState(queryKeys.runs.detail('r1'))?.status).toBe('pending')
    stale.resolve(json({ ...runRecord('r1', { status: RUN_STATUS.waiting }), finishBlocked: null }))
    await waitFor(() => expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.status).toBe('waiting'))
    expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeUndefined()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    fresh.resolve(json({ ...runRecord('r1', { status: RUN_STATUS.waiting }), finishBlocked: 'Answer the pending human question.' }))
    await waitFor(() => expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBe('Answer the pending human question.'))
  })

  it('a worker event during the parent\'s initial loading replaces the stale in-flight verdict', async () => {
    const stale = deferredResponse()
    const fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValue(fresh.promise)
    renderHook(() => useRun(PARENT_ID), { wrapper })
    const { source } = mount()
    source.emit('run-summary', stampedRun(workerRecord(PARENT_ID)))
    // Initial loading has no last good result to restore: stay pending (not error), and do
    // not let the pre-event response install an obsolete Finish permission.
    await act(async () => {})
    expect(client.getQueryState(queryKeys.runs.detail(PARENT_ID))?.status).toBe('pending')
    expect(client.getQueryState(queryKeys.runs.detail(PARENT_ID))?.fetchStatus).toBe('idle')
    expect(client.getQueryData(queryKeys.runs.detail(PARENT_ID))).toBeUndefined()
    stale.resolve(json({ ...runRecord(PARENT_ID, { status: RUN_STATUS.waiting }), finishBlocked: null }))
    await act(async () => {})
    expect(client.getQueryData(queryKeys.runs.detail(PARENT_ID))).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fresh.resolve(json({ ...runRecord(PARENT_ID, { status: RUN_STATUS.waiting }), finishBlocked: 'Answer the pending human question.' }))
    await waitFor(() => expect(client.getQueryData<ApiRun>(queryKeys.runs.detail(PARENT_ID))?.finishBlocked).toBe('Answer the pending human question.'))
  })

  it('clears stale Finish permission and refreshes the mounted parent on a worker update', async () => {
    const parent = { ...runRecord(PARENT_ID, { status: RUN_STATUS.waiting }), finishBlocked: null }
    client.setQueryData<ApiRun>(queryKeys.runs.detail(PARENT_ID), parent)
    const response = deferredResponse()
    fetchMock.mockReturnValue(response.promise)
    renderHook(() => useRun(PARENT_ID), { wrapper })
    const { source } = mount()
    source.emit('run-summary', stampedRun(workerRecord(PARENT_ID)))
    expect(client.getQueryData<ApiRun>(queryKeys.runs.detail(PARENT_ID))?.finishBlocked).toBeUndefined()
    response.resolve(json({ ...parent, finishBlocked: 'Collect the latest worker result.' }))
    await waitFor(() => expect(client.getQueryData<ApiRun>(queryKeys.runs.detail(PARENT_ID))?.finishBlocked).toBe('Collect the latest worker result.'))
  })

  it('refreshes the mounted run after its own event without refetching the list', async () => {
    client.setQueryData<ApiRun>(queryKeys.runs.detail('r1'), { ...runRecord('r1'), finishBlocked: 'no open session' })
    const response = deferredResponse()
    fetchMock.mockReturnValue(response.promise)
    renderHook(() => useRun('r1'), { wrapper })
    const { source } = mount()
    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.waiting })))
    response.resolve(json({ ...runRecord('r1', { status: RUN_STATUS.waiting }), finishBlocked: null }))
    await waitFor(() => expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeNull())
    expect(fetchMock.mock.calls.every(([input]) => String(input).replace('?archived=recent', '').endsWith('/runs/r1'))).toBe(true)
  })

  it('updates in place on a second event for the same run — no duplicate row', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.queued })))
    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.running, tokensUsed: 42 })))
    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.done, tokensUsed: 99 })))

    const list = client.getQueryData<ApiRun[]>(queryKeys.runs.list())
    expect(list).toHaveLength(1)
    expect(list?.[0]?.status).toBe('done')
    expect(list?.[0]?.tokensUsed).toBe(99)
  })

  it('never writes a summary into a detail: an unobserved cached detail loses its verdict and goes stale', () => {
    client.setQueryData<ApiRun>(queryKeys.runs.detail('r1'), { ...runRecord('r1'), usage: SAMPLE, finishBlocked: null })
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.done })))
    source.emit('run-summary', stampedRun(runRecord('r2', { status: RUN_STATUS.done })))

    const detail = client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))
    // The record is still the fetched one; only the verdict is gone, so a remount never shows
    // Finish or Accept from it.
    expect(detail).toMatchObject({ status: RUN_STATUS.running, task: 'do it', usage: SAMPLE })
    expect(detail?.finishBlocked).toBeUndefined()
    // Marked stale for its next mount, without a fetch nobody is looking at.
    expect(client.getQueryState(queryKeys.runs.detail('r1'))?.isInvalidated).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    // r2 was never opened: a summary must not masquerade as a fetched detail.
    expect(client.getQueryData(queryKeys.runs.detail('r2'))).toBeUndefined()
  })

  it.each([
    ['disabled', false, 0],
    ['enabled', true, 1],
  ] as const)('a detail whose only reader is %s fetches only when that reader can fetch', (_, enabled, fetches) => {
    const run = { ...runRecord('r1', { status: RUN_STATUS.waiting }), finishBlocked: null }
    client.setQueryData<ApiRun>(queryKeys.runs.detail('r1'), run)
    fetchMock.mockImplementation(async () => json(run))
    const queryFn = vi.fn(async () => run)
    const observer = new QueryObserver<ApiRun>(client, { queryKey: queryKeys.runs.detail('r1'), queryFn, enabled })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      const { source } = mount()
      source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.waiting, tokensUsed: 5 })))
      expect(queryFn).toHaveBeenCalledTimes(fetches)
      if (!enabled) {
        // A disabled reader cannot refetch: the detail drops its verdict and waits stale.
        expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.finishBlocked).toBeUndefined()
        expect(client.getQueryState(queryKeys.runs.detail('r1'))?.isInvalidated).toBe(true)
      }
    } finally {
      unsubscribe()
    }
  })


  it('invalidates the changes cache on a run event so an ended run’s final writes appear (#488)', () => {
    // The Changes tab stops polling the moment a run leaves the active set, so without this the
    // last diff would wait for the next SSE reconnect. A cache the user opened must refresh.
    client.setQueryData(queryKeys.runs.changes('r1'), { files: [], stat: { adds: 0, dels: 0, files: 0 } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('r1', { status: RUN_STATUS.done })))

    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.runs.changes('r1') })
  })

  it('does not invalidate a changes cache nobody opened — no background diff fetch', () => {
    // Mirror of the detail-cache guard: a run event for a task whose Changes tab was never viewed
    // must not spawn a fetch for a diff no one is looking at.
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('r2', { status: RUN_STATUS.done })))

    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.runs.changes('r2') })
  })

  it('patches the cross-project index row from ANOTHER project\u2019s run event, with no index request (hearsay-tools/cezarion#2729)', () => {
    // The bug this first covered: every non-active project's event was dropped before it touched
    // anything, so the global Tasks page heard nothing and ran on its poll alone. Since S5 the
    // frame's row replaces the cached index row in the next animation frame; no full GET runs.
    vi.useFakeTimers()
    const frames: Array<() => void> = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: () => void) => frames.push(callback)))
    client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: BOOT }, { id: 'some-other-project' }] })
    client.setQueryData(workspaceQueryKeys.runsIndex, {
      runs: [{ projectId: 'some-other-project', ...toRunSummary(runRecord('r9')) }],
      referenceStatuses: {}, perProjectLimit: 200, truncated: [], generation: 'g1', eventSeq: 0,
    })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()
    source.emit('ready', streamReady())

    source.emit('run-summary', stampedRun(runRecord('r9', { status: RUN_STATUS.done, title: 'renamed' }), 'some-other-project'))
    act(() => { for (const callback of frames.splice(0)) callback() })

    expect(client.getQueryData<{ runs: RunSummary[] }>(workspaceQueryKeys.runsIndex)?.runs[0]).toMatchObject({ status: RUN_STATUS.done, title: 'renamed' })
    act(() => void vi.advanceTimersByTime(60_000))
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.runsIndex })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refreshes the cross-project index when a project finishes preparing (#667)', async () => {
    // Preparing a project resumes the runs a restart interrupted, before any stream listens to its
    // store, so no run event follows. The index would otherwise keep showing them as failed.
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.emit('project-ready', JSON.stringify({ project: 'some-other-project' }))

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.runsIndex }),
    )
    // Not registry news: the project list is unchanged.
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.projects })
  })

  it('refreshes active run lists, archived lists, and runs-index on cockpit-row-labels-changed without invalidating projects (hearsay-tools/squawk#5460)', async () => {
    client.setQueryData(['default', 'runs', 'list'], [])
    client.setQueryData([BOOT, 'runs', 'list'], [])
    client.setQueryData([BOOT, 'runs', 'archived', ''], { runs: [], nextCursor: null, total: 0 })
    client.setQueryData(['other-project', 'runs', 'list'], [])
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.emit('cockpit-row-labels-changed', JSON.stringify({ projectId: BOOT }))

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.runsIndex }),
    )
    const predicate = invalidate.mock.calls.find(([arg]) => typeof arg?.predicate === 'function')?.[0]?.predicate
    expect(predicate).toBeDefined()
    const matches = (queryKey: readonly unknown[]) =>
      predicate!({ queryKey } as Parameters<NonNullable<typeof predicate>>[0])
    expect(matches(['default', 'runs', 'list'])).toBe(true)
    expect(matches([BOOT, 'runs', 'list'])).toBe(true)
    expect(matches([BOOT, 'runs', 'archived', 'nightly'])).toBe(true)
    expect(matches(['other-project', 'runs', 'list'])).toBe(false)
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.projects })
  })

  it('subscribes dynamically to health.cockpitScreens[].workspaceEvents and forwards them without invalidating projects', () => {
    const received: Array<{ name: string; payload: unknown }> = []
    const off = onWorkspaceEvent((name, payload) => { received.push({ name, payload }) })
    try {
      const invalidate = vi.spyOn(client, 'invalidateQueries')
      const { source } = mount()

      // Before health registers any plugin workspace events, custom events are ignored.
      source.emit('notes-change', JSON.stringify({ noteId: 'n1' }))
      source.emit('automation-change', JSON.stringify({ automationId: 'a1' }))
      expect(received).toEqual([])

      // Once health publishes screens with workspaceEvents, those events forward without project invalidation.
      act(() => {
        client.setQueryData(queryKeys.health, {
          bootProject: BOOT,
          cockpitScreens: [
            { id: 'notes', scope: 'project', title: 'Notes', route: '/notes', entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs', workspaceEvents: ['notes-change'] },
            { id: 'automations', scope: 'project', title: 'Automations', route: '/automations', entryUrl: '/api/v1/cockpit/screens/automations/entry.mjs', workspaceEvents: ['automation-change'] },
          ],
        })
      })
      invalidate.mockClear()

      source.emit('notes-change', JSON.stringify({ noteId: 'n2' }))
      source.emit('automation-change', JSON.stringify({ automationId: 'a2' }))
      expect(received).toEqual([
        { name: 'notes-change', payload: { noteId: 'n2' } },
        { name: 'automation-change', payload: { automationId: 'a2' } },
      ])
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.projects })

      // Updating health removes listeners for events no longer declared.
      received.length = 0
      act(() => {
        client.setQueryData(queryKeys.health, {
          bootProject: BOOT,
          cockpitScreens: [],
        })
      })
      source.emit('notes-change', JSON.stringify({ noteId: 'n3' }))
      expect(received).toEqual([])
    } finally {
      off()
    }
  })

  it('cancels cold in-flight run list requests before invalidating on cockpit-row-labels-changed', async () => {
    let aborted = false
    const pending = client.fetchQuery({
      queryKey: [BOOT, 'runs', 'list'],
      queryFn: ({ signal }) => new Promise<unknown[]>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
      }),
    }).catch(() => undefined)
    const cancel = vi.spyOn(client, 'cancelQueries')
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.emit('cockpit-row-labels-changed', JSON.stringify({ projectId: BOOT }))

    await waitFor(() => {
      expect(aborted).toBe(true)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ predicate: expect.any(Function) }))
    })
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(
      invalidate.mock.invocationCallOrder[invalidate.mock.calls.findIndex(([arg]) => typeof arg?.predicate === 'function')]!,
    )
    await pending
  })


  it('patches a burst of run events in one animation frame and never refetches the index', () => {
    vi.useFakeTimers()
    const frames: Array<() => void> = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: () => void) => frames.push(callback)))
    client.setQueryData(workspaceQueryKeys.runsIndex, {
      runs: [{ projectId: BOOT, ...toRunSummary(runRecord('r1', { status: RUN_STATUS.queued })) }],
      referenceStatuses: {}, perProjectLimit: 200, truncated: [], generation: 'g1', eventSeq: 0,
    })
    const writes = vi.spyOn(client, 'setQueryData')
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()
    source.emit('ready', streamReady())

    for (const status of ['queued', 'running', 'done'] as const) {
      source.emit('run-summary', stampedRun(runRecord('r1', { status })))
    }
    const indexWrites = () => writes.mock.calls.filter(([key]) => JSON.stringify(key) === JSON.stringify(workspaceQueryKeys.runsIndex))
    expect(indexWrites()).toHaveLength(0)
    act(() => { for (const callback of frames.splice(0)) callback() })

    expect(indexWrites()).toHaveLength(1)
    expect(client.getQueryData<{ runs: RunSummary[] }>(workspaceQueryKeys.runsIndex)?.runs[0]?.status).toBe(RUN_STATUS.done)
    act(() => void vi.advanceTimersByTime(60_000))
    const indexRefreshes = invalidate.mock.calls.filter((call) => {
      return (call[0] as { queryKey?: readonly unknown[] }).queryKey?.[1] === 'runs-index'
    })
    expect(indexRefreshes).toHaveLength(0)
  })

  it('ignores a malformed frame and keeps serving the next one', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    source.emit('run-summary', 'not json{')
    source.emit('run-summary', '{"no":"id"}')
    // The legacy full record is not a summary-mode frame.
    source.emit('run', JSON.stringify({ ...runRecord('r0'), project: BOOT }))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])

    source.emit('run-summary', stampedRun(runRecord('r1')))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toHaveLength(1)
  })

  it('drops a deleted run from the list and throws away its detail and diff caches', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [runRecord('r1'), runRecord('r2')])
    client.setQueryData(queryKeys.runs.detail('r1'), runRecord('r1'))
    client.setQueryData(queryKeys.runs.diff('r1'), { files: [] })
    const { source } = mount()

    source.emit('run-deleted', stampedDeleted('r1', BOOT))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.map((r) => r.id)).toEqual(['r2'])
    // Removed, not emptied: anything still mounted on them must go ask the server and get its 404.
    expect(client.getQueryData(queryKeys.runs.detail('r1'))).toBeUndefined()
    expect(client.getQueryData(queryKeys.runs.diff('r1'))).toBeUndefined()
    expect(client.getQueryData(queryKeys.runs.detail('r2'))).toBeUndefined()
  })

  it('keeps loaded archived pages and their total in step with archive changes (#864)', () => {
    const page = (runs: RunRecord[]) => ({ runs: runs.map((run) => ({ ...run, archived: true })), nextCursor: null, total: runs.length })
    client.setQueryData(queryKeys.runs.archived(''), { pages: [page([runRecord('r1'), runRecord('r2')])], pageParams: [undefined] })
    const { source } = mount()
    const state = () => client.getQueryState(queryKeys.runs.archived(''))

    // A row the pages hold is patched in place: no refetch for a title change.
    source.emit('run-summary', stampedRun(runRecord('r2', { title: 'Renamed', archived: true })))
    type Pages = { pages: { runs: { id: string; title: string; archived: boolean }[] }[] }
    expect(client.getQueryData<Pages>(queryKeys.runs.archived(''))?.pages[0]?.runs.find((r) => r.id === 'r2')?.title).toBe('Renamed')
    expect(state()?.isInvalidated).toBe(false)

    // Unarchiving one changes the total: patched, and marked stale for a refetch.
    source.emit('run-summary', stampedRun(runRecord('r1', { archived: false })))
    expect(client.getQueryData<Pages>(queryKeys.runs.archived(''))?.pages[0]?.runs.find((r) => r.id === 'r1')?.archived).toBe(false)
    expect(state()?.isInvalidated).toBe(true)
  })

  it('replaces an archived row whole from the summary, live usage included (hearsay-tools/cezarion#2730)', () => {
    const page = { runs: [{ ...toRunSummary(runRecord('r1', { archived: true })), usage: SAMPLE }], nextCursor: null, total: 1 }
    client.setQueryData(queryKeys.runs.archived(''), { pages: [page], pageParams: [undefined] })
    const { source } = mount()
    const row = () => client.getQueryData<{ pages: { runs: RunSummary[] }[] }>(queryKeys.runs.archived(''))?.pages[0]?.runs[0]
    source.emit('run-summary', stampedRun(runRecord('r1', { archived: true, titleSummary: 'Named', prNumber: 4, status: RUN_STATUS.done })))
    expect(row()).toEqual(toRunSummary(runRecord('r1', { archived: true, titleSummary: 'Named', prNumber: 4, status: RUN_STATUS.done })))
    const live = { ...toRunSummary(runRecord('r1', { archived: true })), usage: { ...SAMPLE, cpuPct: 50 } }
    source.emit('run-summary', JSON.stringify({ project: BOOT, seq: ++frameSeq, run: live, relationships: 'd' }))
    expect(row()?.usage).toEqual({ ...SAMPLE, cpuPct: 50 })
  })

  it('marks a search\'s archived pages stale when a row they hold changes (#864)', () => {
    const page = { runs: [{ ...runRecord('r1'), archived: true }], nextCursor: null, total: 1 }
    client.setQueryData(queryKeys.runs.archived('needle'), { pages: [page], pageParams: [undefined] })
    const { source } = mount()
    source.emit('run-summary', stampedRun(runRecord('r1', { title: 'No longer matches', archived: true })))
    expect(client.getQueryState(queryKeys.runs.archived('needle'))?.isInvalidated).toBe(true)
  })

  it('marks archived pages stale when a run they do not hold is archived (#864)', () => {
    client.setQueryData(queryKeys.runs.archived(''), { pages: [{ runs: [], nextCursor: null, total: 0 }], pageParams: [undefined] })
    const { source } = mount()
    source.emit('run-summary', stampedRun(runRecord('fresh', { archived: true })))
    expect(client.getQueryState(queryKeys.runs.archived(''))?.isInvalidated).toBe(true)
  })

  it('drops a deleted run from loaded archived pages too, whatever their search (#864)', () => {
    const page = (ids: string[]) => ({ runs: ids.map((id) => runRecord(id)), nextCursor: null, total: ids.length })
    client.setQueryData(queryKeys.runs.archived(''), { pages: [page(['r1', 'r2'])], pageParams: [undefined] })
    client.setQueryData(queryKeys.runs.archived('#864'), { pages: [page(['r1'])], pageParams: [undefined] })
    const { source } = mount()

    source.emit('run-deleted', stampedDeleted('r1', BOOT))

    type Pages = { pages: { runs: { id: string }[] }[] }
    expect(client.getQueryData<Pages>(queryKeys.runs.archived(''))?.pages[0]?.runs.map((r) => r.id)).toEqual(['r2'])
    expect(client.getQueryData<Pages>(queryKeys.runs.archived('#864'))?.pages[0]?.runs).toEqual([])
    // Their totals moved too: the pages are stale until they refetch.
    expect(client.getQueryState(queryKeys.runs.archived(''))?.isInvalidated).toBe(true)
  })
})

describe('useGlobalEvents — usage', () => {
  it('feeds the usage store and never touches the runs cache', () => {
    const list: ApiRun[] = [runRecord('r1')]
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), list)
    client.setQueryData(queryKeys.runs.detail('r1'), runRecord('r1'))
    const { source } = mount()

    source.emit('usage', JSON.stringify({ project: BOOT, usage: { r1: SAMPLE } }))

    expect(usage.get()).toEqual({ r1: SAMPLE })
    // Identity, not equality: a ~2 s tick that replaced the cached list would re-render every
    // task row in the app forever, and would write telemetry into records that are never persisted.
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toBe(list)
    expect(client.getQueryData<ApiRun>(queryKeys.runs.detail('r1'))?.usage).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('clears the samples on the empty tick that follows a project\'s last live row (hearsay-tools/cezarion#2730)', () => {
    const { source } = mount()
    source.emit('usage', JSON.stringify({ project: BOOT, usage: { r1: SAMPLE } }))
    expect(usage.get()).toEqual({ r1: SAMPLE })
    source.emit('usage', JSON.stringify({ project: BOOT, usage: {} }))
    expect(usage.get()).toEqual({})
  })

  it('ignores ping — it is a keep-alive, not news', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.emit('ping', '')

    expect(invalidate).not.toHaveBeenCalled()
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])
    expect(usage.get()).toEqual({})
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('useGlobalEvents — provider status', () => {
  it('delivers completed remote health over SSE without letting a cold HTTP response overwrite it', async () => {
    const health = {
      version: 'test', repoRoot: 'repo', repo: null, defaultRunner: 'claude', forge: null,
      projects: [], bootProject: BOOT, plugins: { loaded: [], failed: [] },
      capabilities: { localHandoff: false, settingsAdmin: false, remoteSettingsAdmin: false, automations: false, preview: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true },
      checks: [{ name: 'codex', available: true }],
    }
    client.removeQueries({ queryKey: queryKeys.health })
    const initial = deferredResponse()
    fetchMock.mockReturnValue(initial.promise)
    const { source } = mount()
    const { result } = renderHook(() => useHealth(), { wrapper })
    source.emit('health', 'invalid json')
    source.emit('health', JSON.stringify({ checks: [] }))
    expect(result.current.data).toBeUndefined()
    source.emit('health', JSON.stringify(health))
    await waitFor(() => expect(result.current.data?.checks).toEqual(health.checks))
    await act(async () => initial.resolve(json({ ...health, checks: [] })))
    expect(result.current.data?.checks).toEqual(health.checks)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('delivers remote health from an older server whose capabilities lack the newer flags', async () => {
    const health = {
      version: 'old', repoRoot: 'repo', repo: null, defaultRunner: 'claude', forge: null,
      projects: [], bootProject: BOOT,
      capabilities: { localHandoff: false, settingsAdmin: false, remoteSettingsAdmin: false },
      checks: [{ name: 'codex', available: true }],
    }
    client.removeQueries({ queryKey: queryKeys.health })
    fetchMock.mockReturnValue(deferredResponse().promise)
    const { source } = mount()
    const { result } = renderHook(() => useHealth(), { wrapper })
    source.emit('health', JSON.stringify(health))
    await waitFor(() => expect(result.current.data?.checks).toEqual(health.checks))
    expect(result.current.data?.capabilities.preview).toBeUndefined()
  })

  it.each(['connected', 'disconnected'])('refreshes only the list and named login on %s', (status) => {
    const work = workspaceQueryKeys.agentAccountStatus('work')
    const other = workspaceQueryKeys.agentAccountStatus('other')
    for (const key of [work, other, workspaceQueryKeys.agentProfiles]) client.setQueryData(key, {})
    client.setQueryData(workspaceQueryKeys.providerStatus, CONNECTED_PROVIDERS)
    const { source } = mount()
    source.emit('provider-status', JSON.stringify({ provider: 'claude', profileId: 'work', status }))
    expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBe(CONNECTED_PROVIDERS)
    expect(client.getQueryState(workspaceQueryKeys.agentProfiles)?.isInvalidated).toBe(true)
    expect(client.getQueryState(work)?.isInvalidated).toBe(true)
    expect(client.getQueryState(other)?.isInvalidated).toBe(false)
  })

  it('refreshes a stale default incident in the accounts listing on live recovery', () => {
    const login = workspaceQueryKeys.agentAccountStatus('default:claude')
    const work = workspaceQueryKeys.agentAccountStatus('work')
    const status = { provider: 'claude', status: 'disconnected', authFailureId: 'old', enabled: true }
    client.setQueryData(workspaceQueryKeys.agentProfiles, { profiles: [{ provider: 'claude', isDefault: true, id: 'default', status }] })
    client.setQueryData(login, { status })
    client.setQueryData(work, {})
    client.setQueryData(workspaceQueryKeys.providerStatus, { providers: [status] })
    const { source } = mount()
    source.emit('provider-status', JSON.stringify({ provider: 'claude', status: 'connected' }))
    expect(client.getQueryState(workspaceQueryKeys.agentProfiles)?.isInvalidated).toBe(true)
    expect(client.getQueryState(login)?.isInvalidated).toBe(true)
    expect(client.getQueryState(work)?.isInvalidated).toBe(false)
  })

  it('patches the provider cache immediately from a workspace provider-status event', () => {
    client.setQueryData(workspaceQueryKeys.providerStatus, CONNECTED_PROVIDERS)
    const { source } = mount()

    source.emit('provider-status', JSON.stringify({
      provider: 'claude',
      status: 'disconnected',
      enabled: true,
      hint: 'Authentication was rejected during a run. Reconnect, then try again.',
    }))

    expect(client.getQueryData<ProviderStatusResponse>(
      workspaceQueryKeys.providerStatus,
    )?.providers[0]).toEqual({
      provider: 'claude',
      status: 'disconnected',
      enabled: true,
      hint: 'Authentication was rejected during a run. Reconnect, then try again.',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ignores malformed frames without poisoning the next provider-status event', () => {
    client.setQueryData(workspaceQueryKeys.providerStatus, CONNECTED_PROVIDERS)
    const { source } = mount()

    source.emit('provider-status', 'not json{')
    expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBe(CONNECTED_PROVIDERS)

    source.emit('provider-status', JSON.stringify({
      provider: 'future',
      status: 'disconnected',
    }))
    expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBe(CONNECTED_PROVIDERS)

    source.emit('provider-status', JSON.stringify({
      provider: 'codex',
      status: 'disconnected',
      enabled: false,
    }))
    expect(client.getQueryData<ProviderStatusResponse>(
      workspaceQueryKeys.providerStatus,
    )?.providers[1]).toEqual({
      provider: 'codex',
      status: 'disconnected',
      enabled: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not invent an unfetched provider cache', () => {
    const { source } = mount()

    source.emit('provider-status', JSON.stringify({
      provider: 'claude',
      status: 'disconnected',
    }))

    expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ignores malformed and unknown unfetched provider events without starting a query', () => {
    const { source } = mount()

    source.emit('provider-status', 'not json{')
    source.emit('provider-status', JSON.stringify({ provider: 'future', status: 'disconnected' }))

    expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('cancels a stale initial provider request and refetches after an SSE incident', async () => {
    const initial = deferredResponse()
    const replacement = deferredResponse()
    const staleConnected = {
      providers: [
        { provider: 'claude', status: 'connected', enabled: true },
        { provider: 'codex', status: 'connected', enabled: true },
        { provider: 'opencode', status: 'connected', enabled: true },
      ],
    }
    const latched = {
      providers: [
        {
          provider: 'claude',
          status: 'disconnected',
          enabled: true,
          authFailureId: 'incident-1',
          hint: 'Reconnect, then try again.',
        },
        { provider: 'codex', status: 'connected', enabled: true },
        { provider: 'opencode', status: 'connected', enabled: true },
      ],
    }
    fetchMock.mockReturnValueOnce(initial.promise).mockReturnValueOnce(replacement.promise)

    function ProviderProbe() {
      const status = useProviderStatus()
      return <output data-testid="provider-status">{status.data?.providers[0]?.status ?? 'pending'}</output>
    }

    render(
      <QueryClientProvider client={client}>
        <GlobalEventsProvider>
          <ProviderProbe />
        </GlobalEventsProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    FakeEventSource.last.emit('provider-status', JSON.stringify({
      provider: 'claude',
      status: 'disconnected',
      authFailureId: 'incident-1',
      hint: 'Reconnect, then try again.',
    }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    await act(async () => initial.resolve(json(staleConnected)))
    expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBeUndefined()
    expect(document.querySelector('[data-testid="provider-status"]')?.textContent).not.toBe('connected')

    await act(async () => replacement.resolve(json(latched)))
    await waitFor(() => expect(client.getQueryData<ProviderStatusResponse>(
      workspaceQueryKeys.providerStatus,
    )?.providers[0]).toMatchObject({ status: 'disconnected', authFailureId: 'incident-1' }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('coalesces a second uncached provider event into one trailing refetch', async () => {
    const initial = deferredResponse()
    const replacement = deferredResponse()
    const final = deferredResponse()
    const staleConnected = {
      providers: [
        { provider: 'claude', status: 'connected', enabled: true },
        { provider: 'codex', status: 'connected', enabled: true },
        { provider: 'opencode', status: 'connected', enabled: true },
      ],
    }
    const onlyClaudeIncident = {
      providers: [
        { provider: 'claude', status: 'disconnected', enabled: true, authFailureId: 'incident-a' },
        { provider: 'codex', status: 'connected', enabled: true },
        { provider: 'opencode', status: 'connected', enabled: true },
      ],
    }
    const bothIncidents = {
      providers: [
        { provider: 'claude', status: 'disconnected', enabled: true, authFailureId: 'incident-a' },
        { provider: 'codex', status: 'disconnected', enabled: true, authFailureId: 'incident-b' },
        { provider: 'opencode', status: 'connected', enabled: true },
      ],
    }
    fetchMock
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(replacement.promise)
      .mockReturnValueOnce(final.promise)

    function ProviderProbe() {
      useProviderStatus()
      return null
    }

    render(
      <QueryClientProvider client={client}>
        <GlobalEventsProvider>
          <ProviderProbe />
        </GlobalEventsProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    FakeEventSource.last.emit('provider-status', JSON.stringify({
      provider: 'claude', status: 'disconnected', authFailureId: 'incident-a',
    }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    FakeEventSource.last.emit('provider-status', JSON.stringify({
      provider: 'codex', status: 'disconnected', authFailureId: 'incident-b',
    }))
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await act(async () => initial.resolve(json(staleConnected)))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => replacement.resolve(json(onlyClaudeIncident)))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await act(async () => final.resolve(json(bothIncidents)))

    await waitFor(() => expect(client.getQueryData<ProviderStatusResponse>(
      workspaceQueryKeys.providerStatus,
    )).toEqual(bothIncidents))
    await act(async () => {})
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('applies provider status while a different project scope is active', () => {
    setApiScope('other-project')
    client.setQueryData(workspaceQueryKeys.providerStatus, CONNECTED_PROVIDERS)
    const { source } = mount()

    source.emit('provider-status', JSON.stringify({
      provider: 'opencode',
      status: 'disconnected',
      enabled: true,
    }))

    expect(client.getQueryData<ProviderStatusResponse>(
      workspaceQueryKeys.providerStatus,
    )?.providers[2]).toEqual({
      provider: 'opencode',
      status: 'disconnected',
      enabled: true,
    })
  })
})

describe('useGlobalEvents — project scoping (multi-project spec, step 3.1)', () => {
  it('drops another project\'s stamped events when unscoped — no cross-project cache bleed', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('theirs'), 'other-project'))
    source.emit('todos', JSON.stringify({ project: 'other-project', items: [{ id: 't9' }] }))
    source.emit('usage', JSON.stringify({ project: 'other-project', usage: { theirs: SAMPLE } }))

    // The one stream carries every project; only the boot project's news may land here.
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])
    expect(usage.get()).toEqual({})
  })

  it('drops an unstamped frame — without an owner it belongs to no one', () => {
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    // No project stamp. Applying it unattributed is exactly the bleed the envelope exists to
    // prevent.
    source.emit('run-summary', JSON.stringify({ seq: ++frameSeq, run: toRunSummary(runRecord('r1')), relationships: 'd' }))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])
  })

  it('drops stamped events until health has named the boot project, without crashing', () => {
    client.removeQueries({ queryKey: queryKeys.health })
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    // Harmless by the doctrine: at boot the authoritative queries are fetching right now.
    source.emit('run-summary', stampedRun(runRecord('r1')))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])

    // Health answered — from here on the boot project's events flow.
    client.setQueryData(queryKeys.health, { bootProject: BOOT })
    source.emit('run-summary', stampedRun(runRecord('r1')))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toHaveLength(1)
  })

  it('applies the scoped project\'s events — and only those — once a scope is mounted', () => {
    setApiScope('other-project')
    // Scoped keys: this cache belongs to other-project (queries.ts leads every key with the scope).
    client.setQueryData<ApiRun[]>(queryKeys.runs.list(), [])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('boot-run'), BOOT))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())).toEqual([])

    source.emit('run-summary', stampedRun(runRecord('theirs'), 'other-project'))
    source.emit('usage', JSON.stringify({ project: 'other-project', usage: { theirs: SAMPLE } }))

    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.map((r) => r.id)).toEqual(['theirs'])
    expect(usage.get()).toEqual({ theirs: SAMPLE })
  })

  it('patches the stamped project\'s run list, never another project\'s (#129)', () => {
    // Sidebar groups keep their own list caches keyed by project id. A boot-stamped run arriving
    // while another project is the mounted scope lands only in `[BOOT, 'runs', 'list']`, without
    // touching the active project's list or the unmounted `'default'` alias.
    setApiScope('other-project')
    const otherRun = runRecord('theirs')
    client.setQueryData<ApiRun[]>(['default', 'runs', 'list'], [])
    client.setQueryData<ApiRun[]>([BOOT, 'runs', 'list'], [])
    client.setQueryData<ApiRun[]>(['other-project', 'runs', 'list'], [otherRun])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('boot-run'), BOOT))

    expect(client.getQueryData<ApiRun[]>(['other-project', 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'theirs',
    ])
    expect(client.getQueryData<ApiRun[]>([BOOT, 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'boot-run',
    ])
    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])).toEqual([])
  })

  it('patches a non-boot list while unscoped, without touching the boot list (#129)', () => {
    client.setQueryData<ApiRun[]>(['default', 'runs', 'list'], [runRecord('boot-run')])
    client.setQueryData<ApiRun[]>(['other-project', 'runs', 'list'], [])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('theirs'), 'other-project'))

    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'boot-run',
    ])
    expect(client.getQueryData<ApiRun[]>(['other-project', 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'theirs',
    ])
  })

  it('bridges boot from the registry when unmounted and health has not answered yet', () => {
    client.removeQueries({ queryKey: queryKeys.health })
    client.setQueryData(workspaceQueryKeys.projects, { bootProject: BOOT, projects: [], projectsDir: '/' })
    setApiScope(null)
    client.setQueryData<ApiRun[]>(['default', 'runs', 'list'], [])
    client.setQueryData<ApiRun[]>([BOOT, 'runs', 'list'], [])
    client.setQueryData<ApiRun[]>(['other-project', 'runs', 'list'], [runRecord('theirs')])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('boot-run'), BOOT))

    expect(client.getQueryData<ApiRun[]>(['other-project', 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'theirs',
    ])
    expect(client.getQueryData<ApiRun[]>([BOOT, 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'boot-run',
    ])
    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'boot-run',
    ])
  })

  it('writes a boot-stamped run only to the boot id when mounted, while unmounted bridges default', () => {
    // Mounted routes mount every project (boot included) under its real id with no dual-key fanout.
    setApiScope(BOOT)
    client.setQueryData<ApiRun[]>(['default', 'runs', 'list'], [])
    client.setQueryData<ApiRun[]>([BOOT, 'runs', 'list'], [])
    const { source } = mount()

    source.emit('run-summary', stampedRun(runRecord('boot-run'), BOOT))

    expect(client.getQueryData<ApiRun[]>([BOOT, 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'boot-run',
    ])
    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])).toEqual([])

    // Unmounted callers (`getApiScope() === null`) keep the Q3 `[boot, 'default']` bridge.
    setApiScope(null)
    source.emit('run-summary', stampedRun(runRecord('unmounted-run'), BOOT))

    expect(client.getQueryData<ApiRun[]>([BOOT, 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'boot-run',
      'unmounted-run',
    ])
    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])?.map((r) => r.id)).toEqual([
      'unmounted-run',
    ])
  })
})

describe('useGlobalEvents — reconcile doctrine', () => {
  /** The keys a reconcile must reach. */
  function invalidatedKeys(spy: { mock: { calls: unknown[][] } }): unknown[] {
    return spy.mock.calls
      .map((call) => (call[0] as { queryKey?: unknown }).queryKey)
      .filter((key) => key !== undefined)
  }

  it('invalidates the Git view branch classes on run and run-deleted events (issue 08)', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const branchScans = () => invalidatedKeys(invalidate).filter((key) => JSON.stringify(key) === JSON.stringify(queryKeys.repoBranches)).length
    source.emit('run-summary', stampedRun({ ...runRecord('r1'), status: RUN_STATUS.done }))
    act(() => vi.advanceTimersByTime(REPO_BRANCHES_COALESCE_MS))
    expect(branchScans()).toBe(1)
    source.emit('run-deleted', stampedDeleted('r1', BOOT))
    act(() => vi.advanceTimersByTime(REPO_BRANCHES_COALESCE_MS))
    expect(branchScans()).toBe(2)
  })

  it('coalesces a burst of run events into one branch rescan (hearsay-tools/cezarion#2029)', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const branchScans = () => invalidatedKeys(invalidate).filter((key) => JSON.stringify(key) === JSON.stringify(queryKeys.repoBranches)).length
    for (let i = 0; i < 20; i++) source.emit('run-summary', stampedRun({ ...runRecord(`r${i}`), status: i % 2 ? RUN_STATUS.done : RUN_STATUS.running }))
    source.emit('run-deleted', stampedDeleted('r1', BOOT))
    expect(branchScans()).toBe(0)
    act(() => vi.advanceTimersByTime(REPO_BRANCHES_COALESCE_MS))
    expect(branchScans()).toBe(1)
  })

  it('refreshes the branches of the project each event came from when the scope switches inside the window (hearsay-tools/cezarion#2029)', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()
    for (const scope of ['default', 'other-project']) {
      client.setQueryData([scope, 'repo', 'branches', 'counts'], { counts: { notLanded: 1, cleanup: 0 } })
    }
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const branchKeys = () => invalidatedKeys(invalidate).filter((key) => JSON.stringify(key).includes('"branches"'))

    // An event for the boot project, then a switch before the window closes and nothing else.
    source.emit('run-summary', stampedRun({ ...runRecord('r1'), status: RUN_STATUS.done }))
    setApiScope('other-project')
    act(() => vi.advanceTimersByTime(REPO_BRANCHES_COALESCE_MS))
    expect(branchKeys()).toEqual([['default', 'repo', 'branches']])
    expect(client.getQueryState(['default', 'repo', 'branches', 'counts'])?.isInvalidated).toBe(true)
    expect(client.getQueryState(['other-project', 'repo', 'branches', 'counts'])?.isInvalidated).toBe(false)

    // Events for both projects in one window: each project refreshes once.
    invalidate.mockClear()
    setApiScope(null)
    source.emit('run-summary', stampedRun({ ...runRecord('r2'), status: RUN_STATUS.done }))
    source.emit('run-summary', stampedRun({ ...runRecord('r3'), status: RUN_STATUS.done }))
    setApiScope('other-project')
    source.emit('run-summary', stampedRun({ ...runRecord('r4'), status: RUN_STATUS.done }, 'other-project'))
    act(() => vi.advanceTimersByTime(REPO_BRANCHES_COALESCE_MS))
    expect(branchKeys()).toEqual([['default', 'repo', 'branches'], ['other-project', 'repo', 'branches']])
  })

  it('reconciles background discovery on first open', async () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()

    source.open()

    // The index reconciles through its fence at once; health cancels its cold read first.
    await waitFor(() => expect(invalidatedKeys(invalidate)).toEqual([workspaceQueryKeys.runsIndex, queryKeys.health]))
  })


  it.each(['project-updated', 'reconnect'])('replaces a cold options read on %s and scopes the warm refresh', async event => {
    const { source } = mount()
    await act(async () => source.open())
    const stale = deferredResponse()
    const option = { id: 'notes', order: 1, label: 'New', kind: 'toggle', group: 'run', defaultValue: false }
    const reads = vi.fn(async () => json([option])).mockImplementationOnce(() => stale.promise)
    setApiTransport(async (url) => (url.endsWith('/new-task-options') ? reads() : json({})))
    const view = renderHook(() => useNewTaskOptions(BOOT), { wrapper })
    const remoteKey = [BOOT, 'new-task-options', 'other-host']
    client.setQueryData(remoteKey, [])
    expect(reads).toHaveBeenCalledTimes(1)
    source.emit('project-updated', JSON.stringify({ id: 'other' }))
    expect(reads).toHaveBeenCalledTimes(1)
    if (event === 'reconnect') { source.drop(); source.open() }
    else source.emit('project-updated', JSON.stringify({ id: BOOT }))
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
    await act(async () => stale.resolve(json([])))
    await waitFor(() => expect(view.result.current.options).toEqual([option]))
    reads.mockResolvedValueOnce(json([]))
    source.emit('project-updated', JSON.stringify({ id: BOOT }))
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(view.result.current.options).toEqual([]))
    expect(client.getQueryState(remoteKey)?.isInvalidated).toBe(false)
  })

  it('refreshes only the visible task lines on matching summaries and reconnect', async () => {
    const { source } = mount()
    await act(async () => source.open())
    const reads = vi.fn(() => json({ lines: [] }))
    setApiTransport(async (url) => (url.endsWith('/cockpit-items') ? reads() : json({})))
    const view = renderHook(() => useCockpitTaskItems('visible'), { wrapper })
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    source.emit('run-summary', stampedRun(runRecord('other')))
    source.emit('run-summary', stampedRun(runRecord('visible'), 'other-project'))
    expect(reads).toHaveBeenCalledTimes(1)
    source.emit('run-summary', stampedRun(runRecord('visible')))
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
    source.drop()
    source.open()
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(3))
  })

  it('invalidates matching cockpit-items and artifacts on cockpit-items-changed, cancelling cold in-flight fetches', async () => {
    const { source } = mount()
    await act(async () => source.open())
    const first = deferredResponse()
    const second = deferredResponse()
    let itemsCalls = 0
    const itemsFetch = vi.fn<ApiTransport>(async (url) => {
      if (url.endsWith('/cockpit-items')) return ++itemsCalls === 1 ? first.promise : second.promise
      return json({})
    })
    setApiTransport(itemsFetch)
    const artifactsKey = [BOOT, 'runs', 'artifacts', 'r1'] as const
    const otherArtifactsKey = [BOOT, 'runs', 'artifacts', 'r2'] as const
    client.setQueryData(artifactsKey, { artifacts: [] })
    client.setQueryData(otherArtifactsKey, { artifacts: [] })
    const view = renderHook(() => useCockpitTaskItems('r1'), { wrapper })
    await waitFor(() => expect(itemsFetch).toHaveBeenCalledTimes(1))

    // Unrelated project/run events leave r1 untouched.
    source.emit('cockpit-items-changed', JSON.stringify({ projectId: 'other-project', runId: 'r1', invalidateArtifacts: true }))
    source.emit('cockpit-items-changed', JSON.stringify({ projectId: BOOT, runId: 'r2', invalidateArtifacts: true }))
    expect(client.getQueryState(artifactsKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(otherArtifactsKey)?.isInvalidated).toBe(true)

    // Matching cold in-flight event cancels the cold read and refetches post-event data.
    source.emit('cockpit-items-changed', JSON.stringify({ projectId: BOOT, runId: 'r1', invalidateArtifacts: true }))
    await waitFor(() => expect(itemsFetch).toHaveBeenCalledTimes(2))
    expect(client.getQueryState(artifactsKey)?.isInvalidated).toBe(true)
    await act(async () => {
      first.resolve(json({ lines: [], tabGroups: [] }))
      second.resolve(json({
        lines: [],
        tabGroups: [{ id: 'reports', label: 'Reports', targetKind: 'artifact', tabs: [{ id: 'a1', title: 'Live', target: { kind: 'artifact', artifactId: 'a1' } }] }],
      }))
    })
    await waitFor(() => expect(view.result.current.data?.tabGroups[0]?.tabs[0]?.id).toBe('a1'))
  })

  it('canonicalizes default-stamped cockpit-items-changed events to the boot slug when mounted', async () => {
    setApiScope(BOOT)
    const { source } = mount()
    await act(async () => source.open())
    const itemsKey = queryKeys.runs.cockpitItems('r1', BOOT)
    const defaultItemsKey = queryKeys.runs.cockpitItems('r1', 'default')
    const artifactsKey = [BOOT, 'runs', 'artifacts', 'r1'] as const
    client.setQueryData(itemsKey, { lines: [], tabGroups: [] })
    client.setQueryData(defaultItemsKey, { lines: [], tabGroups: [] })
    client.setQueryData(artifactsKey, { artifacts: [] })

    source.emit('cockpit-items-changed', JSON.stringify({ projectId: 'default', runId: 'r1', invalidateArtifacts: true }))

    expect(client.getQueryState(itemsKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(artifactsKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(defaultItemsKey)?.isInvalidated).toBe(false)
  })

  it.each(['cold', 'warm'] as const)(
    'refetches an in-flight %s artifact list when cockpit-items-changed invalidates artifacts',
    async (mode) => {
      const { source } = mount()
      await act(async () => source.open())
      const artifactsKey = [BOOT, 'runs', 'artifacts', 'r1'] as const
      if (mode === 'warm') client.setQueryData(artifactsKey, { artifacts: ['v0'] })

      let resolveStarted!: () => void
      const started = new Promise<void>((resolve) => { resolveStarted = resolve })
      let resolveFirst!: (value: { artifacts: string[] }) => void
      const first = new Promise<{ artifacts: string[] }>((resolve) => { resolveFirst = resolve })
      let resolveSecond!: (value: { artifacts: string[] }) => void
      const second = new Promise<{ artifacts: string[] }>((resolve) => { resolveSecond = resolve })

      let calls = 0
      const observer = new QueryObserver<{ artifacts: string[] }>(client, {
        queryKey: artifactsKey,
        staleTime: Infinity,
        queryFn: async () => {
          calls += 1
          if (calls === 1) {
            resolveStarted()
            return first
          }
          return second
        },
      })
      const unsubscribe = observer.subscribe(() => {})
      try {
        if (mode === 'warm') void observer.refetch()
        await started
        expect(calls).toBe(1)

        source.emit('cockpit-items-changed', JSON.stringify({ projectId: BOOT, runId: 'r1', invalidateArtifacts: true }))
        await waitFor(() => expect(calls).toBe(2))

        // Resolve the stale pre-event response before the post-event refetch; the observer must settle on post-event data.
        resolveFirst({ artifacts: ['v1'] })
        resolveSecond({ artifacts: ['v1', 'v2'] })
        await waitFor(() => expect(observer.getCurrentResult().data?.artifacts).toEqual(['v1', 'v2']))
        expect(calls).toBe(2)
      } finally {
        unsubscribe()
      }
    },
  )

  it('refetches the authoritative endpoints on reconnect', async () => {
    const { source } = mount()
    await act(async () => source.open())
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    // The socket dropped; EventSource retried it on its own and got back in. Whatever happened in
    // between never reached this client, so the cache is now a guess.
    source.drop()
    source.open()

    await waitFor(() => expect(invalidatedKeys(invalidate)).toEqual([
      queryKeys.runs.all, // covers the list and every detail under it
      // The cross-project index behind the global Tasks page. Nothing else here covers it: the
      // scoped caches hold one project, and this spans the workspace.
      workspaceQueryKeys.runsIndex,
      workspaceQueryKeys.projects,
      queryKeys.worktrees, // the Resources panel's list/total (#483)
      queryKeys.repoBranches, // the Git view's branch classes (issue 08)
      workspaceQueryKeys.providerStatus,
      ['workspace', 'activity'],
      queryKeys.health,
    ]))
  })

  it('refreshes missed account changes when the stream reconnects', () => {
    const { source } = mount()
    source.open()
    const keys = [workspaceQueryKeys.agentProfiles, workspaceQueryKeys.agentAccountStatus('work')]
    for (const key of keys) client.setQueryData(key, {})
    source.drop()
    source.open()
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })

  it('invalidates cached GitHub lists across projects on reconnect without invalidating threads', () => {
    const { source } = mount()
    source.open()
    const lists = [['default', 'github', null], ['shop', 'github', 1000]]
    const thread = ['shop', 'github', 'comments', 'issue', 152]
    for (const key of [...lists, thread]) client.setQueryData(key, { available: true })
    source.drop()
    source.open()
    for (const key of lists) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(client.getQueryState(thread)?.isInvalidated).toBe(false)
  })

  it('marks the run lists and shown task facts of every project stale on reconnect, not only the active scope', () => {
    setApiScope('other-project')
    const { source } = mount()
    source.open()
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    source.drop()
    source.open()

    const predicates = invalidate.mock.calls
      .map((call) => (call[0] as { predicate?: ((query: { queryKey: readonly unknown[] }) => boolean) | undefined }).predicate)
      .filter((predicate): predicate is (query: { queryKey: readonly unknown[] }) => boolean => typeof predicate === 'function')
    expect(predicates.some((predicate) => predicate({ queryKey: ['default', 'runs', 'list'] }))).toBe(true)
    expect(predicates.some((predicate) => predicate({ queryKey: ['shop', 'runs', 'list'] }))).toBe(true)
    // The Lock shows the record of a task of another project. No page shows its diff.
    expect(predicates.some((predicate) => predicate({ queryKey: ['shop', 'runs', 'detail', 'r1'] }))).toBe(true)
    expect(predicates.some((predicate) => predicate({ queryKey: ['shop', 'runs', 'diff', 'r1'] }))).toBe(false)
  })

  it('leaves visibility reconciliation to the authenticated coordinator', async () => {
    const { source } = mount()
    await act(async () => source.open())
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    setVisibility('hidden')
    expect(invalidate).not.toHaveBeenCalled()

    // The integration lifecycle suite verifies the one post-authentication wave.
    // This adapter hook must not start a competing wave before health returns.
    setVisibility('visible')
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('stops listening for visibility once unmounted', () => {
    const { unmount, source } = mount()
    source.open()
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    unmount()
    setVisibility('hidden')
    setVisibility('visible')

    expect(invalidate).not.toHaveBeenCalled()
  })
})

describe('useGlobalEvents — seq fence (hearsay-tools/cezarion#2730)', () => {
  const reconciled = (invalidate: { mock: { calls: unknown[][] } }) =>
    invalidate.mock.calls.some(([filters]) => JSON.stringify((filters as { queryKey?: unknown } | undefined)?.queryKey) === JSON.stringify(workspaceQueryKeys.projects))

  function attached() {
    client.setQueryData<RunSummary[]>(queryKeys.runs.list(), [])
    const { source } = mount()
    source.open()
    source.emit('ping', '')
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    return { source, invalidate }
  }

  it('accepts contiguous frames across projects without reconciling', () => {
    const { source, invalidate } = attached()
    source.emit('ready', JSON.stringify({ generation: 'g1', seq: 10 }))
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 11))
    source.emit('run-summary', stampedRun(runRecord('x1'), 'other', 12))
    source.emit('run-deleted', stampedDeleted('x1', 'other', 13))
    expect(reconciled(invalidate)).toBe(false)
  })

  it('applies the frame after a jump, then reconciles as after a reconnect', async () => {
    const { source, invalidate } = attached()
    source.emit('ready', JSON.stringify({ generation: 'g1', seq: 10 }))
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 11))
    // 12 and 13 never arrived.
    source.emit('run-summary', stampedRun(runRecord('r2'), BOOT, 14))
    expect(client.getQueryData<RunSummary[]>(queryKeys.runs.list())?.map((row) => row.id)).toContain('r2')
    await waitFor(() => expect(reconciled(invalidate)).toBe(true))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.runsIndex })
  })

  it('treats a new generation as a reset, not a gap', () => {
    const { source, invalidate } = attached()
    source.emit('ready', JSON.stringify({ generation: 'g1', seq: 10 }))
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 11))
    source.emit('ready', JSON.stringify({ generation: 'g2', seq: 0 }))
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 1))
    expect(reconciled(invalidate)).toBe(false)
  })

  it('takes a new baseline when the connection reopens, so a reconnect is not also a gap', async () => {
    const { source, invalidate } = attached()
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 5))
    source.drop()
    source.open()
    await waitFor(() => expect(reconciled(invalidate)).toBe(true))
    invalidate.mockClear()
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 40))
    source.emit('run-summary', stampedRun(runRecord('r1'), BOOT, 41))
    expect(reconciled(invalidate)).toBe(false)
  })
})

describe('useGlobalEvents — runs index patches (hearsay-tools/cezarion#2729)', () => {
  let frames: Array<() => void>
  const runFrames = () => act(() => { for (const callback of frames.splice(0)) callback() })
  const index = () => client.getQueryData<{ runs: Array<RunSummary & { projectId: string }>; truncated: string[]; referenceStatuses: Record<string, unknown> }>(workspaceQueryKeys.runsIndex)
  const indexInvalidations = (invalidate: { mock: { calls: unknown[][] } }) => invalidate.mock.calls
    .filter(([filters]) => JSON.stringify((filters as { queryKey?: unknown } | undefined)?.queryKey) === JSON.stringify(workspaceQueryKeys.runsIndex)).length

  beforeEach(() => {
    vi.useFakeTimers()
    frames = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: () => void) => frames.push(callback)))
    client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: BOOT }, { id: 'other' }] })
    client.setQueryData(workspaceQueryKeys.runsIndex, {
      runs: [
        { projectId: 'other', ...toRunSummary(runRecord('o1', { createdAt: '2026-07-14T11:00:00.000Z' })) },
        { projectId: BOOT, ...toRunSummary(runRecord('b1')) },
      ],
      referenceStatuses: { other: { prs: {}, issues: {} } }, perProjectLimit: 200, truncated: ['other'], generation: 'g1', eventSeq: 0,
    })
  })

  it('refreshes both project lists on a local edit with a saved host, without reading tasks', () => {
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({
      localProjects: [makeProject(BOOT)], hosts: [makeHostProjectsEntry('h1', 'connected', [])],
    }))
    const { source } = mount()
    source.emit('ready', streamReady())
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    source.emit('project-updated', JSON.stringify({ id: BOOT }))
    expect(client.getQueryState(workspaceQueryKeys.projects)?.isInvalidated).toBe(true)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    act(() => void vi.advanceTimersByTime(400))
    expect(indexInvalidations(invalidate)).toBe(0)
  })

  it('refreshes project lists once when a local CLI tag edit changes only the snapshot digest', () => {
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({
      localProjects: [makeProject(BOOT)], hosts: [makeHostProjectsEntry('h1', 'connected', [])],
    }))
    const before = { ...client.getQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex)!, projectsDigest: 'a'.repeat(64) }
    client.setQueryData(workspaceQueryKeys.runsIndex, before)
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const edited = { ...before, projectsDigest: 'b'.repeat(64) }
    const sync = runsIndexSync(client)
    const next = sync.merge(edited)
    expect(next.projectsDigest).toBe(edited.projectsDigest)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKeys.projects })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    client.setQueryData(workspaceQueryKeys.runsIndex, next)
    invalidate.mockClear()
    sync.merge(edited)
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({ hosts: [] }))
    sync.merge(before)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('removes the startup alias and health details when a different tab removes the project', () => {
    client.setQueryData(workspaceQueryKeys.projects, { bootProject: BOOT, projects: [{ id: BOOT }, { id: 'other' }] })
    client.setQueryData(workspaceQueryKeys.health, { bootProject: BOOT, repoRoot: '/boot', projects: [{ id: BOOT }] })
    const { source } = mount()
    source.emit('ready', streamReady())
    source.emit('project-removed', JSON.stringify({ id: BOOT }))
    expect(client.getQueryData(workspaceQueryKeys.projects)).toMatchObject({ bootProject: null, projects: [{ id: 'other' }] })
    expect(client.getQueryData(workspaceQueryKeys.health)).toMatchObject({ bootProject: null, repoRoot: null, projects: [] })
  })

  it('a removed project leaves the index whole at once, with no request', () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()
    source.emit('ready', streamReady())
    source.emit('project-removed', JSON.stringify({ id: 'other' }))
    expect(index()?.runs.map((row) => row.id)).toEqual(['b1'])
    expect(index()?.truncated).toEqual([])
    expect(index()?.referenceStatuses).toEqual({})
    act(() => void vi.advanceTimersByTime(60_000))
    expect(indexInvalidations(invalidate)).toBe(0)
  })

  it('a removed project stays out of a late snapshot; added again, it may return', () => {
    const { source } = mount()
    source.emit('ready', streamReady())
    const stale = client.getQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex)!
    source.emit('project-removed', JSON.stringify({ id: 'other' }))
    // A read that started before the removal answers afterwards.
    expect(runsIndexSync(client).merge(stale).runs.map((row) => row.id)).toEqual(['b1'])
    source.emit('project-added', JSON.stringify({ project: { id: 'other' } }))
    expect(runsIndexSync(client).merge(stale).runs.map((row) => row.id)).toEqual(['o1', 'b1'])
  })

  it('a dropped stream that never reopens does not freeze the index: a g2 snapshot is adopted', () => {
    const { source } = mount()
    source.emit('ready', streamReady('g1'))
    // The stream errors and stays down (a proxy that holds SSE while HTTP works).
    source.drop()
    const g2 = { ...client.getQueryData<RunsIndexResponse>(workspaceQueryKeys.runsIndex)!, generation: 'g2', eventSeq: 4 }
    // The backstop read answers from the restarted server.
    expect(runsIndexSync(client).merge(g2)).toBe(g2)
  })

  it('a new project reconciles the index after the hold', () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()
    source.emit('ready', streamReady())
    source.emit('project-added', JSON.stringify({ project: { id: 'third' } }))
    expect(indexInvalidations(invalidate)).toBe(0)
    act(() => void vi.advanceTimersByTime(400))
    expect(indexInvalidations(invalidate)).toBe(1)
  })

  it('usage ticks of any project patch that project\u2019s index rows; an empty tick clears them', () => {
    const { source } = mount()
    source.emit('ready', streamReady())
    source.emit('usage', JSON.stringify({ project: 'other', usage: { o1: SAMPLE } }))
    runFrames()
    expect(index()?.runs[0]?.usage).toEqual(SAMPLE)
    expect(index()?.runs[1]).not.toHaveProperty('usage')
    source.emit('usage', JSON.stringify({ project: 'other', usage: {} }))
    // The next write waits out the index write interval (runs-index-sync.ts).
    act(() => void vi.advanceTimersByTime(250))
    expect(index()?.runs[0]).not.toHaveProperty('usage')
  })

  it('a worker frame never enters the index, and a create inserts by createdAt', () => {
    const { source } = mount()
    source.emit('ready', streamReady())
    source.emit('run-summary', stampedRun({ ...workerRecord(PARENT_ID, 'w1'), createdAt: '2026-07-15T00:00:00.000Z' }, BOOT))
    source.emit('run-summary', stampedRun(runRecord('b2', { createdAt: '2026-07-14T10:30:00.000Z' }), BOOT))
    runFrames()
    expect(index()?.runs.map((row) => row.id)).toEqual(['o1', 'b2', 'b1'])
  })

  it('a delete removes the row; in a truncated project an archived one also reconciles', () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { source } = mount()
    source.emit('ready', streamReady())
    source.emit('run-deleted', stampedDeleted('b1', BOOT))
    runFrames()
    expect(index()?.runs.map((row) => row.id)).toEqual(['o1'])
    act(() => void vi.advanceTimersByTime(400))
    expect(indexInvalidations(invalidate)).toBe(0)
    source.emit('run-summary', stampedRun(runRecord('o1', { createdAt: '2026-07-14T11:00:00.000Z', archived: true }), 'other'))
    runFrames()
    expect(index()?.runs[0]?.archived).toBe(true)
    act(() => void vi.advanceTimersByTime(400))
    expect(indexInvalidations(invalidate)).toBe(1)
  })
})

describe('useGlobalEvents — recovery', () => {
  it('leaves an ordinary drop to the browser', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()

    // readyState CONNECTING: EventSource is already retrying on its own backoff, and a second
    // stream racing it would be two connections and duplicate events.
    source.drop()
    act(() => void vi.advanceTimersByTime(30_000))

    expect(FakeEventSource.instances).toHaveLength(1)
  })

  it('rebuilds a stream the browser gave up on', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()

    // What a restarting server produces: the request is answered with a non-2xx, EventSource closes
    // for good, and nothing would ever reopen it — the cockpit would look live showing stale state.
    source.fail()
    expect(FakeEventSource.instances).toHaveLength(1)

    act(() => void vi.advanceTimersByTime(3_000))
    expect(FakeEventSource.instances).toHaveLength(2)

    // And the rebuilt stream is a reconnect: its open reconciles.
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    FakeEventSource.last.open()
    expect(invalidate).toHaveBeenCalled()
  })

  it('does not reopen after unmount', () => {
    vi.useFakeTimers()
    const { unmount, source } = mount()
    source.fail()
    unmount()

    act(() => void vi.advanceTimersByTime(30_000))
    expect(FakeEventSource.instances).toHaveLength(1)
  })

  it('reopens a dead stream immediately when the tab comes back, without waiting out the backoff', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()
    source.fail()

    setVisibility('visible')

    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.last.readyState).toBe(0)

    // The pending backoff must not then build a third one on top.
    act(() => void vi.advanceTimersByTime(30_000))
    expect(FakeEventSource.instances).toHaveLength(2)
  })

  it('reopens a dead stream at once on a live resync (pull to refresh), and leaves a live one alone', () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()
    act(() => { void resyncLive() })
    expect(FakeEventSource.instances).toHaveLength(1)

    source.fail()
    act(() => { void resyncLive() })
    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.last.readyState).toBe(0)
    act(() => void vi.advanceTimersByTime(30_000))
    expect(FakeEventSource.instances).toHaveLength(2)
  })
})

describe('GlobalEventsProvider', () => {
  it('mounts one stream for the whole tree and publishes usage to it', () => {
    function Probe() {
      const all = useUsage()
      const one = useRunUsage('r1')
      return <output data-testid="probe">{`${Object.keys(all).join(',')}|${one?.cpuPct ?? '-'}`}</output>
    }

    const view = render(
      <QueryClientProvider client={client}>
        <GlobalEventsProvider>
          <Probe />
          <Probe />
        </GlobalEventsProvider>
      </QueryClientProvider>,
    )

    // Two consumers, one connection.
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(view.getAllByTestId('probe')[0]?.textContent).toBe('|-')

    FakeEventSource.last.emit('usage', JSON.stringify({ project: BOOT, usage: { r1: SAMPLE } }))

    for (const probe of view.getAllByTestId('probe')) {
      expect(probe.textContent).toBe('r1|12')
    }
  })

  it('renders outside a provider as an idle cockpit, not a crash', () => {
    function Probe() {
      return <output data-testid="probe">{`${Object.keys(useUsage()).length}${useRunUsage('r1') ? '!' : ''}`}</output>
    }
    // Telemetry must never be the reason a tree fails to render.
    const view = render(<Probe />)
    expect(view.getByTestId('probe').textContent).toBe('0')
  })
})

/** A worker of `parent`, as the stream carries it: the record the relationships readers care about. */
function workerOf(parent: string, id: string, over: Partial<RunRecord> = {}): RunRecord {
  return runRecord(id, {
    delegation: { role: 'worker', parentRunId: parent, permissions: [],
      workspace: { ownerRunId: id, resourceId: id, kind: 'owned-isolated', path: `/${id}`, branch: id, baselineSha: 'a'.repeat(40) } },
    ...over,
  })
}

describe('relationships refresh (#659)', () => {
  // A worker's slim delegation names its parent by UUID; anything else parses as no delegation.
  const PARENT = '0f1cbcbf-84b2-4978-8381-c9dfbe9339b5'
  const key = ['default', 'runs', 'relationships', PARENT]
  const otherKey = ['other', 'runs', 'relationships', PARENT]
  const siblingKey = ['default', 'runs', 'relationships', 'sibling']

  function seed(): void {
    for (const k of [key, otherKey, siblingKey]) client.setQueryData(k, { workers: [] })
  }
  const invalidated = (k: readonly unknown[]) => client.getQueryState(k)?.isInvalidated

  it.each(['run', 'run-deleted', 'reconnect'] as const)('invalidates relationships for an invisible worker on %s, in other projects only when events of all were lost', async event => {
    vi.useFakeTimers()
    seed()
    client.setQueryData(queryKeys.runs.list(), [])
    const { source } = mount()
    source.open()
    // Opening reconciles; establish a fresh snapshot before the event being tested.
    seed()
    if (event === 'run') source.emit('run-summary', stampedRun(workerOf(PARENT, 'off-page')))
    // Never seen on this stream, so no parent is known: the whole family refreshes, once.
    else if (event === 'run-deleted') source.emit('run-deleted', stampedDeleted('off-page', BOOT))
    else { source.drop(); source.open() }
    if (event !== 'reconnect') {
      // Debounced: nothing fires on the event itself.
      expect(invalidated(key)).toBe(false)
      await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    }
    expect(invalidated(key)).toBe(true)
    expect(invalidated(otherKey)).toBe(event === 'reconnect')
  })

  it('reads the record, workers and lines of a task of another project again on reconnect, once each', async () => {
    const { source } = mount()
    await act(async () => source.open())
    const reads: string[] = []
    setApiTransport(async url => {
      if (url.includes('/p/other/')) reads.push(url.slice(url.lastIndexOf('/') + 1))
      if (url.endsWith('/relationships')) return json({ workers: [] })
      return json(url.endsWith('/cockpit-items') ? { lines: [] } : runRecord('task'))
    })
    const beside = ({ children }: { children: ReactNode }) => wrapper({ children: <BesideProjectScope projectId="other">{children}</BesideProjectScope> })
    const view = renderHook(() => [useProjectRun('other', 'task'), useRunRelationships('task'), useCockpitTaskItems('task')], { wrapper: beside })
    await waitFor(() => expect(view.result.current.every(query => query.isSuccess)).toBe(true))
    reads.length = 0
    source.drop()
    await act(async () => source.open())
    await waitFor(() => expect([...reads].sort()).toEqual(['cockpit-items', 'relationships', 'task']))
  })

  it.each([false, true])('cancels the hanging reads of a task of another project when the recovery deadline passes; page opened that project: %s', async opened => {
    vi.useFakeTimers()
    const { source } = mount()
    await act(async () => source.open())
    client.setQueryData(['other', 'runs', 'detail', 'task'], runRecord('task'))
    client.setQueryData(['other', 'runs', 'relationships', 'task'], { workers: [] })
    client.setQueryData(['other', 'runs', 'cockpit-items', 'task'], { lines: [] })
    client.setQueryData(['other', 'runs', 'detail', 'selected-later'], runRecord('selected-later'))
    const beside = ({ children }: { children: ReactNode }) => wrapper({ children: <BesideProjectScope projectId="other">{children}</BesideProjectScope> })
    const signals: AbortSignal[] = []
    setApiTransport((url, init) => url.includes('/p/other/')
      ? new Promise((_resolve, reject) => {
          signals.push(init!.signal!)
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
        })
      : Promise.resolve(json({})))
    renderHook(() => [useProjectRun('other', 'task'), useRunRelationships('task'), useCockpitTaskItems('task')], { wrapper: beside })
    signals.length = 0
    await act(async () => { void resyncLive(); await vi.advanceTimersByTimeAsync(5_000) })
    expect(signals.map(signal => signal.aborted)).toEqual([false, false, false])
    renderHook(() => useProjectRun('other', 'selected-later', true, { staleTime: 0, refetchOnMount: 'always' }), { wrapper: beside })
    if (opened) setApiScope('other')
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    // The last read is not one of the recovery: the user selected its task in the meantime.
    expect(signals.map(signal => signal.aborted)).toEqual([true, true, true, false])
  })

  it('tracks identical worker digests and deletions separately for each explicit project', async () => {
    vi.useFakeTimers()
    const { source } = mount()
    source.open()
    seed()
    const bootKey = [BOOT, 'runs', 'relationships', PARENT]
    const workerKey = ['other', 'runs', 'relationships', 'w1']
    const sibling = ['other', 'runs', 'relationships', 'sibling']
    for (const k of [bootKey, workerKey, sibling]) client.setQueryData(k, { workers: [] })
    const worker = workerOf(PARENT, 'w1')
    source.emit('run-summary', stampedRun(worker))
    source.emit('run-summary', stampedRun(worker, 'other'))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    for (const k of [key, bootKey, otherKey, workerKey]) expect(invalidated(k)).toBe(true)
    seed()
    source.emit('run-deleted', stampedDeleted('w1', 'other'))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(client.getQueryState(workerKey)).toBeUndefined()
    expect(invalidated(otherKey)).toBe(true)
    expect(invalidated(sibling)).toBe(false)
    expect(invalidated(key)).toBe(false)
  })

  it('refreshes only the touched parent, and nothing for an ordinary run', async () => {
    vi.useFakeTimers()
    seed()
    const { source } = mount()
    source.open()
    seed()
    source.emit('run-summary', stampedRun(runRecord('ordinary')))
    source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1')))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(invalidated(key)).toBe(true)
    expect(invalidated(siblingKey)).toBe(false)
    expect(invalidated(otherKey)).toBe(false)
  })

  it('drops a token-only tick and refreshes on a change the response carries', async () => {
    vi.useFakeTimers()
    seed()
    const { source } = mount()
    source.open()
    seed()
    source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1', { tokensUsed: 1 })))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(invalidated(key)).toBe(true)
    seed()
    // Same status, step, activity and delegation: the relationships answer cannot have moved.
    source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1', { tokensUsed: 2 })))
    source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1', { tokensUsed: 3, title: 'renamed' })))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(invalidated(key)).toBe(false)
    source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1', { tokensUsed: 4, status: RUN_STATUS.done })))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(invalidated(key)).toBe(true)
  })

  it('coalesces a burst of real changes into one refresh per quiet window', async () => {
    vi.useFakeTimers()
    seed()
    const { source } = mount()
    source.open()
    seed()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    for (let i = 0; i < 20; i++) {
      source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1', { currentStepId: `step-${i}` })))
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    const parentRefreshes = invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(key))
    expect(parentRefreshes.length).toBeLessThanOrEqual(2)
    expect(parentRefreshes.length).toBeGreaterThan(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refreshes the known parent of a deleted worker and drops the worker\'s own entry', async () => {
    vi.useFakeTimers()
    seed()
    const workerKey = ['default', 'runs', 'relationships', 'w1']
    client.setQueryData(workerKey, { parentRunId: PARENT, workers: [] })
    const { source } = mount()
    source.open()
    seed()
    source.emit('run-summary', stampedRun(workerOf(PARENT, 'w1')))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    seed()
    source.emit('run-deleted', stampedDeleted('w1', BOOT))
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(invalidated(key)).toBe(true)
    expect(invalidated(siblingKey)).toBe(false)
    expect(client.getQueryState(workerKey)).toBeUndefined()
  })
})

it('delivers a secondary-project structured ASK waiting transition to browser notifications', () => {
  const notifications: string[] = []
  function NotificationStub(title: string) { notifications.push(title) }
  Object.assign(NotificationStub, { permission: 'granted' })
  vi.stubGlobal('Notification', NotificationStub)
  client.setQueryData(workspaceQueryKeys.uiState, { notifications: { enabled: true } })
  const live = runRecord('structured-ask')
  client.setQueryData(['secondary', 'runs', 'list'], [live])
  render(<MemoryRouter><RunNotifications /></MemoryRouter>, { wrapper })
  const { source } = mount()
  setVisibility('hidden')

  // The server's squawk_ask turn-end path publishes this run summary on the workspace stream.
  source.emit('run-summary', stampedRun({ ...live, status: RUN_STATUS.waiting, waits: [openHumanWait(1)] }, 'secondary'))
  expect(notifications).toEqual(['structured-ask'])
  source.emit('run-summary', stampedRun({ ...live, status: RUN_STATUS.waiting, waits: [openHumanWait(1)], tokensUsed: 42 }, 'secondary'))
  expect(notifications).toHaveLength(1)
})

// #795: the stop mutation's list GET may resolve after the external re-enable SSE.
// Render the actual row mark and header badge: cache-only assertions miss UI divergence.
describe('live run list responses overlapping newer workspace events (#795)', () => {
  it.each(['boot-alias', 'boot-scoped', 'other-project'] as const)('%s keeps the re-enabled glyph after the older off-state GET completes', async scope => {
    const project = scope === 'other-project' ? 'other' : BOOT
    setApiScope(scope === 'boot-alias' ? null : project)
    const key = [scope === 'boot-alias' ? 'default' : project, 'runs', 'list'] as const
    const record = runRecord('desktop', { status: RUN_STATUS.review, pluginOptions: { watch: true } })
    const projected = { ...toRunSummary(record), cockpitRowLabels: [{ id: 'watch', text: 'Watched', sidebarMark: true, sidebarOnly: true }] }
    let enabled = true
    const response = (input: unknown) => json(String(input).endsWith('/cockpit-items')
      ? { lines: [], badges: enabled ? [{ id: 'watch-status', label: 'Watched', icon: 'send', order: 1 }] : [] }
      : record)
    const badge = () => document.querySelector('[data-slot="watch-status"]')
    const off = { ...record, pluginOptions: undefined }
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockImplementation(input => {
      if (String(input).replace('?archived=recent', '').endsWith('/run-summaries')) return stale.promise
      return Promise.resolve(response(input))
    })
    client.setQueryData(key, [projected])
    client.setQueryData(queryKeys.runs.detail(record.id), record)
    seedHealthCapabilities(client)
    client.setQueryData(workspaceQueryKeys.projects, {
      bootProject: BOOT, projectsDir: '/repos', projects: [{ id: project, name: project, root: '/repo', status: 'ok', source: 'local', addedAt: '', lastOpenedAt: '' }],
    })
    function LiveTask() {
      useGlobalEvents(usage)
      const list = useProjectRuns(scope === 'boot-alias' ? 'default' : project, true)
      const detail = useRun(record.id)
      return <MemoryRouter initialEntries={[`/p/${project}/tasks/${record.id}`]}>
        <TaskQuickList runs={list.data ?? []} origin="all" taskFilters={[]} onOriginChange={() => undefined} now={Date.parse(record.createdAt)} />
        {detail.data && <TaskBadges id={detail.data.id} />}
      </MemoryRouter>
    }
    render(<QueryClientProvider client={client}><LiveTask /></QueryClientProvider>)
    const glyph = () => document.querySelector('[data-run-id="desktop"] [data-slot="task-row-watch"]')
    const source = FakeEventSource.last
    await waitFor(() => expect(glyph()).not.toBeNull())
    await waitFor(() => expect(badge()).not.toBeNull())
    enabled = false
    source.emit('run-summary', stampedRun(off, project))
    await waitFor(() => expect(badge()).toBeNull())
    await waitFor(() => expect(glyph()).toBeNull())
    await act(async () => { void client.invalidateQueries({ queryKey: key, exact: true }) })
    expect(client.getQueryState(key)?.fetchStatus).toBe('fetching')
    fetchMock.mockImplementation(input => String(input).replace('?archived=recent', '').endsWith('/run-summaries') ? fresh.promise : Promise.resolve(response(input)))
    enabled = true
    source.emit('run-summary', JSON.stringify({ project, seq: ++frameSeq, run: projected, relationships: relationshipsDigestOf(record) }))
    await waitFor(() => expect(badge()).not.toBeNull())
    await waitFor(() => expect(glyph()).not.toBeNull())
    await act(async () => stale.resolve(summariesJson([off])))
    // Detail cancellation already preserves its live event. The list must do the same.
    expect(document.querySelector('[data-slot="watch-status"]')).not.toBeNull()
    expect(client.getQueryData<ApiRun[]>(key)?.[0]?.pluginOptions?.watch).toBe(true)
    expect(glyph()).not.toBeNull()
    await act(async () => fresh.resolve(json([projected])))
    await waitFor(() => expect(client.getQueryState(key)?.fetchStatus).toBe('idle'))
    expect(glyph()).not.toBeNull()
  })
})

// The same missing boundary affects every ordinary run field and deletion, not just pluginOptions.
describe('ordinary run events while authoritative lists are fetching (#795)', () => {
  it.each(['warm-update', 'cold-update', 'warm-delete', 'cold-delete'] as const)('%s cannot be reversed by a pre-event GET', async kind => {
    const record = runRecord('r1')
    const newer = { ...record, title: 'New title', status: RUN_STATUS.done, pinned: true, tokensUsed: 37 }
    const newerRow = toRunSummary(newer)
    const deleted = kind.endsWith('delete')
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValue(fresh.promise)
    if (kind.startsWith('warm')) client.setQueryData(queryKeys.runs.list(), [record])
    const list = renderHook(() => useRuns(), { wrapper })
    if (kind.startsWith('warm')) await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    if (deleted) source.emit('run-deleted', stampedDeleted(record.id, BOOT))
    else source.emit('run-summary', stampedRun(newer))
    if (kind.startsWith('cold')) expect(list.result.current.data).toBeUndefined() // do not invent a partial list
    else await waitFor(() => expect(list.result.current.data).toEqual(deleted ? [] : [newerRow]))
    await act(async () => stale.resolve(summariesJson([record])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.find(row => row.id === record.id)?.title).not.toBe(record.title)
    await act(async () => fresh.resolve(json(deleted ? [] : [newerRow])))
    await waitFor(() => expect(list.result.current.data).toEqual(deleted ? [] : [newerRow]))
  })

  it('keeps the inactive boot project list fresh without fetching for absent observers', async () => {
    const record = runRecord('r1')
    client.setQueryData(['default', 'runs', 'list'], [record])
    client.setQueryData([BOOT, 'runs', 'list'], [record])
    setApiScope('other')
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    expect(client.getQueryData<ApiRun[]>([BOOT, 'runs', 'list'])?.[0]?.pluginOptions?.watch).toBe(true)
    expect(client.getQueryData<ApiRun[]>(['default', 'runs', 'list'])?.[0]?.pluginOptions?.watch).toBeUndefined()
    source.emit('run-deleted', stampedDeleted(record.id, BOOT))
    expect(client.getQueryData([BOOT, 'runs', 'list'])).toEqual([])
    expect(client.getQueryData(['default', 'runs', 'list'])).toEqual([record])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('bounds a live event burst to replacement plus one trailing authoritative fetch', async () => {
    const record = runRecord('r1')
    const stale = deferredResponse(), replacement = deferredResponse(), trailing = deferredResponse()
    client.setQueryData(queryKeys.runs.list(), [record])
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise).mockReturnValue(trailing.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, tokensUsed: 1 }))
    await act(async () => {})
    for (let tokensUsed = 2; tokensUsed <= 60; tokensUsed++) source.emit('run-summary', stampedRun({ ...record, tokensUsed }))
    await act(async () => stale.resolve(summariesJson([record])))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(list.result.current.data?.[0]?.tokensUsed).toBe(60)
    await act(async () => replacement.resolve(summariesJson([{ ...record, tokensUsed: 1 }])))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await act(async () => trailing.resolve(summariesJson([{ ...record, tokensUsed: 60 }])))
    await waitFor(() => expect(list.result.current.data?.[0]?.tokensUsed).toBe(60))
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retains reconciliation after the last observer leaves and returns', async () => {
    const record = runRecord('r1')
    const stale = deferredResponse(), replacement = deferredResponse(), fresh = deferredResponse()
    client.setQueryData(queryKeys.runs.list(), [record])
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise).mockReturnValue(fresh.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    await act(async () => {})
    list.unmount()
    await act(async () => stale.resolve(summariesJson([record])))
    const returned = renderHook(() => useRuns(), { wrapper })
    await act(async () => fresh.resolve(summariesJson([{ ...record, pluginOptions: { watch: true } }])))
    await waitFor(() => expect(returned.result.current.data?.[0]?.pluginOptions?.watch).toBe(true))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })
})

describe('cold recovery obligations recorded at event receipt (#795)', () => {
  it.each(['update', 'delete'] as const)('a second %s during cold recovery requires a trailing full snapshot', async kind => {
    const record = runRecord('r1')
    const stale = deferredResponse(), replacement = deferredResponse(), trailing = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise).mockReturnValue(trailing.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, tokensUsed: 1 }))
    await act(async () => {})
    expect(list.result.current.data).toBeUndefined()
    if (kind === 'delete') source.emit('run-deleted', stampedDeleted(record.id, BOOT))
    else source.emit('run-summary', stampedRun({ ...record, tokensUsed: 2 }))
    expect(list.result.current.data).toBeUndefined()
    await act(async () => stale.resolve(summariesJson([record])))
    await act(async () => replacement.resolve(summariesJson([{ ...record, tokensUsed: 1 }])))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    const final = kind === 'delete' ? [] : [toRunSummary({ ...record, tokensUsed: 2 })]
    await act(async () => trailing.resolve(json(final)))
    await waitFor(() => expect(list.result.current.data).toEqual(final))
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps a newly inserted row ordered and unique after the pre-event response', async () => {
    const first = runRecord('first')
    const newer = runRecord('newer', { createdAt: '2026-07-15T00:00:00.000Z' })
    client.setQueryData(queryKeys.runs.list(), [first])
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValue(fresh.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    source.emit('run-summary', stampedRun(newer))
    await waitFor(() => expect(list.result.current.data?.map(row => row.id)).toEqual(['newer', 'first']))
    await act(async () => stale.resolve(summariesJson([first])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.map(row => row.id)).toEqual(['newer', 'first'])
    await act(async () => fresh.resolve(summariesJson([newer, first])))
    await waitFor(() => expect(list.result.current.data?.map(row => row.id)).toEqual(['newer', 'first']))
  })
})

describe('requested list attachment and recovery lifecycle (#795)', () => {
  it('reconciles once at the post-attachment ping even when open preceded the missed update', async () => {
    const record = runRecord('r1')
    const stale = deferredResponse(), preAttachment = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(preAttachment.promise).mockReturnValue(fresh.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    const { source } = mount()
    source.open()
    await act(async () => {})
    expect(fetchMock).toHaveBeenCalledTimes(2)
    source.emit('ping', '') // server listeners are now attached; earlier update was not delivered
    await act(async () => {})
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () => { stale.resolve(summariesJson([record])); preAttachment.resolve(summariesJson([record])); fresh.resolve(summariesJson([{ ...record, pluginOptions: { watch: true } }])) })
    await waitFor(() => expect(list.result.current.data?.[0]?.pluginOptions?.watch).toBe(true))
    for (let beat = 0; beat < 20; beat++) source.emit('ping', '')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('publishes __cezLive only between the attachment ping and the next open or unmount (hearsay-tools/cezarion#1069)', async () => {
    const view = mount()
    const { source } = view
    source.open()
    expect(window.__cezLive).toBe(false)
    source.emit('ping', '')
    expect(window.__cezLive).toBe(true)
    source.open() // a reconnect: events between the drop and the next barrier ping may be lost
    expect(window.__cezLive).toBe(false)
    source.emit('ping', '')
    expect(window.__cezLive).toBe(true)
    source.drop() // the shared feed ended and waits out its retry: nothing reaches the reducers
    expect(window.__cezLive).toBe(false)
    source.open()
    source.emit('ping', '')
    expect(window.__cezLive).toBe(true)
    view.unmount()
    expect(window.__cezLive).toBe(false)
  })

  it('marks disabled cached aliases stale and never fetches or invents untouched lists at attachment', async () => {
    client.setQueryData(['other', 'runs', 'list'], [runRecord('r1')])
    renderHook(() => useProjectRuns('other', false), { wrapper })
    renderHook(() => useProjectRuns('never-requested', false), { wrapper })
    const { source } = mount()
    source.open()
    source.emit('ping', '')
    await act(async () => {})
    expect(fetchMock).not.toHaveBeenCalled()
    expect(client.getQueryState(['other', 'runs', 'list'])?.isInvalidated).toBe(true)
    expect(client.getQueryData(['never-requested', 'runs', 'list'])).toBeUndefined()
  })

  it('retains latest warm data and a stale obligation after recovery errors, then settles once', async () => {
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    const record = runRecord('r1')
    client.setQueryData(queryKeys.runs.list(), [record])
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline')).mockReturnValue(fresh.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    await waitFor(() => expect(list.result.current.fetchStatus).toBe('idle'))
    await act(async () => stale.resolve(summariesJson([record])))
    expect(client.getQueryData<ApiRun[]>(queryKeys.runs.list())?.[0]?.pluginOptions?.watch).toBe(true)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    await act(async () => fresh.resolve(summariesJson([{ ...record, pluginOptions: { watch: true } }])))
    await waitFor(() => expect(list.result.current.data?.[0]?.pluginOptions?.watch).toBe(true))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retains an ordinary recovery obligation across removal and recreation of the same key', async () => {
    const record = runRecord('r1')
    const stale = deferredResponse(), replacement = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise).mockReturnValue(fresh.promise)
    client.setQueryData(queryKeys.runs.list(), [record])
    const list = renderHook(() => useRuns(), { wrapper })
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    await act(async () => {})
    list.unmount()
    client.removeQueries({ queryKey: queryKeys.runs.list(), exact: true })
    client.setQueryData(queryKeys.runs.list(), [record])
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    const returned = renderHook(() => useRuns(), { wrapper })
    await act(async () => { stale.resolve(summariesJson([record])); replacement.resolve(summariesJson([record])); fresh.resolve(summariesJson([{ ...record, pluginOptions: { watch: true } }])) })
    await waitFor(() => expect(returned.result.current.data?.[0]?.pluginOptions?.watch).toBe(true))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })
})

// Review regressions: the first-archive fast path must protect the same HTTP/SSE boundary.
describe('archive flush and failed recovery freshness (#795)', () => {
  const captureFrame = () => {
    let frame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    return () => {
      expect(frame).toBeTypeOf('function')
      const current = frame
      frame = undefined
      act(() => current?.(performance.now()))
    }
  }

  it.each((['boot-alias', 'boot-scoped', 'other-project'] as const).flatMap(scope =>
    [false, true].map(cold => ({ scope, cold }))))('$scope cold=$cold first archive flush beats a late GET', async ({ scope, cold }) => {
    const project = scope === 'other-project' ? 'other' : BOOT
    setApiScope(scope === 'boot-alias' ? null : project)
    const key = [scope === 'boot-alias' ? 'default' : project, 'runs', 'list'] as const
    const record = runRecord('r1'), unrelated = runRecord('unrelated')
    const final = [{ ...record, archived: true }, unrelated]
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReset().mockReturnValueOnce(stale.promise).mockReturnValue(fresh.promise)
    if (!cold) client.setQueryData(key, [record, unrelated])
    const flushFrame = captureFrame()
    const list = renderHook(() => useProjectRuns(scope === 'boot-alias' ? 'default' : project, true), { wrapper })
    if (!cold) await act(async () => { void client.invalidateQueries({ queryKey: key, exact: true }) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const stream = mount()
    stream.source.emit('run-summary', stampedRun(final[0]!, project))
    flushFrame() // Never release the stale GET until the archive batch has written.
    if (cold) expect(client.getQueryData(key)).toBeUndefined()
    else expect(client.getQueryData<ApiRun[]>(key)?.[0]?.archived).toBe(true)
    await act(async () => stale.resolve(summariesJson([record, unrelated])))
    expect(client.getQueryData<ApiRun[]>(key)?.[0]?.archived).not.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const finalSummaries = final.map(toRunSummary)
    await act(async () => fresh.resolve(json(finalSummaries)))
    await waitFor(() => expect(list.result.current.data).toEqual(finalSummaries))
    expect(client.getQueryState(key)?.isInvalidated).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    list.unmount(); stream.unmount()
  })

  it.each(['warm', 'cold'] as const)('%s archive burst keeps one replacement plus one trailing fetch', async temperature => {
    const records = Array.from({ length: 30 }, (_, i) => runRecord(`r${i}`))
    const final = records.map(record => ({ ...record, archived: true }))
    const stale = deferredResponse(), replacement = deferredResponse(), trailing = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise).mockReturnValue(trailing.promise)
    if (temperature === 'warm') client.setQueryData(queryKeys.runs.list(), records)
    const flushFrame = captureFrame()
    const list = renderHook(() => useRuns(), { wrapper })
    if (temperature === 'warm') await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    for (const record of final.slice(0, 15)) source.emit('run-summary', stampedRun(record))
    flushFrame()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const record of final.slice(15)) source.emit('run-summary', stampedRun(record))
    flushFrame()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    if (temperature === 'cold') expect(client.getQueryData(queryKeys.runs.list())).toBeUndefined()
    await act(async () => stale.resolve(summariesJson(records)))
    await act(async () => replacement.resolve(summariesJson(records.map((record, i) => i < 15 ? final[i]! : record))))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    const finalSummaries = final.map(toRunSummary)
    await act(async () => trailing.resolve(json(finalSummaries)))
    await waitFor(() => expect(list.result.current.data).toEqual(finalSummaries))
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('records a cold archive as dirty before its deferred frame can patch anything', async () => {
    const record = runRecord('r1')
    const stale = deferredResponse(), replacement = deferredResponse(), afterEvent = deferredResponse(), afterFlush = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise).mockReturnValueOnce(afterEvent.promise).mockReturnValue(afterFlush.promise)
    const flushFrame = captureFrame()
    const list = renderHook(() => useRuns(), { wrapper })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    source.emit('run-summary', stampedRun({ ...record, archived: true }))
    expect(client.getQueryData(queryKeys.runs.list())).toBeUndefined()
    // Recovery completes before the archive frame. Receipt itself must retain its obligation.
    await act(async () => replacement.resolve(summariesJson([{ ...record, pluginOptions: { watch: true } }])))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    flushFrame() // The intervening success keeps the existing generation-conflict recovery rule.
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await act(async () => { stale.resolve(summariesJson([record])); afterEvent.resolve(summariesJson([{ ...record, archived: true }])); afterFlush.resolve(summariesJson([{ ...record, archived: true }])) })
    await waitFor(() => expect(list.result.current.data?.[0]?.archived).toBe(true))
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each(['warm-update', 'cold-update', 'warm-delete', 'cold-delete', 'warm-archive', 'cold-archive'] as const)('%s new event resumes failed recovery once without automatic retry', async kind => {
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    const record = runRecord('r1'), unrelated = runRecord('unrelated')
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline')).mockReturnValue(fresh.promise)
    if (kind.startsWith('warm')) client.setQueryData(queryKeys.runs.list(), [record, unrelated])
    const flushFrame = captureFrame()
    const list = renderHook(() => useRuns(), { wrapper })
    expect(list.result.current.data).toEqual(kind.startsWith('warm') ? [record, unrelated] : undefined)
    if (kind.startsWith('warm')) await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.runs.list() }) })
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    await waitFor(() => expect(list.result.current.isError).toBe(true))
    await act(async () => stale.resolve(summariesJson([record, unrelated])))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    const newer = { ...record, pluginOptions: { watch: true }, title: 'New name', archived: kind.endsWith('archive') }
    const final = (kind.endsWith('delete') ? [unrelated] : [newer, unrelated]).map(toRunSummary)
    if (kind.endsWith('delete')) source.emit('run-deleted', stampedDeleted(record.id, BOOT))
    else source.emit('run-summary', stampedRun(newer))
    if (kind.endsWith('archive')) flushFrame()
    await act(async () => {})
    expect(fetchMock).toHaveBeenCalledTimes(3)
    if (kind.startsWith('cold')) expect(client.getQueryData(queryKeys.runs.list())).toBeUndefined()
    await act(async () => fresh.resolve(json(final)))
    await waitFor(() => expect(list.result.current.data).toEqual(final))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe('failed cold recovery with no enabled reader (#795)', () => {
  it('keeps the obligation stale without a background fetch until the disabled reader returns', async () => {
    setApiScope(BOOT)
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    const record = runRecord('r1')
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline')).mockReturnValue(fresh.promise)
    const list = renderHook(({ enabled }) => useProjectRuns(BOOT, enabled), { wrapper, initialProps: { enabled: true } })
    expect(list.result.current.data).toBeUndefined() // subscribe to data as well as the error state
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true } }))
    await waitFor(() => expect(list.result.current.isError).toBe(true))
    list.rerender({ enabled: false })
    source.emit('run-summary', stampedRun({ ...record, pluginOptions: { watch: true }, title: 'Latest' }))
    await act(async () => stale.resolve(summariesJson([record])))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryData(queryKeys.runs.list())).toBeUndefined()
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    list.rerender({ enabled: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () => fresh.resolve(summariesJson([{ ...record, pluginOptions: { watch: true }, title: 'Latest' }])))
    await waitFor(() => expect(list.result.current.data?.[0]?.title).toBe('Latest'))
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })
})

describe('incomplete inactive snapshots remain stale across live patches (#795)', () => {
  it.each((['default', 'boot'] as const).flatMap(alias =>
    (['invalidate', 'first-open', 'reconnect'] as const).flatMap(boundary =>
      (['update', 'delete', 'archive'] as const).map(kind => ({ alias, boundary, kind }))))
  )('$alias $boundary $kind preserves missed-history reconciliation until enabled', async ({ alias, boundary, kind }) => {
    setApiScope(alias === 'default' ? null : 'other')
    client.setQueryData(workspaceQueryKeys.projects, { bootProject: BOOT, projects: [] })
    const record = runRecord('r1'), missedDeletion = runRecord('removed-while-offline')
    const newer = { ...record, title: 'Latest', archived: kind === 'archive' }
    const key = [alias === 'default' ? 'default' : BOOT, 'runs', 'list'] as const
    client.setQueryData(['default', 'runs', 'list'], [record, missedDeletion])
    client.setQueryData([BOOT, 'runs', 'list'], [record, missedDeletion])
    const fresh = deferredResponse()
    fetchMock.mockReturnValue(fresh.promise)
    let frame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const list = renderHook(({ enabled }) => useProjectRuns(alias === 'default' ? 'default' : BOOT, enabled), { wrapper, initialProps: { enabled: false } })
    const { source } = mount()
    if (boundary === 'invalidate') await act(async () => { await client.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' }) })
    else {
      source.open()
      source.emit('ping', '')
      if (boundary === 'reconnect') source.open()
    }
    // Attachment's queued cancel/invalidate callbacks finish while the reader is still disabled.
    await act(async () => {})
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    if (kind === 'delete') source.emit('run-deleted', stampedDeleted(record.id, BOOT))
    else source.emit('run-summary', stampedRun(newer))
    if (kind === 'archive') {
      expect(frame).toBeTypeOf('function')
      act(() => frame?.(performance.now()))
    }
    // Immediate complete-record news is visible, but cannot certify all rows we missed offline.
    expect(client.getQueryData<ApiRun[]>(key)?.find(row => row.id === record.id)).toEqual(kind === 'delete' ? undefined : toRunSummary(newer))
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    list.rerender({ enabled: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const final = kind === 'delete' ? [] : [toRunSummary(newer)]
    await act(async () => fresh.resolve(json(final)))
    await waitFor(() => expect(list.result.current.data).toEqual(final))
    expect(client.getQueryState(key)?.isInvalidated).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('exhausted cold recovery remains event driven (#795)', () => {
  it('bounds a new event burst to one failed attempt and waits for another event to recover', async () => {
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    const record = runRecord('r1'), unrelated = runRecord('unrelated')
    const stale = deferredResponse(), fresh = deferredResponse()
    fetchMock.mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error('offline once')).mockRejectedValueOnce(new Error('offline again')).mockReturnValue(fresh.promise)
    const list = renderHook(() => useRuns(), { wrapper })
    expect(list.result.current.data).toBeUndefined()
    const { source } = mount()
    source.emit('run-summary', stampedRun({ ...record, tokensUsed: 1 }))
    await waitFor(() => expect(list.result.current.isError).toBe(true))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (let tokensUsed = 2; tokensUsed <= 30; tokensUsed++) source.emit('run-summary', stampedRun({ ...record, tokensUsed }))
    await waitFor(() => expect(client.getQueryState(queryKeys.runs.list())?.errorUpdateCount).toBe(2))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(list.result.current.data).toBeUndefined()
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(true)
    await act(async () => stale.resolve(summariesJson([record, unrelated])))
    expect(fetchMock).toHaveBeenCalledTimes(3) // Exhaustion itself has no retry timer or self-loop.
    source.emit('run-summary', stampedRun({ ...record, tokensUsed: 31 }))
    expect(fetchMock).toHaveBeenCalledTimes(4)
    const finalSummaries = [{ ...record, tokensUsed: 31 }, unrelated].map(toRunSummary)
    await act(async () => fresh.resolve(json(finalSummaries)))
    await waitFor(() => expect(list.result.current.data).toEqual(finalSummaries))
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(client.getQueryState(queryKeys.runs.list())?.isInvalidated).toBe(false)
  })
})

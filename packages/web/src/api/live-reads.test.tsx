import { QueryClientProvider, useQuery, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createLiveOwner, type LivePort } from './live-owner'
import { LIVE_PROTOCOL } from './live-protocol'
import { engineOwnsRun } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useChangesReadError } from './changes-read-error'
import { createUsageStore } from './events'
import { useGlobalEvents } from './global-events'
import { configureLiveSession, liveTransport, onLiveReconcile, resetLiveSession, resyncLive } from './live-coordinator'
import { useLiveRead } from './live-reads'
import { queryKeys, useRun, useRunCommits, workspaceQueryKeys } from './queries'
import { createQueryClient } from './query-client'
import { addApiTransportInterceptor, setApiTransport } from './transport'

/** A worker that only answers what the test tells it to. It stands for any worker of this protocol,
 *  also one that an older open tab started: it sends every answer to the current reader. */
class Worker {
  static last: Worker
  port = { postMessage: vi.fn(), start: vi.fn(), close: vi.fn(), onmessage: null as ((event: { data: unknown }) => void) | null, onmessageerror: null }
  addEventListener = vi.fn()
  constructor() { Worker.last = this }
  answer(path: string, value: unknown) {
    const sync = this.port.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'sync').at(-1)
    const entry = sync.entries.find((row: { demand: { path?: string } }) => row.demand.path?.endsWith(path))
    this.port.onmessage?.({ data: { type: 'value', version: LIVE_PROTOCOL, id: entry.id, epoch: sync.epoch, value } })
  }
}

const commits = (subject: string) => ({ commits: [{ sha: 'a'.repeat(40), subject, author: 'Agent', when: 'now' }] })
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
let client: QueryClient
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
const shown = () => JSON.stringify(client.getQueryData(queryKeys.runs.commits('r1'))) ?? ''

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-30T10:00:00.000Z') })
  client = createQueryClient()
})
afterEach(() => { cleanup(); resetLiveSession(); client.clear(); vi.useRealTimers(); vi.unstubAllGlobals() })

const poll = async (subject: string) => { act(() => Worker.last.answer('/r1/commits', commits(subject))); await flush() }

it('drops the first shared Commits answer after a new local read, whatever worker sent it', async () => {
  vi.stubGlobal('SharedWorker', Worker)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  let server = commits('first read')
  setApiTransport(async () => Response.json(server))
  renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  await poll('may be older than the first read')
  expect(shown()).toContain('first read')
  await poll('first poll')
  expect(shown()).toContain('first poll')

  server = commits('final')
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.runs.commits('r1') }) })
  await flush()
  await poll('late')
  expect(shown()).toContain('final')
  await poll('next poll')
  expect(shown()).toContain('next poll')
})

it.each(['pending', 'complete'])('a reader that mounts, or mounts again, during a poll of another tab keeps its own %s read', async (state) => {
  vi.stubGlobal('SharedWorker', Worker)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  let answer = () => {}
  setApiTransport(() => new Promise(resolve => { answer = () => resolve(Response.json(commits('final'))) }))
  for (const time of ['mount', 'remount']) {
    const view = renderHook(() => useRunCommits('r1', true), { wrapper })
    await flush()
    if (time === 'remount') { act(() => { void client.invalidateQueries({ queryKey: queryKeys.runs.commits('r1') }) }); await flush() }
    if (state === 'complete') { answer(); await flush() }
    await poll('late')
    answer()
    await flush()
    expect(shown()).toContain('final')
    expect(shown()).not.toContain('late')
    view.unmount()
  }
  // Opened again: the cached list is still newer than a poll that answers during the new read.
  renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  await poll('late')
  expect(shown()).toContain('final')
})

it('keeps the newest read when a refresh follows a restore at once and an older poll answers last', async () => {
  vi.stubGlobal('SharedWorker', Worker)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  let reads = 0
  setApiTransport(async (url) => Response.json(url.endsWith('/commits') ? commits(`read ${++reads}`) : { bootProject: 'boot', capabilities: {
    localHandoff: true, automations: false, preview: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true,
  } }))
  // As the workspace stream does: a restore and a refresh both read the open tabs again.
  onTestFinished(onLiveReconcile(() => client.invalidateQueries({ queryKey: queryKeys.runs.all })))
  const view = renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  await poll('late')
  await poll('poll before the page hides')
  expect(shown()).toContain('poll before the page hides')
  const before = Worker.last

  act(() => { window.dispatchEvent(new Event('pagehide')) })
  act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) })
  await flush()
  expect(Worker.last).not.toBe(before) // joined the shared worker again
  await act(async () => { await resyncLive() })
  await flush()
  const newest = `read ${reads}`
  expect(reads).toBe(3)
  await poll('late')
  expect(shown()).toContain(newest)

  view.unmount()
  renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  expect(reads).toBe(4) // opening the tab reads
  await poll('late')
  expect(shown()).toContain('read 4')
  await poll('next poll')
  expect(shown()).toContain('next poll')
})

it('a poll that starts after a failed local read restores the list', async () => {
  vi.stubGlobal('SharedWorker', Worker)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  setApiTransport(async () => Response.json({ error: 'reclaimed' }, { status: 409 }))
  const view = renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  expect(view.result.current.isError).toBe(true)
  await poll('late')
  expect(view.result.current.isError).toBe(true)
  await poll('recovered')
  expect(view.result.current.isError).toBe(false)
  expect(shown()).toContain('recovered')
})

it('a refusal stays until an accepted poll: a poll that may be older does not clear it', async () => {
  vi.stubGlobal('SharedWorker', Worker)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  let refuse = false
  setApiTransport(async () => refuse ? Response.json({ error: 'reclaimed' }, { status: 409 }) : Response.json(commits('first read')))
  const key = queryKeys.runs.commits('r1')
  const view = renderHook(() => {
    const read = useRunCommits('r1', true)
    return useChangesReadError(key, read.error, read.data !== undefined)?.message
  }, { wrapper })
  await flush()
  expect(view.result.current).toBeUndefined()

  refuse = true
  await act(async () => { await client.invalidateQueries({ queryKey: key }) })
  await flush()
  expect(view.result.current).toBe('reclaimed')
  await poll('late')
  expect(view.result.current).toBe('reclaimed')
  expect(shown()).toContain('first read')
  await poll('recovered')
  expect(view.result.current).toBeUndefined()
  expect(shown()).toContain('recovered')
})

it('drops a finite Commits poll that began before a new local read, then takes the next one', async () => {
  vi.stubGlobal('SharedWorker', undefined)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  const answers: ((value: unknown) => void)[] = []
  setApiTransport((url) => url.endsWith('/r1/commits')
    ? new Promise(resolve => { answers.push(value => resolve(Response.json(value))) })
    : Promise.resolve(Response.json({})))
  renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  answers[0]!(commits('first read'))
  await flush()
  await flush(5_000)
  expect(answers).toHaveLength(2) // the poll is on the wire

  act(() => { void client.invalidateQueries({ queryKey: queryKeys.runs.commits('r1') }) })
  await flush()
  expect(answers).toHaveLength(3)
  answers[2]!(commits('final'))
  await flush()
  answers[1]!(commits('late'))
  await flush()
  expect(shown()).toContain('final')

  await flush(5_000)
  answers[3]!(commits('dropped: one answer after a read may be older'))
  await flush(5_000)
  expect(answers).toHaveLength(5)
  answers[4]!(commits('next poll'))
  await flush()
  expect(shown()).toContain('next poll')
})

/** The real worker owner behind a page that can be busy: its answers then queue, as in a browser. */
function realWorker() {
  const server = { value: commits('before'), polls: 0 }
  const owner = createLiveOwner({
    stream: () => new Promise(() => {}),
    topic: () => () => {},
    read: async () => { server.polls += 1; return { value: server.value } },
  })
  const page = { busy: false, queue: [] as unknown[], deliver: (_: unknown) => {} }
  const deliverQueue = () => { for (const data of page.queue.splice(0)) page.deliver(data) }
  vi.stubGlobal('SharedWorker', class {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (data: unknown) => void; start(): void; close(): void }
    constructor() {
      const inside: LivePort = {
        onmessage: null, onmessageerror: null, start() {}, close() {},
        postMessage: (data) => { page.queue.push(data); if (!page.busy) queueMicrotask(deliverQueue) },
      }
      this.port = { onmessage: null, start() {}, close() {}, postMessage: data => inside.onmessage?.({ data }) }
      page.deliver = data => this.port.onmessage?.({ data })
      queueMicrotask(() => owner.attach(inside))
    }
    addEventListener() {}
  })
  onTestFinished(() => owner.dispose())
  return { server, page, deliverQueue }
}

it.each(['during', 'after'])('drops every old answer that queued in a busy page, delivered %s the new local read', async (moment) => {
  const { server, page, deliverQueue } = realWorker()
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  let release = () => {}
  let hold = false
  setApiTransport(async () => {
    const answer = Response.json(server.value)
    if (hold) await new Promise<void>(resolve => { release = resolve })
    return answer
  })
  renderHook(() => useRunCommits('r1', true), { wrapper })
  await flush()
  await flush(10_000)
  expect(server.polls).toBe(2)

  page.busy = true
  server.value = commits('old poll')
  await flush(10_000)
  expect(server.polls).toBe(4)
  expect(page.queue.filter(message => (message as { type: string }).type === 'value')).toHaveLength(2)

  server.value = commits('final')
  hold = true
  act(() => { void client.invalidateQueries({ queryKey: queryKeys.runs.commits('r1') }) })
  await flush()
  if (moment === 'after') { release(); await flush() }
  page.busy = false
  act(deliverQueue)
  await flush()
  release()
  await flush()
  expect(shown()).toContain('final')

  server.value = commits('next poll')
  await flush(10_000) // the first poll may be older, the second is not
  expect(shown()).toContain('next poll')
})

it('leaves the other shared reads as they are: the first answer after a local read counts', async () => {
  vi.stubGlobal('SharedWorker', Worker)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  const key = workspaceQueryKeys.runsIndex
  renderHook(() => {
    useLiveRead('/api/v1/workspace/runs-index', key, 5_000)
    useQuery({ queryKey: key, queryFn: async () => 'local' })
  }, { wrapper })
  await flush()
  await act(async () => { await client.invalidateQueries({ queryKey: key }) })
  act(() => Worker.last.answer('/runs-index', 'poll'))
  await flush()
  expect(client.getQueryData(key)).toBe('poll')
})

describe('an open Commits tab reads once more when its task ends', () => {
  /** A page whose task runs or not, over a server that counts reads and can hold or refuse them. */
  function tab() {
    vi.stubGlobal('SharedWorker', Worker)
    configureLiveSession({ bootProject: 'boot', apiBase: '' })
    const server = { value: commits('before'), refuse: false, hold: false, reads: [] as string[], release: () => {} }
    setApiTransport(async (url) => {
      if (!url.endsWith('/commits')) return Response.json({})
      server.reads.push(url)
      const answer = server.refuse ? Response.json({ error: 'busy' }, { status: 409 }) : Response.json(server.value)
      if (server.hold) await new Promise<void>(resolve => { server.release = resolve })
      return answer
    })
    const open = (id = 'r1', live = true) => renderHook(
      (props: { id: string; live: boolean }) => useRunCommits(props.id, props.live), { wrapper, initialProps: { id, live } },
    )
    return { server, open }
  }

  it('when the commit came after the last accepted poll', async () => {
    const { server, open } = tab()
    const view = open()
    await flush()
    server.value = commits('final')
    await poll('final') // the first answer may be older, so it is dropped
    expect(shown()).toContain('before')

    view.rerender({ id: 'r1', live: false })
    await flush()
    expect(shown()).toContain('final')
    await flush(30_000)
    expect(server.reads).toHaveLength(2)
  })

  it('without a shared worker, when the periodic detail read says that the task ended', async () => {
    vi.stubGlobal('SharedWorker', undefined)
    expect(typeof SharedWorker).toBe('undefined')
    configureLiveSession({ bootProject: 'boot', apiBase: '' })
    let status: string = RUN_STATUS.running
    let list = commits('before')
    // The channel tells a poll of the finite transport from a read of the tab itself.
    const reads = { detail: 0, poll: 0, tab: 0 }
    const heldPolls: (() => void)[] = []
    onTestFinished(addApiTransportInterceptor(async ({ url, channel }) => {
      const { pathname } = new URL(url, 'http://cockpit')
      if (pathname.endsWith('/runs/r1/commits')) {
        reads[channel === 'live' ? 'poll' : 'tab'] += 1
        const answer = Response.json(list)
        // No poll answers after the end, so only the tab's own read can bring the final list.
        if (channel === 'live' && status === RUN_STATUS.done) await new Promise<void>(resolve => { heldPolls.push(resolve) })
        return answer
      }
      if (!pathname.endsWith('/runs/r1')) return Response.json({ error: 'not in this test' }, { status: 404 })
      reads.detail += 1
      return Response.json({ id: 'r1', title: 'Task', task: 'Task', status, steps: [], createdAt: '2026-12-30T10:00:00.000Z', tokensUsed: 0, archived: false })
    }))
    const usage = createUsageStore()
    const view = renderHook(() => {
      useGlobalEvents(usage)
      const run = useRun('r1').data
      const live = run !== undefined && engineOwnsRun(run)
      useRunCommits(run && 'r1', live)
      return live
    }, { wrapper })
    await flush(1_000)
    expect(liveTransport()).toBe('finite')
    expect(view.result.current).toBe(true)
    expect(shown()).toContain('before')

    await flush(5_000)
    expect(reads.poll).toBeGreaterThan(0)
    list = commits('final')
    status = RUN_STATUS.done
    const before = { ...reads }
    await flush(5_500)
    expect(reads.detail).toBeGreaterThan(before.detail)
    expect(view.result.current).toBe(false)
    expect(shown()).toContain('final')
    expect(reads.tab).toBe(before.tab + 1)
    for (const answer of heldPolls.splice(0)) answer()
    await flush(30_000)
    expect(heldPolls).toHaveLength(0) // no poll started after the end
    expect(reads.tab).toBe(before.tab + 1)
  })

  it('replaces a first read that is still pending, and ignores its late answer', async () => {
    const { server, open } = tab()
    server.hold = true
    const view = open()
    await flush()
    const late = server.release
    server.value = commits('final')
    server.hold = false
    view.rerender({ id: 'r1', live: false })
    await flush()
    late()
    await flush()
    expect(shown()).toContain('final')
    expect(server.reads).toHaveLength(2)
  })

  it('reads again after a failed first read', async () => {
    const { server, open } = tab()
    server.refuse = true
    const view = open()
    await flush()
    expect(view.result.current.isError).toBe(true)
    server.refuse = false
    server.value = commits('final')
    view.rerender({ id: 'r1', live: false })
    await flush()
    expect(view.result.current.isError).toBe(false)
    expect(shown()).toContain('final')
  })

  it.each(['during', 'after'])('ignores a shared poll that answers %s the last read', async (moment) => {
    const { server, open } = tab()
    const view = open()
    await flush()
    await poll('dropped')
    server.value = commits('final')
    server.hold = true
    view.rerender({ id: 'r1', live: false })
    await flush()
    if (moment === 'after') { server.release(); await flush() }
    await poll('late')
    server.release()
    await flush()
    expect(shown()).toContain('final')
  })

  it('reads once for each end: not for later updates of an ended task, again when a continued task ends', async () => {
    const { server, open } = tab()
    const view = open()
    await flush()
    for (let update = 0; update < 3; update++) { view.rerender({ id: 'r1', live: false }); await flush() }
    expect(server.reads).toHaveLength(2)
    view.rerender({ id: 'r1', live: true })
    await flush()
    expect(server.reads).toHaveLength(2)
    server.value = commits('second final')
    view.rerender({ id: 'r1', live: false })
    await flush()
    expect(server.reads).toHaveLength(3)
    expect(shown()).toContain('second final')
  })

  it('a closed tab asks for nothing, and reads when it opens again', async () => {
    const { server, open } = tab()
    const view = open()
    await flush()
    view.unmount()
    server.value = commits('final')
    await flush(30_000)
    expect(server.reads).toHaveLength(1)
    open('r1', false)
    await flush()
    expect(shown()).toContain('final')
    expect(server.reads).toHaveLength(2)
  })

  it('a switch from a running task to an ended one, or to another project, is not an end', async () => {
    const { server, open } = tab()
    onTestFinished(() => setApiScope(null))
    const view = open()
    await flush()
    view.rerender({ id: 'r2', live: false })
    await flush()
    expect(server.reads).toHaveLength(2)
    view.rerender({ id: 'r2', live: true })
    await flush()
    setApiScope('other')
    view.rerender({ id: 'r2', live: false })
    await flush()
    expect(server.reads).toHaveLength(3)
    expect(server.reads.map(url => new URL(url, 'http://cockpit').pathname.replace(/^.*?\/(?=p\/|runs\/)/, ''))).toEqual([
      'runs/r1/commits', 'runs/r2/commits', 'p/other/runs/r2/commits',
    ])
  })
})

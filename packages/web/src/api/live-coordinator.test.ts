// @vitest-environment jsdom -- uses document, window
import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useCheckoutProgress } from '@/components/use-checkout-progress'
import { attachQueryIdle } from '@/lib/cez-idle'
import { createLiveCoordinator, onLiveReconcile, onLiveResync } from './live-coordinator'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { reportHostGatewayError, resetHostConnectionForTests } from './host-connection'
import { LIVE_CHANNEL_REFUSED, LIVE_PROTOCOL } from './live-protocol'
import { setApiTransport, type ApiTransport } from './transport'

class Worker {
  static all: Worker[] = []
  port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onmessageerror: null as (() => void) | null,
    postMessage: vi.fn(), start: vi.fn(), close: vi.fn(),
  }
  addEventListener = vi.fn()
  constructor() { Worker.all.push(this) }
  reply(data: unknown) { this.port.onmessage?.({ data }) }
}
const visibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState')
let coordinator: ReturnType<typeof createLiveCoordinator>
const defaultFetch: ApiTransport = async (path) => new Response(JSON.stringify(path.endsWith('/health') ? { bootProject: 'boot', capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, automations: false, preview: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true } } : { generation: 'one', results: [] }))
let fetchMock: ReturnType<typeof vi.fn<ApiTransport>>
beforeEach(() => {
  vi.useFakeTimers(); Worker.all = []
  vi.stubGlobal('SharedWorker', Worker)
  fetchMock = vi.fn<ApiTransport>(defaultFetch)
  setApiTransport(fetchMock)
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  coordinator = createLiveCoordinator()
})
afterEach(() => {
  coordinator.dispose(); vi.useRealTimers(); vi.unstubAllGlobals()
  if (visibilityState) Object.defineProperty(document, 'visibilityState', visibilityState)
  else Reflect.deleteProperty(document, 'visibilityState')
})
const local = { bootProject: 'boot', apiBase: '' }
/** The epoch of the document's last message to `worker`. */
const lastEpoch = (worker: Worker) => (worker.port.postMessage.mock.calls.at(-1)![0] as { epoch: number }).epoch

describe('document live demand', () => {
  const changes = { kind: 'read', path: '/api/v1/p/boot/runs/one/changes', intervalMs: 1000 } as const
  it.each(['changes', 'commits'])('retires only the %s id, including across suspension and session replacement', async (tab) => {
    coordinator.configure(local)
    const value = vi.fn()
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'run', afterSeq: 0 }, {})
    const release = coordinator.subscribe({ ...changes, path: `/api/v1/p/boot/runs/one/${tab}` }, { value })
    const worker = Worker.all[0]!
    const epoch = lastEpoch(worker)
    const old = worker.port.onmessage!
    const reply = (id: string) => ({ type: 'value', version: LIVE_PROTOCOL, id, epoch, value: id })
    release.rotateChanges(value)
    expect(lastEpoch(worker)).toBe(epoch)
    worker.reply(reply('2'))
    worker.reply(reply('3'))
    expect(value.mock.calls).toEqual([['3', undefined]])
    window.dispatchEvent(new Event('pagehide'))
    release.rotateChanges(value)
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await vi.advanceTimersByTimeAsync(0)
    const resumed = Worker.all[1]!
    old({ data: reply('3') })
    resumed.reply({ ...reply('4'), epoch: lastEpoch(resumed) })
    const beforeReset = resumed.port.onmessage!
    coordinator.configure({ ...local, bootProject: 'other' })
    beforeReset({ data: { ...reply('4'), epoch: lastEpoch(Worker.all[2]!) } })
    expect(value.mock.calls).toEqual([['3', undefined], ['4', undefined]])
    release()
  })

  it('drops the retired finite Changes consumer without restarting the shared path', async () => {
    vi.stubGlobal('SharedWorker', undefined)
    let finish!: (response: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    coordinator.configure(local)
    const value = vi.fn(), sibling = vi.fn()
    const release = coordinator.subscribe(changes, { value })
    coordinator.subscribe(changes, { value: sibling })
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    release.rotateChanges(value)
    finish(new Response('"old"'))
    await vi.advanceTimersByTimeAsync(0)
    expect(value).not.toHaveBeenCalled()
    expect(sibling).toHaveBeenCalledWith('old', undefined)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(value).toHaveBeenCalledTimes(1)
    expect(sibling).toHaveBeenCalledTimes(2)
  })

  it('waits for authenticated bootstrap and suspends hidden/pagehide work', async () => {
    const release = coordinator.subscribe({ kind: 'workspace' }, {})
    expect(Worker.all).toHaveLength(0)
    coordinator.configure(local)
    expect(Worker.all).toHaveLength(1)
    const worker = Worker.all[0]!
    window.dispatchEvent(new Event('pagehide'))
    expect(worker.port.close).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(Worker.all).toHaveLength(2)
    release()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('does not open a transport for an initially hidden document', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    expect(Worker.all).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('moves a silent worker to finite HTTP within 15 seconds', async () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'default', runId: 'run', afterSeq: 0 }, {})
    await vi.advanceTimersByTimeAsync(15_000)
    expect(Worker.all[0]!.port.close).toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/workspace/run-event-batches', expect.objectContaining({ credentials: 'include', method: 'POST' }))
  })
  it('opens no EventSource or ordinary socket of its own: shared delivery goes through the worker (hearsay-tools/squawk#4014)', async () => {
    const eventSource = vi.fn(), socket = vi.fn()
    vi.stubGlobal('EventSource', eventSource); vi.stubGlobal('WebSocket', socket)
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    coordinator.subscribe({ kind: 'topic', topic: 'health' }, {})
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'run', afterSeq: 0 }, {})
    await vi.advanceTimersByTimeAsync(2_000)
    expect(Worker.all).toHaveLength(1); expect(eventSource).not.toHaveBeenCalled(); expect(socket).not.toHaveBeenCalled()
    expect(coordinator.transport()).toBe('topics')
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it.each([LIVE_CHANNEL_REFUSED, 'authentication required'])('stays on finite HTTP after the worker reports %s, also after a visibility restore (hearsay-tools/squawk#4014)', async reason => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    const worker = Worker.all[0]!
    worker.reply({ type: 'unavailable', version: LIVE_PROTOCOL, epoch: lastEpoch(worker), reason })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.port.close).toHaveBeenCalled()
    expect(coordinator.transport()).toBe('finite')
    expect(fetchMock).not.toHaveBeenCalledWith('/api/v1/health', expect.anything())
    // A restore authenticates again but does not retry a path that refused the channels.
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/health', expect.anything())
    expect(Worker.all).toHaveLength(1)
    expect(coordinator.transport()).toBe('finite')
    // A new session (a new bootstrap) tries the shared channels again.
    coordinator.resetSession()
    coordinator.configure(local)
    expect(Worker.all).toHaveLength(2)
  })
  it('honours an unavailable that carries an earlier epoch: demand moved while the worker gave up', async () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    const worker = Worker.all[0]!
    const before = lastEpoch(worker)
    coordinator.subscribe({ kind: 'topic', topic: 'health' }, {})
    expect(lastEpoch(worker)).toBeGreaterThan(before)
    worker.reply({ type: 'unavailable', version: LIVE_PROTOCOL, epoch: before, reason: LIVE_CHANNEL_REFUSED })
    await vi.advanceTimersByTimeAsync(0)
    expect(coordinator.transport()).toBe('finite')
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(Worker.all).toHaveLength(1)
  })
  it('retries the worker after a visibility restore when the worker itself failed', async () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    Worker.all[0]!.reply({ type: 'hello', version: LIVE_PROTOCOL + 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(coordinator.transport()).toBe('finite')
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(Worker.all).toHaveLength(2)
  })
  it('filters stale epochs and other project transcripts before acknowledgement', () => {
    const frame = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'default', runId: 'same', afterSeq: 3 }, { frame })
    const worker = Worker.all[0]!
    const sync = worker.port.postMessage.mock.calls.at(-1)![0] as any
    const message = { version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id: sync.entries[0].id,
      frame: { type: 'event', projectId: 'other', runId: 'same', name: 'run-event', event: { type: 'note', seq: 4, ts: '' } } }
    worker.reply(message)
    worker.reply({ ...message, epoch: sync.epoch - 1, frame: { ...message.frame, projectId: 'boot' } })
    expect(frame).not.toHaveBeenCalled()
    worker.reply({ ...message, frame: { ...message.frame, projectId: 'boot' } })
    expect(frame).toHaveBeenCalledTimes(1)
    expect(worker.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'ack', seq: 4 }))
  })
  it('forwards a matching snapshot below the cursor, acknowledges its bytes and keeps afterSeq', () => {
    const frame = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'default', runId: 'same', afterSeq: 9 }, { frame })
    const worker = Worker.all[0]!
    const sync = worker.port.postMessage.mock.calls.at(-1)![0] as any
    const id = sync.entries[0].id
    const snapshot = { type: 'snapshot', projectId: 'boot', runId: 'same', name: 'ui-event', event: { type: 'item.updated', seq: 5, ts: '' } }
    worker.reply({ version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id, frame: { ...snapshot, runId: 'other' } })
    worker.reply({ version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id, frame: { ...snapshot, projectId: 'other' } })
    expect(frame).not.toHaveBeenCalled()
    expect(worker.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ack-snapshot' }))
    worker.reply({ version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id, frame: snapshot })
    expect(frame).toHaveBeenCalledWith(snapshot)
    expect(worker.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'ack-snapshot', id }))
    // The cursor did not move: the next event above the old afterSeq still arrives.
    worker.reply({ version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id, frame: { ...snapshot, type: 'event', event: { type: 'note', seq: 10, ts: '' } } })
    expect(frame).toHaveBeenCalledTimes(2)
    expect(worker.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'ack', seq: 10 }))
  })
  it('forwards only a matching replay-complete control and does not acknowledge it', () => {
    const frame = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'default', runId: 'same', afterSeq: 9 }, { frame })
    const worker = Worker.all[0]!
    const sync = worker.port.postMessage.mock.calls.at(-1)![0] as any
    const id = sync.entries[0].id
    const control = { type: 'replay-complete', projectId: 'boot', runId: 'same' }
    worker.reply({ version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id, frame: { ...control, runId: 'other' } })
    worker.reply({ version: LIVE_PROTOCOL, type: 'frame', epoch: sync.epoch, id, frame: control })
    expect(frame).toHaveBeenCalledTimes(1)
    expect(frame).toHaveBeenCalledWith(control)
    expect(worker.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ack' }))
  })

})

describe('worker recovery boundaries', () => {
  it.each(['/cezar', `${location.origin}/cezar`])('delivers finite run updates through the configured API prefix %s', async apiBase => {
    const frame = vi.fn()
    fetchMock.mockImplementation(async path => {
      if (String(path) !== `${apiBase}/api/v1/workspace/run-event-batches`) return new Response('', { status: 404 })
      return new Response(JSON.stringify({ generation: 'one', results: [{ type: 'batch', projectId: 'boot', runId: 'run',
        afterSeq: 1, cursor: 'cursor-1', hasMore: false, events: [{ type: 'note', seq: 1, ts: '' }] }] }))
    })
    coordinator.configure({ ...local, apiBase })
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'run', afterSeq: 0 }, { frame })
    await vi.advanceTimersByTimeAsync(0)
    expect(frame).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'boot', runId: 'run', event: { type: 'note', seq: 1, ts: '' } }))
    expect(fetchMock).toHaveBeenCalledWith(`${apiBase}/api/v1/workspace/run-event-batches`, expect.objectContaining({ credentials: 'include' }))
    expect(Worker.all).toHaveLength(0)
  })
  it('keeps an explicit same-origin root API base on shared transport', () => {
    coordinator.configure({ ...local, apiBase: location.origin })
    coordinator.subscribe({ kind: 'workspace' }, {})
    expect(Worker.all).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('rejects incompatible worker protocols and catches up by authenticated finite HTTP', async () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'run', afterSeq: 0 }, {})
    Worker.all[0]!.reply({ type: 'hello', version: LIVE_PROTOCOL + 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(Worker.all[0]!.port.close).toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/workspace/run-event-batches', expect.objectContaining({ credentials: 'include' }))
  })
  it('does not attach a workspace demand to a worker that announces protocol 2 (hearsay-tools/cezarion#2729)', async () => {
    // An older open tab keeps a version-2 worker alive across an upgrade. That worker never sends
    // a late subscriber the stream's ready, so a new document must not take frames from it.
    const frame = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, { frame })
    const worker = Worker.all[0]!
    worker.reply({ type: 'hello', version: 2 })
    worker.reply({ type: 'frame', version: 2, epoch: 1, id: '1', frame: { event: 'run-summary', data: '{}', id: '' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.port.close).toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
  })
  it('asks the worker for the workspace ready on every sync until one is received; not in finite mode (hearsay-tools/cezarion#2729)', async () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    const worker = Worker.all[0]!
    const syncs = () => worker.port.postMessage.mock.calls.map(([message]) => message as { type: string; workspaceReady?: boolean }).filter(message => message.type === 'sync')
    expect(syncs().at(-1)!.workspaceReady).toBeUndefined()
    expect(coordinator.requestWorkspaceReady()).toBe(true)
    expect(syncs().at(-1)!.workspaceReady).toBe(true)
    // A later epoch change (another demand) still asks: the answer to the first may be lost.
    coordinator.subscribe({ kind: 'topic', topic: 'health' }, {})
    expect(syncs().at(-1)!.workspaceReady).toBe(true)
    coordinator.workspaceReadyReceived()
    coordinator.subscribe({ kind: 'topic', topic: 'other' }, {})
    expect(syncs().at(-1)!.workspaceReady).toBeUndefined()
    coordinator.resetSession()
    vi.stubGlobal('SharedWorker', undefined)
    coordinator.configure(local)
    expect(coordinator.requestWorkspaceReady()).toBe(false)
  })
  it('clears shared delivery and uses document authentication after an authorization failure', async () => {
    const frame = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'run', afterSeq: 0 }, { frame })
    const worker = Worker.all[0]!
    const { epoch, entries } = worker.port.postMessage.mock.calls.at(-1)![0] as { epoch: number; entries: { id: string }[] }
    const send = (seq: number) => worker.reply({
      type: 'frame', version: LIVE_PROTOCOL, epoch, id: entries[0]!.id,
      frame: { type: 'event', projectId: 'boot', runId: 'run', name: 'run-event', event: { type: 'note', seq, ts: '' } },
    })
    send(1)
    expect(frame).toHaveBeenCalledTimes(1)
    frame.mockClear()
    worker.reply({ type: 'unavailable', version: LIVE_PROTOCOL, epoch, reason: 'authentication required' })
    send(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.port.close).toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/workspace/run-event-batches', expect.objectContaining({
      method: 'POST', credentials: 'include',
    }))
    const batch = fetchMock.mock.calls.find(([path]) => path === '/api/v1/workspace/run-event-batches')
    expect(JSON.parse(String(batch?.[1]?.body))).toEqual({ runs: [{ projectId: 'boot', runId: 'run', afterSeq: 1 }] })
  })
})

describe('authoritative restoration barriers', () => {
  it('recovers every subscription when one server generation invalidates a document', async () => {
    coordinator.configure(local)
    const resetA = vi.fn(async () => ({ afterSeq: 1 })), resetB = vi.fn(async () => ({ afterSeq: 2 }))
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'a', afterSeq: 10 }, { reset: resetA })
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'b', afterSeq: 20 }, { reset: resetB })
    const worker = Worker.all[0]!
    const { epoch, entries } = worker.port.postMessage.mock.calls.at(-1)![0] as any
    for (const entry of entries) worker.reply({ type: 'reset', version: LIVE_PROTOCOL, epoch, id: entry.id, reason: 'server restarted' })
    expect(resetA).toHaveBeenCalledTimes(1)
    expect(resetB).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
  })
  it('resync reopens streams, then runs the non-periodic reconcile and settles when it ends (pull to refresh)', async () => {
    const order: string[] = []
    let finish!: () => void
    const offResync = onLiveResync(() => { order.push('reopen'); return false })
    const offReconcile = onLiveReconcile((_signal, periodic) => {
      order.push(`reconcile periodic=${periodic}`)
      return new Promise<void>(resolve => { finish = resolve })
    })
    try {
      let settled = false
      void coordinator.resync().then(() => { settled = true })
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual(['reopen', 'reconcile periodic=false'])
      expect(settled).toBe(false)
      finish(); await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(true)
    } finally { offResync(); offReconcile(); finish?.() }
  })
  it('resync leaves the reconcile to a stream it reopened: one pull, one invalidation wave', async () => {
    const reconciled = vi.fn()
    const offResync = onLiveResync(() => true)
    const offReconcile = onLiveReconcile(reconciled)
    try {
      await coordinator.resync()
      expect(reconciled).not.toHaveBeenCalled()
    } finally { offResync(); offReconcile() }
  })
  it('resync refreshes the live reads too: a GitHub list is one, and no reconcile covers it', async () => {
    coordinator.configure(local)
    const off = coordinator.subscribe({ kind: 'read', path: '/api/v1/p/P/reports/state', intervalMs: 5_000 }, {})
    const worker = Worker.all[0]!
    worker.port.postMessage.mockClear()
    void coordinator.resync()
    expect(worker.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'refresh' }))
    off()
  })
  it('resync on finite HTTP starts one non-periodic wave, not the fallback\'s periodic one too', async () => {
    vi.stubGlobal('SharedWorker', undefined)
    const waves: boolean[] = []
    const offReconcile = onLiveReconcile((_signal, periodic) => { waves.push(periodic) })
    coordinator.configure(local)
    const off = coordinator.subscribe({ kind: 'workspace' }, {})
    try {
      await vi.advanceTimersByTimeAsync(6_000)
      expect(coordinator.transport()).toBe('finite')
      waves.length = 0
      await coordinator.resync()
      await vi.advanceTimersByTimeAsync(100)
      expect(waves).toEqual([false])
    } finally { off(); offReconcile() }
  })
  it('resync settles at the reconcile deadline when a reader never answers', async () => {
    const off = onLiveReconcile(() => new Promise<void>(() => {}))
    try {
      let settled = false
      void coordinator.resync().then(() => { settled = true })
      await vi.advanceTimersByTimeAsync(9_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
    } finally { off() }
  })
  describe('recovery after a lost server', () => {
    const wave = () => {
      const settle: Array<{ done: () => void; fail: () => void }> = []
      const run = vi.fn((_signal: AbortSignal, _periodic: boolean) => new Promise<void>((done, fail) => { settle.push({ done, fail: () => fail(new Error('read failed')) }) }))
      return { run, settle, off: onLiveReconcile(run) }
    }
    const online = async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) }
    const recover = (mark: number, signal = new AbortController().signal) => {
      const state = { settled: false }
      void coordinator.recover(mark, signal).then(() => { state.settled = true })
      return state
    }
    const tick = () => vi.advanceTimersByTimeAsync(0)
    let waves: ReturnType<typeof wave>
    beforeEach(() => {
      coordinator.configure(local)
      coordinator.subscribe({ kind: 'workspace' }, {})
      waves = wave()
    })
    afterEach(() => { waves.off(); for (const { done } of waves.settle) done() })

    it('joins the restore of the online event, then refreshes reads and reopens streams without a second wave', async () => {
      coordinator.subscribe({ kind: 'read', path: '/api/v1/p/P/reports/state', intervalMs: 5_000 }, {})
      const reopened = vi.fn(() => false)
      const off = onLiveResync(reopened)
      const mark = coordinator.restoreMark()
      await online()
      const recovery = recover(mark)
      await tick()
      expect(recovery.settled).toBe(false)
      waves.settle[0]!.done(); await tick()
      expect(recovery.settled).toBe(true)
      expect(waves.run).toHaveBeenCalledOnce()
      expect(reopened).toHaveBeenCalledOnce()
      expect(Worker.all.at(-1)!.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'refresh' }))
      // One that completed before the health answer counts too.
      recover(mark); await tick()
      expect(waves.run).toHaveBeenCalledOnce()
      off()
    })
    it('does not reuse a restore from before the loss, even in the same tick', async () => {
      window.dispatchEvent(new Event('online'))
      const mark = coordinator.restoreMark()
      await tick()
      waves.settle[0]!.done(); await tick()
      recover(mark); await tick()
      expect(waves.run).toHaveBeenCalledTimes(2)
    })
    it('reconciles itself after a failed restore', async () => {
      const mark = coordinator.restoreMark()
      await online()
      const recovery = recover(mark)
      waves.settle[0]!.fail(); await tick()
      expect(waves.run).toHaveBeenCalledTimes(2)
      waves.settle[1]!.done(); await tick()
      expect(recovery.settled).toBe(true)
    })
    it('follows the restore that replaced an interrupted one', async () => {
      const mark = coordinator.restoreMark()
      await online()
      const recovery = recover(mark)
      await online()
      expect(waves.run.mock.calls[0]![0].aborted).toBe(true)
      expect(recovery.settled).toBe(false)
      waves.settle[1]!.done(); await tick()
      expect(recovery.settled).toBe(true)
      expect(waves.run).toHaveBeenCalledTimes(2)
    })
    it('does not reuse the restore of another session', async () => {
      const mark = coordinator.restoreMark()
      await online()
      waves.settle[0]!.done(); await tick()
      coordinator.configure({ ...local, bootProject: 'other' })
      recover(mark); await tick()
      expect(waves.run).toHaveBeenCalledTimes(2)
    })
    it('stops waiting after 10 s of replaced restores', async () => {
      const mark = coordinator.restoreMark()
      await online()
      recover(mark)
      await vi.advanceTimersByTimeAsync(6_000)
      await online()
      await vi.advanceTimersByTimeAsync(3_999)
      expect(waves.run).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(waves.run).toHaveBeenCalledTimes(3)
    })
    it.each(['cancelled', 'hidden'])('starts nothing when it is %s while it waits', async reason => {
      const mark = coordinator.restoreMark()
      await online()
      const controller = new AbortController()
      const recovery = recover(mark, controller.signal)
      if (reason === 'cancelled') { controller.abort(); waves.settle[0]!.fail() }
      else window.dispatchEvent(new Event('pagehide'))
      await tick()
      expect(recovery.settled).toBe(true)
      expect(waves.run).toHaveBeenCalledOnce()
      window.dispatchEvent(new Event('pageshow'))
    })
    describe('on a remote host', () => {
      const disconnect = () => reportHostGatewayError('remote', 'host-paused')
      beforeEach(() => { initHostContext({ pathname: '/h/remote/' }) })
      afterEach(() => { resetHostContextForTests(); resetHostConnectionForTests() })

      it('sends nothing to the host when it disconnects during the wait, also from a clone that is pending', async () => {
        const clone = renderHook(() => useCheckoutProgress('clone-', true))
        const mark = coordinator.restoreMark()
        await online()
        // The listener reads the host itself, with no query that a disconnect could pause.
        const remote = () => fetchMock.mock.calls.filter(([url]) => url.includes('/hosts/remote/'))
        expect(remote()).toHaveLength(1)
        const recovery = recover(mark)
        const workers = Worker.all.length
        disconnect()
        await vi.advanceTimersByTimeAsync(30_000)
        expect(recovery.settled).toBe(true)
        expect(waves.run).toHaveBeenCalledOnce()
        expect(remote()).toHaveLength(1)
        expect(Worker.all).toHaveLength(workers)
        clone.unmount()
      })
      it('still reconciles the main server when the host was away before', async () => {
        disconnect()
        recover(coordinator.restoreMark()); await tick()
        expect(waves.run).toHaveBeenCalledOnce()
      })
    })
    it('leaves a manual refresh alone: it reconciles right after a restore, and on a hidden page', async () => {
      await online()
      waves.settle[0]!.done(); await tick()
      void coordinator.resync(); await tick()
      expect(waves.run).toHaveBeenCalledTimes(2)
      window.dispatchEvent(new Event('pagehide'))
      void coordinator.resync(); await tick()
      expect(waves.run).toHaveBeenCalledTimes(3)
      window.dispatchEvent(new Event('pageshow'))
    })
  })
  it('authenticates and reconciles before a restored document rejoins shared traffic', async () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'workspace' }, {})
    window.dispatchEvent(new Event('pagehide'))
    let finish!: () => void
    const off = onLiveReconcile(() => new Promise<void>(resolve => { finish = resolve }))
    try {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/health', expect.objectContaining({ credentials: 'include' }))
      expect(Worker.all).toHaveLength(1)
      finish(); await vi.advanceTimersByTimeAsync(0)
      expect(Worker.all).toHaveLength(2)
    } finally { off(); finish?.() }
  })
  it('aborts stalled reset hydration at the finite-cycle deadline and retries', async () => {
    let signal: AbortSignal | undefined
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ generation: 'one', results: [{ type: 'reset', projectId: 'boot', runId: 'a', status: 409, error: 'expired' }] })))
    vi.stubGlobal('SharedWorker', undefined)
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'run', projectId: 'boot', runId: 'a', afterSeq: 0 }, {
      reset: (_reason, current) => { signal = current; return new Promise<void>(resolve => current.addEventListener('abort', () => resolve(), { once: true })) },
    })
    await vi.advanceTimersByTimeAsync(0)
    const initial = signal
    expect(initial).toBeInstanceOf(AbortSignal)
    await vi.advanceTimersByTimeAsync(10_001)
    expect(initial!.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
  })
})

it('keeps shared delivery closed after restore authentication fails, then retries', async () => {
  coordinator.configure(local)
  coordinator.subscribe({ kind: 'workspace' }, {})
  window.dispatchEvent(new Event('pagehide'))
  const healthy = fetchMock.getMockImplementation()!
  fetchMock.mockImplementationOnce(async () => new Response('', { status: 401 }))
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await vi.advanceTimersByTimeAsync(0)
  coordinator.configure(local) // A retained query-cache notification cannot bypass the barrier.
  expect(Worker.all).toHaveLength(1)
  fetchMock.mockImplementation(healthy)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(Worker.all).toHaveLength(2)
})

it('uses the restored boot alias before resubscribing a task; remote mode keeps the shared worker', async () => {
  coordinator.configure(local)
  coordinator.subscribe({ kind: 'run', projectId: 'default', runId: 'a', afterSeq: 5 }, { reset: async () => ({ afterSeq: 8 }) })
  window.dispatchEvent(new Event('pagehide'))
  const healthy = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (path, init) => {
    const response = await healthy(path, init)
    if (!String(path).endsWith('/health')) return response
    const health = await response.json()
    return new Response(JSON.stringify({ ...health, bootProject: 'new-boot', capabilities: { ...health.capabilities, localHandoff: false } }))
  })
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await vi.advanceTimersByTimeAsync(0)
  expect(Worker.all).toHaveLength(2)
  const sync = Worker.all[1]!.port.postMessage.mock.calls.map(([message]) => message as any).filter(message => message.type === 'sync').at(-1)
  expect(sync.entries.map((entry: any) => entry.demand)).toEqual([{ kind: 'run', projectId: 'new-boot', runId: 'a', afterSeq: 8 }])
  expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith('/run-event-batches'))).toBe(false)
})

it('restores live delivery from an older server whose health lacks newer capabilities', async () => {
  coordinator.subscribe({ kind: 'workspace' }, {})
  coordinator.configure(local)
  window.dispatchEvent(new Event('pagehide'))
  const healthy = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (path, init) => String(path).endsWith('/health')
    ? new Response(JSON.stringify({ bootProject: 'boot', capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false } }))
    : healthy(path, init))
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await vi.advanceTimersByTimeAsync(0)
  expect(Worker.all).toHaveLength(2)
})

it('keeps report-state reads in the finite document transport and sends only the opaque topic to an existing worker', async () => {
  coordinator.configure(local)
  const offTopic = coordinator.subscribe({ kind: 'topic', topic: 'reports:project:P' }, {})
  const worker = Worker.all[0]!
  const sync = worker.port.postMessage.mock.calls.at(-1)![0] as any
  expect(sync.entries.map((entry: any) => entry.demand)).toEqual([{ kind: 'topic', topic: 'reports:project:P' }])
  expect(fetchMock).not.toHaveBeenCalled()
  worker.reply({ type: 'unavailable', version: LIVE_PROTOCOL, epoch: lastEpoch(worker), reason: LIVE_CHANNEL_REFUSED })
  await vi.advanceTimersByTimeAsync(0)
  const offRead = coordinator.subscribe({ kind: 'read', path: '/api/v1/p/P/reports/state', intervalMs: 5_000 }, {})
  await vi.advanceTimersByTimeAsync(5_000)
  expect(fetchMock).toHaveBeenCalledWith('/api/v1/p/P/reports/state', expect.objectContaining({ credentials: 'include' }))
  expect(Worker.all).toHaveLength(1)
  expect(worker.port.close).toHaveBeenCalled()
  expect(worker.port.postMessage.mock.calls.every(([message]) => !message.entries?.some((entry: any) => entry.demand.kind === 'read'))).toBe(true)
  offRead(); offTopic()
})

it('accepts a null bootProject session without rewriting demands to null', () => {
  coordinator.configure({ bootProject: null, apiBase: '' })
  const off = coordinator.subscribe({ kind: 'workspace' }, {})
  const offRun = coordinator.subscribe({ kind: 'run', projectId: 'default', runId: 'run', afterSeq: 3 }, {})
  expect(coordinator.bootProject()).toBeNull()
  expect(Worker.all).toHaveLength(1)
  expect(Worker.all[0]!.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'sync', entries: expect.arrayContaining([expect.objectContaining({
      demand: { kind: 'run', projectId: 'default', runId: 'run', afterSeq: 3 },
    })]),
  }))
  offRun()
  off()
})

describe('window.__cezIdle and topic answers (hearsay-tools/squawk#5548)', () => {
  // The cockpit publishes `__cezIdle` with its query client; the topic answers must hold it busy.
  let detachQueries: () => void
  beforeEach(() => { detachQueries = attachQueryIdle(new QueryClient()) })
  afterEach(() => detachQueries())
  /** Answer the document's topic entry as the worker would, at the document's current epoch. */
  const answer = (worker: Worker, payload: { value?: unknown; error?: string }) => {
    const sync = worker.port.postMessage.mock.calls.at(-1)![0] as { epoch: number; entries: Array<{ id: string }> }
    worker.reply({ type: 'value', version: LIVE_PROTOCOL, epoch: sync.epoch, id: sync.entries[0]!.id, value: payload.value, ...payload })
  }
  it('stays busy from a topic subscribe until the worker answers it', () => {
    const value = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'topic', topic: 'activity:workspace' }, { value })
    expect(window.__cezIdle).toBe(false)
    const worker = Worker.all[0]!
    const stale = lastEpoch(worker) - 1
    worker.reply({ type: 'value', version: LIVE_PROTOCOL, epoch: stale, id: '1', value: { old: true } })
    expect(window.__cezIdle).toBe(false)
    answer(worker, { value: { rows: [] } })
    expect(value).toHaveBeenCalledWith({ rows: [] }, undefined)
    expect(window.__cezIdle).toBe(true)
  })
  it('settles on an error answer without passing it to the topic listener', () => {
    const value = vi.fn()
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'topic', topic: 'gone' }, { value })
    answer(Worker.all[0]!, { error: 'unknown topic' })
    expect(value).not.toHaveBeenCalled()
    expect(window.__cezIdle).toBe(true)
  })
  it('is idle again once the subscription is released or the worker fails', () => {
    coordinator.configure(local)
    const release = coordinator.subscribe({ kind: 'topic', topic: 'one' }, {})
    coordinator.subscribe({ kind: 'workspace' }, {})
    expect(window.__cezIdle).toBe(false)
    release()
    expect(window.__cezIdle).toBe(true)

    coordinator.subscribe({ kind: 'topic', topic: 'two' }, {})
    expect(window.__cezIdle).toBe(false)
    const worker = Worker.all[0]!
    worker.reply({ type: 'unavailable', version: LIVE_PROTOCOL, epoch: lastEpoch(worker), reason: LIVE_CHANNEL_REFUSED })
    expect(coordinator.transport()).toBe('finite')
    expect(window.__cezIdle).toBe(true)
  })
  it('does not count topics of a hidden page', () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'topic', topic: 'one' }, {})
    expect(window.__cezIdle).toBe(false)
    window.dispatchEvent(new Event('pagehide'))
    expect(window.__cezIdle).toBe(true)
  })
  it('stops counting after dispose', () => {
    coordinator.configure(local)
    coordinator.subscribe({ kind: 'topic', topic: 'one' }, {})
    expect(window.__cezIdle).toBe(false)
    coordinator.dispose()
    expect(window.__cezIdle).toBe(true)
  })
})

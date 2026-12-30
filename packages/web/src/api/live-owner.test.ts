// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLiveOwner, type LivePort, type LiveOwnerDeps } from './live-owner'
import { LIVE_CHANNEL_REFUSED, LIVE_CONNECT_ATTEMPTS, LIVE_PROTOCOL } from './live-protocol'
import { createWorkspaceSeqFence } from './events'

class Port implements LivePort {
  onmessage: ((event: { data: unknown }) => void) | null = null
  onmessageerror: (() => void) | null = null
  frames: any[] = []
  postMessage(value: unknown) { this.frames.push(value) }
  start() {}
  close() {}
  sync(documentId: string, entries: unknown[], epoch = 1) { this.onmessage?.({ data: { type: 'sync', version: LIVE_PROTOCOL, documentId, epoch, entries } }) }
}
const workspace = { id: 'workspace', demand: { kind: 'workspace' } }
const run = (afterSeq = 0) => ({ id: 'run', demand: { kind: 'run', projectId: 'boot', runId: 'one', afterSeq } })
let deps: LiveOwnerDeps
let streams: Array<{ kind: string; demand: any; signal: AbortSignal; frame: (frame: any) => void }>
beforeEach(() => {
  vi.useFakeTimers(); streams = []
  deps = {
    stream(kind, demand, frame, signal) { streams.push({ kind, demand, frame, signal }); return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true })) },
    topic: vi.fn(() => () => {}),
    read: vi.fn(async () => ({ value: {} })),
  }
})
afterEach(() => vi.useRealTimers())
describe('shared live ownership', () => {
  it('shares Changes but never sends an older poll to a rotated or late subscriber', async () => {
    const owner = createLiveOwner(deps)
    const a = new Port(), b = new Port(), late = new Port()
    const read = { id: '1', demand: { kind: 'read', path: '/api/v1/p/boot/runs/one/changes', intervalMs: 1000 } }
    let finish!: (value: { value: string }) => void
    vi.mocked(deps.read).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    owner.attach(a); owner.attach(b)
    a.sync('a', [read, run()]); b.sync('b', [read])
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.read).toHaveBeenCalledTimes(1)
    a.sync('a', [{ ...read, id: '2' }, run()])
    owner.attach(late); late.sync('late', [read])
    finish({ value: 'old' })
    await vi.advanceTimersByTimeAsync(0)
    const values = (port: Port) => port.frames.filter(frame => frame.type === 'value').map(frame => frame.value)
    expect(values(a)).toEqual([])
    expect(values(late)).toEqual([])
    expect(values(b)).toEqual(['old'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.read).toHaveBeenCalledTimes(2)
    expect(streams).toHaveLength(1)
    expect(values(a)).toEqual([{}])
    expect(values(late)).toEqual([{}])
    expect(values(b)).toEqual(['old', {}])
    owner.dispose()
  })

  it('keeps a ten-minute read alive after two of three documents leave without polling early', async () => {
    const owner = createLiveOwner(deps)
    const ports = [new Port(), new Port(), new Port()]
    const read = { id: 'status', demand: { kind: 'read', path: '/api/v1/p/boot/github/ref-status?issues=1', intervalMs: 600_000 } }
    for (const [i, port] of ports.entries()) { owner.attach(port); port.sync(String(i), [read]) }
    const renewal = setInterval(() => ports[0]!.sync('0', [read]), 5_000)
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      ports[1]!.sync('1', []); ports[2]!.sync('2', [])
      await vi.advanceTimersByTimeAsync(589_999)
      expect(deps.read).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(deps.read).toHaveBeenCalledTimes(1)
      expect(ports[0]!.frames).toContainEqual(expect.objectContaining({ type: 'value', id: 'status' }))
      expect(ports[1]!.frames.some(frame => frame.type === 'value')).toBe(false)
      expect(ports[2]!.frames.some(frame => frame.type === 'value')).toBe(false)
    } finally { clearInterval(renewal); owner.dispose() }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares one workspace stream and closes it after the last lease leaves', async () => {
    const owner = createLiveOwner(deps)
    const ports = Array.from({ length: 10 }, () => new Port())
    for (const [index, port] of ports.entries()) { owner.attach(port); port.sync(String(index), [workspace]) }
    await vi.advanceTimersByTimeAsync(0)
    expect(streams.filter(s => !s.signal.aborted)).toHaveLength(1)
    ports[0]!.sync('0', [])
    expect(streams[0]!.signal.aborted).toBe(false)
    for (const [index, port] of ports.entries()) port.sync(String(index), [])
    await vi.advanceTimersByTimeAsync(0)
    expect(streams[0]!.signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    owner.dispose()
  })
  it('replays from a late subscriber cursor without duplicating the older subscriber', async () => {
    const owner = createLiveOwner(deps)
    const a = new Port(); owner.attach(a); a.sync('a', [run(10)])
    await vi.advanceTimersByTimeAsync(0)
    streams.at(-1)!.frame({ type: 'event', projectId: 'boot', runId: 'one', name: 'run-event', event: { seq: 11, type: 'note', ts: '' } })
    const b = new Port(); owner.attach(b); b.sync('b', [run(2)])
    await vi.advanceTimersByTimeAsync(0)
    expect(streams.filter(s => !s.signal.aborted)).toHaveLength(1)
    expect(streams.at(-1)!.demand[0].afterSeq).toBe(2)
    streams.at(-1)!.frame({ type: 'event', projectId: 'boot', runId: 'one', name: 'run-event', event: { seq: 3, type: 'note', ts: '' } })
    expect(a.frames.filter(f => f.type === 'frame')).toHaveLength(1)
    expect(b.frames.filter(f => f.type === 'frame')).toHaveLength(1)
    owner.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
  it.each([false, true])('bounds snapshot bytes and releases them on ack-snapshot (%s)', async acknowledge => {
    const owner = createLiveOwner(deps)
    const port = new Port(); owner.attach(port); port.sync('a', [run()])
    await vi.advanceTimersByTimeAsync(0)
    const stream = streams.at(-1)!
    const snapshot = { type: 'snapshot', projectId: 'boot', runId: 'one', name: 'ui-event',
      event: { seq: 2, type: 'item.updated', ts: '', item: { id: 'i', kind: 'message', text: 'x'.repeat(600 * 1024) } } }
    try {
      stream.frame(snapshot)
      if (acknowledge) port.onmessage?.({ data: { type: 'ack-snapshot', version: LIVE_PROTOCOL, documentId: 'a', epoch: 1, id: 'run' } })
      stream.frame(snapshot)
      expect(port.frames.filter(frame => frame.type === 'reset')).toHaveLength(acknowledge ? 0 : 1)
      expect(port.frames.filter(frame => frame.type === 'frame')).toHaveLength(acknowledge ? 2 : 1)
      if (acknowledge) {
        // Snapshot acknowledgments must not acknowledge the ordinary event cursor.
        stream.frame({ type: 'event', projectId: 'boot', runId: 'one', name: 'run-event', event: { seq: 1, type: 'note', ts: '' } })
        expect(port.frames.filter(frame => frame.type === 'frame')).toHaveLength(3)
      }
    } finally { owner.dispose() }
  })

  it('delivers snapshots to both shared-worker tabs with different event cursors', async () => {
    const owner = createLiveOwner(deps)
    const a = new Port(), b = new Port()
    owner.attach(a); a.sync('a', [run(0)])
    owner.attach(b); b.sync('b', [run(3)])
    await vi.advanceTimersByTimeAsync(0)
    try {
      const stream = streams.at(-1)!
      expect(stream.demand[0].afterSeq).toBe(0)
      const snapshot = { type: 'snapshot', projectId: 'boot', runId: 'one', name: 'ui-event',
        event: { seq: 2, type: 'item.updated', ts: '', item: { id: 'i', kind: 'message', text: 'live' } } }
      stream.frame(snapshot)
      for (const port of [a, b]) expect(port.frames.filter(frame => frame.type === 'frame').map(frame => frame.frame)).toEqual([snapshot])
    } finally { owner.dispose() }
  })

  it('expires dead ports within 15 seconds while a renewed port survives', async () => {
    const owner = createLiveOwner(deps)
    const a = new Port(), b = new Port(); owner.attach(a); owner.attach(b)
    a.sync('a', [workspace]); b.sync('b', [workspace])
    await vi.advanceTimersByTimeAsync(10_000)
    b.sync('b', [workspace])
    await vi.advanceTimersByTimeAsync(5_000)
    a.frames = []; b.frames = []
    streams.find(s => !s.signal.aborted)!.frame({ event: 'ping', data: '', id: '' })
    expect(a.frames).toHaveLength(0)
    expect(b.frames).toHaveLength(1)
    owner.dispose()
  })
  it('reopens a silent feed even while worker leases are renewed', async () => {
    const owner = createLiveOwner(deps)
    const port = new Port(); owner.attach(port); port.sync('a', [workspace])
    for (let n = 0; n < 9; n++) { await vi.advanceTimersByTimeAsync(5_000); port.sync('a', [workspace]) }
    expect(streams.length).toBeGreaterThan(1)
    expect(streams[0]!.signal.aborted).toBe(true)
    owner.dispose()
  })
  it('never overwrites a late document hydration with an old periodic read', async () => {
    const owner = createLiveOwner(deps)
    const read = { id: 'read', demand: { kind: 'read', path: '/api/v1/workspace/runs-index', intervalMs: 1000 } }
    const a = new Port(); owner.attach(a); a.sync('a', [read])
    await vi.advanceTimersByTimeAsync(1000)
    expect(a.frames.some(frame => frame.type === 'value')).toBe(true)
    const b = new Port(); owner.attach(b); b.sync('b', [read])
    await vi.advanceTimersByTimeAsync(0)
    expect(b.frames.some(frame => frame.type === 'value')).toBe(false)
    owner.dispose()
  })

  it('notifies a workspace subscriber when its feed reconnects', async () => {
    const owner = createLiveOwner(deps)
    const port = new Port(); owner.attach(port); port.sync('a', [workspace])
    await vi.advanceTimersByTimeAsync(0)
    streams[0]!.frame({ event: 'ping', data: '', id: '' })
    for (let n = 0; n < 9; n++) { await vi.advanceTimersByTimeAsync(5000); port.sync('a', [workspace]) }
    expect(port.frames.some(frame => frame.type === 'frame' && frame.frame.event === 'reconnect')).toBe(true)
    owner.dispose()
  })
  it('tells workspace subscribers at once when an attached feed ends, before its retry (hearsay-tools/cezarion#1069)', async () => {
    let end!: () => void
    deps.stream = (kind, demand, frame, signal) => {
      streams.push({ kind, demand, frame, signal })
      return new Promise(resolve => { end = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    }
    const owner = createLiveOwner(deps)
    const port = new Port(); owner.attach(port); port.sync('a', [workspace])
    await vi.advanceTimersByTimeAsync(0)
    streams[0]!.frame({ event: 'ping', data: '', id: '' })
    const events = (p: Port) => p.frames.filter(frame => frame.type === 'frame').map(frame => frame.frame.event)
    end()
    await vi.advanceTimersByTimeAsync(0)
    expect(events(port)).toEqual(['ping', 'disconnect'])
    // A document arriving during the retry gap gets no synthetic ready ping.
    const late = new Port(); owner.attach(late); late.sync('b', [workspace])
    await vi.advanceTimersByTimeAsync(0)
    expect(events(late)).toEqual([])
    await vi.advanceTimersByTimeAsync(1_500)
    expect(streams).toHaveLength(2)
    expect(events(port)).toEqual(['ping', 'disconnect', 'reconnect'])
    expect(events(late)).toEqual(['reconnect'])
    owner.dispose()
  })

  describe('workspace generation for late subscribers (hearsay-tools/cezarion#2729)', () => {
    const frames = (p: Port) => p.frames.filter(frame => frame.type === 'frame').map(frame => frame.frame.data ? `${frame.frame.event} ${frame.frame.data}` : frame.frame.event)
    const ready = (generation: string, seq: number) => ({ event: 'ready', data: JSON.stringify({ generation, seq }), id: '' })
    const summary = (seq: number) => ({ event: 'run-summary', data: JSON.stringify({ project: 'boot', seq, run: { id: 'r' }, relationships: 'd' }), id: '' })

    it('sends a late subscriber a ready with the generation and the last delivered seq, then the barrier ping', async () => {
      const owner = createLiveOwner(deps)
      const first = new Port(); owner.attach(first); first.sync('a', [workspace])
      await vi.advanceTimersByTimeAsync(0)
      streams[0]!.frame(ready('g1', 10))
      streams[0]!.frame({ event: 'ping', data: '', id: '' })
      streams[0]!.frame(summary(11)); streams[0]!.frame(summary(12))
      const late = new Port(); owner.attach(late); late.sync('b', [workspace])
      await vi.advanceTimersByTimeAsync(0)
      expect(frames(late)).toEqual([`ready ${JSON.stringify({ generation: 'g1', seq: 12 })}`, 'ping'])
      streams[0]!.frame(summary(13))
      expect(frames(late).at(-1)).toContain('"seq":13')
      // The first subscriber saw the stream's own ready and no synthetic one.
      expect(frames(first).filter(frame => frame.startsWith('ready'))).toEqual([`ready ${JSON.stringify({ generation: 'g1', seq: 10 })}`])
      owner.dispose()
    })

    it('a document that rejoins after a server restart learns the new generation before any frame', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port); port.sync('a', [workspace])
      await vi.advanceTimersByTimeAsync(0)
      streams[0]!.frame(ready('g1', 10))
      streams[0]!.frame({ event: 'ping', data: '', id: '' })
      // The server restarted: the held entry is reset and the new ready reaches nobody.
      streams[0]!.frame(ready('g2', 0))
      expect(port.frames.some(frame => frame.type === 'reset')).toBe(true)
      streams[0]!.frame(summary(1))
      // The document recovers (it was hidden, or it rejoins after the reset) with a new epoch.
      const before = port.frames.length
      port.sync('a', [workspace], 2)
      await vi.advanceTimersByTimeAsync(0)
      const rejoined = port.frames.slice(before).filter(frame => frame.type === 'frame').map(frame => frame.frame)
      expect(rejoined[0]).toEqual(ready('g2', 1))
      expect(rejoined[1]).toMatchObject({ event: 'ping' })
      owner.dispose()
    })

    it('a demand change (new epoch) in the same generation sends no ready, so a frame dropped under the old epoch still shows as a gap', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port); port.sync('a', [workspace], 1)
      await vi.advanceTimersByTimeAsync(0)
      streams[0]!.frame(ready('g1', 10))
      streams[0]!.frame({ event: 'ping', data: '', id: '' })
      // The document has already moved to epoch 2 (a demand change), so it drops seq 11.
      streams[0]!.frame(summary(11))
      port.sync('a', [workspace, run()], 2)
      await vi.advanceTimersByTimeAsync(0)
      streams[0]!.frame(summary(12))
      // The document's own fence over the frames it accepts. It moved to epoch 2 just before seq 11
      // arrived, so from then on it drops every epoch-1 message.
      const fence = createWorkspaceSeqFence()
      const gaps: boolean[] = []
      let documentEpoch = 1
      for (const message of port.frames) {
        if (message.type !== 'frame' || !message.frame.data) continue
        const data = JSON.parse(message.frame.data) as { seq: number }
        if (message.frame.event === 'run-summary' && data.seq === 11) documentEpoch = 2
        if (message.epoch !== documentEpoch) continue
        if (message.frame.event === 'ready') fence.ready(data.seq)
        else gaps.push(fence.frame(data.seq))
      }
      expect(gaps).toEqual([true])
      owner.dispose()
    })

    it('a sync that asks for the workspace ready gets ready(generation, current seq), without restarting the stream', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port); port.sync('a', [workspace], 1)
      await vi.advanceTimersByTimeAsync(0)
      streams[0]!.frame(ready('g1', 10))
      streams[0]!.frame({ event: 'ping', data: '', id: '' })
      streams[0]!.frame(summary(11))
      // The document lost that ready to an epoch change and asks for it again.
      port.onmessage?.({ data: { type: 'sync', version: LIVE_PROTOCOL, documentId: 'a', epoch: 2, entries: [workspace], workspaceReady: true } })
      await vi.advanceTimersByTimeAsync(0)
      const after = port.frames.filter(message => message.type === 'frame' && message.epoch === 2).map(message => message.frame)
      expect(after[0]).toEqual(ready('g1', 11))
      expect(after[1]).toMatchObject({ event: 'ping' })
      expect(streams).toHaveLength(1)
      expect(streams[0]!.signal.aborted).toBe(false)
      // A sync without the request, in the same generation, sends no ready.
      port.sync('a', [workspace], 3)
      await vi.advanceTimersByTimeAsync(0)
      expect(port.frames.filter(message => message.type === 'frame' && message.epoch === 3 && message.frame.event === 'ready')).toEqual([])
      owner.dispose()
    })

    it('a document that joins before the barrier gets the ready at once and contiguous frames after it', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port); port.sync('a', [workspace])
      await vi.advanceTimersByTimeAsync(0)
      // Joined before the barrier (no ping yet): the ready comes at once, the ping with the stream.
      streams[0]!.frame(ready('g1', 4))
      const late = new Port(); owner.attach(late); late.sync('b', [workspace])
      await vi.advanceTimersByTimeAsync(0)
      expect(frames(late)).toEqual([`ready ${JSON.stringify({ generation: 'g1', seq: 4 })}`])
      streams[0]!.frame(summary(5))
      expect(frames(late)).toEqual([`ready ${JSON.stringify({ generation: 'g1', seq: 4 })}`, expect.stringContaining('"seq":5')])
      owner.dispose()
    })
  })

  it('delivers the latest topic snapshot to a late subscriber without another socket', async () => {
    let publish!: (value: unknown) => void
    deps.topic = vi.fn((_topic, listener) => { publish = listener; return () => {} })
    const owner = createLiveOwner(deps)
    const topic = { id: 'topic', demand: { kind: 'topic', topic: 'health' } }
    const a = new Port(); owner.attach(a); a.sync('a', [topic]); await vi.advanceTimersByTimeAsync(0)
    publish({ version: 'next' })
    const b = new Port(); owner.attach(b); b.sync('b', [topic]); await vi.advanceTimersByTimeAsync(0)
    expect(deps.topic).toHaveBeenCalledTimes(1)
    expect(b.frames).toContainEqual(expect.objectContaining({ type: 'value', value: { version: 'next' } }))
    owner.dispose()
  })

  it('answers current and late subscribers with a topic error until a value replaces it (hearsay-tools/squawk#5548)', async () => {
    let publish!: (value: unknown) => void
    let fail!: (error: string) => void
    deps.topic = vi.fn((_topic, listener, error) => { publish = listener; fail = error; return () => {} })
    const owner = createLiveOwner(deps)
    const topic = { id: 'topic', demand: { kind: 'topic', topic: 'gone' } }
    const a = new Port(); owner.attach(a); a.sync('a', [topic]); await vi.advanceTimersByTimeAsync(0)
    fail('unknown topic')
    expect(a.frames).toContainEqual(expect.objectContaining({ type: 'value', id: 'topic', error: 'unknown topic' }))
    const b = new Port(); owner.attach(b); b.sync('b', [topic]); await vi.advanceTimersByTimeAsync(0)
    expect(b.frames).toContainEqual(expect.objectContaining({ type: 'value', id: 'topic', error: 'unknown topic' }))
    publish({ ok: true })
    fail('snapshot failed')
    const c = new Port(); owner.attach(c); c.sync('c', [topic]); await vi.advanceTimersByTimeAsync(0)
    expect(c.frames.filter(frame => frame.type === 'value')).toEqual([expect.objectContaining({ value: { ok: true } })])
    expect(c.frames.some(frame => frame.type === 'value' && 'error' in frame)).toBe(false)
    owner.dispose()
  })

  describe('bounded attempts for a channel the path never carried (hearsay-tools/squawk#4014)', () => {
    const refusals = (port: Port) => port.frames.filter(frame => frame.type === 'unavailable' && frame.reason === LIVE_CHANNEL_REFUSED)

    it('releases every document after LIVE_CONNECT_ATTEMPTS streams end without a frame, and stops retrying', async () => {
      deps.stream = async (kind, demand, frame, signal) => { streams.push({ kind, demand, frame, signal }); throw new Error('live stream HTTP 502') }
      const owner = createLiveOwner(deps)
      const a = new Port(), b = new Port()
      owner.attach(a); a.sync('a', [workspace]); owner.attach(b); b.sync('b', [workspace])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(streams).toHaveLength(LIVE_CONNECT_ATTEMPTS)
      expect(refusals(a)).toHaveLength(1)
      expect(refusals(b)).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(streams).toHaveLength(LIVE_CONNECT_ATTEMPTS)
      expect(vi.getTimerCount()).toBe(0)
      owner.dispose()
    })

    it('counts the watchdog reopenings of a stream that never sends a frame (a buffering proxy)', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port)
      const renewal = setInterval(() => port.sync('a', [workspace]), 5_000)
      port.sync('a', [workspace])
      try {
        await vi.advanceTimersByTimeAsync(40_000 * LIVE_CONNECT_ATTEMPTS + 5_000)
        expect(streams).toHaveLength(LIVE_CONNECT_ATTEMPTS)
        expect(streams.every(stream => stream.signal.aborted)).toBe(true)
        expect(refusals(port)).toHaveLength(1)
      } finally { clearInterval(renewal); owner.dispose() }
    })

    it('retries a stream that once delivered a frame without a bound (a server restart)', async () => {
      let first = true
      deps.stream = async (kind, demand, frame, signal) => {
        streams.push({ kind, demand, frame, signal })
        if (first) { first = false; frame({ event: 'ping', data: '', id: '' }) }
        throw new Error('live stream HTTP 502')
      }
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port)
      const renewal = setInterval(() => port.sync('a', [workspace]), 5_000)
      port.sync('a', [workspace])
      try {
        await vi.advanceTimersByTimeAsync(1_500 * (LIVE_CONNECT_ATTEMPTS + 3))
        expect(streams.length).toBeGreaterThan(LIVE_CONNECT_ATTEMPTS + 1)
        expect(port.frames.some(frame => frame.type === 'unavailable')).toBe(false)
      } finally { clearInterval(renewal); owner.dispose() }
    })

    it('a new demand after the lane lost all demand gets fresh attempts', async () => {
      deps.stream = async (kind, demand, frame, signal) => { streams.push({ kind, demand, frame, signal }); throw new Error('live stream HTTP 502') }
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port); port.sync('a', [workspace])
      await vi.advanceTimersByTimeAsync(1_500 * (LIVE_CONNECT_ATTEMPTS - 1) - 1)
      expect(streams).toHaveLength(LIVE_CONNECT_ATTEMPTS - 1)
      port.sync('a', [], 2) // the last demand leaves; the document is released
      await vi.advanceTimersByTimeAsync(0)
      const next = new Port(); owner.attach(next); next.sync('b', [workspace])
      await vi.advanceTimersByTimeAsync(1_500 * (LIVE_CONNECT_ATTEMPTS - 2))
      expect(refusals(next)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(refusals(next)).toHaveLength(1)
      expect(streams).toHaveLength(2 * LIVE_CONNECT_ATTEMPTS - 1)
      owner.dispose()
    })

    it('counts silence after a first frame: a proxy that passes one ping and buffers the rest', async () => {
      deps.stream = (kind, demand, frame, signal) => {
        streams.push({ kind, demand, frame, signal })
        frame({ event: 'ping', data: '', id: '' })
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port)
      const renewal = setInterval(() => port.sync('a', [workspace]), 5_000)
      port.sync('a', [workspace])
      try {
        await vi.advanceTimersByTimeAsync(40_000 * LIVE_CONNECT_ATTEMPTS + 5_000)
        expect(streams).toHaveLength(LIVE_CONNECT_ATTEMPTS)
        expect(refusals(port)).toHaveLength(1)
      } finally { clearInterval(renewal); owner.dispose() }
    })

    it('keeps a stream that pings every 15 s, however long it runs', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port)
      const renewal = setInterval(() => port.sync('a', [workspace]), 5_000)
      port.sync('a', [workspace])
      await vi.advanceTimersByTimeAsync(0)
      const ping = setInterval(() => streams.at(-1)!.frame({ event: 'ping', data: '', id: '' }), 15_000)
      try {
        await vi.advanceTimersByTimeAsync(300_000)
        expect(streams).toHaveLength(1)
        expect(port.frames.some(frame => frame.type === 'unavailable')).toBe(false)
      } finally { clearInterval(ping); clearInterval(renewal); owner.dispose() }
    })

    it('answers a later document at once after a refusal and opens no channel for it', async () => {
      deps.stream = async (kind, demand, frame, signal) => { streams.push({ kind, demand, frame, signal }); throw new Error('live stream HTTP 502') }
      const owner = createLiveOwner(deps)
      const first = new Port(); owner.attach(first); first.sync('a', [workspace])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(refusals(first)).toHaveLength(1)
      const later = new Port(); owner.attach(later)
      later.sync('b', [workspace, { id: 'health', demand: { kind: 'topic', topic: 'health' } }], 7)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(later.frames).toContainEqual(expect.objectContaining({ type: 'unavailable', epoch: 7, reason: LIVE_CHANNEL_REFUSED }))
      expect(streams).toHaveLength(LIVE_CONNECT_ATTEMPTS)
      expect(deps.topic).not.toHaveBeenCalled()
      owner.dispose()
    })

    it('refuse() releases every document with the refused reason (the topic socket never opened)', async () => {
      const owner = createLiveOwner(deps)
      const port = new Port(); owner.attach(port); port.sync('a', [{ id: 'health', demand: { kind: 'topic', topic: 'health' } }])
      await vi.advanceTimersByTimeAsync(0)
      owner.refuse()
      expect(refusals(port)).toHaveLength(1)
      owner.dispose()
    })
  })

  it('releases all shared work when the transport rejects authentication', async () => {
    deps.stream = async () => { throw new Error('authentication required') }
    const owner = createLiveOwner(deps)
    const port = new Port(); owner.attach(port); port.sync('a', [workspace])
    await vi.advanceTimersByTimeAsync(0)
    expect(port.frames).toContainEqual(expect.objectContaining({ type: 'unavailable', reason: 'authentication required' }))
    expect(vi.getTimerCount()).toBe(0)
    owner.dispose()
  })

  it('starts the workspace lane from the snapshot taken before a capacity reset releases the document', async () => {
    const owner = createLiveOwner(deps)
    const port = new Port()
    const deliver = port.postMessage.bind(port)
    port.postMessage = (value: unknown) => {
      if ((value as { type?: string }).type === 'reset') throw new Error('detached')
      deliver(value)
    }
    owner.attach(port)
    const extraRuns = Array.from({ length: 32 }, (_, i) => ({
      id: `run-${i}`,
      demand: { kind: 'run' as const, projectId: 'boot', runId: `r${i}`, afterSeq: 0 },
    }))
    port.sync('a', [workspace, run(), ...extraRuns])
    await vi.advanceTimersByTimeAsync(0)
    expect(streams.some(stream => stream.kind === 'workspace')).toBe(true)
    owner.dispose()
  })

  it('keeps the replacement read deadline when an invalidation aborts its predecessor', async () => {
    const signals: AbortSignal[] = []
    deps.read = (_path, signal) => {
      signals.push(signal)
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    const owner = createLiveOwner(deps)
    const port = new Port(); owner.attach(port)
    const read = { id: 'read', demand: { kind: 'read', path: '/api/v1/workspace/runs-index', intervalMs: 1000 } }
    port.sync('a', [read])
    await vi.advanceTimersByTimeAsync(1000)
    port.onmessage?.({ data: { version: LIVE_PROTOCOL, type: 'refresh', documentId: 'a', epoch: 1, id: 'read' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(signals).toHaveLength(2)
    expect(signals[0]!.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signals[1]!.aborted).toBe(true)
    owner.dispose()
  })

})

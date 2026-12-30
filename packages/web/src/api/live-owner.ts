import { LIVE_BYTE_LIMIT, LIVE_RUN_LIMIT } from '@open-mercato/cezar-api-client/contract/live-limits'
import type { LiveRunDemand } from '@open-mercato/cezar-api-client'
import { LEASE_MS, LIVE_CHANNEL_REFUSED, LIVE_CONNECT_ATTEMPTS, LIVE_PROTOCOL, ownerInputSchema, runKey, type LiveDemand, type LiveFrame, type OwnerInput, type OwnerOutput } from './live-protocol'

export interface LivePort {
  onmessage: ((event: { data: unknown }) => void) | null
  onmessageerror: (() => void) | null
  postMessage(value: unknown): void
  start(): void
  close(): void
}
export interface LiveOwnerDeps {
  stream(kind: 'workspace' | 'runs', runs: LiveRunDemand[], frame: (frame: LiveFrame) => void, signal: AbortSignal): Promise<void>
  /** `error`: the server refused or could not answer the topic; documents learn it settled. */
  topic(topic: string, value: (value: unknown) => void, error: (error: string) => void): () => void
  read(path: string, signal: AbortSignal): Promise<{ value: unknown; error?: string | undefined }>
}
interface Entry {
  id: string
  demand: LiveDemand
  sent: number
  ack: number
  unackedSnapshots: number[]
  unacked: Array<{ seq: number; bytes: number }>
  bytes: number
  paused: boolean
}
/** Snapshot acks release bytes only; event acks also move the replay cursor. */
function acknowledge(entry: Entry, message: Extract<OwnerInput, { type: 'ack' | 'ack-snapshot' }>): void {
  if (message.type === 'ack' && message.seq <= entry.sent && message.seq > entry.ack) {
    entry.ack = message.seq
    entry.unacked = entry.unacked.filter(value => { if (value.seq > message.seq) return true; entry.bytes -= value.bytes; return false })
  }
  if (message.type === 'ack-snapshot') {
    entry.bytes = Math.max(0, entry.bytes - (entry.unackedSnapshots.shift() ?? 0))
  }
}
interface DocumentPort {
  port: LivePort; id: string; epoch: number; seenAt: number; entries: Map<string, Entry>
  /** The stream generation whose `ready` this document received. Per document, not per entry:
   *  an epoch change keeps it, so the document's seq baseline is never moved past a frame it
   *  may have dropped under the old epoch. A new workspace subscription clears it. */
  readyGeneration?: string | undefined
}
interface Lane {
  signature: string; controller?: AbortController | undefined; retry?: ReturnType<typeof setTimeout> | undefined; lastFrame: number
  /** A frame arrived since this lane last gained demand: the path carries the stream. */
  proven: boolean
  /** Attempts that ended before the lane was proven, or fell silent at any time, since the last
   *  sustained delivery. */
  failures: number
  /** When the current attempt started. */
  startedAt: number
}
interface ReadJob { controller: AbortController; deadline?: ReturnType<typeof setTimeout> | undefined; nextAt: number; timer?: ReturnType<typeof setTimeout> | undefined; revision: number; interval: number }

/** Both live streams ping every 15 s: a frame this far into an attempt proves sustained delivery. */
const SUSTAINED_MS = 10_000

/** Worker-owned demand union. No React or document globals; same-origin cookies authenticate it. */
export function createLiveOwner(deps: LiveOwnerDeps) {
  const documents = new Set<DocumentPort>()
  const lanes: Record<'workspace' | 'runs', Lane> = {
    workspace: { signature: '', lastFrame: 0, proven: false, failures: 0, startedAt: 0 }, runs: { signature: '', lastFrame: 0, proven: false, failures: 0, startedAt: 0 },
  }
  const topics = new Map<string, () => void>()
  const topicValues = new Map<string, unknown>()
  /** The topic's last answer was an error, not a value: a late subscriber is owed it too. */
  const topicErrors = new Map<string, string>()
  const reads = new Map<string, ReadJob>()
  let tick: ReturnType<typeof setInterval> | undefined
  let scheduled = false, disposed = false, workspaceReady = false
  // The workspace feed ended after it was ready and waits out its retry delay. Documents were told
  // at once (`disconnect`), so the next start still owes them a `reconnect` (hearsay-tools/cezarion#1069).
  let workspaceDropped = false
  let generation: string | undefined
  /** The workspace stream's generation (its `ready`) and the last frame number it delivered. A
   *  document that joins the shared stream late, or rejoins after a server restart, gets a `ready`
   *  with both before any other frame, so it learns the generation of every frame it receives. */
  let workspaceGeneration: string | undefined
  let workspaceSeq = 0
  const workspaceReadyFor = (doc: DocumentPort, entry: Entry, seq = workspaceSeq) => {
    if (workspaceGeneration === undefined || doc.readyGeneration === workspaceGeneration) return
    doc.readyGeneration = workspaceGeneration
    deliver(doc, entry, { event: 'ready', data: JSON.stringify({ generation: workspaceGeneration, seq }), id: '' })
  }
  /** One workspace-lane frame: note the barrier ping, the generation and the seq, then deliver it
   *  after the `ready` each entry still lacks. A numbered frame's own seq is counted by
   *  `observeWorkspace`, so a `ready` sent before it names the frame before. */
  const deliverWorkspaceFrame = (frame: LiveFrame) => {
    if ('event' in frame && frame.event === 'ping') workspaceReady = true
    const seqBefore = workspaceSeq
    const readyGeneration = observeWorkspace(frame)
    for (const { doc, entry } of held('workspace')) {
      if (readyGeneration !== undefined) doc.readyGeneration = readyGeneration
      else workspaceReadyFor(doc, entry, seqBefore)
      deliver(doc, entry, frame)
    }
  }
  /** Track the workspace stream's own `ready` and numbered frames. */
  const observeWorkspace = (frame: LiveFrame): string | undefined => {
    if (!('data' in frame) || !['ready', 'run-summary', 'run-deleted'].includes(frame.event)) return undefined
    try {
      const data = JSON.parse(frame.data) as { generation?: unknown; seq?: unknown }
      if (frame.event === 'ready' && typeof data.generation === 'string' && typeof data.seq === 'number') {
        workspaceGeneration = data.generation
        workspaceSeq = data.seq
        return data.generation
      }
      if (typeof data.seq === 'number') workspaceSeq = Math.max(workspaceSeq, data.seq)
    } catch { /* ignore malformed frames */ }
    return undefined
  }
  const held = (kind?: LiveDemand['kind']) => [...documents].flatMap(doc => [...doc.entries.values()]
    .filter(entry => !entry.paused && (!kind || entry.demand.kind === kind)).map(entry => ({ doc, entry })))
  const send = (doc: DocumentPort, message: OwnerOutput) => {
    try { doc.port.postMessage(message) } catch { release(doc) }
  }
  /** A shared channel never connected. Later documents get `unavailable` at once: the path does
   *  not change while this worker lives, so a new tab must not spend its own attempts. */
  let channelsRefused = false
  /** Every document leaves shared delivery for its own finite HTTP. */
  const unavailable = (reason: string) => {
    if (reason === LIVE_CHANNEL_REFUSED) channelsRefused = true
    for (const doc of [...documents]) {
      send(doc, { type: 'unavailable', version: LIVE_PROTOCOL, epoch: doc.epoch, reason })
      release(doc)
    }
  }
  const failure = (error: unknown) => {
    if (error instanceof Error && error.message === 'authentication required') unavailable(error.message)
  }
  /** An attempt ended or fell silent. A proxy that refuses or buffers the stream would otherwise
   *  retry forever, so attempts are bounded: an end counts until the lane was ever proven (after
   *  that it is a server restart), and silence always counts, because a proxy may pass the first
   *  frame and buffer the rest. A frame `SUSTAINED_MS` into an attempt resets the count. */
  const retryLane = (kind: 'workspace' | 'runs', restart: () => void, silent = false) => {
    const lane = lanes[kind]
    if ((silent || !lane.proven) && ++lane.failures >= LIVE_CONNECT_ATTEMPTS) { unavailable(LIVE_CHANNEL_REFUSED); return }
    restart()
  }
  const reset = (doc: DocumentPort, entry: Entry, reason: string) => {
    entry.paused = true
    entry.unacked = []; entry.unackedSnapshots = []; entry.bytes = 0
    send(doc, { type: 'reset', version: LIVE_PROTOCOL, epoch: doc.epoch, id: entry.id, reason })
    schedule()
  }
  const deliver = (doc: DocumentPort, entry: Entry, frame: LiveFrame) => {
    if ('type' in frame && (frame.type === 'event' || frame.type === 'snapshot')) {
      if (frame.type === 'event' && frame.event.seq <= entry.sent) return
      const bytes = new TextEncoder().encode(JSON.stringify(frame)).length
      if (entry.bytes + bytes > LIVE_BYTE_LIMIT) { reset(doc, entry, 'subscriber fell behind — reload history'); return }
      entry.bytes += bytes
      if (frame.type === 'snapshot') entry.unackedSnapshots.push(bytes)
      else { entry.sent = frame.event.seq; entry.unacked.push({ seq: entry.sent, bytes }) }
    }
    send(doc, { type: 'frame', version: LIVE_PROTOCOL, epoch: doc.epoch, id: entry.id, frame })
  }
  const onGeneration = (next: string) => {
    const changed = generation !== undefined && next !== generation
    generation = next
    if (changed) for (const { doc, entry } of held()) reset(doc, entry, 'server restarted')
  }
  const stopLane = (lane: Lane) => {
    clearTimeout(lane.retry); lane.retry = undefined
    const controller = lane.controller; lane.controller = undefined
    controller?.abort()
  }
  const startLane = (kind: 'workspace' | 'runs') => {
    const lane = lanes[kind]
    if (!lane.signature || disposed) return
    stopLane(lane)
    const controller = new AbortController()
    lane.controller = controller; lane.lastFrame = lane.startedAt = Date.now()
    if (kind === 'workspace') {
      if (workspaceReady || workspaceDropped) for (const { doc, entry } of held('workspace')) deliver(doc, entry, { event: 'reconnect', data: '', id: '' })
      workspaceReady = false
      workspaceDropped = false
    }
    const runs = new Map<string, LiveRunDemand>()
    if (kind === 'runs') for (const { entry } of held('run')) {
      const demand = entry.demand as Extract<LiveDemand, { kind: 'run' }>
      const current = runs.get(runKey(demand))
      if (!current || entry.ack < current.afterSeq) {
        const { kind: _, ...run } = demand
        runs.set(runKey(run), { ...run, afterSeq: entry.ack })
      }
    }
    void deps.stream(kind, [...runs.values()], frame => {
      if (lane.controller !== controller || controller.signal.aborted) return
      lane.lastFrame = Date.now()
      lane.proven = true
      if (lane.lastFrame - lane.startedAt >= SUSTAINED_MS) lane.failures = 0
      if ('type' in frame && frame.type === 'ready') onGeneration(frame.generation)
      if ('data' in frame && frame.event === 'ready') {
        try { const data = JSON.parse(frame.data) as { generation?: unknown }; if (typeof data.generation === 'string') onGeneration(data.generation) } catch { /* ignore malformed control */ }
      }
      if (kind === 'workspace') { deliverWorkspaceFrame(frame); return }
      for (const { doc, entry } of held('run')) {
        if (entry.demand.kind === 'run' && 'type' in frame && 'runId' in frame && runKey(frame) !== runKey(entry.demand)) continue
        deliver(doc, entry, frame)
      }
    }, controller.signal).catch(failure).finally(() => {
      if (lane.controller !== controller || controller.signal.aborted || disposed) return
      lane.controller = undefined
      // Say so now, not after the retry delay: until the next attachment ping nothing reaches the
      // documents, and a late subscriber must not get the synthetic ready ping either.
      if (kind === 'workspace' && workspaceReady) {
        for (const { doc, entry } of held('workspace')) deliver(doc, entry, { event: 'disconnect', data: '', id: '' })
        workspaceReady = false
        workspaceDropped = true
      }
      retryLane(kind, () => { lane.retry = setTimeout(() => { lane.retry = undefined; startLane(kind) }, 1_500) })
    })
  }
  const readers = (path: string) => held('read').filter(({ entry }) => entry.demand.kind === 'read' && entry.demand.path === path)
  // IDs are local to a port. Retain the start set across unrelated epoch changes,
  // but never send a pre-refusal snapshot to a new or reconnected Changes reader.
  const recipients = (path: string) => {
    if (!/^[^?]+\/changes(?:\?|$)/.test(path)) return () => readers(path)
    const started = readers(path)
    return () => started.filter(({ doc, entry }) => {
      const current = doc.entries.get(entry.id)
      return documents.has(doc) && current && !current.paused && current.demand.kind === 'read' && current.demand.path === path
    })
  }
  const refreshRead = (path: string, job: ReadJob) => {
    clearTimeout(job.timer); job.timer = undefined
    const revision = ++job.revision
    job.controller.abort(); job.controller = new AbortController()
    clearTimeout(job.deadline)
    const controller = job.controller
    const deadline = job.deadline = setTimeout(() => controller.abort(), 10_000)
    const eligible = recipients(path)
    void deps.read(path, job.controller.signal).then(value => {
      if (reads.get(path) !== job || revision !== job.revision) return
      for (const { doc, entry } of eligible()) {
        send(doc, { type: 'value', version: LIVE_PROTOCOL, epoch: doc.epoch, id: entry.id, ...value })
      }
    }).catch(failure).finally(() => {
      clearTimeout(deadline)
      if (reads.get(path) === job && revision === job.revision) {
        job.deadline = undefined
        job.nextAt = Date.now() + job.interval
        job.timer = setTimeout(() => refreshRead(path, job), job.interval)
      }
    })
  }
  const capRuns = () => {
    const keys = new Set<string>()
    for (const { doc, entry } of held('run')) {
      const key = runKey(entry.demand as Extract<LiveDemand, { kind: 'run' }>)
      if (!keys.has(key) && keys.size >= LIVE_RUN_LIMIT) reset(doc, entry, 'shared task capacity reached')
      else keys.add(key)
    }
  }
  const reconcileLanes = (workspace: ReturnType<typeof held>) => {
    const signatures = {
      workspace: workspace.length ? 'workspace' : '',
      runs: held('run').map(({ doc, entry }) => `${doc.id}:${doc.epoch}:${entry.id}`).sort().join('|'),
    }
    for (const kind of ['workspace', 'runs'] as const) {
      const lane = lanes[kind]
      if (lane.signature === signatures[kind]) continue
      lane.signature = signatures[kind]
      stopLane(lane)
      if (lane.signature) { startLane(kind); continue }
      lane.proven = false; lane.failures = 0
      if (kind === 'workspace') workspaceReady = false
    }
  }
  const reconcileTopics = () => {
    const wantedTopics = new Set(held('topic').map(({ entry }) => (entry.demand as Extract<LiveDemand, { kind: 'topic' }>).topic))
    for (const [topic, off] of topics) if (!wantedTopics.has(topic)) { off(); topics.delete(topic); topicValues.delete(topic); topicErrors.delete(topic) }
    const answer = (topic: string, value: unknown, error?: string) => {
      for (const { doc, entry } of held('topic')) if (entry.demand.kind === 'topic' && entry.demand.topic === topic) {
        send(doc, { type: 'value', version: LIVE_PROTOCOL, epoch: doc.epoch, id: entry.id, value, ...(error === undefined ? {} : { error }) })
      }
    }
    for (const topic of wantedTopics) if (!topics.has(topic)) topics.set(topic, deps.topic(topic, value => {
      topicValues.set(topic, value); topicErrors.delete(topic)
      answer(topic, value)
    }, error => {
      if (topicValues.has(topic)) return
      topicErrors.set(topic, error)
      answer(topic, undefined, error)
    }))
  }
  const reconcileReads = () => {
    const wantedReads = new Map<string, number>()
    for (const { entry } of held('read')) if (entry.demand.kind === 'read') {
      wantedReads.set(entry.demand.path, Math.min(wantedReads.get(entry.demand.path) ?? Infinity, entry.demand.intervalMs))
    }
    for (const [path, job] of reads) if (!wantedReads.has(path)) { reads.delete(path); clearTimeout(job.timer); clearTimeout(job.deadline); job.controller.abort() }
    for (const [path, interval] of wantedReads) {
      const current = reads.get(path)
      if (current) {
        if (interval < current.interval && current.timer) {
          clearTimeout(current.timer)
          current.nextAt = Math.min(current.nextAt, Date.now() + interval)
          current.timer = setTimeout(() => refreshRead(path, current), Math.max(0, current.nextAt - Date.now()))
        }
        current.interval = interval; continue
      }
      const job: ReadJob = { controller: new AbortController(), revision: 0, interval, nextAt: Date.now() + interval }
      reads.set(path, job); job.timer = setTimeout(() => refreshRead(path, job), interval)
    }
  }
  const reconcile = () => {
    scheduled = false
    if (disposed) return
    const workspace = held('workspace')
    capRuns()
    reconcileLanes(workspace)
    reconcileTopics()
    reconcileReads()
    if (!documents.size) { clearInterval(tick); tick = undefined }
  }
  function schedule() {
    if (!scheduled && !disposed) { scheduled = true; queueMicrotask(reconcile) }
  }
  function release(doc: DocumentPort) {
    documents.delete(doc)
    doc.port.onmessage = null; doc.port.onmessageerror = null
    try { doc.port.close() } catch { /* already detached */ }
    schedule()
  }
  /**
   * Before a sync's entries are rebuilt. Returns whether the workspace subscription is new (the
   * document held no workspace demand). A document that lost the stream's `ready` asks for it
   * (`workspaceReady`): it is then owed one again, sent before any greeting ping.
   */
  const startSync = (doc: DocumentPort, workspaceReadyWanted: true | undefined) => {
    if (workspaceReadyWanted) doc.readyGeneration = undefined
    return ![...doc.entries.values()].some(entry => entry.demand.kind === 'workspace')
  }
  /** After a sync: a document owed the current generation's `ready` gets it now, naming the last
   *  frame the stream delivered (a frame it dropped meanwhile shows as a gap there). In the same
   *  generation, an ordinary epoch change owes nothing. */
  const ensureReady = (doc: DocumentPort, entries: Map<string, Entry>) => {
    const entry = [...entries.values()].find(candidate => candidate.demand.kind === 'workspace' && !candidate.paused)
    if (entry) workspaceReadyFor(doc, entry)
  }
  const newEntry = (item: { id: string; demand: LiveDemand }): Entry => {
    const afterSeq = item.demand.kind === 'run' ? item.demand.afterSeq : 0
    return { ...item, sent: afterSeq, ack: afterSeq, unacked: [], unackedSnapshots: [], bytes: 0, paused: false }
  }
  /**
   * What a late subscriber is owed at once: the latest topic value, or the workspace `ready` (the
   * generation and the last frame already delivered) and then the barrier ping, which still marks
   * the attachment live (hearsay-tools/cezarion#795). `fresh`: the document held no workspace demand before this sync,
   * so it opened a new attachment and reset its own seq baseline. Otherwise only the epoch moved,
   * and a `ready` in the same generation would hide a frame the document dropped meanwhile.
   */
  const greetNewEntry = (doc: DocumentPort, entry: Entry, fresh: boolean) => {
    const demand = entry.demand
    if (demand.kind === 'topic' && topicValues.has(demand.topic)) {
      send(doc, { type: 'value', version: LIVE_PROTOCOL, epoch: doc.epoch, id: entry.id, value: topicValues.get(demand.topic) })
    } else if (demand.kind === 'topic' && topicErrors.has(demand.topic)) {
      send(doc, { type: 'value', version: LIVE_PROTOCOL, epoch: doc.epoch, id: entry.id, value: undefined, error: topicErrors.get(demand.topic) })
    }
    if (demand.kind === 'workspace' && fresh) doc.readyGeneration = undefined
    if (demand.kind === 'workspace' && workspaceReady) {
      workspaceReadyFor(doc, entry)
      deliver(doc, entry, { event: 'ping', data: '', id: '' })
    }
  }
  const attach = (port: LivePort) => {
    if (disposed || documents.size >= 128) { port.close(); return () => {} }
    const doc: DocumentPort = { port, id: '', epoch: -1, seenAt: Date.now(), entries: new Map() }
    documents.add(doc)
    port.onmessageerror = () => release(doc)
    port.onmessage = ({ data }) => {
      const parsed = ownerInputSchema.safeParse(data)
      if (!parsed.success) { release(doc); return }
      const message = parsed.data
      if (doc.id && message.documentId !== doc.id || message.epoch < doc.epoch) return
      if (message.type === 'sync') {
        if (channelsRefused) {
          send(doc, { type: 'unavailable', version: LIVE_PROTOCOL, epoch: message.epoch, reason: LIVE_CHANNEL_REFUSED })
          release(doc); return
        }
        doc.id = message.documentId
        const epochChanged = doc.epoch !== message.epoch
        doc.epoch = message.epoch; doc.seenAt = Date.now()
        const next = new Map<string, Entry>()
        const fresh = startSync(doc, message.workspaceReady)
        for (const item of message.entries) {
          const old = epochChanged ? undefined : doc.entries.get(item.id)
          const entry: Entry = old ?? newEntry(item)
          next.set(item.id, entry)
          if (!old) greetNewEntry(doc, entry, fresh)
        }
        ensureReady(doc, next)
        doc.entries = next
        if (!next.size) { release(doc); return }
        send(doc, { type: 'alive', version: LIVE_PROTOCOL, epoch: doc.epoch })
        schedule()
      } else if (message.epoch === doc.epoch) {
        const entry = doc.entries.get(message.id)
        if (!entry) return
        if (message.type === 'ack' || message.type === 'ack-snapshot') acknowledge(entry, message)
        if (message.type === 'refresh' && entry.demand.kind === 'read') {
          const job = reads.get(entry.demand.path)
          if (job) refreshRead(entry.demand.path, job)
        }
      }
    }
    port.start()
    send(doc, { type: 'hello', version: LIVE_PROTOCOL })
    tick ??= setInterval(() => {
      for (const doc of [...documents]) if (Date.now() - doc.seenAt >= LEASE_MS) release(doc)
      for (const kind of ['workspace', 'runs'] as const) if (lanes[kind].controller && Date.now() - lanes[kind].lastFrame >= 40_000) retryLane(kind, () => startLane(kind), true)
    }, 1_000)
    return () => release(doc)
  }
  return {
    attach,
    /** A shared channel outside the lanes (the topic socket) never connected: see `retryLane`. */
    refuse() { unavailable(LIVE_CHANNEL_REFUSED) },
    dispose() {
      disposed = true
      for (const doc of [...documents]) release(doc)
      for (const lane of Object.values(lanes)) stopLane(lane)
      for (const off of topics.values()) off()
      topics.clear(); topicValues.clear(); topicErrors.clear()
      for (const job of reads.values()) { clearTimeout(job.timer); clearTimeout(job.deadline); job.controller.abort() }
      reads.clear(); clearInterval(tick); tick = undefined
    },
  }
}

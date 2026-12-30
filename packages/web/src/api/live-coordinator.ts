import type { LiveRunDemand } from '@open-mercato/cezar-api-client'
import { addIdleProbe } from '@/lib/cez-idle'
import { healthPayloadSchema } from './health-payload'
import { getHostConnectionSnapshot, observeGateway, subscribeHostConnection } from './host-connection'
import { performTransportFetch } from './transport'
import { createLiveFallback, type FallbackEntry } from './live-fallback'
import { LEASE_MS, LIVE_PROTOCOL, LIVE_WORKER_NAME, RENEW_MS, liveDemandSchema, ownerOutputSchema, type LiveDemand, type LiveFrame } from './live-protocol'
import { pageIsActive, subscribePageActivity } from './live-visibility'

export interface LiveHandlers {
  frame?(frame: LiveFrame): void
  value?(value: unknown, error?: string): void
  ready?(): void
  reset?(reason: string, signal: AbortSignal): Promise<Pick<LiveRunDemand, 'cursor' | 'afterSeq'> | void> | void
}
/** `awaitingAnswer`: a topic the worker has not yet answered with a value or an error. */
interface Subscription extends FallbackEntry { handlers: LiveHandlers; bootAlias: boolean; recovering: boolean; released: boolean; awaitingAnswer: boolean; recovery?: AbortController | undefined }
interface LiveSession { bootProject: string | null; apiBase: string }
/** How this document's live demand travels: `topics` through the SharedWorker's socket and streams,
 *  `finite` through document-authenticated HTTP (another API origin or prefix, no SharedWorker, a
 *  failed one, or a path that refused the shared channels). The deployment mode does not choose it
 *  (hearsay-tools/squawk#4014). Topic data
 *  arrives only with `topics`; a view whose topic has an HTTP twin reads it itself on `finite`. */
export type LiveTransport = 'topics' | 'finite'
type ReconcileListener = (signal: AbortSignal, periodic: boolean) => void | Promise<void>
const reconciliations = new Set<ReconcileListener>()
export function onLiveReconcile(listener: ReconcileListener): () => void {
  reconciliations.add(listener)
  return () => { reconciliations.delete(listener) }
}
/** Listeners that reopen a stream the browser gave up on: the global event stream registers one.
 *  A listener returns true when it reopened its stream: the stream's own `open` then reconciles. */
const resyncListeners = new Set<() => boolean>()
export function onLiveResync(listener: () => boolean): () => void {
  resyncListeners.add(listener)
  return () => { resyncListeners.delete(listener) }
}
async function reconcileLive(signal: AbortSignal, periodic = false) {
  signal.throwIfAborted()
  await untilAborted(Promise.all([...reconciliations].map(async listener => listener(signal, periodic))), signal)
}

/** Bound even an observer that fails to settle its promise when cancelled. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Root-relative URLs use the shared owner, in local and remote mode alike: same-origin cookies
 *  reach its streams and socket. Anything else stays on document HTTP. */
function usesFiniteTransport(session: LiveSession, workerFailed: boolean): boolean {
  const apiUrl = new URL(session.apiBase || '/', location.href)
  return apiUrl.origin !== location.origin || apiUrl.pathname !== '/' || workerFailed || typeof SharedWorker !== 'function'
}

function liveWorkerUrl(): URL {
  return import.meta.env.DEV ? new URL('./live-worker.ts', import.meta.url) : new URL('/live-worker.js', location.href)
}

function signalReady(entries: readonly Subscription[]): void {
  for (const entry of entries) entry.handlers.ready?.()
}

function isRunFrame(frame: LiveFrame): frame is Extract<LiveFrame, { type: 'event' | 'snapshot' | 'replay-complete' }> {
  return 'type' in frame && (frame.type === 'event' || frame.type === 'snapshot' || frame.type === 'replay-complete')
}

/** Documents own their cursors. The worker owns only local wire work for visible demand. */
async function observeLiveFetch(url: string, init?: RequestInit): Promise<Response> {
  const response = await performTransportFetch(url, init, 'live')
  await observeGateway(url, response)
  return response
}

export function createLiveCoordinator() {
  const subscriptions = new Map<string, Subscription>()
  const documentId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
  let session: LiveSession | undefined
  let worker: SharedWorker | undefined
  let renewal: ReturnType<typeof setInterval> | undefined
  let releaseActivity: (() => void) | undefined
  let releaseHostConnection: (() => void) | undefined
  let releaseIdleProbe: (() => void) | undefined
  let wasHostOffline = false
  const hostOffline = () => getHostConnectionSnapshot().offline
  let epoch = 0, nextId = 0, lastAlive = 0
  let active = false, workerFailed = false, disposed = false
  /** The worker reported that the path does not carry its requests: a shared channel never
   *  connected (`LIVE_CHANNEL_REFUSED`: a proxy refuses the upgrade or buffers the stream), or
   *  its requests lack the document's credentials. That is a fact about the path, not a
   *  transient failure: unlike `workerFailed`, a visibility restore does not retry it. */
  let channelsRefused = false
  let restoration: AbortController | undefined
  let restores = 0
  /** The newest restore while its delivery holds; `completed` tells whether it read everything. */
  let restored: { id: number; completed: Promise<boolean> } | undefined
  let restoreRetry: ReturnType<typeof setTimeout> | undefined
  let restoreFailures = 0
  let transport: LiveTransport | undefined
  const transportListeners = new Set<() => void>()
  // Listeners run after the current call: a listener may add demand, which re-enters start().
  const setTransport = (next: LiveTransport | undefined) => {
    if (transport === next) return
    transport = next
    queueMicrotask(() => { for (const listener of [...transportListeners]) listener() })
  }
  const available = () => [...subscriptions.values()].filter(entry => !entry.recovering && !entry.released)
  /** Topic data travels only through the worker: until it answers, the topic is in flight. The
   *  answer follows the socket's subscribe frame, so an idle page has sent it. On `finite`, a
   *  failed worker or a hidden page, nothing is in flight. */
  const topicsInFlight = () => active && !restoration && transport === 'topics' && worker !== undefined
    && available().some(entry => entry.awaitingAnswer)
  let reconciliation: AbortController | undefined
  const reconcile = (): Promise<void> => {
    reconciliation?.abort()
    const current = reconciliation = new AbortController()
    const deadline = setTimeout(() => current.abort(), 10_000)
    return reconcileLive(current.signal).catch(() => {}).finally(() => clearTimeout(deadline))
  }
  const fallback = createLiveFallback(available, signal => reconcileLive(signal, true), (path, init) => observeLiveFetch(`${session?.apiBase ?? ''}${String(path)}`, init))
  const canonical = (demand: LiveDemand): LiveDemand => demand.kind === 'run' && demand.projectId === 'default' && session?.bootProject
    ? { ...demand, projectId: session.bootProject } : demand
  const post = (payload: Record<string, unknown>) => {
    if (!worker) return
    try { worker.port.postMessage({ version: LIVE_PROTOCOL, documentId, epoch, ...payload }) }
    catch { failWorker() }
  }
  /** Set until a `ready` reaches the workspace source: every sync asks the worker for it, so an
   *  answer lost to a later epoch change is answered again (hearsay-tools/cezarion#2729). */
  let workspaceReadyWanted = false
  const sync = () => {
    if (!active || restoration) return
    const entries = available().map(entry => ({ id: entry.id, demand: entry.demand }))
    if (!entries.length) { disconnect(); return }
    post({ type: 'sync', entries, ...(workspaceReadyWanted ? { workspaceReady: true } : {}) })
  }
  const disconnect = () => {
    clearInterval(renewal); renewal = undefined
    if (worker) {
      const old = worker; worker = undefined
      try { old.port.postMessage({ type: 'sync', version: LIVE_PROTOCOL, documentId, epoch: ++epoch, entries: [] }) } catch { /* lease handles crash */ }
      old.port.onmessage = null; old.port.onmessageerror = null; old.port.close()
    }
  }
  function failWorker() {
    if (!active || disposed) return
    workerFailed = true
    disconnect()
    setTransport('finite')
    // No permanent page SSE/WS fallback: ordinary HTTP always keeps connection capacity.
    for (const entry of available()) entry.handlers.ready?.()
    fallback.start()
    reconcile()
  }
  const recover = async (entry: Subscription, reason: string, parentSignal?: AbortSignal) => {
    if (entry.recovering || entry.released) return
    const recovery = new AbortController()
    const abort = () => recovery.abort(parentSignal?.reason)
    parentSignal?.addEventListener('abort', abort, { once: true })
    if (parentSignal?.aborted) abort()
    const deadline = setTimeout(() => recovery.abort(), 10_000)
    entry.recovery = recovery
    entry.recovering = true; ++epoch; sync()
    try {
      const cursor = await untilAborted(Promise.resolve(entry.handlers.reset?.(reason, recovery.signal)), recovery.signal)
      recovery.signal.throwIfAborted()
      if (entry.released || !active) return
      if (cursor && entry.demand.kind === 'run') Object.assign(entry.demand, cursor)
    } catch (error) {
      // Preserve document cursors on a failed hydration; finite fallback backs off its reads.
      if (parentSignal) throw error
      if (active && !restoration) failWorker()
    } finally {
      clearTimeout(deadline)
      parentSignal?.removeEventListener('abort', abort)
      entry.recovery = undefined
      entry.recovering = false
      if (!entry.released && active && !parentSignal) { ++epoch; start() }
    }
  }
  const start = (workspaceReconciled = false) => {
    if (disposed || restoration || !session || !subscriptions.size || !pageIsActive() || hostOffline()) return
    active = true
    // The shared owner serves root-relative URLs. Other origins or service prefixes
    // use document-authenticated finite requests, which preserve the configured base.
    if (usesFiniteTransport(session, workerFailed || channelsRefused)) {
      setTransport('finite')
      signalReady(available())
      fallback.start(workspaceReconciled)
      return
    }
    if (worker) { setTransport('topics'); signalReady(available()); sync(); return }
    try {
      const created = new SharedWorker(liveWorkerUrl(), { type: 'module', name: LIVE_WORKER_NAME })
      worker = created; lastAlive = Date.now()
      setTransport('topics')
      created.addEventListener('error', () => { if (worker === created) failWorker() })
      created.port.onmessageerror = () => { if (worker === created) failWorker() }
      created.port.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (worker !== created || !active) return
        const parsed = ownerOutputSchema.safeParse(data)
        if (!parsed.success) { failWorker(); return }
        const message = parsed.data
        if (message.type === 'hello') { lastAlive = Date.now(); sync(); return }
        // Session-wide, not per subscription: the worker has already released this document, so
        // an epoch that moved since must not hide it.
        if (message.type === 'unavailable') { channelsRefused = true; failWorker(); return }
        if (message.epoch !== epoch) return
        lastAlive = Date.now()
        if (message.type === 'alive') return
        const entry = subscriptions.get(message.id)
        if (!entry || entry.recovering) return
        if (message.type === 'reset') {
          if (message.reason === 'shared task capacity reached') failWorker()
          // All entries from the old generation are invalid together. Recover them
          // before advancing epochs can discard the owner's remaining reset messages.
          else if (message.reason === 'server restarted') {
            for (const affected of available()) void recover(affected, message.reason)
          }
          else void recover(entry, message.reason)
          return
        }
        if (message.type === 'value') {
          entry.awaitingAnswer = false
          // A topic the server refused or could not answer has no value to deliver.
          if (entry.demand.kind === 'topic' && message.error !== undefined) return
          entry.handlers.value?.(message.value, message.error)
          return
        }
        entry.frame(message.frame)
      }
      created.port.start()
      signalReady(available())
      sync()
      renewal = setInterval(() => {
        if (Date.now() - lastAlive >= LEASE_MS) { failWorker(); return }
        sync()
      }, RENEW_MS)
    } catch { failWorker() }
  }
  const stop = () => {
    active = false; restored = undefined; disconnect(); fallback.stop(); reconciliation?.abort()
    restoration?.abort(); restoration = undefined
    clearTimeout(restoreRetry); restoreRetry = undefined
    for (const entry of subscriptions.values()) entry.recovery?.abort()
  }
  const onActivity = (visible: boolean) => {
    if (!visible) { stop(); return }
    if (active || disposed || !session || !subscriptions.size || hostOffline()) return
    workerFailed = false
    active = true
    const current = restoration = new AbortController()
    const deadline = setTimeout(() => current.abort(), 10_000)
    // Cached health is not proof of the current proxy session or boot project.
    // Keep all shared delivery closed until authenticated scope and history recover.
    const completed = (async () => {
      const response = await observeLiveFetch(`${session!.apiBase}/api/v1/health`, { credentials: 'include', signal: current.signal, cache: 'no-store' })
      if (!response.ok) throw new Error(`bootstrap HTTP ${response.status}`)
      const health = healthPayloadSchema.pick({ bootProject: true }).parse(await response.json())
      current.signal.throwIfAborted()
      session = { ...session!, bootProject: health.bootProject }
      if (typeof health.bootProject === 'string') {
        for (const entry of subscriptions.values()) if (entry.bootAlias && entry.demand.kind === 'run') entry.demand.projectId = health.bootProject
      }
      await reconcileLive(current.signal)
      await Promise.all(available().filter(entry => entry.demand.kind === 'run').map(entry => recover(entry, 'document resumed', current.signal)))
      current.signal.throwIfAborted()
      if (restoration !== current) return false
      restoration = undefined; restoreFailures = 0
      start(true)
      return true
    })().catch(() => {
      if (restoration !== current || disposed || !pageIsActive()) return false
      active = false
      restoreFailures = Math.min(restoreFailures + 1, 5)
      restoreRetry = setTimeout(() => { restoreRetry = undefined; onActivity(true) }, Math.min(30_000, 1_000 * 2 ** restoreFailures))
      return false
    }).finally(() => clearTimeout(deadline))
    restored = { id: ++restores, completed }
  }
  const onHostChange = () => {
    if (hostOffline()) {
      wasHostOffline = true
      stop()
    } else if (wasHostOffline) {
      wasHostOffline = false
      if (pageIsActive() && subscriptions.size) start(true)
    }
  }
  const onOnline = () => { if (pageIsActive()) { stop(); onActivity(true) } }
  /** Refresh every live read now. `workspaceCovered`: the caller runs the workspace reconcile
   *  itself, so finite HTTP must not start its periodic one too. */
  const refreshReads = (workspaceCovered: boolean) => {
    if (hostOffline()) return
    for (const entry of available()) if (entry.demand.kind === 'read') post({ type: 'refresh', id: entry.id })
    if (workspaceCovered) fallback.refreshReads()
    else fallback.refresh()
  }
  const invalidateReads = () => refreshReads(false)
  /** Refresh the live reads and reopen a closed event stream. True when one reopened. */
  const reopen = () => {
    refreshReads(true)
    let reopened = false
    for (const listener of [...resyncListeners]) reopened = listener() || reopened
    return reopened
  }
  const resync = (): Promise<void> => reopen() ? Promise.resolve() : reconcile()
  /** True once a restore newer than `mark` read everything. One that a newer restore replaced hands over to it. */
  const joinRestore = async (mark: number): Promise<boolean> => {
    let joined = restored
    while (joined && joined.id > mark) {
      const completed = await joined.completed
      if (restored === joined) return completed
      joined = restored
    }
    return false
  }
  const watch = () => {
    if (releaseActivity || typeof window === 'undefined') return
    wasHostOffline = hostOffline()
    releaseActivity = subscribePageActivity(onActivity)
    releaseHostConnection = subscribeHostConnection(onHostChange)
    releaseIdleProbe = addIdleProbe(topicsInFlight)
    window.addEventListener('online', onOnline)
  }
  const unwatch = () => {
    releaseActivity?.(); releaseActivity = undefined
    releaseHostConnection?.(); releaseHostConnection = undefined
    releaseIdleProbe?.(); releaseIdleProbe = undefined
    if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
  }
  return {
    resetSession() { stop(); session = undefined; workerFailed = false; channelsRefused = false; workspaceReadyWanted = false; setTransport(undefined) },
    /** Ask the shared worker for the workspace stream's `ready` again. False without a worker
     *  (finite HTTP): there is no stream to answer. */
    requestWorkspaceReady(): boolean {
      if (!worker || transport !== 'topics') return false
      workspaceReadyWanted = true
      sync()
      return true
    },
    /** The workspace source received a `ready`: stop asking. */
    workspaceReadyReceived() { workspaceReadyWanted = false },
    /** The transport the last start chose; undefined before the authenticated bootstrap. */
    transport: () => transport,
    /** Called after each transport change; returns the release. */
    onTransport(listener: () => void) {
      transportListeners.add(listener)
      return () => { transportListeners.delete(listener) }
    },
    /** The project the `'default'` alias names, once health has configured the session. */
    bootProject: () => session?.bootProject,
    configure(next: LiveSession) {
      if (restoration) return
      if (session && session.apiBase === next.apiBase && session.bootProject === next.bootProject) return
      stop(); session = next; workerFailed = false
      if (typeof next.bootProject === 'string') {
        for (const entry of subscriptions.values()) if (entry.bootAlias && entry.demand.kind === 'run') entry.demand.projectId = next.bootProject
      }
      ++epoch; start()
    },
    subscribe(input: LiveDemand, initial: LiveHandlers) {
      const demand = canonical(liveDemandSchema.parse(input))
      const createEntry = (handlers: LiveHandlers) => {
        const id = String(++nextId)
        const entry: Subscription = {
          id, demand, handlers, bootAlias: input.kind === 'run' && input.projectId === 'default', recovering: false, released: false,
          awaitingAnswer: demand.kind === 'topic',
          frame(frame) {
            if (entry.released || entry.recovering || !active || restoration) return
            if (isRunFrame(frame) && entry.demand.kind === 'run') {
              if (frame.projectId !== entry.demand.projectId || frame.runId !== entry.demand.runId) return
              if (frame.type === 'event' && frame.event.seq <= entry.demand.afterSeq) return
              handlers.frame?.(frame)
              if (frame.type === 'snapshot') post({ type: 'ack-snapshot', id })
              else if (frame.type === 'event') {
                entry.demand.afterSeq = frame.event.seq
                post({ type: 'ack', id, seq: frame.event.seq })
              }
            } else if ('type' in frame && (frame.type === 'reset' || frame.type === 'error')) {
              void recover(entry, frame.error)
            } else handlers.frame?.(frame)
          },
          value: (value, error) => { if (!entry.released && active && !restoration) handlers.value?.(value, error) },
          reset: (reason, signal) => recover(entry, reason, signal),
        }
        subscriptions.set(id, entry)
        return entry
      }
      let current = createEntry(initial)
      ++epoch; watch(); start()
      const retire = () => {
        current.released = true; current.recovery?.abort(); subscriptions.delete(current.id)
      }
      const release = () => {
        if (current.released) return
        retire(); ++epoch
        if (subscriptions.size) { sync(); return }
        stop(); unwatch()
      }
      // A local Changes or Commits read fences just this consumer. Replace the object too:
      // finite cycles hold it directly. Keep the path, timer and run epoch intact.
      release.rotateChanges = (value: NonNullable<LiveHandlers['value']>) => {
        if (disposed || current.released || demand.kind !== 'read' || !/^[^?]+\/(?:changes|commits)(?:\?|$)/.test(demand.path)) return
        retire()
        current = createEntry({ ...initial, value })
        sync()
      }
      return release
    },
    /** A user asked for fresh data (pull to refresh): refresh the live reads (a GitHub list, for
     *  one), then reopen a closed event stream, or else run the non-periodic reconcile. A reopened
     *  stream reconciles on its own `open`, so one pull starts one invalidation wave. Settles when
     *  the reconcile ends, fails or hits its deadline. */
    resync,
    /** Names the restores so far. A caller takes it when it loses the server. */
    restoreMark: () => restores,
    /** The server is back after a loss at `mark`. The browser's `online` event or a returning tab may
     *  already restore this document: wait for that wave instead of starting a second one. */
    async recover(mark: number, signal: AbortSignal): Promise<void> {
      const wasOffline = hostOffline()
      let bound: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<boolean>(resolve => { bound = setTimeout(() => resolve(false), 10_000) })
      const joined = await Promise.race([joinRestore(mark), late]).finally(() => clearTimeout(bound))
      if (signal.aborted || !pageIsActive()) return
      // The remote host went away during the wait. Its disconnect ends a running reconcile, and some
      // listeners read the host directly, so none may start now. The host's return refreshes the host's own data.
      if (hostOffline() && !wasOffline) return
      if (joined) reopen()
      else await resync()
    },
    invalidateReads,
    dispose() {
      disposed = true; stop(); subscriptions.clear(); unwatch()
    },
  }
}
const coordinator = createLiveCoordinator()
export const configureLiveSession = coordinator.configure
export const subscribeLive = coordinator.subscribe
export const invalidateLiveReads = coordinator.invalidateReads
export const resyncLive = coordinator.resync
export const liveRestoreMark = coordinator.restoreMark
export const recoverLive = coordinator.recover
export const liveTransport = coordinator.transport
export const onLiveTransport = coordinator.onTransport

export const resetLiveSession = coordinator.resetSession
export const requestWorkspaceReady = coordinator.requestWorkspaceReady
export const workspaceReadyReceived = coordinator.workspaceReadyReceived

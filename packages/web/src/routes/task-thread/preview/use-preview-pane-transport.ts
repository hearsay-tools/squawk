import { usePageActive, pageIsActive } from '@/api/live-visibility'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { connectPreview, type PreviewConnection, type PreviewTransport } from '@/api/preview-socket'
import type { PreviewClientMessage, PreviewQuality, PreviewServer, PreviewServerMessage, PreviewStateMessage } from '@open-mercato/cezar-api-client'
import { toast } from '@/components/ui/toaster'
import { useActiveProjectId } from '@/lib/project-router'

import type { PreviewPaneProps } from './preview-pane'
import { PREVIEW_PHONE_QUERY, useMediaQuery } from '@/lib/use-media-query'
import type { PreviewStateActions } from './preview-states'
import type { PreviewStageHandle, StageSize } from './preview-stage'
import { readStoredPreviewQuality, writeStoredPreviewQuality } from './preview-quality'
import { useDevicePixelRatio } from './use-device-pixel-ratio'
import type { PreviewTarget } from './preview-memory'
import type { PreviewOpenRequest } from './preview-state'
import type { PreviewStatsValue, PreviewViewport } from './preview-toolbar'
import { resolveAddress } from './preview-url'

type DialogMessage = Extract<PreviewServerMessage, { t: 'dialog' }>

const PING_MS = 2_000
const STATS_MS = 500
const ONE_SECOND = 1_000

/** What the pane asks the server to show: a registered server, a typed URL, or the agent's page. */
type Target = Extract<PreviewClientMessage, { t: 'open' }>['target']

/** The stages that describe the server being opened (not the browser around it). */
function answersServer(message: PreviewStateMessage, port: number): boolean {
  switch (message.stage) {
    case 'needs-approval':
    case 'port-held':
    case 'server-starting':
    case 'server-stalled':
    case 'server-exited':
    case 'server-stopped':
      return message.server.port === port
    case 'loading':
    case 'streaming':
      return true
    default:
      return false
  }
}

export function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).then(
    () => toast('Copied'),
    () => toast("Couldn't copy to the clipboard", { tone: 'danger' }),
  )
}

const serverUrl = (server: PreviewServer): string => `http://localhost:${server.port}${server.path && server.path !== '/' ? server.path : ''}`

/** The owner asked for a server or the agent's page, whose open is on its way. */
function awaitsTarget(request: PreviewOpenRequest | undefined, servers: readonly PreviewServer[]): boolean {
  if (request?.port !== undefined) return request.restored !== true || servers.some(server => server.port === request.port)
  return request?.agent === true || request?.url !== undefined
}

/** A registered server's target and the address the pane shows for it. */
function serverOpen(servers: readonly PreviewServer[], serverPort: number): [Target, string] {
  const server = servers.find(candidate => candidate.port === serverPort)
  return [{ port: serverPort }, server ? serverUrl(server) : `http://localhost:${serverPort}`]
}

/** The pane's target as the layout saves it: a registered server, the agent's page or a typed URL. */
function shownTarget(next: Target): PreviewTarget {
  if ('port' in next) return { port: next.port }
  if ('agent' in next) return { agent: true }
  return { url: next.url }
}

/** One mounted pane owns the socket, its target refs and every transport effect. */
export function usePreviewPaneTransport({ run, servers, request, onTarget, onLive, onClose }: PreviewPaneProps) {
  const dpr = useDevicePixelRatio()
  const dprRef = useRef(dpr)
  dprRef.current = dpr
  const pageActive = usePageActive()
  const viewerId = useRef(crypto.randomUUID())
  const opened = useRef(false)
  /** The next `open` reopens a saved target on remount: sent once, with the first `open` only. */
  const restoring = useRef(false)
  const projectId = useActiveProjectId()
  const compact = useMediaQuery(PREVIEW_PHONE_QUERY, false)

  const [generation, setGeneration] = useState(0)
  const [transport, setTransport] = useState<{ state: PreviewTransport; attempt: number }>({ state: 'connecting', attempt: 0 })
  const [everOpened, setEverOpened] = useState(false)
  const [takenOver, setTakenOver] = useState<string | undefined>(undefined)
  const [stage, setStage] = useState<PreviewStateMessage | undefined>(undefined)
  const [url, setUrl] = useState('')
  const [port, setPort] = useState<number | undefined>(undefined)
  /** The pane shows the agent's page (or asked for it and got `agent-idle`). */
  const [agent, setAgent] = useState(false)
  /** What the pane shows, for its owner to save; `undefined` until the first target. */
  const [shown, setShown] = useState<PreviewTarget | undefined>(undefined)
  const [hasTarget, setHasTarget] = useState(false)
  const [hasFrame, setHasFrame] = useState(false)
  const [cursor, setCursor] = useState<string | undefined>(undefined)
  const [dialog, setDialog] = useState<DialogMessage | undefined>(undefined)
  const [stats, setStats] = useState<PreviewStatsValue | undefined>(undefined)
  const [viewport, setViewport] = useState<PreviewViewport>('fit')
  const [quality, setQuality] = useState<PreviewQuality>(readStoredPreviewQuality)
  const [stageSize, setStageSize] = useState<StageSize | null>(null)
  const [addressError, setAddressError] = useState<string | undefined>(undefined)
  const [stageNonce, setStageNonce] = useState(0)

  const connection = useRef<PreviewConnection | undefined>(undefined)
  const stageHandle = useRef<PreviewStageHandle>(null)
  const urlInput = useRef<HTMLInputElement | null>(null)
  /** What to ask for whenever a socket opens: the first time, and after every reconnect. */
  const target = useRef<Target | undefined>(undefined)
  /** A port whose approval the owner already gave on a card: the next approval stage sends `run`. */
  const autoRun = useRef<number | undefined>(undefined)
  /** Every `open` carries the mode, so a reconnect or a new target streams it from the first frame. */
  const qualityRef = useRef(quality)
  qualityRef.current = quality
  const latest = useRef({ port, stage, agent })
  latest.current = { port, stage, agent }
  const frames = useRef<Array<{ at: number; bytes: number }>>([])
  const rtt = useRef<number | undefined>(undefined)
  const seenFrame = useRef(false)

  /** Whether the current socket is open: nothing is queued, `open` is re-sent when it opens. */
  const socketOpen = useRef(false)
  /** The task settled and the server stopped its preview: no reconnect sends `open` until the owner reopens. */
  const settled = useRef(false)
  const urlRef = useRef(url)
  urlRef.current = url

  const send = useCallback((message: PreviewClientMessage) => {
    if (socketOpen.current) connection.current?.send(message)
  }, [])
  /** Owner actions taken while the socket is not open, sent in order right after the next `open`.
   *  Run is never held: the registration it approved can change before the socket reopens. */
  const queued = useRef<PreviewClientMessage[]>([])
  const sendAction = useCallback((message: PreviewClientMessage) => {
    if (socketOpen.current) connection.current?.send(message)
    else queued.current.push(message)
  }, [])

  useEffect(() => {
    let conn: PreviewConnection | undefined
    conn = connectPreview(
      // `default` is the boot project's alias; the route answers under it like any project id.
      { projectId: projectId ?? 'default', runId: run.id },
      {
        onFrame(blob) {
          if (!pageIsActive()) return
          const now = Date.now()
          frames.current.push({ at: now, bytes: blob.size })
          if (!seenFrame.current) {
            seenFrame.current = true
            setHasFrame(true)
          }
          const draw = stageHandle.current?.draw(blob) ?? Promise.resolve()
          // The server holds the next frame until this one is acked: draw first, then ask for more.
          void draw.finally(() => conn?.send({ t: 'ack' }))
        },
        onMessage(message) {
          switch (message.t) {
            case 'state':
              setStage(message)
              if (message.stage === 'settled') {
                settled.current = true
                queued.current = []
              }
              if (message.stage === 'streaming' || message.stage === 'loading') setStageNonce(n => n + 1)
              // A card's approval answers the first thing the server says about its port, and is
              // spent there: a stale card (the server was already up) must not leave a run waiting
              // for some later crash.
              if (autoRun.current !== undefined && answersServer(message, autoRun.current)) {
                const approved = autoRun.current
                autoRun.current = undefined
                if (message.stage === 'needs-approval' || message.stage === 'server-exited' || message.stage === 'server-stopped') {
                  conn?.send({ t: 'run', port: approved })
                }
              }
              return
            case 'url': return setUrl(message.url)
            case 'cursor': return setCursor(message.cursor)
            case 'dialog': return setDialog(message)
            case 'pong':
              rtt.current = Math.max(0, Date.now() - message.ts)
              return
            case 'downloadProgress':
              setStage(previous => (previous?.stage === 'downloading' ? { ...previous, received: message.received, total: message.total } : previous))
              return
            case 'replaced':
              // The server has closed this socket. Left to reconnect it would take the preview
              // straight back from the other tab, and the two would trade it forever.
              setTakenOver(message.by)
              socketOpen.current = false
              queued.current = []
              conn?.close()
              return
          }
        },
        onTransport(state, attempt) {
          socketOpen.current = state === 'open'
          setTransport({ state, attempt: attempt ?? 0 })
          // A connection that gave up shows it is offline; an action held for it would fire on a later, unrelated reconnect.
          if (state === 'blocked' || state === 'closed') queued.current = []
          if (state !== 'open') return
          setEverOpened(true)
          if (settled.current) return
          if (target.current) {
            conn?.send({ t: 'open', target: target.current, viewerId: viewerId.current, resume: opened.current, ...(restoring.current ? { restored: true as const } : {}), quality: qualityRef.current, dpr: dprRef.current })
            restoring.current = false
            opened.current = true
          }
          for (const action of queued.current.splice(0)) conn?.send(action)
        },
      },
    )
    connection.current = conn
    return () => {
      socketOpen.current = false
      queued.current = []
      conn?.close()
      if (connection.current === conn) connection.current = undefined
    }
  }, [projectId, run.id, generation])

  // A resize is only meaningful to a browser that exists, so it follows the stage messages too.
  // A takeover closes the socket without a transport event, so it ends the connection here.
  const connected = pageActive && transport.state === 'open' && takenOver === undefined
  const desired = compact || viewport === 'fit' ? stageSize : viewport
  // Ultra renders at this ratio (hearsay-tools/cezarion#2069). At 1 the message stays as it was, and the server reads its absence as 1.
  useEffect(() => {
    if (desired && connected && (stage?.stage === 'streaming' || stage?.stage === 'loading')) {
      send({ t: 'resize', w: desired.w, h: desired.h, ...(dpr !== 1 ? { dpr } : {}) })
    }
  }, [desired?.w, desired?.h, dpr, connected, stage?.stage, stageNonce, send]) // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the socket alive and measure the round trip.
  useEffect(() => {
    if (!connected) return
    const timer = setInterval(() => send({ t: 'ping', ts: Date.now() }), PING_MS)
    return () => clearInterval(timer)
  }, [connected, send])

  // Stats are read off the frame log twice a second, not once per frame.
  const streaming = connected && stage?.stage === 'streaming'
  useEffect(() => {
    if (!streaming) {
      setStats(undefined)
      return
    }
    const timer = setInterval(() => {
      const now = Date.now()
      frames.current = frames.current.filter(frame => now - frame.at <= ONE_SECOND)
      const next: PreviewStatsValue = {
        fps: frames.current.length,
        kbps: Math.round(frames.current.reduce((total, frame) => total + frame.bytes, 0) / 1024),
        ...(rtt.current === undefined ? {} : { rttMs: rtt.current }),
        ...(frames.current.length > 0 ? { lastFrameAt: frames.current.at(-1)!.at } : {}),
      }
      setStats(previous => {
        // Quiet seconds keep the time of the last frame, which is what turns the readout to idle.
        const lastFrameAt = next.lastFrameAt ?? previous?.lastFrameAt
        const merged: PreviewStatsValue = { ...next, ...(lastFrameAt === undefined ? {} : { lastFrameAt }) }
        if (previous && previous.fps === merged.fps && previous.kbps === merged.kbps && previous.rttMs === merged.rttMs && previous.lastFrameAt === merged.lastFrameAt) return previous
        return merged
      })
    }, STATS_MS)
    return () => clearInterval(timer)
  }, [streaming])

  useEffect(() => {
    onLive?.(streaming)
    return () => onLive?.(false)
  }, [streaming, onLive])

  // Reported only once there is a target: the empty state of a fresh mount must not wipe a saved one.
  useEffect(() => {
    if (shown) onTarget?.(shown)
  }, [shown, onTarget])

  const openTarget = useCallback(
    (next: Target, shownUrl: string, approved = false, restored = false) => {
      settled.current = false
      target.current = next
      // A restored target never runs a server on its own: an approval belongs to the owner's choice.
      autoRun.current = approved && !restored && 'port' in next ? next.port : undefined
      restoring.current = restored
      setHasTarget(true)
      setStage(undefined)
      setTakenOver(undefined)
      setAddressError(undefined)
      setUrl(shownUrl)
      setPort('port' in next ? next.port : undefined)
      setAgent('agent' in next)
      setShown(shownTarget(next))
      send({ t: 'open', target: next, viewerId: viewerId.current, ...(restored ? { restored: true as const } : {}), quality: qualityRef.current, dpr: dprRef.current })
      if (socketOpen.current) restoring.current = false
      opened.current = socketOpen.current
    },
    [send],
  )

  const openServer = useCallback(
    (serverPort: number, approved = false) => openTarget(...serverOpen(servers, serverPort), approved),
    [servers, openTarget],
  )

  // The agent's page is shown as it is: the server attaches, never navigates. Its URL arrives as a
  // `url` message once the page is on screen.
  const openAgent = useCallback(() => openTarget({ agent: true }, ''), [openTarget])

  // Each open request re-applies once. Asking again for the server already on screen must not
  // navigate it away from where the owner is: only an approval to run is worth repeating.
  useEffect(() => {
    const restored = request?.restored === true
    if (request?.agent) {
      if (latest.current.agent && latest.current.stage?.stage === 'streaming') return
      openTarget({ agent: true }, '', false, restored)
      return
    }
    if (request?.url !== undefined) {
      // A saved address is checked again, as if typed: a hand-edited one never reaches the browser.
      const address = resolveAddress(request.url, servers)
      if (address.kind === 'server') openTarget(...serverOpen(servers, address.port), false, restored)
      else if (address.kind === 'url') openTarget({ url: address.url }, address.url, false, restored)
      return
    }
    if (request?.port === undefined) return
    // A saved server that is no longer registered leaves the pane on its empty state, to pick another.
    if (request.restored && !servers.some(server => server.port === request.port)) return
    const showing = latest.current.port === request.port && latest.current.stage?.stage === 'streaming'
    if (showing && request.run !== true) return
    openTarget(...serverOpen(servers, request.port), request.run === true, restored)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request])

  const empty = !hasTarget && !takenOver && transport.state !== 'blocked'
  // The empty state invites typing. A pane opened for a server is not empty, even in the commit
  // before its target lands: focusing then would hide the page URL and pop a phone's keyboard.
  const awaitingRequest = awaitsTarget(request, servers)
  useEffect(() => {
    if (empty && !awaitingRequest) urlInput.current?.focus()
  }, [empty, awaitingRequest])

  const navigate = (input: string) => {
    const address = resolveAddress(input, servers)
    if (address.kind === 'error') return setAddressError(address.message)
    if (address.kind === 'server') return openServer(address.port)
    // On the agent's page a typed URL opens the pane's own page, never moves the agent's.
    if (latest.current.stage?.stage === 'streaming' && !latest.current.agent) {
      // The live page navigates in place, and from now on it is this URL, not a server: a
      // reconnect reopens it, and the switcher and header no longer mark a server as shown.
      target.current = { url: address.url }
      autoRun.current = undefined
      setPort(undefined)
      setShown({ url: address.url })
      setAddressError(undefined)
      setUrl(address.url)
      return send({ t: 'nav', url: address.url })
    }
    openTarget({ url: address.url }, address.url)
  }

  // The page stays as it is: the server restarts only its stream at the new mode.
  const chooseQuality = useCallback(
    (next: PreviewQuality) => {
      qualityRef.current = next
      setQuality(next)
      writeStoredPreviewQuality(next)
      send({ t: 'quality', quality: next })
    },
    [send],
  )

  const reconnect = () => {
    // An explicit owner action may reclaim; automatic visibility resumes may not.
    opened.current = false
    setTakenOver(undefined)
    setTransport({ state: 'connecting', attempt: 0 })
    seenFrame.current = false
    setGeneration(value => value + 1)
  }

  const actions: PreviewStateActions = useMemo(
    () => ({
      download: () => sendAction({ t: 'download' }),
      cancelDownload: () => sendAction({ t: 'cancelDownload' }),
      retryBrowser: () => sendAction({ t: 'retryBrowser' }),
      run: serverPort => {
        if (socketOpen.current) send({ t: 'run', port: serverPort })
        else toast('The preview is reconnecting. Run the server again once it is back.', { tone: 'danger' })
      },
      stop: serverPort => sendAction({ t: 'stop', port: serverPort }),
      keepWaiting: serverPort => sendAction({ t: 'keepWaiting', port: serverPort }),
      close: onClose,
      useHere: reconnect,
      // An explicit open after settlement: the server admits a fresh entry under the normal approval rules.
      reopen: () => { if (target.current) openTarget(target.current, urlRef.current) },
      copy: copyText,
    }),
    [send, sendAction, onClose, openTarget], // eslint-disable-line react-hooks/exhaustive-deps
  )

  return {
    compact, transport, everOpened, takenOver, stage, url, port, agent, hasFrame,
    cursor, dialog, setDialog, stats, viewport, setViewport, quality, chooseQuality, setStageSize, addressError,
    stageHandle, urlInput, send, connected, streaming, openServer, openAgent, empty,
    navigate, reconnect, actions,
  }
}

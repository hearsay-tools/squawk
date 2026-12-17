import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFailed, vi } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { previewCdpUrl } from '../../cezar/src/features/preview/agent-address.ts'
import { PreviewHost, type RunContext } from '../../cezar/src/features/preview/host.ts'
import type { Viewer } from '../../cezar/src/features/preview/session.ts'
import { createPreviewCdpSocket } from '../../cezar/src/features/preview/preview-cdp-socket.ts'
import { attachUpgradeRouter } from '../../cezar/src/server/upgrade-router.ts'

/**
 * The agent's path to a real Chromium (hearsay-tools/cezarion#784): the CDP proxy route, the
 * host's grant and the DevTools pipe. A raw CDP client stands in for agent-browser and drives the
 * page the owner's pane streams; the pane sees the navigation.
 *
 * It runs here, not in the server unit suite (hearsay-tools/squawk#4404): a first Chromium launch
 * on a fresh runner reads the binary from a cold disk, and that read alone took 7–85 s on CI. This
 * lane owns real browser launches and has no per-file duration cap. Fake-browser unit tests cover
 * the proxy (`cdp-proxy.test.ts`), the socket route (`preview-cdp-socket.test.ts`) and the host's
 * grant (`host.test.ts`).
 *
 * The host runs in this process, as the server would run it, so the spec reads its events and the
 * pane's messages directly. Every wait below ends on the product's own signal: the host's
 * `preview.agent-browser` event, a CDP reply or event, a pane message or frame. A closed agent
 * socket fails every pending wait at once.
 */

let servers: Server[] = []
let cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

async function listen(server: Server): Promise<number> {
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

/** The owner's pane: it resolves `url` on the first `url` message that names `address`, and
 *  `frame` on the first streamed frame. */
function paneViewer(address: string) {
  let sawUrl!: () => void
  let sawFrame!: () => void
  const url = new Promise<void>(resolve => (sawUrl = resolve))
  const frame = new Promise<void>(resolve => (sawFrame = resolve))
  const viewer: Viewer = {
    userAgent: 'Firefox',
    sendFrame() { sawFrame() },
    send(message) { if (message.t === 'url' && message.url === address) sawUrl() },
    close() {},
  }
  return { viewer, url, frame }
}

/** A CDP client over the agent's socket: commands by id, events by method. A closed or failed
 *  socket rejects every pending and later command and event. */
function agentClient(url: string) {
  const ws = new WebSocket(url)
  let nextId = 0
  type Reply = { result?: unknown; error?: { message: string } }
  const replies = new Map<number, { resolve(msg: Reply): void; reject(error: Error): void }>()
  const waiters = new Set<{ method: string; sessionId: string; resolve(): void; reject(error: Error): void }>()
  let failure: Error | undefined
  let onFailure!: (error: Error) => void
  const failed = new Promise<never>((_resolve, reject) => (onFailure = reject))
  failed.catch(() => undefined)
  const fail = (error: Error) => {
    failure ??= error
    onFailure(failure)
    for (const reply of replies.values()) reply.reject(failure)
    replies.clear()
    for (const waiter of waiters) waiter.reject(failure)
    waiters.clear()
  }
  const closed = new Promise<number>(resolve => ws.addEventListener('close', event => {
    fail(new Error(`Agent CDP socket closed: ${event.code} ${event.reason}`))
    resolve(event.code)
  }))
  ws.addEventListener('error', () => fail(new Error('Agent CDP socket failed')))
  ws.addEventListener('message', event => {
    const msg = JSON.parse(String(event.data))
    if (typeof msg.id === 'number') {
      const reply = replies.get(msg.id)
      replies.delete(msg.id)
      reply?.resolve(msg)
      return
    }
    for (const waiter of waiters) {
      if (waiter.method === msg.method && waiter.sessionId === msg.sessionId) {
        waiters.delete(waiter)
        waiter.resolve()
      }
    }
  })
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    failed.catch(reject)
  })
  /** Subscribe before the command that causes the event. */
  const next = (method: string, sessionId: string) => new Promise<void>((resolve, reject) => {
    if (failure) return reject(failure)
    waiters.add({ method, sessionId, resolve, reject })
  })
  const send = <T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      if (failure) return reject(failure)
      const id = ++nextId
      replies.set(id, {
        reject,
        resolve: msg => {
          if (msg.error) reject(new Error(`${method}: ${msg.error.message}`))
          else resolve(msg.result as T)
        },
      })
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  /** `signal`, or the socket's failure when it closes or errs first. */
  const whileOpen = <T>(signal: Promise<T>) => Promise.race([signal, failed])
  return { ws, opened, closed, send, next, whileOpen }
}

it('navigates the page the pane streams, and cannot close the browser', async () => {
  let phase = 'launch'
  onTestFailed(() => console.error(`preview-agent-cdp: failed in phase "${phase}"`))
  vi.stubEnv('HSQ_PREVIEW', '1')
  const dataDir = mkdtempSync(join(tmpdir(), 'cez-agent-cdp-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const homeDir = join(dataDir, 'home')
  mkdirSync(homeDir)
  const appPort = await listen(createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>agent app</title><h1>driven by the agent</h1>')
  }))
  const appUrl = `http://127.0.0.1:${appPort}/`

  const events: Array<Record<string, unknown>> = []
  let browserConnected!: () => void
  const agentConnected = new Promise<void>(resolve => (browserConnected = resolve))
  const store = {
    // The run's checkout is this directory: the host admits only a run whose worktree still exists.
    getRun: () => ({ id: 'run-1', worktreePath: dataDir }),
    eventLog: {
      appendEvent: (_runId: string, event: Record<string, unknown>) => {
        events.push(event)
        if (event.type === 'preview.agent-browser' && event.state === 'connected') browserConnected()
        return event
      },
    },
  }
  const ctx: RunContext = { runId: 'run-1', title: 'Agent drives', worktreePath: dataDir, dataDir, store: store as unknown as RunContext['store'] }
  // Whether the resolved Chromium can use its sandbox depends on the host (live-preview.e2e.ts).
  const env = { ...process.env, HSQ_PREVIEW_NO_SANDBOX: '1' }
  const host = new PreviewHost({ home: Home.sandbox(homeDir), env })
  // Release waits until the browser and its helpers are gone, so none writes the removed profile.
  cleanups.push(async () => { await host.release('run-1', { deleteProfile: true }); await host.close() })
  const socket = createPreviewCdpSocket({ host })
  cleanups.push(() => socket.close())
  const cockpit = createServer((_req, res) => res.end())
  attachUpgradeRouter(cockpit, [socket.route])
  const cockpitPort = await listen(cockpit)

  const grant = host.grantAgent('run-1', () => ctx)
  const agent = agentClient(previewCdpUrl(`http://127.0.0.1:${cockpitPort}`, grant.token)!)
  cleanups.push(() => agent.ws.close())
  await agent.opened
  // The proxy holds the agent's commands until the host has launched Chromium on demand and
  // linked the socket to it. The launch ends on its own limits (silence, one retry, a hang guard)
  // and a refused launch closes the socket, so this waits on the host's event or that close.
  await agent.whileOpen(agentConnected)

  phase = 'list and attach page'
  // What agent-browser does on connect: list the pages, attach to the live one.
  const { targetInfos } = await agent.send<{ targetInfos: Array<{ type: string; targetId: string }> }>('Target.getTargets')
  const pages = targetInfos.filter(target => target.type === 'page')
  expect(pages).toHaveLength(1)
  const { sessionId } = await agent.send<{ sessionId: string }>('Target.attachToTarget', { targetId: pages[0]!.targetId, flatten: true })
  await agent.send('Page.enable', {}, sessionId)
  expect(events).toEqual([{ type: 'preview.agent-browser', state: 'connected' }])

  // The owner opens the agent's page, and watches the agent navigate it.
  const pane = paneViewer(appUrl)
  await host.handle(ctx, pane.viewer, { t: 'open', target: { agent: true } })
  phase = 'navigate and stream'
  const loaded = agent.next('Page.loadEventFired', sessionId)
  await Promise.all([loaded, agent.send('Page.navigate', { url: appUrl }, sessionId)])
  await agent.whileOpen(Promise.all([pane.url, pane.frame]))
  phase = 'read document title'
  const { result } = await agent.send<{ result: { value: string } }>('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId)
  expect(result.value).toBe('agent app')

  // The owner's browser outlives the agent's attempt to close it.
  phase = 'reject browser close'
  await expect(agent.send('Browser.close')).rejects.toThrow('Squawk refuses Browser.close')
  expect(host.ownsBrowser('run-1')).toBe(true)

  // The session ends: its socket closes, and the browser is the pane's alone.
  phase = 'revoke grant'
  grant.revoke()
  expect(await agent.closed).toBe(1008)
  expect(events.at(-1)).toEqual({ type: 'preview.agent-browser', state: 'disconnected' })
  expect(host.ownsBrowser('run-1')).toBe(true)
  host.detach('run-1', pane.viewer)
  // bound: a hung launch or CDP step. The launch's own limits end a failing launch first: a stalled
  // first attempt after 30 s of silence, a second under the 120 s hang guard (chromium.ts).
}, 240_000)

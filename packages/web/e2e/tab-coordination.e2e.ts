import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { AgentBrowser } from './agent-browser'
import { createTabFixture } from './tab-fixture'
import { pollFor } from './poll'

let fixture: Awaited<ReturnType<typeof createTabFixture>>
let browser: AgentBrowser
let baseline: Awaited<ReturnType<typeof fixture.control>>
beforeAll(async () => {
  fixture = await createTabFixture()
  baseline = await fixture.control()
  browser = AgentBrowser.open(`e2e-tabs-${process.pid}`)
  browser.goto('about:blank')
})
beforeEach(async () => {
  // A closed page can still have a finite batch finishing server-side. Never
  // promote those temporary listeners into the next test's expected baseline.
  await pollFor(async () => JSON.stringify((await fixture.control()).listeners) === JSON.stringify(baseline.listeners) ? true : undefined,
    async () => `previous document demand did not drain: ${JSON.stringify((await fixture.control()).listeners)}`, { timeoutMs: 20_000, tries: 100 })
})
afterAll(async () => { browser?.close(); await fixture?.stop() })

type Request = Parameters<Parameters<AgentBrowser['withCdp']>[0]>[0]
const homePageTarget = async (request: Request): Promise<string> => {
  const { targetInfos } = await request('Target.getTargets')
  const page = targetInfos.find((target: { type: string; url: string; targetId: string }) => target.type === 'page' && target.url === 'about:blank')
  if (!page) throw new Error('no initial about:blank page target in tab-coordination browser')
  return page.targetId as string
}
/** Return agent-browser to its initial tab before closing raw CDP targets so the session
 *  never stays bound to a detached window when the next test resets the page (hearsay-tools/squawk#4991). */
const closeTargets = async (request: Request, homeTargetId: string, targetIds: readonly string[]) => {
  if (targetIds.length === 0) return
  try { browser.switchTab(homeTargetId) } finally {
    await Promise.all(targetIds.map(targetId => request('Target.closeTarget', { targetId }).catch(() => {})))
  }
  const closed = new Set(targetIds)
  await pollFor(async () => {
    const { targetInfos } = await request('Target.getTargets')
    return targetInfos.some((target: { targetId: string }) => closed.has(target.targetId)) ? undefined : true
  }, () => 'closed CDP targets remained open', { timeoutMs: 10_000, tries: 100 })
}
const read = async (request: Request, session: string, expression: string) => {
  const { result, exceptionDetails } = await request('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session)
  if (exceptionDetails) throw new Error(`CDP evaluation failed: ${JSON.stringify(exceptionDetails)}; expression: ${expression}`)
  return result.value
}
const waitText = (request: Request, session: string, text: string, deadline = Infinity) => pollFor(async () =>
  await read(request, session, `document.body.innerText.includes(${JSON.stringify(text)})`) ? true : undefined,
  async () => `transcript never contained ${text}: ${await read(request, session, 'document.body.innerText')}`, { timeoutMs: 22_000, tries: 100, deadline })

const expectFiniteProjectsResponse = async (request: Request, session: string, deadline = Infinity) => {
  // Start one request. Poll its result, never retry the request or its failure.
  await read(request, session, `(() => {
    const probe = window.__finiteHttpProbe = { controller: new AbortController() };
    probe.done = (async () => {
      try {
        const response = await fetch('/api/v1/projects', { signal: probe.controller.signal });
        await response.text();
        probe.result = { ok: response.ok, url: response.url, status: response.status };
      } catch (error) {
        probe.result = { error: { name: error.name, message: error.message } };
      }
    })();
    return true;
  })()`)
  try {
    // bound: ten documents contend for HTTP/1.1 slots. Match the 20 s demand-drain
    // guard in teardown; wait for one response body without retrying the request.
    const response = await pollFor(
      async () => await read(request, session, 'window.__finiteHttpProbe.result'),
      () => 'the finite projects request never completed',
      { timeoutMs: 20_000, tries: 100, deadline },
    )
    expect(response).toMatchObject({ ok: true, url: `${fixture.origin}/api/v1/projects`, status: 200 })
  } finally {
    // Abort on a failed wait and drain before pagehide or target cleanup.
    await read(request, session, `(async () => {
      window.__finiteHttpProbe.controller.abort();
      await window.__finiteHttpProbe.done;
      delete window.__finiteHttpProbe;
      return true;
    })()`)
  }
}

it.each([false, true])('ten mixed tabs (separate visible windows: %s) share worker transport and preserve project transcripts', async windows => {
  await browser.withCdp(async (request, subscribe) => {
    const homeTargetId = await homePageTarget(request)
    const pages: Array<{ targetId: string; sessionId: string }> = []
    const streams = new Set<string>(), sockets = new Set<string>(), workers = new Set<string>(), protocols = new Set<string>()
    const workerSetupErrors: unknown[] = []
    const primary = windows ? 0 : 1
    const off = subscribe(event => {
      if (event.method === 'Target.attachedToTarget' && event.params.targetInfo.type === 'shared_worker') {
        workers.add(event.params.targetInfo.targetId)
        // Own the async rejection: teardown can close CDP while a replacement worker
        // is attaching. Failures during the exercised behavior are asserted below.
        void request('Network.enable', {}, event.params.sessionId)
          .then(() => request('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId))
          .catch(error => { workerSetupErrors.push(error) })
      }
      const key = `${event.sessionId}:${event.params.requestId}`
      if (event.method === 'Network.responseReceived') {
        protocols.add(event.params.response.protocol)
        if (event.params.response.mimeType === 'text/event-stream') streams.add(key)
      }
      if (event.method === 'Network.loadingFinished' || event.method === 'Network.loadingFailed') streams.delete(key)
      if (event.method === 'Network.webSocketCreated') sockets.add(key)
      if (event.method === 'Network.webSocketClosed') sockets.delete(key)
    })
    await request('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: true, filter: [{ type: 'shared_worker', exclude: false }, { exclude: true }] })
    try {
      expect(fixture.runs).toHaveLength(20)
      for (let i = 0; i < 10; i++) {
        const { targetId } = await request('Target.createTarget', { url: 'about:blank', newWindow: windows })
        const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
        await request('Network.enable', {}, sessionId)
        pages.push({ targetId, sessionId })
      }
      const selected = pages.map((_, index) => fixture.runs[(index % 2) * 10 + Math.floor(index / 2)]!)
      await Promise.all(pages.map((page, i) => request('Page.navigate', {
        url: `${fixture.origin}${!windows && i % 3 === 0 ? '/finished' : `/p/${selected[i]!.projectId}/tasks/${selected[i]!.runId}`}`,
      }, page.sessionId)))
      for (const [i, page] of pages.entries()) {
        if (!windows) await request('Target.activateTarget', { targetId: page.targetId })
        if (windows || i % 3 !== 0) await waitText(request, page.sessionId, `Tab fixture transcript ${selected[i]!.runId}`)
      }
      await request('Target.activateTarget', { targetId: pages[primary]!.targetId })
      await pollFor(async () => streams.size === 2 && sockets.size === 1 ? true : undefined,
        // Each worker stays paused under waitForDebuggerOnStart until its setup lands; a failed setup
        // misses the 15 s lease and every tab falls back to finite HTTP, so name it with the counts.
        () => `live union: ${streams.size} SSE, ${sockets.size} WS, ${workers.size} workers; worker setup errors: ${workerSetupErrors.map(String).join('; ') || 'none'}`, { timeoutMs: 20_000 })
      expect(workers.size).toBe(1)
      expect(protocols.has('http/1.1')).toBe(true)
      const visibility = await Promise.all(pages.map(page => read(request, page.sessionId, 'document.visibilityState')))
      expect(visibility.filter(v => v === 'visible')).toHaveLength(windows ? 10 : 1)
      await expectFiniteProjectsResponse(request, pages[primary]!.sessionId)
      const unique = `isolated-${Date.now()}`
      await fixture.control({ publish: unique, runs: [selected[primary]] })
      await waitText(request, pages[primary]!.sessionId, unique)
      // Late join/navigation hydrates its own cursor; another project never receives the row.
      await request('Page.navigate', { url: `${fixture.origin}/p/${selected[primary]!.projectId}/tasks/${selected[primary]!.runId}` }, pages[2]!.sessionId)
      await request('Target.activateTarget', { targetId: pages[2]!.targetId })
      await waitText(request, pages[2]!.sessionId, unique)
      expect(await read(request, pages[windows ? 1 : 4]!.sessionId, `document.body.innerText.includes(${JSON.stringify(unique)})`)).toBe(false)
      // Explicit port/worker loss recovers from document cursors through finite HTTP.
      for (const targetId of workers) await request('Target.closeTarget', { targetId }).catch(() => {})
      const recovered = `${unique}-recovered`
      await fixture.control({ publish: recovered, runs: [selected[primary]] })
      await waitText(request, pages[2]!.sessionId, recovered)
      // A real navigation and history restoration recover content written while away.
      const history = await request('Page.getNavigationHistory', {}, pages[2]!.sessionId)
      const entryId = history.entries[history.currentIndex].id
      await request('Page.navigate', { url: 'about:blank' }, pages[2]!.sessionId)
      // Page.navigate acknowledges before the new document commits. Back during
      // that handoff can target Chrome's temporarily inactive old page.
      await pollFor(async () => {
        try { return await read(request, pages[2]!.sessionId, 'location.href === "about:blank" && document.readyState === "complete"') ? true : undefined }
        catch { return undefined } // Execution contexts disappear during navigation.
      }, () => 'navigation away did not commit')
      const navigated = `${unique}-navigation`
      await fixture.control({ publish: navigated, runs: [selected[primary]] })
      await request('Page.navigateToHistoryEntry', { entryId }, pages[2]!.sessionId)
      await waitText(request, pages[2]!.sessionId, navigated)
      expect(await read(request, pages[2]!.sessionId, `document.body.innerText.split(${JSON.stringify(navigated)}).length - 1`)).toBe(1)
      expect(workerSetupErrors).toEqual([])
    } finally {
      await closeTargets(request, homeTargetId, pages.map(page => page.targetId))
      await pollFor(async () => {
        const current = await fixture.control()
        return JSON.stringify(current.listeners) === JSON.stringify(baseline.listeners) ? true : undefined
      }, () => 'last tab did not release server listeners', { timeoutMs: 20_000 })
      off()
    }
  })
})

it('blocked SharedWorker uses finite HTTP in ten visible windows and aborts on pagehide', async () => {
  // bound: share 50 s across this row's polling phases, reserving 10 s of its
  // 60 s timeout for probe abort/drain, lifecycle commands and target cleanup.
  // Budget proof: https://github.com/hearsay-tools/cezarion/pull/1569#discussion_r4364129346
  // Ten 9 s page predicates: 1/1 old probes ran 90 s; 1/1 fixed probes rejected
  // within the shared 50 s deadline instead of accumulating ten fresh budgets.
  const deadline = Date.now() + 50_000
  await browser.withCdp(async (request, subscribe) => {
    const homeTargetId = await homePageTarget(request)
    const pages: Array<{ targetId: string; sessionId: string }> = []
    const persistent: string[] = []
    const projects = new Map<string, { url: string; status?: number | undefined; failure?: unknown | undefined }>()
    const off = subscribe(event => {
      if (event.method === 'Network.webSocketCreated' || event.method === 'Network.responseReceived' && event.params.response.mimeType === 'text/event-stream') persistent.push(event.method)
      const key = `${event.sessionId}:${event.params.requestId}`
      if (event.method === 'Network.requestWillBeSent' && new URL(event.params.request.url).pathname === '/api/v1/projects') {
        projects.set(key, { url: event.params.request.url })
      }
      const project = projects.get(key)
      if (project && event.method === 'Network.responseReceived') project.status = event.params.response.status
      if (project && event.method === 'Network.loadingFailed') project.failure = event.params
    })
    try {
      for (let i = 0; i < 10; i++) {
        const { targetId } = await request('Target.createTarget', { url: 'about:blank', newWindow: true })
        const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
        await request('Network.enable', {}, sessionId)
        await request('Page.addScriptToEvaluateOnNewDocument', { source: 'globalThis.SharedWorker=class{constructor(){throw new Error("blocked by browser policy")}}' }, sessionId)
        pages.push({ targetId, sessionId })
      }
      const run = fixture.runs[0]!
      // Start documents one at a time: parallel startup under load left documents loading
      // (hearsay-tools/cezarion#1547). The shared 50 s deadline caps polling across the 60 s row;
      // later concurrent checks still use all ten windows.
      for (const page of pages) {
        await request('Page.navigate', { url: `${fixture.origin}/p/${run.projectId}/tasks/${run.runId}` }, page.sessionId)
        await waitText(request, page.sessionId, `Tab fixture transcript ${run.runId}`, deadline)
      }
      const text = `finite-${Date.now()}`
      await fixture.control({ publish: text, runs: [run] })
      await Promise.all(pages.map(page => waitText(request, page.sessionId, text, deadline)))
      for (const snapshot of [false, true]) {
        const typing = `unfinished-${snapshot}-${Date.now()}`
        await fixture.control({ ephemeral: typing, snapshot, runs: [run] })
        await Promise.all(pages.map(page => waitText(request, page.sessionId, typing, deadline)))
      }
      expect(persistent).toEqual([])
      const session = pages[0]!.sessionId
      await expectFiniteProjectsResponse(request, session, deadline)
      await request('Runtime.evaluate', { expression: 'window.dispatchEvent(new Event("pagehide"))' }, pages[0]!.sessionId)
      await request('Runtime.evaluate', { expression: 'window.dispatchEvent(new PageTransitionEvent("pageshow",{persisted:true}))' }, pages[0]!.sessionId)
      const restored = `${text}-restored`
      await fixture.control({ publish: restored, runs: [run] })
      await waitText(request, pages[0]!.sessionId, restored, deadline)
    } catch (error) {
      throw new Error(`${String(error)}; projects network: ${JSON.stringify([...projects])}`, { cause: error })
    } finally { off(); await closeTargets(request, homeTargetId, pages.map(page => page.targetId)) }
  })
})

/** Auto-attach shared workers on this CDP connection and watch their network: SSE responses still
 *  open, WebSockets still open, and every shared worker target seen. */
const watchSharedWorkers = async (request: Request, subscribe: Parameters<Parameters<AgentBrowser['withCdp']>[0]>[1]) => {
  const streams = new Set<string>(), sockets = new Set<string>(), workers = new Set<string>(), setupErrors: unknown[] = []
  // Only the workers' own sessions count: the page enables its Network domain too.
  const workerSessions = new Set<string>()
  const off = subscribe(event => {
    if (event.method === 'Target.attachedToTarget' && event.params.targetInfo.type === 'shared_worker') {
      workers.add(event.params.targetInfo.targetId)
      workerSessions.add(event.params.sessionId)
      void request('Network.enable', {}, event.params.sessionId)
        .then(() => request('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId))
        .catch(error => { setupErrors.push(error) })
    }
    if (!event.sessionId || !workerSessions.has(event.sessionId)) return
    const key = `${event.sessionId}:${event.params.requestId}`
    if (event.method === 'Network.responseReceived' && event.params.response.mimeType === 'text/event-stream') streams.add(key)
    if (event.method === 'Network.loadingFinished' || event.method === 'Network.loadingFailed') streams.delete(key)
    if (event.method === 'Network.webSocketCreated') sockets.add(key)
    if (event.method === 'Network.webSocketClosed') sockets.delete(key)
  })
  await request('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: true, filter: [{ type: 'shared_worker', exclude: false }, { exclude: true }] })
  return { streams, sockets, workers, setupErrors, off }
}

it('remote mode behind a path that carries cookies uses the shared worker: pushes, no 5 s reconciliation (hearsay-tools/squawk#4014)', async () => {
  const remote = await createTabFixture(process.cwd(), { remote: true })
  try {
    await browser.withCdp(async (request, subscribe) => {
      const homeTargetId = await homePageTarget(request)
      const live = await watchSharedWorkers(request, subscribe)
      const reconciliations: string[] = []
      const { targetId } = await request('Target.createTarget', { url: 'about:blank', newWindow: true })
      const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
      const off = subscribe(event => {
        if (event.sessionId === sessionId && event.method === 'Network.requestWillBeSent' && new URL(event.params.request.url).pathname === '/api/v1/projects') reconciliations.push(event.params.request.url)
      })
      try {
        await request('Network.enable', {}, sessionId)
        const run = remote.runs[0]!
        await request('Page.navigate', { url: `${remote.origin}/p/${run.projectId}/tasks/${run.runId}` }, sessionId)
        await waitText(request, sessionId, `Tab fixture transcript ${run.runId}`)
        await pollFor(async () => live.streams.size === 2 && live.sockets.size === 1 ? true : undefined,
          () => `live union: ${live.streams.size} SSE, ${live.sockets.size} WS, ${live.workers.size} workers; setup errors: ${live.setupErrors.map(String).join('; ') || 'none'}`, { timeoutMs: 20_000 })
        const text = `pushed-${Date.now()}`
        await remote.control({ publish: text, runs: [run] })
        await waitText(request, sessionId, text)
        // The finite fallback reads the registry every 5 s; the shared feed does not. The named
        // condition: two finite cycles have passed while the shared union stays up.
        reconciliations.length = 0
        const since = Date.now()
        await pollFor(async () => {
          if (reconciliations.length || live.sockets.size !== 1 || live.streams.size !== 2) throw new Error(`finite reads ${reconciliations.length}, ${live.streams.size} SSE, ${live.sockets.size} WS`)
          return Date.now() - since >= 11_000 ? true : undefined
        }, () => 'two finite cycles never elapsed', { timeoutMs: 20_000, tries: 100 })
        expect(reconciliations).toEqual([])
        expect(live.workers.size).toBe(1)
      } finally { off(); live.off(); await closeTargets(request, homeTargetId, [targetId]) }
    })
  } finally { await remote.stop() }
})

it('remote Basic Auth the shared worker cannot carry falls back once to authenticated finite recovery, with no page socket', async () => {
  const remote = await createTabFixture(process.cwd(), { remote: true, basicAuth: true })
  try {
    await browser.withCdp(async (request, subscribe) => {
      const homeTargetId = await homePageTarget(request)
      const live = await watchSharedWorkers(request, subscribe)
      const persistent: string[] = [], failures: number[] = []
      const { targetId } = await request('Target.createTarget', { url: 'about:blank', newWindow: true })
      const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
      const off = subscribe(event => {
        if (event.sessionId !== sessionId) return
        if (event.method === 'Network.webSocketCreated' || event.method === 'Network.responseReceived' && event.params.response.mimeType === 'text/event-stream') persistent.push(event.method)
        if (event.method === 'Network.responseReceived' && event.params.response.status === 401) failures.push(401)
      })
      try {
        await request('Network.enable', {}, sessionId)
        await request('Network.setExtraHTTPHeaders', { headers: { Authorization: `Basic ${Buffer.from('fixture:fixture').toString('base64')}` } }, sessionId)
        const run = remote.runs[0]!
        await request('Page.navigate', { url: `${remote.origin}/p/${run.projectId}/tasks/${run.runId}` }, sessionId)
        await waitText(request, sessionId, `Tab fixture transcript ${run.runId}`)
        const text = `authenticated-${Date.now()}`
        await remote.control({ publish: text, runs: [run] })
        await waitText(request, sessionId, text)
        for (const snapshot of [false, true]) {
          const typing = `authenticated-unfinished-${snapshot}-${Date.now()}`
          await remote.control({ ephemeral: typing, snapshot, runs: [run] })
          await waitText(request, sessionId, typing)
        }
        await request('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId)
        const afterOffline = `${text}-after-offline`
        await remote.control({ publish: afterOffline, runs: [run] })
        await request('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId)
        await waitText(request, sessionId, afterOffline)
        expect(await read(request, sessionId, `document.body.innerText.split(${JSON.stringify(afterOffline)}).length - 1`)).toBe(1)
        expect(persistent).toEqual([])
        expect(failures).toEqual([])
        // The worker's unauthenticated stream was refused once; the restore after going online
        // stayed on finite HTTP instead of trying the worker again.
        expect(live.workers.size).toBeLessThanOrEqual(1)
        expect(live.sockets.size).toBe(0)
      } finally { off(); live.off(); await closeTargets(request, homeTargetId, [targetId]) }
    })
  } finally { await remote.stop() }
})


it('a frozen document releases its demand and rehydrates after native resume', async () => {
  await browser.withCdp(async request => {
    const homeTargetId = await homePageTarget(request)
    const { targetId } = await request('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
    const sibling = await request('Target.createTarget', { url: 'about:blank' })
    await request('Target.activateTarget', { targetId })
    try {
      const run = fixture.runs[0]!
      await request('Page.navigate', { url: `${fixture.origin}/p/${run.projectId}/tasks/${run.runId}` }, sessionId)
      await waitText(request, sessionId, `Tab fixture transcript ${run.runId}`)
      await pollFor(async () => (await fixture.control()).listeners.some(current => current.event > baseline.listeners.find(initial => initial.projectId === current.projectId)!.event) ? true : undefined,
        () => 'visible document never established server demand')
      await read(request, sessionId, `window.__tabLifecycle=[];for(const name of ['freeze','resume','visibilitychange'])document.addEventListener(name,()=>window.__tabLifecycle.push([name,document.visibilityState]));true`)
      await request('Page.setWebLifecycleState', { state: 'frozen' }, sessionId)
      await request('Target.activateTarget', { targetId: sibling.targetId })
      await pollFor(async () => JSON.stringify((await fixture.control()).listeners) === JSON.stringify(baseline.listeners) ? true : undefined,
        async () => `frozen document retained server demand: baseline=${JSON.stringify(baseline.listeners)} current=${JSON.stringify((await fixture.control()).listeners)}`, { timeoutMs: 20_000, tries: 100 }).catch(async error => {
          await request('Page.setWebLifecycleState', { state: 'active' }, sessionId)
          throw new Error(`${String(error)} lifecycle=${JSON.stringify(await read(request, sessionId, '({events:window.__tabLifecycle,visibility:document.visibilityState})'))}`)
        })
      const text = `after-sleep-${Date.now()}`
      await fixture.control({ publish: text, runs: [run] })
      await request('Page.setWebLifecycleState', { state: 'active' }, sessionId)
      // CDP active resumes execution but intentionally leaves visibility hidden. Switch a
      // real sibling tab and back, as a user returning to a suspended tab would.
      await request('Target.activateTarget', { targetId })
      try { await waitText(request, sessionId, text) } catch(error) { throw new Error(`${String(error)} lifecycle=${JSON.stringify(await read(request, sessionId, '({events:window.__tabLifecycle,visibility:document.visibilityState})'))} listeners=${JSON.stringify(await fixture.control())}`) }
      await fixture.control({ disconnect: true })
      const reconnected = `${text}-reconnect`
      await fixture.control({ publish: reconnected, runs: [run] })
      await waitText(request, sessionId, reconnected)
    } finally { await closeTargets(request, homeTargetId, [targetId, sibling.targetId]) }
  })
})

it.each([16_385, 1_000_000])('names the control body limit when a command is %i characters', async (size) => {
  await expect(fixture.control({ publish: 'x'.repeat(size) })).rejects.toThrow('fixture control answered 413: {"error":"control body over 16384 characters"}')
})

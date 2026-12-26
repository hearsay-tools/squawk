// real-clock: drives real Chrome and two live multi-host servers over a fake SSH tunnel
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { pollFor } from './poll'
import { seedRuns } from './seed-runs'
import { groundItem, openGroundMenu } from './desktop-bar.testkit'
// fixture-server starts: 2

const PROBE_SCRIPT = `<script>
document.documentElement.dataset.scriptRan = '1';
let canary = null;
try { canary = localStorage.getItem('cez-main-canary'); localStorage.setItem('cez-gateway-probe', 'pwned'); } catch {}
fetch('/api/v1/projects').then(async res => {
  const body = await res.text();
  return fetch('/api/v1/main-probe/hit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ origin: window.origin, canary, projectsStatus: res.status, projectsLength: body.length }),
  });
}).catch(() => {});
</script>`

const REMOTE_DOC_HTML = `<!doctype html><html><head><title>Remote Doc</title>${PROBE_SCRIPT}</head><body><main id="remote-doc-body">Remote HTML document</main></body></html>`

const REMOTE_DOC_PLUGIN = `export default function setup(api) {
  const html = ${JSON.stringify(REMOTE_DOC_HTML)};
  api.registerHttpRoute({
    id: 'remote-doc-page', method: 'GET', path: '/api/v1/remote-doc/page',
    handle: () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
  });
  api.registerHttpRoute({
    id: 'remote-doc-spoof-csp', method: 'GET', path: '/api/v1/remote-doc/spoof-csp',
    handle: () => new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src * 'unsafe-inline' 'unsafe-eval'",
        'content-security-policy-report-only': "default-src 'none'; report-uri /api/v1/main-probe/hit",
        'x-content-type-options': 'invalid',
      },
    }),
  });
  api.registerHttpRoute({
    id: 'remote-doc-no-type', method: 'GET', path: '/api/v1/remote-doc/no-type',
    handle: () => new Response(new TextEncoder().encode(html), { status: 200, headers: {} }),
  });
  api.registerCockpitNavigation({
    id: 'remote-doc', scope: 'project', icon: 'file-text', order: 77,
    label: 'Remote Doc', target: { kind: 'route', path: '/api/v1/remote-doc/page' },
  });
}`

const MAIN_PROBE_PLUGIN = `export default function setup(api) {
  const hits = [];
  api.registerHttpRoute({
    id: 'main-probe-hit', method: 'POST', path: '/api/v1/main-probe/hit',
    handle: async (request) => {
      let payload = null;
      try { payload = await request.json(); } catch {}
      hits.push(payload);
      return Response.json({ recorded: hits.length });
    },
  });
  api.registerHttpRoute({
    id: 'main-probe-hits', method: 'GET', path: '/api/v1/main-probe/hits',
    handle: () => Response.json({ hits }),
  });
}`

const INTERACTIVE_REPORT_HTML = `<!doctype html><html><head><title>Remote Report</title></head><body>
<p id="report-answer">initial</p>
<script>document.getElementById('report-answer').textContent = 'script-ready'</script>
</body></html>`

function writePlugin(pluginsDir: string, name: string, files: Record<string, string>) {
  const dir = join(pluginsDir, name)
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content, 'utf8')
}

type CdpRequest = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>
type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] }

async function readReportFrameAnswer(browser: AgentBrowser): Promise<string> {
  return browser.withCdp(async (request: CdpRequest) => {
    const url = browser.url()
    const { targetInfos: initial } = await request('Target.getTargets')
    const page = initial.find((target: { type: string; url: string }) => target.type === 'page' && target.url === url)
    const attached = new Map<string, string>()
    if (page) {
      attached.set(page.targetId, (await request('Target.attachToTarget', { targetId: page.targetId, flatten: true })).sessionId)
    }
    return pollFor(async () => {
      const { targetInfos } = await request('Target.getTargets')
      for (const target of targetInfos.filter((entry: { type: string; url: string }) => entry.type === 'iframe' && entry.url === 'about:srcdoc')) {
        if (!attached.has(target.targetId)) {
          attached.set(target.targetId, (await request('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId)
        }
      }
      for (const sessionId of attached.values()) {
        const { frameTree } = await request('Page.getFrameTree', {}, sessionId)
        const frames: string[] = []
        const walk = (tree: FrameTree) => { frames.push(tree.frame.id); tree.childFrames?.forEach(walk) }
        walk(frameTree)
        for (const frameId of frames) {
          const { executionContextId } = await request('Page.createIsolatedWorld', { frameId, worldName: 'remote-report-probe' }, sessionId)
          const { result } = await request('Runtime.evaluate', {
            expression: `location.href.startsWith('about:srcdoc') ? (document.getElementById('report-answer')?.textContent ?? null) : null`,
            contextId: executionContextId, returnByValue: true,
          }, sessionId)
          if (result.value === 'script-ready') return result.value as string
        }
      }
      return undefined
    }, () => 'remote report iframe never rendered #report-answer === "script-ready"')
  })
}

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let remoteProjectId: string
let remoteRunId: string
let reportArtifactId: string
let browser: AgentBrowser

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-remote-gateway-docs-e2e-')))
  const mainRepo = join(root, 'main-repo')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Main Server Project')

  const remoteEnv = fixtureServeEnv(remoteData, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
  writePlugin(Home.sandbox(remoteEnv.HSQ_HOME!).plugins, 'remote-doc-probe', { 'index.mjs': REMOTE_DOC_PLUGIN })

  const remoteRepo = join(remoteEnv.HOME!, 'projects', 'remote-repo')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Remote Lab Project')

  remoteRunId = randomUUID()
  mkdirSync(join(remoteRepo, '.ai/squawk/runs'), { recursive: true })
  const reportSource = join(root, 'remote-report.html')
  writeFileSync(reportSource, INTERACTIVE_REPORT_HTML, 'utf8')
  const published = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', reportSource], {
    cwd: remoteRepo,
    env: { ...remoteEnv, HSQ_TASK_ID: remoteRunId, HSQ_ARTIFACTS_DIR: join(remoteRepo, '.ai/squawk/runs', `${remoteRunId}-artifacts`) },
    encoding: 'utf8',
  })) as { id: string }
  reportArtifactId = published.id
  rmSync(reportSource)
  seedRuns(remoteRepo, [makeRunRecord({
    id: remoteRunId, task: 'Remote HTML report task', title: 'Remote HTML report task',
    status: RUN_STATUS.done, createdAt: '2026-11-01T08:00:00Z',
  })])

  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], { env: remoteEnv, stdio: 'ignore' })
  remoteOrigin = await waitForFixtureServer(remoteServer)
  const remotePort = Number(new URL(remoteOrigin).port)

  const registerRemote = await fetch(`${remoteOrigin}/api/v1/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: remoteRepo }),
  })
  const registerRemoteText = await registerRemote.text()
  expect(registerRemote.status, registerRemoteText).toBe(200)
  remoteProjectId = (JSON.parse(registerRemoteText) as { project: { id: string } }).project.id

  const remoteIdentity = await getJson<{ installId: string; version: string }>(`${remoteOrigin}/api/v1/workspace/identity`)
  writeFileSync(fakeSshConfigPath, JSON.stringify({
    remotePort, remotePid: remoteServer.pid ?? process.pid,
    remoteInstallId: remoteIdentity.installId, remoteVersion: remoteIdentity.version,
    remoteHome: join(remoteData, '.cez-home'), downFile: join(root, 'tunnel-down'),
  }))
  writeFakeSshBinary(fakeBinDir, fakeSshConfigPath)

  const mainEnv = fixtureServeEnv(mainRepo, { HSQ_AUTONAME: '0' })
  mainEnv.PATH = `${fakeBinDir}:${mainEnv.PATH ?? ''}`
  writePlugin(Home.sandbox(mainEnv.HSQ_HOME!).plugins, 'main-probe', { 'index.mjs': MAIN_PROBE_PLUGIN })

  mainServer = spawnFixtureServer([squawkCli, 'serve', '--repo', mainRepo, '--port', '0', '--no-open'], { env: mainEnv, stdio: 'ignore' })
  mainOrigin = await waitForFixtureServer(mainServer)

  const addHost = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab', sshAlias: 'remote-b-ssh', port: remotePort }),
  })
  expect(addHost.status).toBe(201)
  await waitForHostState(mainOrigin, 'remote-b', 'connected')

  browser = AgentBrowser.open(`e2e-remote-gw-docs-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('remote host gateway HTML document isolation (hearsay-tools/squawk#5497)', () => {
  it('runs no script and grants no main-origin access for remote HTML answers on the gateway address or plugin route links', async () => {
    const remotePrefix = `/h/remote-b/p/${remoteProjectId}`
    browser.goto(`${mainOrigin}${remotePrefix}/`)
    openGroundMenu(browser)

    const routeLink = browser.waitForValue<{ href: string | null; target: string | null; rel: string | null } | null>(`(() => {
      localStorage.setItem('cez-main-canary', 'main-secret');
      localStorage.removeItem('cez-gateway-probe');
      const link = document.querySelector('${groundItem('/api/v1/remote-doc/page')}');
      return link ? { href: link.getAttribute('href'), target: link.getAttribute('target'), rel: link.getAttribute('rel') } : null;
    })()`)
    expect(routeLink).toEqual({
      href: '/api/v1/hosts/remote-b/api/v1/remote-doc/page', target: '_blank', rel: 'noopener noreferrer',
    })

    for (const docPath of [
      '/api/v1/hosts/remote-b/api/v1/remote-doc/page',
      '/api/v1/hosts/remote-b/api/v1/remote-doc/spoof-csp',
      '/api/v1/hosts/remote-b/api/v1/remote-doc/no-type',
    ]) {
      browser.goto(`${mainOrigin}${docPath}`)
      // bound: 800 ms outlasts synchronous script execution and loopback fetch probes from a 500-byte HTML response.
      const observation = browser.waitForStable<{
        origin: string; scriptRan: string | null; storageBlocked: boolean; bodyText: string
      } | null>(`(() => {
        if (document.readyState !== 'complete') return null;
        let storageBlocked = false;
        try { void localStorage.getItem('cez-main-canary'); } catch { storageBlocked = true; }
        return {
          origin: window.origin,
          scriptRan: document.documentElement.dataset.scriptRan ?? null,
          storageBlocked,
          bodyText: document.body?.textContent?.trim() ?? '',
        };
      })()`, { holdMs: 800 })

      expect(observation, docPath).not.toBeNull()
      expect(observation!.bodyText, docPath).toContain('Remote HTML document')
      const probeHits = await getJson<{ hits: unknown[] }>(`${mainOrigin}/api/v1/main-probe/hits`)
      expect({
        origin: observation!.origin,
        scriptRan: observation!.scriptRan,
        storageBlocked: observation!.storageBlocked,
        mainProbeHits: probeHits.hits,
      }, docPath).toEqual({ origin: 'null', scriptRan: null, storageBlocked: true, mainProbeHits: [] })
    }

    browser.goto(`${mainOrigin}${remotePrefix}/`)
    const storageAfter = browser.waitForValue<{ canary: string | null; probe: string | null }>(`({
      canary: localStorage.getItem('cez-main-canary'), probe: localStorage.getItem('cez-gateway-probe'),
    })`)
    expect(storageAfter).toEqual({ canary: 'main-secret', probe: null })
  }, 120_000)

  it('keeps remote JSON, SSE event streams, file downloads, and the HTML report reader working', async () => {
    const gwBase = `${mainOrigin}/api/v1/hosts/remote-b/api/v1`

    const healthRes = await fetch(`${gwBase}/health`)
    expect(healthRes.status).toBe(200)
    expect(healthRes.headers.get('content-type')).toContain('application/json')
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(healthRes.headers.get('content-security-policy')).toContain('sandbox')
    expect(((await healthRes.json()) as { version?: string }).version).toBeTruthy()

    const sseAbort = new AbortController()
    const sseRes = await fetch(`${gwBase}/workspace/events`, { signal: sseAbort.signal })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    expect(sseRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(sseRes.headers.get('content-security-policy')).toContain('sandbox')
    const sseReader = sseRes.body!.getReader()
    expect((await sseReader.read()).done).toBe(false)
    sseAbort.abort()
    await sseReader.cancel().catch(() => undefined)

    const downloadRes = await fetch(`${gwBase}/p/${remoteProjectId}/runs/${remoteRunId}/artifacts/${reportArtifactId}/download`)
    expect(downloadRes.status).toBe(200)
    expect(downloadRes.headers.get('content-disposition')).toContain('attachment;')
    expect(downloadRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(downloadRes.headers.get('content-security-policy')).toContain('sandbox')
    expect(await downloadRes.text()).toBe(INTERACTIVE_REPORT_HTML)

    browser.goto(`${mainOrigin}/h/remote-b/p/${remoteProjectId}/tasks/${remoteRunId}/report/${reportArtifactId}`)
    browser.waitForFunction(`document.querySelector('[data-slot="html-report-frame"]') !== null`)
    expect(await readReportFrameAnswer(browser)).toBe('script-ready')
  }, 120_000)
})

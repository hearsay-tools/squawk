import { execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor } from './poll'
// fixture-server starts: 1

/**
 * The bundled Activity and Preview folders, each omitted alone and both together
 * (spec 2026-12-12-empty-layer-baseline, S2; hearsay-tools/squawk#5313). Each scenario boots the
 * built runtime with only the other bundled feature folders, then checks boot and health, the agent
 * tools a task sees, task completion, the navigation, the direct Activity routes (Not Found with no
 * Activity request or `activity:` subscription when absent), the task Overview, and a stale Preview
 * link. The fixtures stay as regression checks.
 */

type Omitted = 'activity' | 'preview'

interface Scenario {
  name: string
  omit: readonly Omitted[]
}

const SCENARIOS: readonly Scenario[] = [
  { name: 'both-present', omit: [] },
  { name: 'activity-absent', omit: ['activity'] },
  { name: 'preview-absent', omit: ['preview'] },
  { name: 'both-absent', omit: ['activity', 'preview'] },
]

let root: string
let browser: AgentBrowser
let activeServer: ChildProcess | undefined

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-activity-preview-absent-')))
  browser = AgentBrowser.open(`e2e-activity-preview-absent-${process.pid}`)
  browser.setViewport(1440, 900)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(activeServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

/** Every bundled feature folder the build ships. */
function bundledFeatures(distDir: string): string[] {
  const dir = join(distDir, 'features')
  return readdirSync(dir).filter((name) => existsSync(join(dir, name, 'index.js'))).sort()
}

async function startScenarioServer(scenario: Scenario) {
  const scenarioDir = join(root, scenario.name)
  const repoDir = join(scenarioDir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const toolResult = join(scenarioDir, 'tool-result.json')
  // The dry-run agent writes the tool list it saw and the tool's answer here.
  const env = fixtureServeEnv(repoDir, { CEZ_MOCK_CI_RESULT: toolResult })
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { env })
  mkdirSync(env.CEZ_HOME!, { recursive: true })

  const distDir = dirname(squawkCli)
  const all = bundledFeatures(distDir)
  expect(all, 'the build ships both folders').toEqual(expect.arrayContaining(['activity', 'preview']))
  const featuresDir = join(scenarioDir, 'features')
  const emptyPluginsDir = join(scenarioDir, 'empty-plugins')
  mkdirSync(emptyPluginsDir, { recursive: true })
  for (const name of all.filter((feature) => !scenario.omit.includes(feature as Omitted))) {
    const folder = join(featuresDir, name)
    mkdirSync(folder, { recursive: true })
    const entryUrl = pathToFileURL(join(distDir, 'features', name, 'index.js')).href
    writeFileSync(join(folder, 'index.mjs'), `export { default } from ${JSON.stringify(entryUrl)};\n`)
  }
  const wrapper = join(scenarioDir, 'serve-subset.mjs')
  writeFileSync(
    wrapper,
    `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(distDir, 'boot.js')).href)};\n`
      + `await bootRuntime({ bundledFeaturesDir: ${JSON.stringify(featuresDir)}, pluginsDir: ${JSON.stringify(emptyPluginsDir)} });\n`
      + `await import(${JSON.stringify(pathToFileURL(squawkCli).href)});\n`,
  )
  const server = spawnFixtureServer([wrapper, 'serve', '--repo', repoDir, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  activeServer = server
  try {
    const base = await waitForFixtureServer(server)
    return {
      base,
      project: await bootProjectId(base),
      toolResult,
      stop: async () => {
        await stopFixtureServer(server)
        if (activeServer === server) activeServer = undefined
      },
    }
  } catch (error) {
    await stopFixtureServer(server)
    if (activeServer === server) activeServer = undefined
    throw error
  }
}

/** Navigate the agent-browser tab to `path` and record every Activity request and `activity:`
 *  subscription the page and its live SharedWorker send until `ready` holds and the page is idle. */
async function observeActivityTraffic(url: string, ready: string): Promise<{ requests: string[]; topics: string[] }> {
  return browser.withOwnPage(async ({ targetId, sessionId: pageSession }, request, subscribe) => {
    const tracked = new Set<string>([pageSession])
    const requests: string[] = []
    const topics: string[] = []
    const off = subscribe((event) => {
      if (event.method === 'Target.attachedToTarget' && event.params.targetInfo.type === 'shared_worker') {
        tracked.add(event.params.sessionId)
        void request('Network.enable', {}, event.params.sessionId)
          .then(() => request('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId))
          .catch(() => undefined)
      }
      if (!event.sessionId || !tracked.has(event.sessionId)) return
      if (event.method === 'Network.requestWillBeSent') {
        const path = new URL(event.params.request.url).pathname
        if (path.endsWith('/workspace/activity')) requests.push(path)
      }
      if (event.method === 'Network.webSocketFrameSent') {
        const payload = String(event.params.response?.payloadData ?? '')
        if (payload.includes('"activity:')) topics.push(payload)
      }
    })
    try {
      await request('Network.enable', {}, pageSession)
      // A running live SharedWorker keeps its socket across navigations, and CDP misses frames on a socket
      // opened before Network.enable. Leave the cockpit and close its worker, so the next one starts observed.
      await request('Page.navigate', { url: 'about:blank' }, pageSession)
      await pollFor(async () => {
        const workers = (await request('Target.getTargets')).targetInfos.filter((target: { type: string }) => target.type === 'shared_worker')
        for (const worker of workers) await request('Target.closeTarget', { targetId: worker.targetId }).catch(() => undefined)
        return workers.length === 0 ? true : undefined
      }, () => `the live SharedWorker did not end before ${url}`)
      await request('Target.setAutoAttach', {
        autoAttach: true,
        flatten: true,
        waitForDebuggerOnStart: true,
        filter: [{ type: 'shared_worker', exclude: false }, { exclude: true }],
      })
      // The live coordinator starts its worker only for an active page.
      await request('Target.activateTarget', { targetId })
      await request('Page.navigate', { url }, pageSession)
      await pollFor(async () => {
        const value = (await request('Runtime.evaluate', { expression: `Boolean((${ready}) && window.__cezIdle === true)`, returnByValue: true }, pageSession)).result.value
        return value === true ? true : undefined
      }, () => `${url} did not settle`)
      return { requests, topics }
    } finally {
      off()
    }
  })
}

it('boots, answers health and tools, completes a task and gates every Activity and Preview surface with either folder absent (hearsay-tools/squawk#5313)', async () => {
  for (const scenario of SCENARIOS) {
    const activity = !scenario.omit.includes('activity')
    const preview = !scenario.omit.includes('preview')
    const { base, project, toolResult, stop } = await startScenarioServer(scenario)
    try {
      // 1. Boot and health.
      const health = (await fetch(`${base}/api/v1/health`).then((response) => response.json())) as {
        capabilities: Record<string, boolean | undefined>
        plugins: { loaded: Array<{ name: string }> }
      }
      const loaded = health.plugins.loaded.map((plugin) => plugin.name)
      expect(loaded.includes('activity'), `${scenario.name}: activity loaded`).toBe(activity)
      expect(loaded.includes('preview'), `${scenario.name}: preview loaded`).toBe(preview)
      expect(health.capabilities.activity, `${scenario.name}: capabilities.activity`).toBe(activity ? true : undefined)
      expect(Object.hasOwn(health.capabilities, 'activity'), `${scenario.name}: activity key`).toBe(activity)
      expect(health.capabilities.preview, `${scenario.name}: capabilities.preview`).toBe(preview)

      // 2. A task sees the Squawk tools of the loaded folders and completes.
      const created = await fetch(`${base}/api/v1/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: `mock:cezar-tool squawk_done ${Buffer.from('{}').toString('base64')}`, workflow: 'quick-task' }),
      })
      expect(created.ok, `${scenario.name}: task created`).toBe(true)
      const runId = ((await created.json()) as { id: string }).id
      const status = await pollFor(async (signal) => {
        const run = (await fetch(`${base}/api/v1/runs/${runId}`, { signal }).then((response) => response.json())) as { status: string }
        return ['done', 'review', 'failed', 'cancelled'].includes(run.status) ? run.status : undefined
      }, () => `${scenario.name}: the task did not settle`, { timeoutMs: 60_000 })
      expect(status, `${scenario.name}: task completion`).not.toMatch(/failed|cancelled/)
      const tools = (JSON.parse(readFileSync(toolResult, 'utf8')) as { names: string[] }).names
      expect(tools, `${scenario.name}: tools`).toContain('squawk_done')
      expect(tools.includes('squawk_preview_serve'), `${scenario.name}: squawk_preview_serve`).toBe(preview)
      expect(tools.includes('squawk_preview_stop'), `${scenario.name}: squawk_preview_stop`).toBe(preview)

      // 3. Navigation: desktop view rows and rail, phone tab bar.
      // Each scenario starts from a fresh document: the previous scenario's server is gone.
      // Core Needs you / Working / Finished stay present regardless of the Activity feature (hearsay-tools/squawk#5453).
      browser.goto(`${base}/p/${project}/`)
      browser.setViewport(1440, 900)
      browser.waitForFunction(
        `location.pathname === ${JSON.stringify(`/p/${project}/needs-you`)}`
        + ` && document.querySelector('[data-slot="version-chip"]') !== null`
        + ` && document.querySelector('[data-slot="view-tabs"] a[aria-current="page"]') !== null`,
      )
      expect(browser.count('[data-slot="view-tabs"] a[href$="/working"]'), `${scenario.name}: Working view row`).toBe(1)
      expect(browser.count('[data-slot="view-tabs"] a[href$="/finished"]'), `${scenario.name}: Finished view row`).toBe(1)
      expect(browser.count('[data-slot="view-tabs"] a[href$="/activity"]'), `${scenario.name}: no Activity view row`).toBe(0)
      expect(browser.count('[data-slot="rail-all-working"]'), `${scenario.name}: Working in the rail`).toBe(1)
      expect(browser.count('[data-slot="rail-all-finished"]'), `${scenario.name}: Finished in the rail`).toBe(1)
      expect(browser.count('[data-slot="rail-all-activity"]'), `${scenario.name}: no All activity in the rail`).toBe(0)
      browser.setViewport(390, 844)
      browser.waitForFunction(`document.querySelector('[data-slot="mobile-tab-bar"]') !== null`)
      expect(browser.count('[data-slot="mobile-tab-bar"] [data-tab="/working"]'), `${scenario.name}: Working tab`).toBe(1)
      expect(browser.count('[data-slot="mobile-tab-bar"] [data-tab="/finished"]'), `${scenario.name}: Finished tab`).toBe(1)
      expect(browser.count('[data-slot="mobile-tab-bar"] [data-tab="/activity"]'), `${scenario.name}: no Activity tab`).toBe(0)
      browser.setViewport(1440, 900)

      // 4. Working routes: live Activity view when present, or table fallback with zero Activity traffic when absent.
      for (const path of ['/working', `/p/${project}/working`]) {
        const here = `location.pathname === ${JSON.stringify(path)}`
        const ready = activity
          ? `${here} && document.querySelector('[data-route$="working"] h1') !== null && document.querySelector('[data-slot="activity-loading"]') === null`
          : `${here} && document.querySelector('[data-route$="working"] h1') !== null && document.querySelector('[data-slot="activity-loading"]') === null`
        const traffic = await observeActivityTraffic(`${base}${path}`, ready)
        if (activity) {
          // Positive controls: the same probes see the view's HTTP read and its topic subscription.
          expect(traffic.requests.length, `${scenario.name} ${path}: Activity request seen`).toBeGreaterThan(0)
          expect(traffic.topics.length, `${scenario.name} ${path}: Activity subscription seen`).toBeGreaterThan(0)
        } else {
          expect(traffic, `${scenario.name} ${path}: no Activity traffic`).toEqual({ requests: [], topics: [] })
          expect(String(browser.evaluate('document.title')), `${scenario.name} ${path}: title`).toContain('Working')
        }
      }

      // Removed /activity routes always render Not Found (flat /activity redirects into the boot project) with zero Activity traffic.
      for (const path of ['/activity', `/p/${project}/activity`]) {
        const ready = `location.pathname === ${JSON.stringify(`/p/${project}/activity`)} && document.querySelector('main')?.textContent?.includes('Page not found')`
        const traffic = await observeActivityTraffic(`${base}${path}`, ready)
        expect(traffic, `${scenario.name} ${path}: no Activity traffic on removed route`).toEqual({ requests: [], topics: [] })
      }

      // 5. The task Overview renders its own content either way (task Activity, not the feature).
      browser.goto(`${base}/p/${project}/tasks/${runId}/overview`)
      browser.waitForFunction(
        `location.pathname.endsWith('/tasks/${runId}/overview')`
        + ` && (document.querySelector('[data-slot="activity-page"]') !== null || document.querySelector('[data-slot="side-pane"][data-tab="overview"]') !== null)`,
      )

      // 6. A stale Preview link lands on the task's Session with no Preview tab or pane when Preview is absent.
      if (!preview) {
        browser.goto(`${base}/p/${project}/tasks/${runId}/preview`)
        browser.waitForFunction(
          `location.pathname.endsWith('/tasks/${runId}')`
          + ` && document.querySelector('[data-slot="thread-dock"]') !== null && window.__cezIdle === true`,
        )
        expect(browser.count('[data-slot="preview-page"]'), `${scenario.name}: no Preview page`).toBe(0)
        expect(browser.count('[data-slot="side-pane"][data-tab="preview"]'), `${scenario.name}: no Preview pane`).toBe(0)
        expect(browser.count(`[data-slot="run-tabs"] > a[href$="/tasks/${runId}/preview"]`), `${scenario.name}: no Preview tab`).toBe(0)
      }
      browser.goto('about:blank')
    } finally {
      await stop()
    }
  }
}, 360_000)

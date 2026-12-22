import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor } from './poll'
import { seedRuns } from './seed-runs'
import { settleVisual } from './visual-ready'
// fixture-server starts: 1

let root: string
let server: ChildProcess
let browser: AgentBrowser
let base: string
let project: string
const seededRunId = randomUUID()

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-reports-webhooks-absent-')))
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const env = fixtureServeEnv(repoDir)
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { env })
  mkdirSync(env.HSQ_HOME!, { recursive: true })
  const home = Home.sandbox(env.HSQ_HOME!)
  Home.seedBytes(
    home,
    home.workspaceConfig,
    Buffer.from(JSON.stringify({
      projects: [{
        id: 'absent-demo',
        name: 'absent-demo',
        root: repoDir,
        webhooks: [{
          id: 'w1',
          name: 'Team bot',
          url: 'https://bot.example/hooks/cez',
          tokenSet: true,
          tasks: true,
          agent: false,
        }],
      }],
    })),
  )
  seedRuns(repoDir, [
    makeRunRecord({
      id: seededRunId,
      title: 'Seeded notify task',
      task: 'Seeded notify task',
      status: RUN_STATUS.running,
      pinned: true,
      pluginOptions: { webhooks: true },
    }),
  ])

  const distDir = dirname(squawkCli)
  const emptyFeaturesDir = join(root, 'empty-features')
  const emptyPluginsDir = join(root, 'empty-plugins')
  mkdirSync(emptyFeaturesDir, { recursive: true })
  mkdirSync(emptyPluginsDir, { recursive: true })
  const wrapper = join(root, 'serve-without-features.mjs')
  writeFileSync(
    wrapper,
    `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(distDir, 'boot.js')).href)};\n`
      + `await bootRuntime({ bundledFeaturesDir: ${JSON.stringify(emptyFeaturesDir)}, pluginsDir: ${JSON.stringify(emptyPluginsDir)} });\n`
      + `await import(${JSON.stringify(pathToFileURL(squawkCli).href)});\n`,
  )
  server = spawnFixtureServer([wrapper, 'serve', '--repo', repoDir, '--port', '0', '--no-open'], {
    env,
    stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`e2e-reports-webhooks-absent-${process.pid}`)
  browser.setViewport(1440, 900)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

it('hides Reports nav items, renders Not Found on direct /reports with no reports requests or topic subscriptions, and hides webhook surfaces when both plugins are absent', async () => {
  const health = (await fetch(`${base}/api/v1/health`).then((response) => response.json())) as {
    capabilities: Record<string, boolean | undefined>
    plugins: { loaded: Array<{ name: string }> }
  }
  expect(Object.hasOwn(health.capabilities, 'reports')).toBe(false)
  expect(Object.hasOwn(health.capabilities, 'webhooks')).toBe(false)
  expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('reports')
  expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('webhooks')

  // Desktop sidebar, view rows, command palette, and quick list.
  browser.setViewport(1440, 900)
  browser.goto(`${base}/p/${project}/`)
  browser.waitForFunction(
    `document.querySelector('[data-slot="sidebar"]') !== null`
    + ` && document.querySelector('[data-slot="version-chip"]') !== null`
    + ` && document.querySelector('[data-run-id="${seededRunId}"]') !== null`
    // The view rows wait for health and the project list; the version chip shows health only.
    + ` && document.querySelector('[data-slot="view-tabs"] a[aria-current="page"]') !== null`,
  )
  settleVisual(browser, `[data-run-id="${seededRunId}"]`, { idle: true })
  expect(browser.count('[data-slot="sidebar"] a[href$="/reports"]')).toBe(0)
  expect(browser.count('[data-slot="view-tabs"] a[href$="/reports"]')).toBe(0)
  expect(browser.count(`[data-run-id="${seededRunId}"] [data-slot="task-row-notify"]`)).toBe(0)

  // With forge, automations, and reports absent, the seven remaining views (Needs you, Working, Finished, Git, Skills, Workflows, Settings) are each a labeled row.
  expect(browser.count('[data-slot="view-tabs"] a[href$="/workflows"]')).toBe(1)
  expect(browser.count('[data-slot="view-tabs"] a[data-view-tab]')).toBe(7)

  browser.click('[data-slot="command-palette-hint"]')
  browser.waitForFunction(`document.querySelector('[role="dialog"] [data-nav-to="/workflows"]') !== null`)
  expect(browser.count('[role="dialog"] [data-nav-to="/reports"]')).toBe(0)
  browser.press('Escape')
  browser.waitForFunction(`document.querySelector('[role="dialog"]') === null`)

  // Mobile view tabs and More sheet.
  browser.setViewport(390, 844)
  browser.waitForFunction(`document.querySelector('[data-slot="mobile-tab-bar"]') !== null`)
  expect(browser.count('[data-slot="mobile-tab-bar"] [data-tab="/reports"]')).toBe(0)
  browser.click('[data-slot="mobile-tab-bar"] button[data-tab="more"]')
  browser.waitForFunction(`document.querySelector('[data-slot="more-sheet"] a[href$="/workflows"]') !== null`)
  expect(browser.count('[data-slot="more-sheet"] a[href$="/reports"]')).toBe(0)
  browser.press('Escape')
  browser.waitForFunction(`document.querySelector('[data-slot="more-sheet"]') === null`)

  // Direct /reports: Not Found with no /reports HTTP request and no reports:project: WS subscription.
  browser.setViewport(1440, 900)
  const observed = await browser.withOwnPage(async ({ sessionId: pageSession }, request, subscribe) => {
    const trackedSessions = new Set<string>([pageSession])
    const healthRequests: string[] = []
    const reportsRequests: string[] = []
    const reportsTopics: string[] = []

    const off = subscribe((event) => {
      if (event.method === 'Target.attachedToTarget' && event.params.targetInfo.type === 'shared_worker') {
        trackedSessions.add(event.params.sessionId)
        void request('Network.enable', {}, event.params.sessionId)
          .then(() => request('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId))
          .catch(() => undefined)
      }
      if (!event.sessionId || !trackedSessions.has(event.sessionId)) return
      if (event.method === 'Network.requestWillBeSent') {
        const url = new URL(event.params.request.url)
        if (url.pathname === '/api/v1/health') healthRequests.push(url.pathname)
        if (url.pathname.startsWith('/api/') && url.pathname.includes('/reports')) {
          reportsRequests.push(url.pathname)
        }
      }
      if (event.method === 'Network.webSocketFrameSent') {
        const payload = String(event.params.response?.payloadData ?? '')
        if (payload.includes('reports:project:')) reportsTopics.push(payload)
      }
    })

    try {
      await request('Network.enable', {}, pageSession)
      await request('Target.setAutoAttach', {
        autoAttach: true,
        flatten: true,
        waitForDebuggerOnStart: true,
        filter: [{ type: 'shared_worker', exclude: false }, { exclude: true }],
      })
      await request('Page.navigate', { url: `${base}/p/${project}/reports` }, pageSession)
      await pollFor(async () => {
        const ready = (await request(
          'Runtime.evaluate',
          {
            expression: `Boolean(document.body?.textContent?.includes('Page not found') && window.__cezIdle === true)`,
            returnByValue: true,
          },
          pageSession,
        )).result.value
        return ready === true ? true : undefined
      }, () => 'direct /reports did not settle on Page not found')
      return { healthRequests, reportsRequests, reportsTopics }
    } finally {
      off()
    }
  })
  const notFoundMain = browser.waitForValue<string>(
    `document.querySelector('main')?.textContent ?? ''`,
    (text) => text.includes('Page not found'),
  )
  expect(notFoundMain).toContain('Page not found')
  expect(notFoundMain).toContain('Back to tasks')
  expect(String(browser.evaluate(`document.title`))).not.toContain('Reports')
  expect(observed.healthRequests.length).toBeGreaterThan(0)
  expect(observed.reportsRequests).toEqual([])
  expect(observed.reportsTopics).toEqual([])

  const waitForItemSource = async (
    url: string,
    expectedPaths: readonly string[],
    readySelector: string,
    afterIdle?: () => void,
  ) => {
    await browser.withOwnPage(async ({ sessionId }, request, subscribe) => {
      const answered = new Set<string>()
      const off = subscribe((event) => {
        if (event.sessionId !== sessionId || event.method !== 'Network.responseReceived') return
        const { response } = event.params as { response: { url: string; status: number } }
        if (response.status >= 200 && response.status < 300) {
          answered.add(new URL(response.url).pathname)
        }
      })
      try {
        await request('Network.enable', {}, sessionId)
        browser.goto(url)
        await pollFor(
          () => (expectedPaths.every((path) => answered.has(path)) ? true : undefined),
          () => `timed out waiting for item sources ${expectedPaths.join(', ')}; saw ${[...answered].join(', ')}`,
        )
        settleVisual(browser, readySelector, { idle: true })
        afterIdle?.()
      } finally {
        off()
      }
    })
  }

  // Project settings: General waits for /api/v1/health (settings fields/components) and idle before asserting absence.
  await waitForItemSource(
    `${base}/p/${project}/settings`,
    ['/api/v1/health'],
    '[data-slot="project-facts"]',
  )
  expect(browser.count('[data-slot="project-webhooks"]')).toBe(0)

  // New task form: Execution settings waits for /cockpit/new-task-options and /api/v1/health before asserting absence.
  await waitForItemSource(
    `${base}/p/${project}/new`,
    ['/api/v1/health', `/api/v1/p/${project}/cockpit/new-task-options`],
    '[data-slot="execution-options"]',
    () => {
      if (!browser.count('[data-slot="execution-options"][open]')) {
        browser.click('[data-slot="execution-options"] > summary')
      }
      settleVisual(browser, '[data-slot="autonomous-toggle"]', { idle: true })
    },
  )
  expect(browser.count('[data-slot="notify-webhook-toggle"]')).toBe(0)

  // Task header: waits for /runs/:id/cockpit-items and /api/v1/health before asserting badges and actions are absent
  // (hearsay-tools/squawk#4694).
  await waitForItemSource(
    `${base}/p/${project}/tasks/${seededRunId}`,
    ['/api/v1/health', `/api/v1/p/${project}/runs/${seededRunId}/cockpit-items`],
    '[data-slot="run-header"]',
  )
  expect(browser.count('[data-slot="notifying-status"]')).toBe(0)
  expect(browser.count(`[data-run-id="${seededRunId}"] [data-slot="task-row-notify"]`)).toBe(0)
  browser.click('[data-slot="run-title-row"] [aria-label="Run actions"]')
  settleVisual(browser, '[data-slot="run-actions-menu"] [data-action="task-settings"]', { idle: true })
  expect(browser.count('[data-slot="run-actions-menu"] [data-action^="handoff"]')).toBe(0)
  // The webhook names sit on the first webhook row; with no such row the only row text is the labels.
  expect(browser.evaluate(`document.querySelector('[data-slot="run-actions-menu"]').textContent.includes('Webhook')`)).toBe(false)
  browser.press('Escape')
}, 90_000)

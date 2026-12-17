import { type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
// fixture-server starts: 1

let root: string
let server: ChildProcess
let browser: AgentBrowser
let base: string
let project: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-automations-absent-'))
  const distDir = dirname(squawkCli)
  const emptyFeaturesDir = join(root, 'empty-features')
  const emptyPluginsDir = join(root, 'empty-plugins')
  mkdirSync(emptyFeaturesDir, { recursive: true })
  mkdirSync(emptyPluginsDir, { recursive: true })
  const wrapper = join(root, 'serve-without-automations.mjs')
  writeFileSync(
    wrapper,
    `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(distDir, 'boot.js')).href)};\n`
      + `await bootRuntime({ bundledFeaturesDir: ${JSON.stringify(emptyFeaturesDir)}, pluginsDir: ${JSON.stringify(emptyPluginsDir)} });\n`
      + `await import(${JSON.stringify(pathToFileURL(squawkCli).href)});\n`,
  )
  server = spawnFixtureServer([wrapper, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`e2e-automations-absent-${process.pid}`)
  browser.setViewport(1440, 900)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

it('hides Automations nav link, renders cockpit Not Found on direct /automations*, and returns 404 when the feature is absent', async () => {
  const health = (await fetch(`${base}/api/v1/health`).then((response) => response.json())) as {
    capabilities: Record<string, boolean | undefined>
    plugins: { loaded: Array<{ name: string }> }
  }
  expect(Object.hasOwn(health.capabilities, 'automations')).toBe(false)
  expect(health.plugins.loaded.map((plugin) => plugin.name)).not.toContain('automations')

  expect((await fetch(`${base}/api/v1/automations`)).status).toBe(404)

  browser.goto(`${base}/p/${project}/`)
  browser.waitForFunction(
    `document.querySelector('[data-slot="sidebar"]') !== null`
    + ` && document.querySelector('[data-slot="version-chip"]') !== null`
    // The view rows wait for health and the project list; the version chip shows health only.
    + ` && document.querySelector('[data-slot="view-tabs"] a[aria-current="page"]') !== null`,
  )
  expect(browser.count('[data-slot="sidebar"] a[href$="/automations"]')).toBe(0)
  // Without forge, automations, or reports, the seven remaining views (Needs you, Working, Finished, Git, Skills, Workflows, Settings) are each a labeled row.
  expect(browser.count('[data-slot="view-tabs"] a[data-view-tab]')).toBe(7)

  for (const path of ['/automations', '/automations/new']) {
    browser.goto(`${base}/p/${project}${path}`)
    browser.waitForFunction(`document.body.textContent.includes('Page not found')`)
    const main = browser.text('main')
    expect(main).toContain('Page not found')
    expect(main).toContain('Back to tasks')
    expect(main).not.toContain('Automations are off')
  }
}, 60_000)

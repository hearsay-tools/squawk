import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { applyContrastQaVariant, restoreContrastQaDefaults } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { BAR } from './desktop-bar.testkit'
// fixture-server starts: 1

/**
 * Multi-host cockpit slice S2 (hearsay-tools/squawk#4538): a hosted server started with
 * `hsq serve --no-project` lists zero projects, answers the named 409 on unscoped project routes,
 * renders the cockpit empty state in light and dark mode, and lets the user add a local project.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')

let browser: AgentBrowser
let server: ChildProcess | undefined
let fixtureRoot: string | undefined
let baseUrl: string

beforeAll(() => {
  browser = AgentBrowser.open(`e2e-no-boot-project-${process.pid}`)
  browser.setViewport(1440, 900)
})

// Each test owns its fixture root and server, so a project one test adds is never seen by another.
beforeEach(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'squawk-e2e-no-boot-'))
  const env = fixtureServeEnv(fixtureRoot, { HSQ_REMOTE: '1' })
  // Create a git repository inside the hosted browse root (`~`, which is `.server-home`).
  const demoRepo = join(env.HOME!, 'demo-repo')
  mkdirSync(demoRepo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', demoRepo])
  execFileSync('git', ['-C', demoRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'init'])

  server = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], {
    env,
    stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
}, 90_000)

afterEach(async () => {
  await stopFixtureServer(server)
  server = undefined
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
  fixtureRoot = undefined
})

afterAll(() => {
  browser?.close()
})

describe('hosted server with no boot project', () => {
  it('lists zero projects and answers named 409 on unscoped project routes', async () => {
    const projects = await getJson<{ projects: unknown[]; bootProject: string | null }>(`${baseUrl}/api/v1/projects`)
    expect(projects.projects).toEqual([])
    expect(projects.bootProject).toBeNull()

    const health = await getJson<{ bootProject: string | null; repoRoot: string | null }>(`${baseUrl}/api/v1/health`)
    expect(health.bootProject).toBeNull()
    expect(health.repoRoot).toBeNull()

    const unscopedPost = await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    })
    expect(unscopedPost.status).toBe(409)
    expect(await unscopedPost.json()).toMatchObject({ code: 'no-boot-project' })
  })

  it('shows the empty state in light and dark themes and can add a project', async () => {
    mkdirSync(artifactsDir, { recursive: true })
    browser.goto(`${baseUrl}/`)
    browser.waitForFunction(`document.querySelector('[data-route="no-projects"]') !== null`)
    browser.waitForFunction(`document.querySelector('${BAR} [data-slot="project-switch-name"]')?.textContent === 'All projects'`)

    // Capture light theme empty state.
    applyContrastQaVariant(browser, {
      id: 'desktop-light-comfortable',
      theme: 'light',
      density: 'comfortable',
      viewport: { width: 1440, height: 900 },
    })
    browser.waitForFunction(`document.documentElement.classList.contains('light')`)
    browser.screenshot(`${artifactsDir}/no-boot-project-light.png`)

    // Capture dark theme empty state.
    applyContrastQaVariant(browser, {
      id: 'desktop-dark-comfortable',
      theme: 'dark',
      density: 'comfortable',
      viewport: { width: 1440, height: 900 },
    })
    browser.waitForFunction(`!document.documentElement.classList.contains('light')`)
    browser.screenshot(`${artifactsDir}/no-boot-project-dark.png`)
    restoreContrastQaDefaults(browser)

    // Add a project directly from the empty state's primary CTA.
    browser.click('[data-action="empty-open-local"]')
    browser.waitForFunction(`document.querySelector('[data-slot="add-project-dialog"]') !== null`)
    browser.waitForFunction(
      `Array.from(document.querySelectorAll('[data-slot="fs-dir"]')).some((el) => el.textContent?.includes('demo-repo'))`,
    )
    browser.evaluate(
      `Array.from(document.querySelectorAll('[data-slot="fs-dir"]')).find((el) => el.textContent?.includes('demo-repo'))?.click()`,
    )
    browser.waitForFunction(
      `document.querySelector('[data-slot="add-project-target"]')?.textContent?.includes('demo-repo') === true`,
    )
    browser.click('[data-slot="add-project-confirm"]')

    browser.waitForFunction(
      `location.pathname === '/p/demo-repo/needs-you' && document.querySelector('[data-route="needs-you"]') !== null`,
    )
    browser.waitForFunction(
      `document.querySelector('${BAR} [data-slot="project-switch-name"]')?.textContent?.trim() === 'demo-repo'`,
    )

    const after = await getJson<{ projects: Array<{ id: string }>; bootProject: string | null }>(`${baseUrl}/api/v1/projects`)
    expect(after.bootProject).toBeNull()
    expect(after.projects.map((p) => p.id)).toEqual(['demo-repo'])
  })
})

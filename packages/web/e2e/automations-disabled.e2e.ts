import { type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { BAR, closeGroundMenu, GROUND_MENU, openGroundMenu, waitForHealth } from './desktop-bar.testkit'
// fixture-server starts: 1

let root: string
let server: ChildProcess
let browser: AgentBrowser
let base: string
let project: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-automations-disabled-'))
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root, { HSQ_AUTOMATIONS: '0' }), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`e2e-automations-disabled-${process.pid}`)
  browser.setViewport(1440, 900)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

it('hides automations and refuses its API only with the explicit opt-out', async () => {
  browser.goto(`${base}/p/${project}/automations`)
  browser.waitForFunction(`document.body.textContent.includes('Automations are off')`)
  expect(browser.text('main')).toContain('Unset HSQ_AUTOMATIONS')
  waitForHealth(browser)
  expect(browser.count(`${BAR} a[href$="/automations"]`)).toBe(0)
  openGroundMenu(browser)
  expect(browser.count(`${GROUND_MENU} a[href$="/automations"]`)).toBe(0)
  closeGroundMenu(browser)
  const refused = await fetch(`${base}/api/v1/automations`)
  expect(refused.status).toBe(409)
  expect(((await refused.json()) as { error: string }).error).toContain('unset HSQ_AUTOMATIONS')
}, 60_000)

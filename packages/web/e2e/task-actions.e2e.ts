import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { installTaskActions } from './component-places.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { settleVisual } from './visual-ready'
// fixture-server starts: 1

let root: string
let browser: AgentBrowser
let server: ChildProcess
let task: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-actions-'))
  const env = fixtureServeEnv(root)
  installTaskActions(Home.sandbox(env.HSQ_HOME!).plugins)
  seedRuns(root, [{ id: 'notes', status: RUN_STATUS.done, title: 'Draft task' }])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  const origin = await waitForFixtureServer(server)
  task = `${origin}/p/${await bootProjectId(origin)}/tasks/notes`
  browser = AgentBrowser.open(`task-actions-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { force: true, recursive: true })
})

const trigger = '[aria-label="Run actions"]'
const frame = '[data-slot="plugin-task-dialog"]'

it('dispatches without browser code, then retries a failed module inside the task frame', () => {
  browser.setViewport(1280, 800)
  browser.goto(task)
  browser.click(trigger)
  browser.click('[data-action="publish"]')
  browser.waitForFunction(`document.querySelector('[data-slot="run-title-row"]')?.textContent.includes('Published task')`)
  expect(browser.evaluate(`performance.getEntriesByType('resource').filter(r => r.name.includes('/cockpit/components/')).length`)).toBe(0)
  browser.click(trigger)
  browser.click('[data-action="edit"]')
  settleVisual(browser, `${frame} [role="alert"]`)
  expect(browser.count('[data-slot="run-actions-menu"]')).toBe(0)
  expect(browser.count(`${frame} [data-slot="dialog-close"]`)).toBe(1)
  browser.click(`${frame} [role="alert"] button`)
  settleVisual(browser, '#editor')
  expect(browser.text('#editor')).toBe('Ready notes')
  browser.press('Escape')
  browser.waitForFunction(`!document.querySelector('${frame}')`)
  settleVisual(browser, trigger)
  expect(browser.evaluate(`document.activeElement?.matches('${trigger}')`)).toBe(true)
})

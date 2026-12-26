import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { dismissWithEscape } from './contrast'
import { installTaskActions } from './component-places.testkit'
import { installWatchers } from './component-places-plugin.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { settleVisual } from './visual-ready'
import { listRow } from './desktop-bar.testkit'
// fixture-server starts: 1

let root: string
let browser: AgentBrowser
let server: ChildProcess
let task: string
let api: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-actions-'))
  const env = fixtureServeEnv(root)
  const { plugins } = Home.sandbox(env.HSQ_HOME!)
  installTaskActions(plugins)
  installWatchers(plugins)
  seedRuns(root, [{ id: 'notes', status: RUN_STATUS.review, title: 'Draft task' }, { id: 'updates', status: RUN_STATUS.review }])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  const origin = await waitForFixtureServer(server)
  const project = await bootProjectId(origin)
  task = `${origin}/p/${project}/tasks`
  api = `${origin}/api/v1/p/${project}`
  browser = AgentBrowser.open(`task-actions-${process.pid}`)
  browser.setViewport(1280, 800)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { force: true, recursive: true })
})

const trigger = '[aria-label="Run actions"]'
const frame = '[data-slot="plugin-task-dialog"]'

/** What another client does: name the watchers of the project, or watch one task. */
const put = async (path: string, body: unknown) => {
  const response = await fetch(`${api}/${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`PUT ${path} answered ${response.status}`)
}

/** The tests share one server, and release runs shuffle them: each starts with the same watchers. */
beforeEach(async () => {
  await put('watchers', ['Ana'])
  await put('runs/updates/watch', true)
})

it('dispatches without browser code, then retries a failed module inside the task frame', () => {
  browser.goto(`${task}/notes`)
  browser.click(trigger)
  browser.click('[data-action="publish"]')
  browser.waitForFunction(`!document.querySelector('[data-slot="run-actions-menu"]') && getComputedStyle(document.body).pointerEvents !== 'none'`)
  settleVisual(browser, trigger)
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
  dismissWithEscape(browser, { content: frame, focus: trigger })
  expect(browser.waitForValue(`document.activeElement?.matches('${trigger}') || null`)).toBe(true)
})

it('refreshes the open task menu when another client removes and adds a plugin action', async () => {
  await put('watchers', [])
  browser.goto(`${task}/updates`)
  browser.click(trigger)
  const stop = '[data-action="watch-stop"]'
  const note = '[data-action="watch-note"]'
  settleVisual(browser, stop)
  expect(browser.count(note)).toBe(0)
  await put('watchers', ['Ana'])
  settleVisual(browser, note)
  expect(browser.text(note)).toContain('Ana')
  await put('watchers', [])
  browser.waitForFunction(`!document.querySelector('${note}')`)
  expect(browser.count(stop)).toBe(1)
  expect(browser.count('[data-action="publish"]')).toBe(1)
})

it('keeps the draft but only offers the current payload in an open dialog', async () => {
  browser.goto(`${task}/updates`)
  browser.click(trigger)
  browser.click('[data-action="watch-note"]')
  const dialog = '[data-slot="watch-dialog"]'
  const note = '#watch-text'
  const names = (value: string) => browser.waitForFunction(`document.querySelector('#watch-names')?.textContent === '${value}'`)
  settleVisual(browser, note)
  names('Ana')
  browser.fill(note, 'Preserve this draft')
  await put('watchers', ['Ben'])
  names('Ben')
  expect(browser.evaluate(`document.activeElement?.matches('${note}')`)).toBe(true)
  await put('watchers', [])
  settleVisual(browser, '[data-slot="task-action-unavailable"]')
  expect(browser.evaluate(`document.querySelector('${dialog}').innerText.includes('Ben')`)).toBe(false)
  expect(browser.evaluate(`document.querySelector('#watch-send')?.checkVisibility()`)).toBe(false)
  await put('watchers', ['Ana'])
  settleVisual(browser, note)
  names('Ana')
  expect(browser.evaluate(`document.querySelector('${note}').value`)).toBe('Preserve this draft')
  dismissWithEscape(browser, { content: dialog, focus: trigger })
})

it('removes and adds the badge and the task list mark of a plugin with no reload', async () => {
  browser.setViewport(1440, 900)
  browser.goto(`${task}/updates`)
  const badge = '[data-slot="run-title-row"] [data-slot="watch-status"]'
  const mark = `${listRow('updates')} [data-slot="task-row-watch"]`
  settleVisual(browser, badge)
  settleVisual(browser, `${mark}[aria-label="Watched task"]`)
  settleVisual(browser, listRow('notes'))
  expect(browser.count(`${listRow('notes')} [data-slot="task-row-watch"]`)).toBe(0)
  browser.evaluate('window.__noReload = true')
  browser.click(trigger)
  browser.click('[data-action="watch-stop"]')
  browser.waitForFunction(`!document.querySelector('${badge}') && !document.querySelector('${mark}')`)
  await put('runs/updates/watch', true)
  settleVisual(browser, badge)
  settleVisual(browser, mark)
  expect(browser.evaluate('window.__noReload')).toBe(true)
})

import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { dismissWithEscape } from './contrast'
import { installTaskActions } from './component-places.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { settleVisual } from './visual-ready'
// fixture-server starts: 1

let root: string
let browser: AgentBrowser
let server: ChildProcess
let task: string
let hooks: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-actions-'))
  const env = fixtureServeEnv(root)
  installTaskActions(Home.sandbox(env.HSQ_HOME!).plugins)
  seedRuns(root, [{ id: 'notes', status: RUN_STATUS.done, title: 'Draft task' }, { id: 'updates', status: RUN_STATUS.done, pluginOptions: { webhooks: true } }])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  const origin = await waitForFixtureServer(server)
  const project = await bootProjectId(origin)
  task = `${origin}/p/${project}/tasks`
  hooks = `${origin}/api/v1/projects/${project}/webhooks`
  browser = AgentBrowser.open(`task-actions-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { force: true, recursive: true })
})

const trigger = '[aria-label="Run actions"]'
const frame = '[data-slot="plugin-task-dialog"]'

/** Removes every webhook of the project. Shuffled runs reorder the tests on one server, so each
 *  test that reads destinations starts from none and deletes the ones it adds. */
const withoutWebhooks = async () => {
  const listed = await fetch(hooks)
  if (!listed.ok) throw new Error(`webhook GET answered ${listed.status}`)
  const { webhooks } = await listed.json() as { webhooks: Array<{ id: string }> }
  for (const webhook of webhooks) {
    const removed = await fetch(`${hooks}/${webhook.id}`, { method: 'DELETE' })
    if (!removed.ok) throw new Error(`webhook DELETE answered ${removed.status}`)
  }
}

it('dispatches without browser code, then retries a failed module inside the task frame', () => {
  browser.setViewport(1280, 800)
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

it('refreshes the open task menu when another client adds and removes a destination', async () => {
  await withoutWebhooks()
  browser.goto(`${task}/updates`)
  browser.click(trigger)
  const stop = '[data-action="handoff-stop"]'
  const note = '[data-action="handoff-note"]'
  settleVisual(browser, stop)
  expect(browser.count(note)).toBe(0)
  const added = await fetch(hooks, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Team bot', url: 'https://bot.example/hook', tasks: true }),
  })
  expect(added.ok).toBe(true)
  const { webhook } = await added.json() as { webhook: { id: string } }
  settleVisual(browser, note)
  expect(browser.text(note)).toContain('Team bot')
  expect((await fetch(`${hooks}/${webhook.id}`, { method: 'DELETE' })).ok).toBe(true)
  browser.waitForFunction(`!document.querySelector('${note}')`)
  expect(browser.count(stop)).toBe(1)
  expect(browser.count('[data-action="publish"]')).toBe(1)
})

it('keeps the draft but only offers the current recipients in an open dialog', async () => {
  await withoutWebhooks()
  const headers = { 'content-type': 'application/json' }
  const create = async () => {
    const body = JSON.stringify({ name: 'Team bot', url: 'https://bot.example/hook', tasks: true })
    const response = await fetch(hooks, { method: 'POST', headers, body })
    expect(response.ok).toBe(true)
    const { webhook } = await response.json() as { webhook: { id: string } }
    return `${hooks}/${webhook.id}`
  }
  const url = await create()
  browser.goto(`${task}/updates`)
  browser.click(trigger)
  browser.click('[data-action="handoff-note"]')
  const note = '[data-slot="handoff-note"]'
  const destination = '[data-webhook-destination]'
  settleVisual(browser, note)
  browser.fill(note, 'Preserve this draft')
  const body = JSON.stringify({ name: 'Ops pager', url: 'https://ops.example/page' })
  expect((await fetch(url, { method: 'PATCH', headers, body })).ok).toBe(true)
  browser.waitForFunction(`document.querySelector('${destination}')?.title.includes('ops.example/page')`)
  expect(browser.text(destination)).toContain('Ops pager')
  expect(browser.text(destination)).not.toContain('Team bot')
  expect(browser.evaluate(`document.activeElement?.matches('${note}')`)).toBe(true)
  expect((await fetch(url, { method: 'DELETE' })).ok).toBe(true)
  settleVisual(browser, '[data-slot="task-action-unavailable"]')
  expect(browser.evaluate(`document.querySelector('[data-slot="handoff-dialog"]').innerText.includes('Ops pager')`)).toBe(false)
  expect(browser.evaluate(`document.querySelector('[data-action="handoff-submit"]')?.checkVisibility()`)).toBe(false)
  const restored = await create()
  settleVisual(browser, note)
  expect(browser.text(destination)).toContain('Team bot')
  expect(browser.evaluate(`document.querySelector('${note}').value`)).toBe('Preserve this draft')
  dismissWithEscape(browser, { content: '[data-slot="handoff-dialog"]', focus: trigger })
  expect((await fetch(restored, { method: 'DELETE' })).ok).toBe(true)
})

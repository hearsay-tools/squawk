import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { BAR_NEW_TASK, waitForBar } from './desktop-bar.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pathShown } from './route-shown'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

// The New task panel beside the page (.ai/specs/2026-12-27-hangar-intake-new-task.md §7): what only a
// real browser shows. The rules of the history entry are in src/lib/new-task-panel.test.tsx, and what
// the form keeps is in src/components/new-task-panel.test.tsx.
let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let settings: string

const panel = '[data-slot="new-task-panel"]'
const prompt = `${panel} textarea`
const close = `${panel} [aria-label="Close"]`
const attachment = `${panel} [aria-label="Remove notes.txt"]`

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-new-task-panel-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# new-task panel e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  settings = `/p/${await bootProjectId(baseUrl)}/settings`
  browser = AgentBrowser.open(`new-task-panel-${process.pid}`)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

// Low, so that the settings page scrolls.
beforeEach(() => {
  browser.setViewport(1440, 600)
  browser.goto(`${baseUrl}${settings}`)
  waitForBar(browser)
})

const waitForPanel = (open: boolean) => browser.waitForFunction(`(document.querySelector('${panel}') !== null) === ${open}`)
const promptFocused = () => browser.waitForFunction(`document.activeElement === document.querySelector('${prompt}') && !document.activeElement.disabled`)

function openPanel() {
  browser.click(BAR_NEW_TASK)
  promptFocused()
}

function fill(text: string) {
  browser.fill(prompt, text)
  browser.evaluate(`(() => {
    const files = new DataTransfer();
    files.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    const input = document.querySelector('${panel} input[type="file"]');
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  browser.waitForFunction(`document.querySelector('${attachment}') !== null`)
}

const content = () => browser.evaluate(`[document.querySelector('${prompt}').value, document.querySelector('${attachment}') !== null]`)

it('the page beside the panel scrolls, its text can be selected and its links work', async () => {
  openPanel()
  fill('Fix the header')
  const place = waitForSettledSample(browser, `(() => {
    const main = document.querySelector('[data-slot="main"]');
    const title = main.querySelector('h1').getBoundingClientRect();
    const box = main.getBoundingClientRect();
    return { x: title.left + 2, y: title.top + title.height / 2, right: title.left + 90, scrolls: main.scrollHeight > main.clientHeight,
      beside: box.right <= document.querySelector('${panel}').getBoundingClientRect().left + 1, sideways: document.documentElement.scrollWidth > innerWidth || main.scrollWidth > main.clientWidth };
  })()`) as { x: number; y: number; right: number; scrolls: boolean; beside: boolean; sideways: boolean }
  expect(place).toMatchObject({ scrolls: true, beside: true, sideways: false })

  browser.dragTo({ x: Math.round(place.x), y: Math.round(place.y) }, { x: Math.round(place.right), y: Math.round(place.y) })
  browser.waitForFunction(`getSelection().toString().trim().length > 2 && document.querySelector('[data-slot="main"]').contains(getSelection().anchorNode)`)

  await browser.wheelAt(Math.round(place.x), 400, 200)
  browser.waitForFunction(`document.querySelector('[data-slot="main"]').scrollTop > 0`)

  browser.click('[data-slot="settings-global-link"]')
  pathShown(browser, '/settings/global/appearance')
  expect(content()).toEqual(['Fix the header', true])
})

it('X, Escape and Back close it, the content stays, and the focus goes back', () => {
  openPanel()
  fill('Fix the header')
  browser.press('Escape')
  waitForPanel(false)
  browser.waitForFunction(`document.activeElement === document.querySelector('${BAR_NEW_TASK}')`)
  openPanel()
  expect(content()).toEqual(['Fix the header', true])
  browser.click(close)
  waitForPanel(false)
  openPanel()
  expect(content()).toEqual(['Fix the header', true])
  browser.evaluate('history.back()')
  waitForPanel(false)
  pathShown(browser, settings)
})

it('after a reload the panel and its text are there, and X and then Back go one step each', () => {
  browser.click(`[data-slot="main"] a[href="${settings}/worktrees"]`)
  pathShown(browser, `${settings}/worktrees`)
  openPanel()
  fill('Fix the header')
  browser.evaluate('location.reload()')
  // The new document has the text and not the file.
  browser.waitForFunction(`document.querySelector('${prompt}')?.value === 'Fix the header' && document.querySelector('${attachment}') === null`)
  waitForBar(browser)
  browser.click(close)
  waitForPanel(false)
  pathShown(browser, `${settings}/worktrees`)
  browser.evaluate('history.back()')
  pathShown(browser, settings)
  waitForPanel(false)
})

it('Escape in an open menu of the form closes only the menu', () => {
  openPanel()
  browser.click(`${panel} [data-slot="source-pill"]`)
  browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]') !== null`)
  browser.waitForFunction(`document.activeElement.dataset.slot === 'command-input'`)
  browser.press('Escape')
  browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]') === null`)
  waitForPanel(true)
})

it.each([[1024, 768], [390, 844]])('at %i px it is a dialog over a page that is out of use', (width, height) => {
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}${settings.replace('/settings', '/finished')}`)
  browser.click(width === 390 ? '[data-slot="new-task-inline"]' : BAR_NEW_TASK)
  promptFocused()
  const shown = waitForSettledSample(browser, `(() => {
    const panel = document.querySelector('${panel}'), box = panel.getBoundingClientRect(), main = document.querySelector('[data-slot="main"]');
    return { role: panel.getAttribute('role'), inert: main.closest('[inert]') !== null, right: Math.round(box.right), width: Math.round(box.width), sideways: document.documentElement.scrollWidth > innerWidth };
  })()`)
  expect(shown).toEqual({ role: 'dialog', inert: true, right: width, width: Math.min(640, width), sideways: false })
  browser.press('Escape')
  waitForPanel(false)
})

it('Start closes the panel, the page stays, and the notice opens the task', async () => {
  openPanel()
  browser.fill(prompt, 'Tell me what the README says.')
  browser.click(`${panel} [aria-label="Start task"]`)
  waitForPanel(false)
  pathShown(browser, settings)
  browser.click('[data-slot="toast"] [data-slot="toast-action"]')
  const id = pathShown(browser, path => path.includes('/tasks/')).split('/').pop() ?? ''
  expect((await getJson<{ task: string }>(`${baseUrl}/api/v1/runs/${id}`)).task).toBe('Tell me what the README says.')
}, 90_000)

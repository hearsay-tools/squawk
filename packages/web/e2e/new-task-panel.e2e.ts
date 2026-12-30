import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { dismissWithEscape } from './contrast'
import { clickStartTask } from './control-ready'
import { BAR_NEW_TASK, NEW_TASK_PANEL as panel, waitForBar } from './desktop-bar.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { openItemPanel, openSourceMenu, PANEL_PROMPT as prompt, waitForPanel as waitForPanelOf, waitForPanelPrompt } from './new-task-panel.testkit'
import { pathShown } from './route-shown'
import { seedRuns } from './seed-runs'
import { clickInView, settleVisual, waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

// The New task panel beside the page (.ai/specs/2026-12-27-hangar-intake-new-task.md §7): what only a
// real browser shows. The rules of the history entry are in src/lib/new-task-panel.test.tsx, and what
// the form keeps is in src/components/new-task-panel.test.tsx.
let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let project: string
let settings: string

/** The items of the dry-run forge. The tests share one server and run in any order: a started item
 *  shows "Open task" from then on, so each item has one test that starts it, or none. */
const ISSUE = 142
const ROW_ISSUE = 139
const UNSTARTED_ISSUE = 135
const PR = 128
const UNSTARTED_PR = 124
const REPORT_TASK = randomUUID()
const close = `${panel} [aria-label="Close"]`
const attachment = `${panel} [aria-label="Remove notes.txt"]`

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-new-task-panel-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# new-task panel e2e fixture repo\n', 'utf8')
  writeFileSync(join(dataRoot, 'report.html'), '<!doctype html><title>Report</title><h1>Quarterly results</h1>', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  git('remote', 'add', 'origin', 'git@github.com:mock/repo.git')
  mkdirSync(join(dataRoot, '.ai/squawk'), { recursive: true })
  seedRuns(dataRoot, [makeRunRecord({ id: REPORT_TASK, task: 'Write the report.', title: 'Write the report', status: RUN_STATUS.done })])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  project = `/p/${await bootProjectId(baseUrl)}`
  settings = `${project}/settings`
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

const waitForPanel = (open: boolean) => waitForPanelOf(browser, open)
const promptFocused = () => waitForPanelPrompt(browser)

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
  openSourceMenu(browser)
  const source = `${panel} [data-slot="source-pill"]`
  dismissWithEscape(browser, { content: '[data-slot="source-menu"]', focus: source })
  // Hold past the panel's 500 ms fallback for a history step the browser dropped.
  browser.waitForStable(`document.querySelector('${source}') === document.activeElement`, { holdMs: 600 })
})

function openAtWidth(width: number) {
  browser.setViewport(width, 640)
  browser.goto(`${baseUrl}${project}/finished`)
  browser.click(width < 768 ? '[data-slot="new-task-inline"]' : BAR_NEW_TASK)
  promptFocused()
}

it.each([1280, 767, 360])('AgentOptions shows Runner, Model, Effort in reading order at %i px', (width) => {
  openAtWidth(width)
  const group = `${panel} [data-slot="agent-options"]`
  type Box = { left: number; right: number; top: number; bottom: number }
  const [runner, model, effort] = waitForSettledSample<[Box, Box, Box]>(browser, `(() => {
    const group = document.querySelector('${group}');
    if (!group || group.getAttribute('aria-busy') === 'true') return null;
    const pills = ['runner', 'model', 'effort'].map(name => group.querySelector('[data-slot="' + name + '-pill"]'));
    if (!pills.every(pill => pill?.checkVisibility())) return null;
    return pills.map(pill => pill.getBoundingClientRect().toJSON());
  })()`)
  for (const [first, next] of [[runner, model], [model, effort]] as const) {
    if (width < 768) {
      expect(next.top).toBeGreaterThanOrEqual(first.bottom)
      expect(next.left).toBeCloseTo(first.left, 0)
    } else {
      expect(next.left).toBeGreaterThanOrEqual(first.right)
      expect(next.top).toBeCloseTo(first.top, 0)
    }
  }
})

it('Start scrolls into view above an overlay keyboard on a phone', () => {
  openAtWidth(390)
  const button = `${panel} [aria-label="Start task"]`
  browser.fill(prompt, 'Run on a phone')
  try {
    browser.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: innerHeight - 336 });
      visualViewport.dispatchEvent(new Event('resize'))`)
    settleVisual(browser, panel, { idle: true })
    browser.evaluate(`document.querySelector('${button}').scrollIntoView({ block: 'end' })`)
    const shown = waitForSettledSample(browser, `(() => {
      const button = document.querySelector('${button}');
      const box = button.getBoundingClientRect();
      return { aboveKeys: box.top >= 0 && box.bottom <= visualViewport.height,
        reachable: button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)) };
    })()`)
    expect(shown).toEqual({ aboveKeys: true, reachable: true })
  } finally {
    browser.evaluate(`delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))`)
  }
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
  start()
  pathShown(browser, settings)
  browser.click('[data-slot="toast"] [data-slot="toast-action"]')
  const id = pathShown(browser, path => path.includes('/tasks/')).split('/').pop() ?? ''
  expect((await getJson<{ task: string }>(`${baseUrl}/api/v1/runs/${id}`)).task).toBe('Tell me what the README says.')
}, 90_000)

it('Start while the workflows load waits, a change cancels it, and the next one starts one task', async () => {
  const button = `${panel} [aria-label="Start task"]`
  const waiting = `document.querySelector('${button}')?.getAttribute('aria-disabled') === 'true'`
  const starts = () => browser.evaluate('window.heldStarts')
  browser.evaluate(`(() => {
    const fetch = window.fetch;
    const released = new Promise(resolve => { window.releaseWorkflows = resolve });
    window.heldStarts = 0;
    window.fetch = async (input, init) => {
      if (init?.method === 'POST' && String(input).endsWith('/runs')) window.heldStarts++;
      if (String(input).endsWith('/workflows')) await released;
      return fetch(input, init);
    };
  })()`)
  openPanel()
  browser.fill(prompt, 'Tell me what the README says.')
  browser.click(button)
  browser.waitForFunction(waiting)
  browser.fill(prompt, 'Name the title of the README.')
  browser.waitForFunction(`!(${waiting}) && document.querySelector('${panel} [data-slot="composer-status"]').textContent.includes('the form changed')`)
  browser.click(button)
  browser.waitForFunction(waiting)
  expect(starts()).toBe(0)
  browser.evaluate('window.releaseWorkflows()')
  waitForPanel(false)
  browser.click('[data-slot="toast"] [data-slot="toast-action"]')
  const id = pathShown(browser, path => path.includes('/tasks/')).split('/').pop() ?? ''
  expect((await getJson<{ task: string }>(`${baseUrl}/api/v1/runs/${id}`)).task).toBe('Name the title of the README.')
  expect(starts()).toBe(1)
}, 90_000)

const openTask = (place: 'header' | 'row') => `[data-action="gh-${place}-view-task"]`
const start = () => {
  clickStartTask(browser, panel)
  waitForPanel(false)
}
/** The task that the shown item links to. It is running, or it is already over. */
const linkedTask = async (place: 'header' | 'row', row = '') => {
  const id = browser.waitForValue<string>(`document.querySelector('${row}${openTask(place)}')?.getAttribute('href').split('/').pop()`)
  return getJson<{ id: string; task: string; issueNumber?: number }>(`${baseUrl}/api/v1/runs/${id}`)
}

it('Intake follows the panel entry across reload and Back, and J/K work beside the panel, not inside it', () => {
  const search = `?filter=all&q=${UNSTARTED_ISSUE}`
  const row = (n: number) => `[data-slot="gh-row"][data-number="${n}"]`
  const action = (n: number) => `${row(n)} + [data-slot="gh-row-actions"] [data-action="gh-row-start"]`
  // Press once. Repeating a movement could skip the row whose focus we need to measure.
  const waitForRowFocus = (n: number) => browser.waitForFunction(`document.activeElement === document.querySelector('${row(n)}')`)
  const expectFocus = (selector: string) => {
    expect(waitForSettledSample(browser, `document.activeElement === document.querySelector('${selector}')`)).toBe(true)
  }
  const onTab = (name: string) => browser.waitForFunction(`document.querySelector('[data-slot="gh-tabs"] a[aria-current="page"]')?.textContent.startsWith('${name}')`)
  const split = () => {
    waitForPanel(false)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-preview"] ${row(UNSTARTED_PR)}') !== null && document.querySelector('${action(UNSTARTED_ISSUE)}')?.disabled === false`)
    expect(browser.evaluate('location.search')).toBe(search)
    expect(browser.evaluate(`document.querySelector('[data-slot="gh-search"]').value`)).toBe(String(UNSTARTED_ISSUE))
  }
  browser.goto(`${baseUrl}${project}/github${search}`)
  split()
  // The dry-run draft has failing checks. Enter on its button opens the panel, not the detail.
  browser.waitForFunction(`document.querySelector('${action(UNSTARTED_PR)}')?.disabled === false`)
  browser.evaluate(`document.querySelector('${action(UNSTARTED_PR)}').focus()`)
  browser.press('Enter')
  promptFocused()
  onTab('Pull requests')
  browser.press('j')
  expectFocus(prompt)
  browser.evaluate(`document.querySelector('${close}').focus()`)
  browser.press('k')
  expectFocus(close)
  browser.evaluate(`document.querySelector('${row(PR)}').focus()`)
  browser.press('Shift+j')
  expectFocus(row(PR))
  browser.press('j')
  waitForRowFocus(UNSTARTED_PR)
  browser.press('k')
  waitForRowFocus(PR)
  browser.evaluate(`document.documentElement.dataset.beforeReload = 'yes'; location.reload()`)
  browser.waitForFunction(`!document.documentElement.dataset.beforeReload`)
  waitForPanel(true)
  onTab('Pull requests')
  expect(browser.evaluate(`document.querySelector('[data-slot="gh-search"]').value`)).toBe('')
  browser.click(close)
  split()
  clickInView(browser, action(UNSTARTED_ISSUE))
  promptFocused()
  onTab('Issues')
  browser.evaluate('history.back()')
  split()
  openPanel()
  onTab('Issues')
  browser.press('Escape')
  split()
}, 90_000)

it('the issue page scrolls beside the panel, and a task that starts there shows on the issue', async () => {
  browser.setViewport(1440, 500)
  browser.goto(`${baseUrl}${project}/github/issues/${ISSUE}`)
  browser.waitForFunction(`document.querySelector('[data-slot="gh-thread"]') !== null`)
  openItemPanel(browser)
  const place = waitForSettledSample<{ x: number; scrolls: boolean; beside: boolean }>(browser, `(() => {
    const main = document.querySelector('[data-slot="main"]'), box = main.getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), scrolls: main.scrollHeight > main.clientHeight, beside: box.right <= document.querySelector('${panel}').getBoundingClientRect().left + 1 };
  })()`)
  expect(place).toMatchObject({ scrolls: true, beside: true })
  await browser.wheelAt(place.x, 300, 200)
  browser.waitForFunction(`document.querySelector('[data-slot="main"]').scrollTop > 0`)
  // To look at an item or to open its panel starts nothing.
  expect(browser.count(openTask('header'))).toBe(0)

  browser.fill(prompt, 'Keep the session after a reload.')
  start()
  pathShown(browser, `${project}/github/issues/${ISSUE}`)
  const task = await linkedTask('header')
  expect(task.issueNumber).toBe(ISSUE)
  expect(task.task).toContain('Keep the session after a reload.')
  expect(task.task).toContain(`https://github.com/mock/repo/issues/${ISSUE}`)

  browser.goto(`${baseUrl}${project}/github?filter=all`)
  const row = `[data-slot="gh-row"][data-number="${ISSUE}"]`
  browser.waitForFunction(`document.querySelector('${row}') !== null`)
  expect((await linkedTask('row', `${row} + [data-slot="gh-row-actions"] `)).id).toBe(task.id)
}, 90_000)

it('a start from an issue row keeps the list and links that row to the new task', async () => {
  const actions = `[data-slot="gh-row"][data-number="${ROW_ISSUE}"] + [data-slot="gh-row-actions"] `
  browser.goto(`${baseUrl}${project}/github`)
  clickInView(browser, `${actions}[data-action="gh-row-start"]`)
  promptFocused()
  pathShown(browser, `${project}/github`)
  browser.fill(prompt, 'Work on the issue from Intake.')
  start()
  pathShown(browser, `${project}/github`)
  const task = await linkedTask('row', actions)
  expect(task.issueNumber).toBe(ROW_ISSUE)
  expect(task.task).toContain('Work on the issue from Intake.')
}, 90_000)

it('a task that starts from a pull request has the link to it, and its page links to the task', async () => {
  browser.goto(`${baseUrl}${project}/github/prs/${PR}`)
  openItemPanel(browser)
  browser.fill(prompt, 'Make the test stable.')
  start()
  const { task } = await linkedTask('header')
  expect(task).toContain('Make the test stable.')
  expect(task).toContain(`https://github.com/mock/repo/pull/${PR}`)
  pathShown(browser, `${project}/github/prs/${PR}`)
}, 90_000)

it.each([390, 700])('at %i px it stands above the full-screen report page', (width) => {
  browser.setViewport(width, 844)
  browser.goto(`${baseUrl}${project}/tasks/${REPORT_TASK}/report?path=report.html`)
  browser.waitForFunction(`document.querySelector('[data-slot="html-report-frame"]') !== null && window.__cezIdle === true`)
  browser.press('c')
  promptFocused()
  // A hit test skips what is inert, and the page below the dialog is: read it with all in use.
  const top = waitForSettledSample<{ reader: string; hits: boolean[] }>(browser, `(() => {
    const panel = document.querySelector('${panel}'), box = panel.getBoundingClientRect();
    const off = [...document.querySelectorAll('[inert]')];
    for (const element of off) element.removeAttribute('inert');
    const at = (x, y) => panel.contains(document.elementFromPoint(x, y));
    const hits = [0.02, 0.5, 0.98].flatMap(y => [0.02, 0.5, 0.98].map(x => at(box.left + box.width * x, box.top + box.height * y)));
    for (const element of off) element.setAttribute('inert', '');
    return { reader: getComputedStyle(document.querySelector('[data-route="task-report"]')).position, hits };
  })()`)
  expect(top).toEqual({ reader: 'fixed', hits: Array(9).fill(true) })
  browser.press('Escape')
  waitForPanel(false)
})

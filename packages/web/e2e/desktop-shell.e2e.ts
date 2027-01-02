import { execFileSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { BAR, BAR_NEW_TASK, BAR_SWITCH, closeGroundMenu, GROUND_BUTTON, GROUND_MENU, goToGround, listRow, NEW_TASK_PANEL, openGroundMenu, openSwitchPanel, station, storeTaskList, SWITCH_PANEL, switchRow, TASK_LIST } from './desktop-bar.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { dismissWithEscape } from './contrast'
import { closeSheet, GROUND_SHEET, openGroundSheet, openSwitchSheet, SWITCH_SHEET } from './phone-sheets.testkit'
import { pollFor } from './poll'
import { pathShown } from './route-shown'
import { seedRuns } from './seed-runs'
import { waitForSettledSample, waitForVisibleTransitions } from './visual-ready'
// fixture-server starts: 2

/**
 * The four stations shell in the browser (.ai/specs/2026-12-18-four-stations-shell.md, "Done when").
 * One project has three decisions and an unread failure, one has nothing that asks for the user, a
 * third has both kinds elsewhere, and a saved host is offline with its project list saved: the
 * fullest bar there is.
 */
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/desktop-shell')
const BUSY = 'parcel-pilot'
const CALM = 'quiet-harbor'
const FACTS = '[data-slot="run-activity-dock"][data-presentation="column"]'
const ACTIVITY = '[data-slot="run-activity-trigger"]'
const OPEN_TASK = 'parcel-open'
// real-clock: the server and the browser render ages against their own clocks, and every date is an offset from now.
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString()
/** Two days: the bar and the project switch read the clock at different times, and both must show `2d`. */
const STABLE_AGE_MINUTES = 2 * 1440
const record = (id: string, title: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}) =>
  ({ id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude', status, createdAt: ago(180), tokensUsed: 0, archived: false, steps: [], ...extra } satisfies Partial<RunRecord>)
/** The thread offers a reply only to a task with a session to resume. */
const WITH_SESSION: RunRecord['steps'][number] = {
  id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, startedAt: ago(20), finishedAt: ago(2), sessionId: 'parcel-session',
}
const waitsForTimer = (): Partial<RunRecord> => ({
  waits: [{
    id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: ago(9), phase: WAIT_PHASE.open,
    turnId: 'turn-1', deadline: ago(-90), seconds: 5400, note: 'Checks run',
  }],
})

const PLUGIN = `export default function setup(api) {
  for (const [id, scope, label] of [['notes', 'project', 'Notes'], ['fleet', 'workspace', 'Fleet']]) {
    api.registerCockpitScreen({ id, scope, title: label, route: '/' + id, entryPath: import.meta.dirname + '/screen.mjs' })
    api.registerCockpitNavigation({ id, scope, icon: 'file-text', order: 75, label, target: { kind: 'page', path: '/' + id } })
  }
}`

let root: string
let main: ChildProcess | undefined
let remote: ChildProcess | undefined
let base: string
let browser: AgentBrowser
let ids: Record<string, string>

async function post(url: string, body: unknown): Promise<Response> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`)
  return response
}

/** A Git repository named `name` in `parent`, with its tasks. */
function repository(parent: string, name: string, runs: Parameters<typeof seedRuns>[1] = []): string {
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  initFixtureGitRepo(dir, name)
  seedRuns(dir, runs)
  return dir
}

const register = async (origin: string, dir: string) =>
  ((await (await post(`${origin}/api/v1/projects`, { root: dir })).json()) as { project: { id: string } }).project.id

/** The config the fake `ssh` reads, and a server for it to reach. */
async function startRemote(downFile: string): Promise<{ port: number; config: string }> {
  const data = join(root, 'remote')
  mkdirSync(data)
  const env = fixtureServeEnv(data, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
  const repo = repository(join(env.HOME!, 'projects'), 'night-harvest')
  remote = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  const origin = await waitForFixtureServer(remote)
  await register(origin, repo)
  const identity = await getJson<{ installId: string; version: string }>(`${origin}/api/v1/workspace/identity`)
  const port = Number(new URL(origin).port)
  const config = join(root, 'fake-ssh.json')
  writeFileSync(config, JSON.stringify({
    remotePort: port, remotePid: remote.pid, remoteInstallId: identity.installId, remoteVersion: identity.version, remoteHome: env.HSQ_HOME, downFile,
  }))
  return { port, config }
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cezar-e2e-desktop-shell-')))
  mkdirSync(artifacts, { recursive: true })
  const busy = repository(root, BUSY, [
    record('parcel-asks', 'Fix the flaky address validator test', RUN_STATUS.review, { createdAt: ago(STABLE_AGE_MINUTES), finishedAt: ago(STABLE_AGE_MINUTES) }),
    record('parcel-review', 'Add retry to the label printer client', RUN_STATUS.review, { finishedAt: ago(6) }),
    record(OPEN_TASK, 'Make the receipt parser faster on multi-page invoices', RUN_STATUS.review, { finishedAt: ago(2), branch: 'perf/receipt-parser', steps: [WITH_SESSION] }),
    record('parcel-holds', 'Upgrade the queue library', RUN_STATUS.waiting, waitsForTimer()),
    record('parcel-failed', 'Remove the old carrier adapter', RUN_STATUS.failed, { finishedAt: ago(31), error: 'boom' }),
    record('parcel-done', 'Write the tracking page copy', RUN_STATUS.done, { finishedAt: ago(75) }),
  ])
  execFileSync('git', ['-C', busy, 'remote', 'add', 'origin', 'https://github.com/example/parcel-pilot.git'])
  const others = [
    repository(root, CALM, [record('calm-done', 'Tidy the harbour map', RUN_STATUS.done, { finishedAt: ago(300), seenAt: ago(200) })]),
    repository(root, 'route-atlas', [
      record('atlas-review', 'Draw the coast lines', RUN_STATUS.review, { finishedAt: ago(20) }),
      record('atlas-failed', 'Import the port list', RUN_STATUS.failed, { finishedAt: ago(50), error: 'boom' }),
    ]),
  ]

  const downFile = join(root, 'tunnel-down')
  const { port, config } = await startRemote(downFile)
  const bin = join(root, 'bin')
  writeFakeSshBinary(bin, config)
  const env = fixtureServeEnv(busy, { HSQ_AUTONAME: '0' })
  env.PATH = `${bin}:${env.PATH ?? ''}`
  const plugin = join(Home.sandbox(env.HSQ_HOME!).plugins, 'stations')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(join(plugin, 'index.mjs'), PLUGIN)
  writeFileSync(join(plugin, 'screen.mjs'), 'export default function Screen() { return null }\n')
  main = spawnFixtureServer([squawkCli, 'serve', '--repo', busy, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  base = await waitForFixtureServer(main)
  for (const dir of others) await register(base, dir)
  const { projects } = await getJson<{ projects: { id: string; name: string }[] }>(`${base}/api/v1/projects`)
  ids = Object.fromEntries(projects.map((project) => [project.name, project.id]))

  await post(`${base}/api/v1/hosts`, { id: 'night-owl', label: 'Night Owl', sshAlias: 'night-owl-ssh', port })
  await waitForHostState(base, 'night-owl', 'connected')
  // The server saves the project list it reads while the host answers.
  await getJson(`${base}/api/v1/hosts/projects`)
  writeFileSync(downFile, '')
  await waitForHostState(base, 'night-owl', 'unreachable')
  browser = AgentBrowser.open(`desktop-shell-${process.pid}`)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(main)
  await stopFixtureServer(remote)
  if (root) rmSync(root, { recursive: true, force: true })
})

const pagePath = (project: string, page: string) => `/p/${ids[project]}/${page}`
/** Every fact of the fullest bar has arrived: the counts, the other projects and the host. */
const FULL = `document.querySelector('${station('needs-you')} [data-slot="station-age"]') && document.querySelector('${station('finished')} [data-slot="station-count"]')
  && document.querySelector('${station('github')}') && document.querySelector('${BAR} [data-slot="elsewhere-chip"]') && document.querySelector('${BAR} [data-slot="host-chip"]')`

function open(path: string, width = 1440, height = 900): void {
  browser.setViewport(width, height)
  browser.goto(`${base}${path}`)
  browser.waitForFunction('window.__cezIdle === true')
}

/** Opens the thread with the stored choice of its task list. Storage needs a page of the cockpit first. */
function openThread(list: 'open' | 'closed', width: number): void {
  open(pagePath(BUSY, 'needs-you'), width)
  storeTaskList(browser, list)
  open(pagePath(BUSY, `tasks/${OPEN_TASK}`), width)
}

describe('a station key in a thread', () => {
  it('leaves with an image attached to the reply, and the image is there on return', () => {
    openThread('open', 1440)
    const input = '[data-slot="composer"] textarea'
    const images = `document.querySelectorAll('[data-slot="composer-thumbs"] button').length`
    browser.waitForFunction(`document.querySelector('${input}') !== null`)
    browser.evaluate(`(() => {
      const files = new DataTransfer()
      files.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }))
      const field = document.querySelector('${input}')
      field.focus()
      field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: files }))
    })()`)
    browser.waitForFunction(`${images} === 1`)
    browser.evaluate('document.activeElement.blur()')
    browser.press('2')
    pathShown(browser, pagePath(BUSY, 'working'))
    browser.evaluate('history.back()')
    pathShown(browser, pagePath(BUSY, `tasks/${OPEN_TASK}`))
    browser.waitForFunction(`${images} === 1`)
    browser.evaluate(`localStorage.removeItem('cez-thread-task-list')`)
  })
})

describe('a station key after a search', () => {
  it('leaves the list: a search is nothing to lose', () => {
    open(pagePath(BUSY, 'finished'))
    const search = '[aria-label="Search tasks"]'
    browser.waitForFunction(`document.querySelector('${search}') !== null`)
    browser.fill(search, 'tracking')
    browser.waitForFunction(`document.querySelector('[data-slot="task-search-clear"]') !== null`)
    browser.evaluate('document.activeElement.blur()')
    browser.press('2')
    pathShown(browser, pagePath(BUSY, 'working'))
  })
})

describe('the edge line in a thread', () => {
  it('shows on the left edge in the thread of a task that needs the user, though Tower is underlined', () => {
    openThread('open', 1440)
    browser.waitForFunction(`document.querySelector('${station('needs-you')}[aria-current="page"]') !== null && document.querySelector('${listRow(OPEN_TASK)}') !== null`)
    expect(waitForSettledSample(browser, `(() => {
      const line = document.querySelector('[data-slot="tower-edge"]')?.getBoundingClientRect()
      return line ? [line.left, line.top, line.width, line.height] : 'no line'
    })()`)).toEqual([0, 0, 4, 900])
  })
})

describe('the width of the desktop shell', () => {
  it.each(['needs-you', 'working', 'finished', 'github'])('gives the whole window to the page of %s at 1440 px', (page) => {
    open(pagePath(BUSY, page))
    browser.waitForFunction(`Boolean(${FULL})`)
    expect(waitForSettledSample(browser, `({
      window: innerWidth, main: document.querySelector('[data-slot="main"]').clientWidth,
      bar: document.querySelector('${BAR}').getBoundingClientRect().height, line: document.querySelector('[data-slot="tower-edge"]') !== null,
    })`)).toEqual({ window: 1440, main: 1440, bar: 48, line: page !== 'needs-you' })
  })

  const threadWidths = `(() => {
    const width = (selector) => document.querySelector(selector)?.getBoundingClientRect().width ?? 0
    return { list: width('${TASK_LIST}'), main: width('[data-slot="main"]'), column: width('[data-slot="session-conversation"]'), text: width('[data-slot="session-conversation"] > *'), facts: width('${FACTS}') }
  })()`

  it('keeps 692 px of text beside the facts with the task list open from 1436 px, and an 820 px reading column without the list', () => {
    open(pagePath(BUSY, `tasks/${OPEN_TASK}`))
    browser.waitForFunction(`document.querySelector('${listRow(OPEN_TASK)}[data-active="true"]') !== null && document.querySelector('[data-slot="session-conversation"]') !== null`)
    expect(waitForSettledSample(browser, threadWidths)).toEqual({ list: 248, main: 1192, column: 740, text: 692, facts: 452 })
    browser.setViewport(1436, 900)
    expect(waitForSettledSample(browser, threadWidths)).toEqual({ list: 248, main: 1188, column: 736, text: 692, facts: 452 })
    browser.setViewport(1440, 900)
    browser.press('[')
    browser.waitForFunction(`document.querySelector('${TASK_LIST}') === null`)
    expect(waitForSettledSample(browser, threadWidths)).toEqual({ list: 0, main: 1440, column: 820, text: 692, facts: 452 })
    // The choice stays for the next page load.
    browser.goto(`${base}${pagePath(BUSY, 'tasks/parcel-asks')}`)
    browser.waitForFunction(`document.querySelector('[data-slot="thread-task-list-toggle"]') !== null`)
    expect(browser.evaluate(`document.querySelector('${TASK_LIST}') === null`)).toBe(true)
    browser.click('[data-slot="thread-task-list-toggle"]')
    browser.waitForFunction(`document.querySelector('${listRow('parcel-asks')}') !== null`)
    browser.evaluate(`localStorage.removeItem('cez-thread-task-list')`)
  })

  it.each([{ width: 1440, list: 'open' }, { width: 1024, list: 'closed' }, { width: 768, list: 'closed' }] as const)(
    'shows the whole branch name under a title of usual length at $width px, the list $list', ({ width, list }) => {
      openThread(list, width)
      browser.waitForFunction(`document.querySelector('[data-slot="run-branch"]') !== null`)
      const shown = waitForSettledSample(browser, `(() => {
        const name = document.querySelector('[data-slot="run-branch"] .truncate')
        return { name: name.textContent, cut: name.scrollWidth > name.clientWidth, list: document.querySelector('${TASK_LIST}') !== null }
      })()`)
      browser.evaluate(`localStorage.removeItem('cez-thread-task-list')`)
      expect(shown).toEqual({ name: 'perf/receipt-parser', cut: false, list: list === 'open' })
    })

  it.each([900, 768])('shows every station, count and control of the fullest bar at %i px, with no horizontal overflow', (width) => {
    open(pagePath(BUSY, 'working'), width)
    browser.waitForFunction(`Boolean(${FULL})`)
    const bar = waitForSettledSample<{ outside: string[]; stations: string[]; overflow: number[] }>(browser, `(() => {
      const row = document.querySelector('[data-slot="station-bar-row"]'), main = document.querySelector('[data-slot="main"]')
      const controls = [...row.querySelectorAll('a, button')].filter((el) => el.checkVisibility())
      return {
        outside: controls.filter((el) => { const box = el.getBoundingClientRect(); return box.left < 0 || box.right > innerWidth || box.width === 0 }).map((el) => el.outerHTML.slice(0, 80)),
        stations: [...row.querySelectorAll('[data-station]')].filter((el) => el.checkVisibility()).map((el) => el.dataset.station + ':' + (el.querySelector('[data-slot="station-count"]')?.textContent ?? '')),
        overflow: [document.documentElement, row, main].map((el) => el.scrollWidth - el.clientWidth),
      }
    })()`)
    expect(bar.outside).toEqual([])
    expect(bar.overflow).toEqual([0, 0, 0])
    expect(bar.stations).toEqual([expect.stringMatching(/^needs-you:3/), 'working:1', 'finished:1', 'github:'])
  })
})

describe('task facts beside Session', () => {
  const waitForFacts = (visible: boolean) => {
    browser.waitForFunction(`document.querySelector('${ACTIVITY}')?.getAttribute('aria-expanded') === '${visible}' && !!document.querySelector('${FACTS}') === ${visible}`)
    expect(browser.count('[data-slot="run-activity-dock"]')).toBe(visible ? 1 : 0)
  }

  it('switches at 1188px even with wide reading, closing an open popover without bringing it back', () => {
    openThread('closed', 1187)
    browser.evaluate(`document.documentElement.dataset.width = 'wide'`)
    waitForFacts(false)
    browser.press(']')
    expect(waitForSettledSample(browser, `localStorage.getItem('cez-thread-facts') === null`)).toBe(true)
    browser.click(ACTIVITY)
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-popover"]') !== null`)
    browser.setViewport(1188, 900)
    waitForFacts(true)
    expect(waitForSettledSample(browser, `getComputedStyle(document.documentElement).getPropertyValue('--measure').trim()`)).toBe('1180px')
    browser.setViewport(1187, 900)
    waitForFacts(false)
  })

  it('keeps keyboard focus on Activity across both width changes', () => {
    openThread('closed', 1187)
    waitForFacts(false)
    browser.evaluate(`document.querySelector('${ACTIVITY}').focus()`)
    const focused = `document.activeElement === document.querySelector('${ACTIVITY}')`
    browser.waitForFunction(focused)
    browser.setViewport(1188, 900)
    waitForFacts(true)
    expect(browser.evaluate(focused)).toBe(true)
    browser.setViewport(1187, 900)
    waitForFacts(false)
    expect(browser.evaluate(focused)).toBe(true)
    browser.press('Enter')
    dismissWithEscape(browser, { content: '[data-slot="run-activity-popover"]', focus: ACTIVITY })
  })

  it('measures the thread without the task list or New task panel', () => {
    openThread('closed', 1280)
    waitForFacts(true)
    browser.press('[')
    waitForFacts(false)
    browser.press('[')
    waitForFacts(true)
    browser.click(BAR_NEW_TASK)
    browser.waitForFunction(`document.querySelector('${NEW_TASK_PANEL}') !== null`)
    waitForFacts(false)
    dismissWithEscape(browser, { content: NEW_TASK_PANEL, focus: BAR_NEW_TASK })
    waitForFacts(true)
  })

  it('shares the Activity and ] choice across tasks and reloads and returns focus to Activity', () => {
    openThread('open', 1440)
    waitForFacts(true)
    expect(browser.evaluate(`document.querySelector('${ACTIVITY}').getAttribute('aria-controls') === document.querySelector('${FACTS}').id`)).toBe(true)
    browser.evaluate(`document.querySelector('${FACTS} button').focus()`)
    browser.waitForFunction(`document.activeElement === document.querySelector('${FACTS} button')`)
    browser.press(']')
    waitForFacts(false)
    expect(browser.waitForValue(`document.activeElement === document.querySelector('${ACTIVITY}')`)).toBe(true)
    open(pagePath(BUSY, 'tasks/parcel-asks'))
    waitForFacts(false)
    browser.click(ACTIVITY)
    waitForFacts(true)
    browser.click(ACTIVITY)
    waitForFacts(false)
    browser.press(']')
    waitForFacts(true)
    open(pagePath(BUSY, `tasks/${OPEN_TASK}`))
    waitForFacts(true)
    browser.evaluate(`localStorage.removeItem('cez-thread-task-list'); localStorage.removeItem('cez-thread-facts')`)
  })
})

describe('the project switch and Tower', () => {
  it('agree on the open project, and keep the project of an offline host with unknown counts', () => {
    open(pagePath(BUSY, 'finished'))
    browser.waitForFunction(`Boolean(${FULL})`)
    openSwitchPanel(browser)
    const facts = browser.waitForValue<{ tower: string; row: string; rowAge: string; far: string; chip: string }>(`(() => {
      const row = document.querySelector('${switchRow(ids[BUSY]!)}')
      const far = document.querySelector('${SWITCH_PANEL} [data-slot="switch-host"][data-host-id="night-owl"] [data-project-id]')
      const text = (el, slot) => el?.querySelector('[data-slot="' + slot + '"]')?.textContent ?? ''
      return row && far ? {
        tower: text(document.querySelector('${station('needs-you')}'), 'station-count'), row: row.textContent, rowAge: text(row, 'switch-age'),
        far: far.textContent, chip: document.querySelector('${BAR} [data-slot="elsewhere-chip"]').getAttribute('aria-label'),
      } : null
    })()`)
    expect(facts.tower).toBe(`3· ${facts.rowAge}`)
    expect(facts.row).toContain('3 tasks need you')
    expect(browser.evaluate(`[...document.querySelectorAll('${SWITCH_PANEL} [data-slot="switch-all-projects"] a')].map((link) => link.getAttribute('href'))`)).toEqual(['/finished?scope=local', '/h/night-owl/finished'])
    expect(facts.far).toContain('night-harvest')
    expect(facts.far).toContain('counts unknown')
    expect(facts.chip).toBe('1 task in other projects needs you, 1 failed result unread in other projects')
  })
})

describe('the project switch of the phone', () => {
  it('keeps the fact at the end of each row, and the menu of the open project, clear of the 44 px grip', () => {
    open(pagePath(BUSY, 'working'), 390, 844)
    openSwitchSheet(browser)
    browser.waitForFunction(`document.querySelectorAll('${SWITCH_SHEET} [data-slot="switch-grip"]').length === 3`)
    // The end of the link's content, so it holds for every fact: "idle", "2 working", "counts unknown".
    const rows = waitForSettledSample<{ grip: number; free: number }[]>(browser, `[...document.querySelectorAll('${SWITCH_SHEET} [data-slot="switch-grip"]')].map((grip) => {
      const row = grip.closest('[data-slot="switch-project"]'), link = row.querySelector('a'), box = grip.getBoundingClientRect()
      const ends = [link.getBoundingClientRect().right - parseFloat(getComputedStyle(link).paddingRight)]
      for (const button of row.querySelectorAll('button')) if (button !== grip) ends.push(button.getBoundingClientRect().right)
      return { grip: box.width, free: box.left - Math.max(...ends) }
    })`)
    closeSheet(browser, SWITCH_SHEET)
    for (const { grip, free } of rows) {
      expect(grip).toBe(44)
      expect(free).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('Escape on a Ground page', () => {
  // The two inputs follow each other with no wait: a panel that fades out would take the click.
  it.each([
    { name: 'Ground menu', open: openGroundMenu, button: GROUND_BUTTON, panel: GROUND_MENU },
    { name: 'project switch', open: openSwitchPanel, button: BAR_SWITCH, panel: SWITCH_PANEL },
  ])('closes the $name without losing a click that follows at once', ({ open: openPanel, button, panel }) => {
    open(pagePath(BUSY, 'needs-you'))
    browser.waitForFunction(`Boolean(${FULL})`)
    openPanel(browser)
    browser.press('Escape')
    browser.click(button)
    waitForSettledSample(browser, `document.querySelector('${panel}') !== null || null`)
    dismissWithEscape(browser, { content: panel, focus: button })
    openPanel(browser)
    browser.press('Escape')
    browser.click(station('finished'))
    pathShown(browser, pagePath(BUSY, 'finished'))
  })

  it('leaves for the last station, but never drops a text that the user typed', async () => {
    open(pagePath(BUSY, 'finished'))
    browser.waitForFunction(`Boolean(${FULL})`)
    goToGround(browser, pagePath(BUSY, 'settings'))
    browser.press('Escape')
    pathShown(browser, pagePath(BUSY, 'finished'))

    browser.goto(`${base}${pagePath(BUSY, 'settings/worktrees')}`)
    const field = '[data-slot="resources-worktree-retention"]'
    browser.waitForFunction(`document.querySelector('${field}') !== null`)
    const saved = browser.evaluate(`document.querySelector('${field}').value`) as string
    const type = (value: string) => pollFor(() => {
      browser.fill(field, value)
      return browser.evaluate(`document.querySelector('${field}').value`) === value || undefined
    }, () => `the field does not keep ${value}`)
    /** Leaves the field, then presses Escape on the page. */
    const escape = () => {
      browser.evaluate(`document.querySelector('${field}').blur()`)
      browser.press('Escape')
    }
    const stays = [pagePath(BUSY, 'settings/worktrees'), '7']
    await type('7')
    escape()
    expect(browser.waitForStable(`[location.pathname, document.querySelector('${field}')?.value]`, { holdMs: 300, matcher: (value) => JSON.stringify(value) === JSON.stringify(stays) })).toEqual(stays)
    await type(saved)
    escape()
    pathShown(browser, pagePath(BUSY, 'needs-you'))
  })
})

describe('the pictures of the shell', () => {
  const themes = ['dark', 'light'] as const
  const sizes = [{ id: 'desktop', width: 1440, height: 900 }, { id: 'phone', width: 390, height: 844 }] as const
  const variants = sizes.flatMap((size) => themes.map((theme) => ({ ...size, theme })))

  function storeTheme(theme: string): void {
    open(pagePath(CALM, 'working'))
    browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
  }
  afterEach(() => { browser.evaluate(`localStorage.removeItem('cez-theme')`) })

  /** A panel that fades in and a fade of a colour both end first. A pulse that never ends does not count. */
  function shoot(name: string): void {
    waitForVisibleTransitions(browser)
    browser.waitForFunction(`document.getAnimations().every((animation) => animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity)`)
    browser.screenshot(join(artifacts, `${name}.png`))
  }

  it.each(variants)('shows the pages and the two panels at $id size, $theme', ({ id, width, height, theme }) => {
    const phone = id === 'phone'
    const name = (state: string) => `${state}-${id}-${theme}`
    const tower = phone ? '[data-tab="/needs-you"]' : station('needs-you')
    const chip = `[data-slot="${phone ? 'mobile-top-bar' : 'station-bar'}"] [data-slot="elsewhere-chip"]`
    const counted = (project: string, count: boolean) => {
      open(pagePath(project, 'working'), width, height)
      browser.waitForFunction(`document.querySelector('${chip}') !== null && (document.querySelector('${tower} [data-slot="station-count"]') !== null) === ${count} && document.querySelector('[data-slot="main"] [data-slot="page-shell-header-eyebrow"]')?.textContent.includes('${project}')`)
    }

    storeTheme(theme)
    counted(CALM, false)
    expect(browser.evaluate(`document.querySelector('[data-slot="tower-edge"]') === null`)).toBe(true)
    shoot(name('none'))

    counted(BUSY, true)
    expect(browser.evaluate(`document.querySelector('[data-slot="tower-edge"]') !== null`)).toBe(!phone)
    shoot(name('decisions'))

    const panel = phone ? SWITCH_SHEET : SWITCH_PANEL
    if (phone) openSwitchSheet(browser)
    else openSwitchPanel(browser)
    browser.waitForFunction(`document.querySelector('${panel} [data-host-id="night-owl"] [data-project-id]') !== null && document.querySelector('${panel} [data-host-id="night-owl"]').textContent.includes('Offline')`)
    shoot(name('switch'))
    if (phone) closeSheet(browser, SWITCH_SHEET)
    else {
      browser.press('Escape')
      browser.waitForFunction(`document.querySelector('${SWITCH_PANEL}') === null`)
    }

    const menu = phone ? GROUND_SHEET : GROUND_MENU
    if (phone) openGroundSheet(browser)
    else openGroundMenu(browser)
    browser.waitForFunction(`['/notes', '/fleet'].every((path) => document.querySelector('${menu} a[href$="' + path + '"]'))`)
    shoot(name('ground'))
    if (phone) closeSheet(browser, GROUND_SHEET)
    else closeGroundMenu(browser)
  })

  it.each([1440, 1024, 768].flatMap((width) => themes.map((theme) => ({ width, theme }))))('says once, under the bar, why a key does not leave unsaved settings at $width px, $theme', async ({ width, theme }) => {
    const page = pagePath(BUSY, 'settings/worktrees')
    const field = '[data-slot="resources-worktree-retention"]'
    storeTheme(theme)
    open(page, width)
    browser.waitForFunction(`document.querySelector('${field}') !== null && Boolean(${FULL})`)
    await pollFor(() => {
      browser.fill(field, '7')
      return browser.evaluate(`document.querySelector('${field}').value`) === '7' || undefined
    }, () => 'the field does not keep 7')
    browser.evaluate(`document.querySelector('${field}').blur()`)
    const kept = { notices: ['This key leaves the page, and you would lose unsaved input. Finish or discard it first.'], path: page, value: '7', underBar: 16 }
    const facts = `notices: [...document.querySelectorAll('[data-slot="toast"]')].map((notice) => notice.textContent), path: location.pathname, value: document.querySelector('${field}').value,
      underBar: document.querySelector('[data-slot="toast"]')?.getBoundingClientRect().top - document.querySelector('${BAR}').getBoundingClientRect().bottom`
    browser.press('2')
    browser.waitForFunction(`document.querySelector('[data-slot="toast"]') !== null`)
    expect(waitForSettledSample(browser, `({ ${facts}, focus: document.activeElement.tagName })`)).toEqual({ ...kept, focus: 'BODY' })
    browser.press('Escape')
    expect(waitForSettledSample(browser, `({ ${facts} })`)).toEqual(kept)
    shoot(`unsaved-${width}-${theme}`)
  })

  it.each([1440, 1024, 900, 768].flatMap((width) => themes.map((theme) => ({ width, theme }))))('shows a station and a thread at $width px, $theme', ({ width, theme }) => {
    storeTheme(theme)
    open(pagePath(BUSY, 'finished'), width)
    browser.waitForFunction(`Boolean(${FULL})`)
    expect(browser.evaluate(`document.querySelector('[data-slot="main"]').clientWidth === innerWidth`)).toBe(true)
    shoot(`station-${width}-${theme}`)
    openThread('open', width)
    browser.waitForFunction(`document.querySelector('${listRow(OPEN_TASK)}') !== null && document.querySelector('[data-slot="run-branch"]') !== null`)
    expect(browser.evaluate(`[document.querySelector('${TASK_LIST}').offsetWidth, document.documentElement.scrollWidth - innerWidth, document.querySelector('[data-slot="tower-edge"]') !== null]`)).toEqual([248, 0, true])
    shoot(`thread-${width}-${theme}`)
    browser.evaluate(`localStorage.removeItem('cez-thread-task-list')`)
  })
})

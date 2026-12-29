import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { seedRuns } from './seed-runs'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { focusWithKeyboard } from './contrast'
import { searchShown } from './route-shown'
import { TASK_LIST } from './desktop-bar.testkit'
// fixture-server starts: 1

/**
 * Project tasks and All tasks as status groups with an origin filter (hearsay-tools/cezarion#1616):
 * the same groups, dots, origin chips and origin lines on both pages, at a phone and a desktop
 * width, in both themes.
 */

let browser: AgentBrowser
let server: ChildProcess
let root: string
let baseUrl: string
let project: string
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/task-status-groups')
const group = (label: string) => `[data-slot="task-status-group"][data-bucket="${label}"]`
const chip = (origin: string) => `[data-slot="origin-filter"] [data-origin="${origin}"]`
const fixture = (id: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}): RunRecord => ({
  id, title: `Groups ${id}`, task: `Groups ${id}`, workflow: 'quick-task', status,
  archived: false, createdAt: '2026-10-20T10:00:00Z', tokensUsed: 0, steps: [], ...extra,
} satisfies Partial<RunRecord>)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-groups-'))
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  const finished = [
    fixture('done', 'done', { pinned: true }),
    fixture('failed', 'failed'),
    fixture('nightly', 'done', {
      pinned: true,
      automationTrigger: { automationId: 'nightly-sweep', automationRevision: 1, receiptId: 'r1', trigger: 'schedule', occurrenceAt: '2026-10-20T04:00:00Z' },
    }),
  ]
  seedRuns(root, [
    fixture('review', 'review'), ...finished,
    ...finished.map(run => ({ ...run, archived: true, id: run.id === 'done' ? 'old' : `old-${run.id}` })),
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  project = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(`groups-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

const pages = [
  { name: 'project', path: () => `/p/${project}/finished`, row: (width: number) => width === 360 ? '[data-slot="task-card"]' : '[data-slot="task-summary-row"]' },
  { name: 'global', path: () => '/finished', row: () => '[data-slot="global-task-row"]' },
]

/** The text of the one row the Automations filter keeps. A row that is not rendered has no text. */
const automationRowText = (row: string) => browser.waitForValue(
  `[...document.querySelectorAll('${row}')].map(el => el.innerText)`,
  (texts: string[]) => texts.length === 1 && texts[0]!.includes('Groups nightly'),
)[0]

describe('task status groups and origin filter', () => {
  for (const page of pages) for (const width of [360, 1440]) for (const theme of ['light', 'dark']) {
    it(`groups ${page.name} tasks by status and filters by origin at ${width} ${theme}`, () => {
      browser.setViewport(width, width === 360 ? 640 : 900)
      browser.goto(`${baseUrl}${page.path()}`)
      const results = '[data-slot="hangar-read-row"]'
      browser.waitForFunction(`document.querySelectorAll('${results}').length === 3`)
      browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.classList.toggle('dark', ${theme === 'dark'})`)
      expect(browser.count('[data-slot="task-status-group"]')).toBe(0)
      expect(browser.count(`${results}[data-run-id="failed"] [aria-label="Failed"].text-semantic-red`)).toBe(1)
      browser.click('[data-slot="filters-toggle"]')
      browser.waitForFunction(`document.querySelector('${chip('automations')}')?.checkVisibility() === true`)
      browser.click(chip('automations'))
      searchShown(browser, search => search.includes('origin=automations'))
      const result = automationRowText(results)
      expect(result).toContain('Groups nightly')
      expect(result).not.toContain('Groups done')
      browser.click(chip('all'))
      searchShown(browser, search => !search.includes('origin='))
      browser.goto(`${baseUrl}${page.path()}?archived=1`)
      browser.waitForFunction(`document.querySelector('${group('Archived')}') !== null`)
      browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.classList.toggle('dark', ${theme === 'dark'})`)

      // History has a neutral heading. The failed task keeps its red status dot.
      expect(browser.waitForValue(`[...document.querySelectorAll('[data-slot="task-status-group"]')].map(g => g.dataset.bucket + ':' + g.dataset.tone).join(',')`,
        (value: string) => value === 'Archived:neutral')).toBe('Archived:neutral')
      expect(browser.waitForValue(`document.querySelector('${group('Archived')} [data-run-id="old-failed"] [data-slot="pill"] [data-slot="status-dot"]')?.dataset.tone ?? null`,
        (tone: string | null) => tone === 'danger')).toBe('danger')
      expect(browser.text(`${group('Archived')} [data-slot="status-group-toggle"]`)).toContain('3')

      expect(browser.count(page.row(width))).toBe(3)

      // The origin line names the automation's recorded id when no definition exists.
      expect(browser.text('body')).toContain('nightly-sweep')

      // On phones the origin chips open behind the compact filter button beside Search.
      if (width === 360) {
        const toggle = '[data-slot="filters-toggle"], [data-slot="origin-filter-toggle"]'
        browser.click(toggle)
        browser.waitForFunction(`document.querySelector('${chip('automations')}')?.checkVisibility() === true`)
      }

      browser.click(chip('automations'))
      expect(browser.waitForValue(`document.querySelectorAll('[data-slot="task-status-group"]').length`, (count: number) => count === 1)).toBe(1)
      searchShown(browser, search => search.includes('origin=automations'))
      // On a phone the list starts under the fold. A row there is in the page, but it has no text until it is in view.
      browser.evaluate(`document.querySelector('${group('Archived')}').scrollIntoView({ block: 'center', behavior: 'instant' })`)
      const archived = automationRowText(`${group('Archived')} ${page.row(width)}`)
      expect(archived).toContain('Groups nightly')
      expect(archived).not.toContain('Groups done')

      // Nothing overflows, and the origin chips and group headings are 44px targets on a phone.
      const bounds = waitForSettledSample(browser, `(() => {
        const nodes = [...document.querySelectorAll('[data-slot="origin-filter"] button, [data-slot="status-group-toggle"]')].filter(el => el.checkVisibility());
        return {
          overflow: document.documentElement.scrollWidth > innerWidth,
          small: nodes.filter(el => { const r = el.getBoundingClientRect(); return r.right > innerWidth || r.left < 0 || r.height < 44; }).map(el => el.textContent),
        };
      })()`) as { overflow: boolean; small: string[] }
      expect(bounds.overflow).toBe(false)
      if (width === 360) expect(bounds.small).toEqual([])

      focusWithKeyboard(browser, `${group('Archived')} [data-slot="status-group-toggle"]`)
      browser.press('Enter')
      expect(browser.waitForValue(`document.querySelector('${group('Archived')}').dataset.folded`, (folded: string) => folded === 'true')).toBe('true')
      browser.screenshot(join(artifacts, `${page.name}-${width}-${theme}.png`), { viewport: true })
      browser.press('Enter')
      expect(browser.waitForValue(`document.querySelector('${group('Archived')}').dataset.folded`, (folded: string) => folded === 'false')).toBe('false')
      browser.click(chip('all'))
      searchShown(browser, search => !search.includes('origin='))
    })
  }

  it('lists every origin in the task list, marks the automation task and filters Finished by origin', () => {
    const list = `${TASK_LIST} [data-slot="quick-list"]`
    const row = (id: string) => `${list} [data-slot="task-row"][data-run-id="${id}"]`
    const filter = `${list} [data-slot="sidebar-origin-filter"]`
    const pick = (origin: string) => {
      browser.click(filter)
      browser.waitForFunction(`document.querySelector('[data-slot="dropdown-menu-radio-item"][data-origin="${origin}"]')?.checkVisibility() === true`)
      browser.click(`[data-slot="dropdown-menu-radio-item"][data-origin="${origin}"]`)
      browser.waitForFunction(`document.querySelector('${filter}')?.dataset.origin === '${origin}'`)
      // A click on the control while the menu still closes dismisses it and opens nothing.
      browser.waitForFunction(`document.querySelector('[data-slot="dropdown-menu-content"]') === null`)
    }
    browser.setViewport(1440, 900)
    const thread = `${baseUrl}/p/${project}/tasks/failed`
    browser.goto(thread)
    browser.waitForFunction(`document.querySelector('${row('nightly')}') !== null`)

    // One list: the review task, both finished direct tasks and the automation task, never the archived one.
    expect(browser.text(`${list} [data-slot="quick-list-count"]`)).toBe('4 tasks')
    expect(browser.count(row('old'))).toBe(0)
    expect(browser.evaluate(`document.querySelector('${row('nightly')} [data-slot="task-row-automation"]')?.getAttribute('aria-label') ?? null`)).toBe('Automation: nightly-sweep')
    expect(browser.count(`${row('done')} [data-slot="task-row-automation"]`)).toBe(0)
    settleVisual(browser, list, { idle: true })
    browser.screenshot(join(artifacts, 'task-list-origin-all.png'), { viewport: true })

    pick('direct')
    browser.waitForFunction(`document.querySelector('${row('nightly')}') === null`)
    expect(browser.count(row('done'))).toBe(1)
    expect(browser.count(row('review'))).toBe(1)
    // The header keeps the count of every task and names the filter that is on.
    expect(browser.text(`${list} [data-slot="quick-list-count"]`)).toBe('4 tasks')
    expect(browser.text(filter)).toContain('Direct')
    settleVisual(browser, list, { idle: true })
    browser.screenshot(join(artifacts, 'task-list-origin-direct.png'), { viewport: true })

    // The filter is stored in the browser, and Needs you ignores it.
    browser.goto(thread)
    browser.waitForFunction(`document.querySelector('${filter}')?.dataset.origin === 'direct'`)
    pick('automations')
    browser.waitForFunction(`document.querySelector('${row('nightly')}') !== null`)
    expect(browser.count(row('done'))).toBe(0)
    expect(browser.count(row('review'))).toBe(1)

    pick('all')
    browser.waitForFunction(`document.querySelector('${row('done')}') !== null`)
  })
})

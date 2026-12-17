import { Home } from '../../cezar/src/home/home.ts'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { settleVisual } from './visual-ready'
import { SHOWN_URL } from './route-shown'
// fixture-server starts: 1

/** hearsay-tools/squawk#4801: the link `artifact publish` prints, `/tasks/:id/files?artifact=<id>`,
 *  opens a report in its tab and replaces the entry, at every width and with the side pane off and
 *  on; another published file stays in Files. */
let root: string, baseUrl: string, server: ChildProcess, browser: AgentBrowser
const runId = randomUUID()
const evidenceDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_issue-4801')
let report: string, notes: string
const task = () => `/p/shelf/tasks/${runId}`
const FRAME = '[data-slot="html-report-frame"]'

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-files-publication-')))
  const project = join(root, 'project')
  execFileSync('git', ['init', '-q', '-b', 'main', project])
  const dir = join(project, '.ai/squawk/runs')
  mkdirSync(dir, { recursive: true })
  const env = fixtureServeEnv(project)
  mkdirSync(env.HSQ_HOME!, { recursive: true })
  const home = Home.sandbox(env.HSQ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: 'shelf', root: project }] })))
  const publish = (name: string, content: string) => {
    const source = join(root, name)
    writeFileSync(source, content)
    return (JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
      cwd: project, env: { ...env, HSQ_PROJECT_ID: 'shelf', HSQ_TASK_ID: runId, HSQ_ARTIFACTS_DIR: join(dir, `${runId}-artifacts`) }, encoding: 'utf8',
    })) as { id: string }).id
  }
  report = publish('quarterly.html', '<title>Quarterly report</title><h1>Published results</h1><h2 id="section-2">Section two</h2>')
  notes = publish('notes.md', '# Release notes\n\nPublished notes body.\n')
  seedRuns(project, [{ id: runId, title: 'Publishing task', task: 'Publish a report', status: RUN_STATUS.done }])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', project, '--port', '0', '--no-open'], { env })
  baseUrl = await waitForFixtureServer(server)
  expect(await bootProjectId(baseUrl)).toBe('shelf')
  mkdirSync(evidenceDir, { recursive: true })
  browser = AgentBrowser.open(`files-publication-${process.pid}`)
  browser.goto(baseUrl + task())
  browser.evaluate(`localStorage.setItem('cez-theme', 'light')`)
}, 120_000)
afterAll(async () => { browser?.close(); await stopFixtureServer(server); if (root) rmSync(root, { recursive: true, force: true }) })

/** Sets the side pane and the saved side tab before the next page load. */
function sidePane(on: boolean, tab?: string) {
  browser.evaluate(on ? `localStorage.setItem('cez-side-pane', 'on')` : `localStorage.removeItem('cez-side-pane')`)
  browser.evaluate(tab ? `localStorage.setItem('cez-side-tab', ${JSON.stringify(tab)})` : `localStorage.removeItem('cez-side-tab')`)
}

/** The report's tab shows its frame, and no history entry of this browser tab holds the report's Files
 *  link: each visit to it was replaced. */
function expectReportTab(hash = '') {
  type Page = { at: string; frame: boolean; variant: string | null }
  const expected: Page = { at: `${task()}/report/${report}${hash}`, frame: true, variant: 'tab' }
  const page = browser.waitForValue<Page>(`(() => {
    const frame = document.querySelector('${FRAME}')
    return { at: location.pathname + location.search + location.hash, frame: frame !== null, variant: frame?.closest('[data-route="task-report"]')?.getAttribute('data-variant') ?? null }
  })()`, value => JSON.stringify(value) === JSON.stringify(expected), { failure: 'the report tab with its frame' })
  expect(page).toEqual(expected)
  expect(browser.evaluate(`navigation.entries().some(entry => entry.url.includes('files?artifact=${report}'))`)).toBe(false)
}

describe('a pasted publication link into Files', () => {
  it.each([
    { label: 'desktop-pane-off', width: 1440, height: 900, on: false, beside: false },
    { label: 'desktop-pane-on', width: 1440, height: 900, on: true, beside: true },
    { label: 'narrow-pane-on', width: 1100, height: 800, on: true, beside: false },
    { label: 'phone', width: 390, height: 844, on: false, beside: false },
  ])('opens a report in its tab with the fragment kept: $label', ({ label, width, height, on, beside }) => {
    browser.setViewport(width, height)
    sidePane(on)
    browser.goto(`${baseUrl}${task()}/files?artifact=${report}#section-2`)
    expectReportTab('#section-2')
    // Beside Session with the pane on from 1280 px; the whole page otherwise.
    expect(browser.evaluate(`document.querySelector('[data-slot="side-pane"][data-tab="report"]') !== null`)).toBe(beside)
    settleVisual(browser, FRAME)
    browser.screenshot(join(evidenceDir, `report-tab-${label}.png`))
  }, 60_000)

  it('keeps another published file in Files', () => {
    browser.setViewport(1440, 900)
    sidePane(false)
    browser.goto(`${baseUrl}${task()}/files?artifact=${notes}`)
    const text = browser.waitForValue<string>(`document.querySelector('[data-slot="file-preview"]')?.textContent`, value => typeof value === 'string' && value.includes('Published notes body.'))
    expect(text).toContain('notes.md')
    const stays = browser.waitForStable<string>(SHOWN_URL, { holdMs: 1_000, matcher: (value): value is string => typeof value === 'string' })
    expect(stays).toBe(`${task()}/files?artifact=${notes}`)
    browser.screenshot(join(evidenceDir, 'notes-in-files.png'))
  }, 60_000)

  it('opens a report row of Files\' published list in its tab', () => {
    browser.setViewport(1440, 900)
    sidePane(false)
    browser.goto(`${baseUrl}${task()}/files`)
    browser.waitForFunction(`[...document.querySelectorAll('[data-slot="artifact-row"]')].some(row => row.textContent.includes('quarterly.html'))`)
    browser.evaluate(`[...document.querySelectorAll('[data-slot="artifact-row"]')].find(row => row.textContent.includes('quarterly.html')).click()`)
    expectReportTab()
  }, 60_000)

  it('at the bare task URL with Files the saved side tab, a report goes to its tab', () => {
    browser.setViewport(1440, 900)
    sidePane(true, 'files')
    browser.goto(`${baseUrl}${task()}?artifact=${report}`)
    expectReportTab()
  }, 60_000)
})

import { Home } from '../../cezar/src/home/home.ts';
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { contrastSampleExpression, focusWithKeyboard, type ContrastSample } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

// Real publication, metadata, content, persisted messages and browser history. Preview is off
// at shipped defaults: a report's tab must work without the live-preview capability. Read report
// opens the report's own tab, /tasks/:runId/report/:reportId (hearsay-tools/squawk#4744).
const runId = randomUUID()
const otherRunId = randomUUID()
const agentRunId = randomUUID()
const projectId = 'report-cards'
const evidence = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_issue-2401')
const CARD = '[data-slot="report-card"]'
const READ = `${CARD} a`
const FRAME = '[data-slot="html-report-frame"]'
const READER = '[data-route="task-report"][data-variant="tab"]'
const MAIN_READER = `[data-slot="task-main"] ${READER}`
let root: string
let base: string
let server: ChildProcess
let browser: AgentBrowser
let publication: { id: string; markdown: string }
let unreferencedPublication: { id: string; markdown: string }

const thread = () => `/p/${projectId}/tasks/${runId}?thread=flat`
const otherThread = () => `/p/${projectId}/tasks/${otherRunId}`
/** A report's tab belongs to the task that published it. */
const reportPath = (task = runId, id = publication.id) => `/p/${projectId}/tasks/${task}/report/${id}`
const reportTab = (task = runId, id = publication.id) => `[data-slot="run-tabs"] > a[href="${reportPath(task, id)}"]`

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-report-cards-')))
  const project = join(root, 'project')
  execFileSync('git', ['init', '-q', '-b', 'main', project])
  mkdirSync(join(project, '.ai/squawk/runs'), { recursive: true })
  const env = fixtureServeEnv(project)
  mkdirSync(env.HSQ_HOME!, { recursive: true })
  const home = Home.sandbox(env.HSQ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: projectId, root: project }] })))
  const source = join(root, 'published-results.html')
  writeFileSync(source, '<!doctype html><title>Published research results</title><main><h1>Research results</h1><p style="height:3000px">Long report body</p><p>End of report</p></main>')
  publication = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
    cwd: project, env: { ...env, HSQ_PROJECT_ID: projectId, HSQ_TASK_ID: runId, HSQ_ARTIFACTS_DIR: join(project, '.ai/squawk/runs', `${runId}-artifacts`) }, encoding: 'utf8',
  }))
  unreferencedPublication = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
    cwd: project, env: { ...env, HSQ_PROJECT_ID: projectId, HSQ_TASK_ID: otherRunId, HSQ_ARTIFACTS_DIR: join(project, '.ai/squawk/runs', `${otherRunId}-artifacts`) }, encoding: 'utf8',
  }))
  rmSync(source)
  const records = [[runId, 'Report card source'], [otherRunId, 'Other conversation'], [agentRunId, 'Agent report conversation']].map(([id, title]) => makeRunRecord({
    id: id!, title: title!, task: 'Review the published results.', status: RUN_STATUS.done, pinned: true, createdAt: '2026-11-01T08:00:00Z',
  }))
  seedRuns(project, records)
  const text = `The answer stays in the conversation. ${publication.markdown}\n\nRepeated reference: ${publication.markdown}`
  const events = [text, `A second message names the same report: ${publication.markdown}`].map((message, n) => ({
    seq: n + 1, ts: '2026-11-01T08:01:00Z', type: 'item.completed', item: { kind: 'message', id: `report-message-${n}`, role: 'assistant', text: message },
  }))
  // Keep the recorded native agent attribution and replace only its message text.
  const agentEvents = readFileSync(join(import.meta.dirname, 'fixtures/subagents-run.ndjson'), 'utf8').trim().split('\n').map(line => {
    const event = JSON.parse(line)
    if (event.item?.kind === 'message') event.item.text += ` ${publication.markdown}`
    return JSON.stringify(event)
  }).join('\n')
  seedTranscript(join(project, '.ai/squawk/runs', `${agentRunId}.ndjson`), agentEvents + '\n')
  seedTranscript(join(project, '.ai/squawk/runs', `${runId}.ndjson`), events.map(event => JSON.stringify(event)).join('\n') + '\n')
  mkdirSync(evidence, { recursive: true })
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', project, '--port', '0', '--no-open'], { env })
  base = await waitForFixtureServer(server)
  expect(await bootProjectId(base)).toBe(projectId)
  browser = AgentBrowser.open(`report-cards-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

function openConversation() {
  browser.goto(base + thread())
  browser.waitForFunction(`document.querySelectorAll('${CARD} h3').length === 2 && [...document.querySelectorAll('${CARD} h3')].every(el => el.textContent === 'Published research results')`)
  browser.evaluate(`document.querySelector('${READ}').scrollIntoView({ block: 'center', behavior: 'instant' })`)
  settleVisual(browser, CARD, { idle: true })
}

/** Read report opens the report's tab on the whole page: the side pane is off by default. */
function openReport(selector = READ, task = runId) {
  browser.click(selector)
  browser.waitForFunction(`document.querySelector('${MAIN_READER} ${FRAME}') !== null && location.pathname === ${JSON.stringify(reportPath(task))}`)
  settleVisual(browser, READER, { idle: true })
}

/** History's Back returns to Session with its cards. */
function expectReturned(path = thread()) {
  browser.evaluate('history.back()')
  browser.waitForFunction(`location.pathname + location.search === ${JSON.stringify(path)} && document.querySelector('${FRAME}') === null && document.querySelector('${READ}') !== null`)
}

it('adds one card per report per answer, and fetches only metadata until Read report opens its tab', () => {
  openConversation()
  const before = waitForSettledSample<{ cards: number; frames: number; answer: boolean; inlineLinks: number }>(browser, `(() => {
    return { cards: document.querySelectorAll('${CARD}').length, frames: document.querySelectorAll('${FRAME}').length,
      answer: document.body.textContent.includes('The answer stays in the conversation.'),
      inlineLinks: document.querySelectorAll('[data-slot="assistant-message"] [data-streamdown="link"]').length };
  })()`)
  expect(before).toEqual({ cards: 2, frames: 0, answer: true, inlineLinks: 3 })
  expect(browser.waitForValue<string>(`document.querySelector('${READ}')?.getAttribute('href')`)).toBe(reportPath())
  const endpoints = [`/api/v1/p/${projectId}/runs/${runId}/artifacts/${publication.id}`, `/api/v1/runs/${runId}/artifacts/${publication.id}`]
  const countRequests = (paths: string[]) => browser.waitForValue<number>(`performance.getEntriesByType('resource').filter(entry => ${JSON.stringify(paths)}.includes(new URL(entry.name).pathname)).length`)
  expect(countRequests(endpoints.map(endpoint => endpoint + '/metadata'))).toBe(1)
  expect(countRequests(endpoints)).toBe(0)
  openReport()
  expect(countRequests(endpoints)).toBe(1)
  // The report's tab is current; the report takes the page under the header.
  const page = waitForSettledSample<{ current: string | null; reader: DOMRect; main: DOMRect; header: DOMRect; card: boolean }>(browser, `(() => ({
    current: document.querySelector('${reportTab()}')?.getAttribute('aria-current') ?? null,
    reader: document.querySelector('${READER}').getBoundingClientRect().toJSON(),
    main: document.querySelector('[data-slot="task-layout"]').getBoundingClientRect().toJSON(),
    header: document.querySelector('[data-slot="task-layout"] [data-slot="run-header"]').getBoundingClientRect().toJSON(),
    card: document.querySelector('${CARD}') !== null }))()`)
  expect(page.current).toBe('page')
  expect(page.reader.y).toBeGreaterThanOrEqual(page.header.bottom - 1)
  // The whole task area: no Session beside it.
  expect(Math.abs(page.reader.width - page.main.width)).toBeLessThanOrEqual(1)
  expect(page.main.width).toBeGreaterThan(1000)
  expect(page.card).toBe(false)
  browser.screenshot(join(evidence, 'card-report-tab-1440.png'))
  expectReturned()
})

it('opens the report tab with the keyboard, and the tab has no back control', () => {
  openConversation()
  focusWithKeyboard(browser, READ)
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${FRAME}') !== null && location.pathname === ${JSON.stringify(reportPath())}`)
  const controls = browser.evaluate(`[...document.querySelectorAll('${READER} [data-slot="report-bar"] button')]
    .map(el => el.getAttribute('aria-label') ?? el.textContent.trim())`)
  expect(controls).toContain('Source')
  expect(controls).not.toContain('Back')
  expect(controls).not.toContain('Conversation')
  expectReturned()
})

it('takes the page under the header at medium width', () => {
  browser.setViewport(1000, 800)
  openConversation()
  openReport()
  const sample = waitForSettledSample<{ width: number; readerWidth: number; headerVisible: boolean; headerHeight: number; below: boolean; card: boolean }>(browser, `(() => {
    // The task layout renders the header above the split (hearsay-tools/squawk#4695).
    const header = document.querySelector('[data-slot="task-layout"] > [data-slot="run-header"]');
    const reader = document.querySelector('${READER}').getBoundingClientRect();
    return {
      width: document.querySelector('[data-slot="task-layout"]').getBoundingClientRect().width,
      readerWidth: reader.width,
      headerVisible: header ? header.checkVisibility({ visibilityProperty: true }) : false,
      headerHeight: header ? Math.round(header.getBoundingClientRect().height) : 0,
      below: header ? reader.top >= header.getBoundingClientRect().bottom - 1 : false,
      card: document.querySelector('${CARD}') !== null,
    };
  })()`)
  expect(Math.abs(sample.width - sample.readerWidth)).toBeLessThanOrEqual(1)
  expect(sample).toMatchObject({ headerVisible: true, below: true, card: false })
  expect(sample.headerHeight).toBeGreaterThan(20)
  expectReturned()
  browser.setViewport(1440, 900)
})

it('keeps the report tab in history across a task switch', () => {
  openConversation()
  openReport()
  const link = `a[href="${otherThread()}"]`
  browser.click(link)
  browser.waitForFunction(`location.pathname === ${JSON.stringify(otherThread())} && document.querySelector('${FRAME}') === null`)
  browser.evaluate('history.back()')
  browser.waitForFunction(`location.pathname === ${JSON.stringify(reportPath())} && document.querySelector('${MAIN_READER} ${FRAME}') !== null`)
  expect(browser.waitForValue<string | null>(`document.querySelector('${reportTab()}')?.getAttribute('aria-current') ?? null`)).toBe('page')
})

it('opens a report cold from its URL, with no card in the transcript', () => {
  browser.goto(`${base}${reportPath(otherRunId, unreferencedPublication.id)}`)
  browser.waitForFunction(`document.querySelector('${MAIN_READER} ${FRAME}') !== null`)
  settleVisual(browser, READER, { idle: true })
  const state = browser.waitForValue<{ cards: number; current: string | null }>(`({ cards: document.querySelectorAll('${CARD}').length,
    current: document.querySelector('${reportTab(otherRunId, unreferencedPublication.id)}')?.getAttribute('aria-current') ?? null })`, value => value.current === 'page')
  expect(state).toEqual({ cards: 0, current: 'page' })
})

it.each(['light', 'dark'])('fits the report tab under the tab row on a phone, with accessible card controls, in %s', theme => {
  browser.setViewport(360, 640)
  browser.goto(base + thread())
  browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)})`)
  openConversation()
  settleVisual(browser, CARD, { theme, idle: true })
  for (const selector of [`${CARD} h3`, `${CARD} p`, READ]) {
    const contrast = browser.waitForValue<ContrastSample>(contrastSampleExpression(selector))
    expect(contrast.ratio, selector).toBeGreaterThanOrEqual(4.5)
  }
  const target = waitForSettledSample<DOMRect>(browser, `document.querySelector('${READ}').getBoundingClientRect().toJSON()`, undefined, CARD)
  expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44)
  openReport()
  const phone = waitForSettledSample<{ rect: DOMRect; row: DOMRect; controls: number[][]; downloads: number; nestedScroll: boolean; frames: number }>(browser, `(() => {
    const body = document.querySelector('[data-slot="report-body"]');
    return { rect: document.querySelector('${READER}').getBoundingClientRect().toJSON(),
      row: document.querySelector('[data-slot="run-tabs"]').getBoundingClientRect().toJSON(),
      controls: [...document.querySelectorAll('[data-slot="report-bar"] button')].map(el => { const r = el.getBoundingClientRect(); return [r.width, r.height] }),
      downloads: document.querySelectorAll('[data-slot="report-bar"] a[download], [data-slot="report-bar"] a[href$="/download"]').length,
      nestedScroll: body.scrollHeight > body.clientHeight + 1, frames: document.querySelectorAll('${FRAME}').length };
  })()`)
  // The whole width, under the tab row, down to the bottom of the screen.
  expect([Math.round(phone.rect.x), Math.round(phone.rect.width)]).toEqual([0, 360])
  expect(phone.rect.y).toBeGreaterThanOrEqual(phone.row.bottom - 1)
  expect(phone.rect.bottom).toBeLessThanOrEqual(640.5)
  // Every entry to a report is its tab, so a phone keeps Download there.
  expect(phone.downloads).toBe(1)
  expect(phone.nestedScroll).toBe(false)
  expect(phone.frames).toBe(1)
  for (const [width, height] of phone.controls) expect(Math.min(width!, height!)).toBeGreaterThanOrEqual(44)
  browser.screenshot(join(evidence, `card-report-tab-360-${theme}.png`))
  expectReturned()
  browser.setViewport(1440, 900)
})

it.each([360, 1440])('opens a report from the agent view inside Activity in the tab of the task that published it at %ipx', width => {
  browser.setViewport(width, 640)
  browser.goto(base + `/p/${projectId}/tasks/${agentRunId}`)
  const trigger = '[data-slot="run-activity-trigger"], [data-slot="run-activity-trigger-mobile"]'
  browser.waitForFunction(`document.querySelector('${trigger}') !== null`)
  settleVisual(browser, trigger, { idle: true })
  browser.click(trigger)
  const dock = '[data-slot="run-activity-subagents"]'
  browser.waitForFunction(`document.querySelector('${dock} > button') !== null`)
  browser.evaluate(`document.querySelector('${dock} > button').scrollIntoView({ block: 'center' })`)
  settleVisual(browser, dock, { idle: true })
  browser.click(`${dock} > button`)
  // The row goes to the agent's view inside Activity (hearsay-tools/squawk#4712); no sheet opens.
  browser.click('[data-slot="agent-item"] a')
  const agentRead = '[data-slot="activity-agent"] [data-slot="report-card"] a'
  browser.waitForFunction(`document.querySelector('${agentRead}') !== null && location.pathname.includes('/overview/agent/') && document.querySelector('[role="dialog"]') === null`)
  settleVisual(browser, '[data-slot="activity-agent"]', { idle: true })
  // The report belongs to another task: its link says it leaves this one.
  expect(browser.evaluate(`document.querySelector('${agentRead}').getAttribute('aria-label')`)).toBe('Read report in its task')
  browser.click(agentRead)
  browser.waitForFunction(`document.querySelector('[data-slot="activity-agent"]') === null && document.querySelector('${MAIN_READER} ${FRAME}') !== null && location.pathname === ${JSON.stringify(reportPath())}`)
  settleVisual(browser, READER, { idle: true })
}, 120_000)

it('drops the Reports split preview at 640px width and fits Open reader unclipped at 1440px', () => {
  browser.setViewport(640, 900)
  browser.goto(`${base}/p/${projectId}/reports`)
  browser.waitForFunction(`document.querySelector('[data-slot="report-row"]') !== null`)
  const narrow = waitForSettledSample<{ hasPane: boolean; hasCue: boolean; overflow: boolean }>(
    browser,
    `(() => ({
      hasPane: document.querySelector('[data-slot="reports-preview-pane"]') !== null,
      hasCue: document.querySelector('[data-slot="report-open-cue"]') !== null,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    }))()`,
  )
  expect(narrow).toEqual({ hasPane: false, hasCue: true, overflow: false })

  browser.setViewport(1440, 640)
  browser.waitForFunction(`document.querySelector('[data-slot="reports-preview-open"]') !== null && document.querySelector('[data-slot="reports-preview-pane"] ${FRAME}') !== null`)
  const desktop = waitForSettledSample<{ fits: boolean; frameFits: boolean; overflow: boolean }>(
    browser,
    `(() => {
      const pane = document.querySelector('[data-slot="reports-preview-pane"]').getBoundingClientRect();
      const open = document.querySelector('[data-slot="reports-preview-open"]').getBoundingClientRect();
      const frame = document.querySelector('[data-slot="reports-preview-pane"] ${FRAME}').getBoundingClientRect();
      return {
        fits: open.width > 40 && open.left >= pane.left - 1 && open.right <= pane.right + 1,
        frameFits: frame.height > 100 && frame.bottom <= pane.bottom + 1,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`,
  )
  expect(desktop).toEqual({ fits: true, frameFits: true, overflow: false })
  browser.setViewport(1440, 900)
})

import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1
// real-clock: the seeded records carry the current time as a label; no check reads a date.

/**
 * Supervised worker navigation and Peek sheet (hearsay-tools/squawk#5641): worker rows show
 * runner/model/effort inline and open directly on `/tasks/:workerId`; a secondary Peek trigger
 * opens the worker's read-only transcript in a `<Sheet>` without leaving the parent Overview;
 * `ParentTaskLink` returns to `/tasks/:parentId/overview` with a sibling worker switcher.
 */
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/supervised-task-activity')
const parentId = randomUUID(), taskId = randomUUID(), askingId = randomUUID(), subId = randomUUID()
const now = new Date().toISOString()
const hourAhead = new Date(Date.now() + 3_600_000).toISOString()
const LIVE = 'live-tail-marker-4713'
const SHEET = '[role="dialog"]'
const LIST = '[data-slot="run-activity-dock"][data-presentation="board"]'
const row = (id: string) => `[aria-label="Task relationships"] a[aria-label="Worker task ${id}"]`
const peekButton = (id: string) => `[aria-label="Task relationships"] button[aria-label="Peek at worker ${id}"]`
let root: string, base: string, project: string, server: ChildProcess, browser: AgentBrowser
let diagnostic = ''

type RootDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'root' }>
type WorkerDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>
const step = [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }]
const record = (id: string, title: string, extra: Partial<RunRecord> = {}) =>
  ({ id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.done, createdAt: now, tokensUsed: 0, steps: step, ...extra } satisfies Partial<RunRecord>)
const worker = (id: string, baselineSha: string, extra: Partial<WorkerDelegation> = {}): WorkerDelegation => ({
  role: 'worker', parentRunId: parentId, permissions: [],
  workspace: { ownerRunId: id, resourceId: randomUUID(), kind: 'shared', path: root, hostRunId: parentId, baselineSha }, ...extra,
})
const line = (runId: string, seq: number, type: string, rest: Record<string, unknown> = {}) =>
  JSON.stringify({ seq, ts: now, runId, stepId: 'task', type, ...rest })

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-supervised-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(root, 'README.md'), '# supervised task fixture\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  const head = git('rev-parse', 'HEAD')
  mkdirSync(join(root, '.ai/squawk/runs'), { recursive: true })
  const delegation: RootDelegation = {
    role: 'root', permissions: [],
    receipts: [
      { workerId: taskId, requestId: randomUUID(), requestHash: 'a'.repeat(64) },
      { workerId: askingId, requestId: randomUUID(), requestHash: 'b'.repeat(64) },
      { workerId: subId, supervisorRunId: taskId, requestId: randomUUID(), requestHash: 'c'.repeat(64) },
    ],
  }
  seedRuns(root, [
    // A settled parent refuses to continue its worker: it waits on a timer far ahead instead.
    record(parentId, 'Ship the parser rewrite', {
      status: RUN_STATUS.waiting, worktreePath: root, delegation,
      waits: [{ id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 3600, deadline: hourAhead }],
    }),
    // Its step records the agent session that a Continue resumes.
    record(taskId, 'Audit the parser grammar', { status: RUN_STATUS.review, model: 'claude-sonnet-4-6', effort: 'high', worktreePath: root, delegation: worker(taskId, head), steps: [{ ...step[0]!, sessionId: randomUUID() }] }),
    record(askingId, 'Pick the parser entry point', {
      status: RUN_STATUS.waiting, model: 'claude-opus-4-6', effort: 'medium', worktreePath: root, delegation: worker(askingId, head),
      waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq: 2,
        questions: [{ header: 'Entry', question: 'Which parser entry point should I keep?' }] }],
    }),
    record(subId, 'Check the grammar fixtures', { worktreePath: root, delegation: worker(subId, head, { supervisorRunId: taskId }) }),
  ])
  seedTranscript(join(root, '.ai/squawk/runs', `${taskId}.ndjson`), [
    line(taskId, 1, 'turn.started', { turnId: 'turn-1' }),
    line(taskId, 2, 'item.completed', { item: { kind: 'message', id: 'm1', role: 'assistant', text: 'Read the parser grammar: three rules overlap.' } }),
    line(taskId, 3, 'turn.completed', { turnId: 'turn-1' }),
  ].join('\n') + '\n')
  // A Continue (the live-tail case) runs a worker only on the private evidence a spawn leaves: its
  // execution identity, here one created in-process, and proof its last execution finished.
  writeFileSync(join(root, '.ai/squawk/runs', `${taskId}.identity.json`), JSON.stringify({ kind: 'internal' }), { mode: 0o600 })
  writeFileSync(join(root, '.ai/squawk/runs', `${taskId}.execution.json`), JSON.stringify({ generation: randomUUID(), phase: 'complete' }), { mode: 0o600 })
  seedTranscript(join(root, '.ai/squawk/runs', `${askingId}.ndjson`), [
    line(askingId, 1, 'turn.started', { turnId: 'turn-1' }),
    line(askingId, 2, 'ask.requested', {
      requestId: 'ask-entry', context: 'Two entry points parse the same input.',
      questions: [{ header: 'Entry', question: 'Which parser entry point should I keep?', options: [{ label: 'parse()', description: 'The public one' }, { label: 'parseAll()', description: 'The batch one' }] }],
    }),
    line(askingId, 3, 'worker-question-routed', { askSeq: 2, messageId: randomUUID(), parentRunId: parentId }),
  ].join('\n') + '\n')
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(root, { HSQ_AUTONAME: '0' }), stdio: ['ignore', 'pipe', 'pipe'] })
  server.stdout?.on('data', chunk => { diagnostic += String(chunk) }); server.stderr?.on('data', chunk => { diagnostic += String(chunk) })
  try { base = await waitForFixtureServer(server) }
  catch (error) { throw new Error(`${String(error)}\n${diagnostic}`, { cause: error }) }
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`e2e-supervised-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (artifacts) writeFileSync(join(artifacts, 'server.log'), diagnostic)
  if (root) rmSync(root, { recursive: true, force: true })
})

const route = (id: string, suffix = '') => `/p/${project}/tasks/${id}${suffix}`

/** A fresh page at `path` with the side pane and theme saved as given. */
function openAt(path: string, { width, sidePane, theme }: { width: number; sidePane: boolean; theme: 'light' | 'dark' }) {
  browser.setViewport(width, width < 768 ? 844 : 900)
  browser.goto(`${base}/`)
  browser.evaluate(`(() => {
    localStorage.setItem('cez-theme', ${JSON.stringify(theme)})
    ${sidePane ? `localStorage.setItem('cez-side-pane', 'on'); localStorage.setItem('cez-side-tab', 'overview')` : `localStorage.removeItem('cez-side-pane'); localStorage.removeItem('cez-side-tab')`}
    return true
  })()`)
  browser.goto(`${base}${path}`)
  browser.waitForFunction(`document.documentElement.classList.contains('light') === ${theme === 'light'}`)
}

/** Click a control once it is on screen and nothing covers it. */
function clickOnScreen(selector: string) {
  browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', behavior: 'instant' })`)
  browser.waitForFunction(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)})
    if (!target) return false
    const rect = target.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return rect.top >= 0 && rect.bottom <= innerHeight && target.contains(hit)
  })()`)
  browser.click(selector)
}

/** What the Peek sheet shows: its transcript, metadata, Open task link, and read-only controls. */
function sheetFacts() {
  return waitForSettledSample(browser, `(() => {
    const dialog = document.querySelector(${JSON.stringify(SHEET)})
    return {
      path: location.pathname,
      text: dialog?.textContent ?? '',
      meta: dialog?.querySelector('[data-slot="worker-peek-meta"]')?.textContent ?? '',
      composerInView: dialog?.querySelector('textarea, [contenteditable="true"]') !== null,
      openTask: dialog?.querySelector('[data-slot="worker-peek-open-task"]')?.getAttribute('href') ?? null,
      overflow: document.documentElement.scrollWidth > innerWidth,
    }
  })()`) as { path: string; text: string; meta: string; composerInView: boolean; openTask: string | null; overflow: boolean }
}

const workerLabel = 'Claude Code · claude-sonnet-4-6 · high'

function expectWorkerLabel(selector: string) {
  // innerText inserts a line break after the visually hidden runner name.
  const text = browser.waitForValue(`(() => {
    const row = document.querySelector(${JSON.stringify(selector)})
    return row?.querySelector('[data-slot="runner-icon"] path') ? row.textContent : null
  })()`)
  expect(text).toContain(workerLabel)
}

const cases = [
  { name: '1440 px, side pane off: the whole page', width: 1440, sidePane: false, start: '/overview' },
  { name: '1440 px, side pane on: beside Session', width: 1440, sidePane: true, start: '' },
  { name: '390 px: a page under the header', width: 390, sidePane: false, start: '/overview' },
] as const

describe('supervised worker navigation and Peek sheet (hearsay-tools/squawk#5641)', () => {
  for (const mode of cases) for (const theme of ['light', 'dark'] as const) {
    it(`${mode.name}, ${theme}: roster shows model inline, Peek opens sheet, row opens worker task`, () => {
      openAt(route(parentId, mode.start), { width: mode.width, sidePane: mode.sidePane, theme })
      browser.waitForFunction(`document.querySelector(${JSON.stringify(row(taskId))}) !== null && document.querySelector('[aria-label="Task relationships"] [data-slot="worker-agent"]') !== null`)
      expect(browser.evaluate(`document.querySelector(${JSON.stringify(row(subId))}).getAttribute('href')`)).toBe(route(subId))
      expect(browser.evaluate(`document.querySelector(${JSON.stringify(row(taskId))}).getAttribute('href')`)).toBe(route(taskId))
      expectWorkerLabel(row(taskId))
      if (mode.width === 1440 && !mode.sidePane) {
        browser.screenshot(join(artifacts, `roster-inline-model-${theme}.png`), { viewport: true })
      }

      // Secondary Peek button opens the worker transcript in a Sheet without leaving the parent URL.
      clickOnScreen(peekButton(taskId))
      browser.waitForFunction(`document.querySelector(${JSON.stringify(SHEET)})?.textContent.includes('three rules overlap')`)
      const facts = sheetFacts()
      expect(facts.path).toBe(route(parentId, mode.start))
      expect(facts.text).toContain('Audit the parser grammar')
      expect(facts.meta).toContain(workerLabel)
      expect(facts.composerInView).toBe(false)
      expect(facts.openTask).toBe(route(taskId))
      expect(facts.overflow).toBe(false)
      browser.screenshot(join(artifacts, `peek-${mode.width}-${mode.sidePane ? 'side' : 'page'}-${theme}.png`), { viewport: true })

      // Close sheet via Escape, then click the row to navigate directly to the worker's own task page.
      browser.press('Escape')
      browser.waitForFunction(`document.querySelector(${JSON.stringify(SHEET)}) === null`)
      clickOnScreen(row(taskId))
      browser.waitForFunction(`location.pathname === ${JSON.stringify(route(taskId))} && document.querySelector('[data-route="task-thread"]') !== null`)
      browser.waitForFunction(`document.querySelector('[data-slot="parent-task-link"]')?.getAttribute('href') === ${JSON.stringify(route(parentId, '/overview'))}`)
      if (mode.width === 1440 && !mode.sidePane) {
        browser.screenshot(join(artifacts, `worker-session-${theme}.png`), { viewport: true })
        // Clicking Overview on the worker page opens the worker's own Overview, never the parent's.
        clickOnScreen('[data-slot="run-tabs"] a[href$="/overview"]')
        browser.waitForFunction(`location.pathname === ${JSON.stringify(route(taskId, '/overview'))} && document.body.textContent.includes('claude-sonnet-4-6')`)
        browser.screenshot(join(artifacts, `worker-overview-${theme}.png`), { viewport: true })
      }
    }, 120_000)
  }

  it('the Activity popover: worker rows show model inline and navigate directly to /tasks/:workerId', () => {
    openAt(route(parentId), { width: 1155, sidePane: false, theme: 'dark' })
    const trigger = '[data-slot="run-activity-trigger"]'
    browser.waitForFunction(`document.querySelector('${trigger}') !== null`)
    clickOnScreen(trigger)
    const popoverRow = `[data-slot="run-activity-popover"] ${row(taskId)}`
    browser.waitForFunction(`document.querySelector(${JSON.stringify(popoverRow)}) !== null && document.querySelector('[data-slot="run-activity-popover"] [data-slot="worker-agent"]') !== null`)
    expect(browser.evaluate(`document.querySelector(${JSON.stringify(popoverRow)}).getAttribute('href')`)).toBe(route(taskId))
    expectWorkerLabel(popoverRow)
    clickOnScreen(popoverRow)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(route(taskId))} && document.querySelector('[data-slot="run-activity-popover"]') === null`)
  }, 120_000)

  it('the Peek sheet updates while the worker runs and links asking workers to Needs you', async () => {
    openAt(route(parentId, '/overview'), { width: 1440, sidePane: false, theme: 'light' })
    browser.waitForFunction(`document.querySelector(${JSON.stringify(peekButton(taskId))}) !== null`)
    clickOnScreen(peekButton(taskId))
    browser.waitForFunction(`document.querySelector(${JSON.stringify(SHEET)})?.textContent.includes('three rules overlap')`)
    const continued = await fetch(`${base}/api/v1/runs/${taskId}/continue`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `Check the overlap again. ${LIVE}` }),
    })
    expect(continued.ok, await continued.text()).toBe(true)
    browser.waitForFunction(`(document.querySelector(${JSON.stringify(SHEET)})?.textContent.split(${JSON.stringify(LIVE)}).length ?? 0) > 2`)
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(SHEET)}) === null`)

    // Asking worker shows read-only question card in Peek and links Open task to /needs-you.
    clickOnScreen(peekButton(askingId))
    const card = `${SHEET} [data-slot="ask-card"][data-read-only="true"]`
    browser.waitForFunction(`document.querySelector(${JSON.stringify(card)})?.textContent.includes('Which parser entry point should I keep?')`)
    expect(browser.text(`${card} [data-slot="ask-supervisor-notified"]`)).toBe('Supervisor notified')
    expect(browser.evaluate(`document.querySelector('${SHEET} [data-slot="worker-peek-open-task"]').getAttribute('href')`)).toBe(route(askingId, '/needs-you'))
  }, 120_000)

  it('retired /tasks/:id/overview/task/:taskId URLs fall back to the Overview list', () => {
    openAt(route(parentId, `/overview/task/${taskId}`), { width: 1440, sidePane: false, theme: 'light' })
    browser.waitForFunction(`document.querySelector(${JSON.stringify(LIST)}) !== null`)
    expect(browser.count('[data-slot="activity-task"]')).toBe(0)
  }, 120_000)
})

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
 * A supervised task opens inside its supervisor's Activity tab (hearsay-tools/squawk#4713, the
 * supervised-task half of the task-page spec's second browser spec): from its row, on the whole
 * page and beside Session at 1440 px and as a page at 390 px. The view is the task's own read-only
 * transcript with its live tail, under the back row; Back and the back row return to the list.
 */
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/supervised-task-activity')
const parentId = randomUUID(), taskId = randomUUID(), askingId = randomUUID(), subId = randomUUID()
const now = new Date().toISOString()
const hourAhead = new Date(Date.now() + 3_600_000).toISOString()
const LIVE = 'live-tail-marker-4713'
const VIEW = '[data-slot="activity-task"]'
const LIST = '[data-slot="run-activity-dock"][data-presentation="board"]'
const row = (id: string) => `[aria-label="Task relationships"] a[aria-label="Worker task ${id}"]`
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
    record(taskId, 'Audit the parser grammar', { status: RUN_STATUS.review, worktreePath: root, delegation: worker(taskId, head), steps: [{ ...step[0]!, sessionId: randomUUID() }] }),
    record(askingId, 'Pick the parser entry point', {
      status: RUN_STATUS.waiting, worktreePath: root, delegation: worker(askingId, head),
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
    { env: fixtureServeEnv(root, { CEZ_AUTONAME: '0' }), stdio: ['ignore', 'pipe', 'pipe'] })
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

/** What the view shows: where it is, its transcript and the controls it must not have. */
function viewFacts() {
  return waitForSettledSample(browser, `(() => {
    const view = document.querySelector(${JSON.stringify(VIEW)})
    const side = document.querySelector('[data-slot="side-pane"]')
    return {
      path: location.pathname,
      inSidePane: side?.contains(view) ?? false,
      sessionMounted: document.querySelector('[data-route="task-thread"]') !== null,
      text: view?.textContent ?? '',
      composerInView: view?.querySelector('textarea, [contenteditable="true"]') !== null,
      buttonsInView: [...(view?.querySelectorAll('button') ?? [])].map(button => button.getAttribute('aria-label') ?? button.textContent?.trim()),
      openTask: view?.querySelector('[data-slot="activity-open-task"]')?.getAttribute('href') ?? null,
      activityTab: document.querySelector('[data-slot="run-tabs"] [aria-current="page"]')?.textContent ?? null,
      overflow: document.documentElement.scrollWidth > innerWidth,
      dialog: document.querySelector('[role="dialog"]') !== null,
    }
  })()`) as { path: string; inSidePane: boolean; sessionMounted: boolean; text: string; composerInView: boolean; buttonsInView: string[]; openTask: string | null; activityTab: string | null; overflow: boolean; dialog: boolean }
}

function expectTaskView(facts: ReturnType<typeof viewFacts>) {
  expect(facts.path).toBe(route(parentId, `/overview/task/${taskId}`))
  expect(facts.text).toContain('Audit the parser grammar')
  expect(facts.text).toContain('Read the parser grammar: three rules overlap.')
  expect(facts.composerInView).toBe(false)
  expect(facts.buttonsInView.filter(name => /Send|Stop|Finish|Continue|Archive/.test(name ?? ''))).toEqual([])
  expect(facts.openTask).toBe(route(taskId))
  expect(facts.overflow).toBe(false)
  expect(facts.dialog).toBe(false)
}

/** The list again at `path`: the dock in its panel presentation, and no task view. */
function waitForList(path: string) {
  browser.waitForFunction(`document.querySelector(${JSON.stringify(VIEW)}) === null && document.querySelector(${JSON.stringify(LIST)}) !== null && location.pathname === ${JSON.stringify(path)}`)
}

const cases = [
  { name: '1440 px, side pane off: the whole page', width: 1440, sidePane: false, start: '/overview' },
  { name: '1440 px, side pane on: beside Session', width: 1440, sidePane: true, start: '' },
  { name: '390 px: a page under the header', width: 390, sidePane: false, start: '/overview' },
] as const

describe('a supervised task inside the Activity tab (hearsay-tools/squawk#4713)', () => {
  for (const mode of cases) for (const theme of ['light', 'dark'] as const) {
    it(`${mode.name}, ${theme}: its row opens the read-only transcript; Back and the back row return to the list`, () => {
      openAt(route(parentId, mode.start), { width: mode.width, sidePane: mode.sidePane, theme })
      browser.waitForFunction(`document.querySelector(${JSON.stringify(row(taskId))}) !== null && document.querySelector('[aria-label="Task relationships"] [data-slot="worker-item"][data-status]') !== null`)
      // A sub-worker (another worker supervises it) keeps its link to its own page.
      expect(browser.evaluate(`document.querySelector(${JSON.stringify(row(subId))}).getAttribute('href')`)).toBe(route(subId))
      expect(browser.evaluate(`document.querySelector(${JSON.stringify(row(taskId))}).getAttribute('href')`)).toBe(route(parentId, `/overview/task/${taskId}`))

      clickOnScreen(row(taskId))
      browser.waitForFunction(`document.querySelector(${JSON.stringify(VIEW)})?.textContent.includes('three rules overlap')`)
      const facts = viewFacts()
      expectTaskView(facts)
      expect(facts.inSidePane).toBe(mode.sidePane)
      expect(facts.sessionMounted).toBe(mode.sidePane)
      browser.screenshot(join(artifacts, `task-${mode.width}-${mode.sidePane ? 'side' : 'page'}-${theme}.png`), { viewport: true })

      // Back returns to where the row was clicked: the Activity tab, or Session beside the list.
      browser.evaluate('history.back(); true')
      waitForList(route(parentId, mode.start))
      browser.evaluate('history.forward(); true')
      browser.waitForFunction(`document.querySelector(${JSON.stringify(VIEW)}) !== null`)
      clickOnScreen('[data-slot="activity-back"]')
      waitForList(route(parentId, '/overview'))
      if (mode.sidePane) expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).toBe('overview')
    }, 120_000)
  }

  it('the Activity popover: a supervised task\'s row opens the task inside Activity and the popover closes', () => {
    openAt(route(parentId), { width: 1440, sidePane: false, theme: 'dark' })
    const trigger = '[data-slot="run-activity-trigger"]'
    browser.waitForFunction(`document.querySelector('${trigger}') !== null`)
    clickOnScreen(trigger)
    const popoverRow = `[data-slot="run-activity-popover"] ${row(taskId)}`
    browser.waitForFunction(`document.querySelector(${JSON.stringify(popoverRow)}) !== null`)
    // The row points into Activity from its first render (hearsay-tools/squawk#5223).
    expect(browser.evaluate(`document.querySelector(${JSON.stringify(popoverRow)}).getAttribute('href')`)).toBe(route(parentId, `/overview/task/${taskId}`))
    clickOnScreen(popoverRow)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(VIEW)}) !== null && document.querySelector('[data-slot="run-activity-popover"]') === null`)
    expectTaskView(viewFacts())
  }, 120_000)

  it('the transcript updates while the supervised task runs', async () => {
    openAt(route(parentId, `/overview/task/${taskId}`), { width: 1440, sidePane: true, theme: 'light' })
    browser.waitForFunction(`document.querySelector(${JSON.stringify(VIEW)})?.textContent.includes('three rules overlap')`)
    const continued = await fetch(`${base}/api/v1/runs/${taskId}/continue`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `Check the overlap again. ${LIVE}` }),
    })
    expect(continued.ok, await continued.text()).toBe(true)
    // The task's own reply arrives over its live tail: the view was not reloaded.
    browser.waitForFunction(`(document.querySelector(${JSON.stringify(VIEW)})?.textContent.split(${JSON.stringify(LIVE)}).length ?? 0) > 2`)
    expectTaskView(viewFacts())
    browser.screenshot(join(artifacts, 'task-live-tail.png'), { viewport: true })
  }, 120_000)

  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: a supervised question shows read-only inside the Activity tab with Supervisor notified; Open task goes to its Needs you tab`, () => {
      openAt(route(parentId, `/overview/task/${askingId}`), { width: 1440, sidePane: true, theme })
      const card = `${VIEW} [data-slot="ask-card"][data-read-only="true"]`
      browser.waitForFunction(`document.querySelector(${JSON.stringify(card)})?.textContent.includes('Which parser entry point should I keep?')`)
      expect(browser.text(`${card} [data-slot="ask-supervisor-notified"]`)).toBe('Supervisor notified')
      expect(browser.count(`${VIEW} [data-slot="ask-card"] button`)).toBe(0)
      expect(browser.count(`${VIEW} textarea`)).toBe(0)
      expect(browser.evaluate(`document.querySelector('${VIEW} [data-slot="activity-open-task"]').getAttribute('href')`)).toBe(route(askingId, '/needs-you'))
      browser.screenshot(join(artifacts, `task-routed-question-${theme}.png`), { viewport: true })
    }, 120_000)
  }

  it('Open task leaves for the supervised task\'s own page', () => {
    openAt(route(parentId, `/overview/task/${taskId}`), { width: 1440, sidePane: false, theme: 'light' })
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="activity-open-task"]') !== null`)
    clickOnScreen(`${VIEW} [data-slot="activity-open-task"]`)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(route(taskId))} && document.querySelector('[data-route="task-thread"]') !== null`)
  }, 120_000)

  it('a task id this task does not supervise shows the Activity list; the URL does not change', () => {
    openAt(route(parentId, `/overview/task/${subId}`), { width: 1440, sidePane: false, theme: 'light' })
    browser.waitForFunction(`document.querySelector(${JSON.stringify(LIST)}) !== null`)
    expect(browser.count(VIEW)).toBe(0)
    expect(browser.evaluate('location.pathname')).toBe(route(parentId, `/overview/task/${subId}`))
  }, 120_000)
})

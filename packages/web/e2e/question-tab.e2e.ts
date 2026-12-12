import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS, STEP_STATUS, STEP_KIND } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { captureFixtureServer, spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { waitForStatus } from './poll'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { waitForSettledSample, waitForVisibleTransitions } from './visual-ready'
// fixture-server starts: 1

/**
 * The Question tab (hearsay-tools/squawk#4711): a task with a pending question shows the tab with
 * a dot. With the side pane off, below 1280 px and on a phone the Question view takes the whole
 * page; with the side pane on, it shows beside Session and Session's card folds to one row. Two
 * dry-run tasks ask live questions, so an answer from the view is a real answer. A seeded worker
 * holds a question routed to its parent: the same tab shows its read-only card. jsdom has no
 * layout, so the scroll owners, the folded row and the page geometry are measured here.
 */

// real-clock: the seeded records need a fixed createdAt; no check reads a date or an age.
const now = '2026-12-03T10:00:00.000Z'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/question-tab')
const WAITING = 'abababab-4711-4222-8333-000000000001'
const WORKER = 'abababab-4711-4222-8333-000000000002'
const PARENT = 'abababab-4711-4222-8333-000000000003'
const STEPPED = 'abababab-4711-4222-8333-000000000004'
const SHORT = 'abababab-4711-4222-8333-000000000005'
const CONTEXT = Array.from({ length: 40 }, (_, index) => `Context paragraph ${index + 1}: the proposal the question is about.`).join('\n\n')

const VIEW = '[data-slot="question-view"]'
const VIEW_CARD = `${VIEW} [data-slot="ask-card"]`
const PINNED = '[data-slot="ask-card"][data-pinned="true"]'
const SESSION = '[data-slot="task-main"] [data-slot="thread-transcript"]'
const SIDE_QUESTION = '[data-slot="side-pane"][data-tab="question"]'

function transcript(runId: string, sessionId: string, ask: Record<string, unknown>, after: Array<Record<string, unknown>> = []) {
  const lines: Array<Record<string, unknown>> = [
    { type: 'step-start', stepId: 'task', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId, backend: 'claude', stepId: 'task' },
    { type: 'turn.started', turnId: 'turn_1', stepId: 'task' },
  ]
  for (let index = 1; index <= 12; index += 1) {
    lines.push({ type: 'item.completed', stepId: 'task', item: { kind: 'message', id: `update_${index}`, role: 'assistant', text: `Update ${index}: I read the module and compared the two designs.` } })
  }
  lines.push({ type: 'ask.requested', stepId: 'task', requestId: `ask-${runId}`, ...ask })
  const askSeq = lines.length
  lines.push(...after.map(line => ({ ...line, askSeq })))
  return {
    // The record's open wait carries the card, as a live `squawk_ask` wait does: a question waits.
    wait: { askSeq, context: ask.context, questions: ask.questions },
    ndjson: lines.map((line, index) => JSON.stringify({ ...line, seq: index + 1, ts: new Date(Date.parse(now) + index * 10).toISOString(), runId })).join('\n') + '\n',
  }
}

function waitingRun(id: string, title: string, sessionId: string, wait: Record<string, unknown>, extra: Partial<RunRecord> = {}) {
  return {
    id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting, createdAt: now,
    tokensUsed: 0, archived: false,
    steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId }],
    waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn_1', ...wait }],
    ...extra,
  } satisfies Partial<RunRecord> & { id: string }
}

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let project: string
/** Two dry-run tasks, each waiting on a live question: one is answered on the whole page, one beside Session. */
let livePage: string
let liveSide: string
/** Two more live questions: Session chooses an option first, then the view answers on the whole page or beside Session. */
let chosenPage: string
let chosenSide: string

async function startLiveTask(): Promise<string> {
  const response = await fetch(`${baseUrl}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'Ask how to go on. mock:md', workflow: 'quick-task' }),
  })
  expect(response.ok).toBe(true)
  const id = ((await response.json()) as { id: string }).id
  await waitForStatus(baseUrl, id, ['waiting'])
  return id
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-question-tab-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# question tab e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  mkdirSync(join(dataRoot, '.ai/cezar/runs'), { recursive: true })
  const waiting = transcript(WAITING, 'a0000000-0000-4000-8000-000000004711', {
    context: CONTEXT,
    questions: [{ header: 'Approach', question: 'Which approach should I take?', options: [{ label: 'Minimal', description: 'Small change' }, { label: 'Expanded', description: 'Wider change' }] }],
  })
  const routed = transcript(WORKER, 'a0000000-0000-4000-8000-000000004712', {
    context: 'The worker found two ways to split the module.',
    questions: [{ header: 'Split', question: 'Which split should the worker take?', options: [{ label: 'By route' }, { label: 'By feature' }] }],
  }, [{ type: 'supervisor-question-notified', stepId: 'task', supervisorRunId: PARENT, noticeId: randomUUID() }])
  const tall = (text: string) => `${text}: ${'The description runs over several lines on a phone so the option is tall. '.repeat(3)}`
  const stepped = transcript(STEPPED, 'a0000000-0000-4000-8000-000000004713', {
    context: CONTEXT,
    questions: [
      { header: 'Scope', question: 'How wide should the change be?', options: ['Minimal', 'Expanded', 'Rewrite', 'Split'].map(label => ({ label, description: tall(label) })) },
      { header: 'Risk', question: 'How should I land it?', options: ['Flag', 'Direct', 'Staged', 'Revert plan'].map(label => ({ label, description: tall(label) })) },
      { header: 'Tests', question: 'Which tests should I add?', options: [{ label: 'Unit' }, { label: 'E2E' }] },
      { header: 'Docs', question: 'Where should the notes go?', options: ['Spec', 'ADR', 'README', 'Guide'].map(label => ({ label, description: tall(label) })) },
    ],
  })
  // Rubric v3 round 6: short context and four described options, the cockpit audit's question.
  const short = transcript(SHORT, 'a0000000-0000-4000-8000-000000004714', {
    context: 'Both in-memory and Redis-backed limiters are wired in `src/rate-limit/sliding-window.ts`. Choose how burst traffic should behave when Redis is temporarily unreachable.',
    questions: [{ header: 'Fallback', question: 'How should the API handle requests if the rate-limit store is unreachable?', options: [
      { label: 'Fail open with warning (Recommended)', description: 'Allow requests through and emit a structured degraded-mode metric.' },
      { label: 'Local in-memory fallback', description: 'Apply conservative per-instance limits until Redis recovers.' },
      { label: 'Fail closed with 503', description: 'Reject public traffic when quota state cannot be verified.' },
      { label: 'Bypass authenticated callers only', description: 'Fail open for signed-in accounts and limit anonymous IPs locally.' },
    ] }],
  })
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${SHORT}.ndjson`), short.ndjson)
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${STEPPED}.ndjson`), stepped.ndjson)
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${WAITING}.ndjson`), waiting.ndjson)
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${WORKER}.ndjson`), routed.ndjson)
  seedRuns(dataRoot, [
    waitingRun(WAITING, 'Answer a question with long context', 'a0000000-0000-4000-8000-000000004711', waiting.wait),
    waitingRun(STEPPED, 'Answer four questions with long context', 'a0000000-0000-4000-8000-000000004713', stepped.wait),
    waitingRun(SHORT, 'Answer four options with short context', 'a0000000-0000-4000-8000-000000004714', short.wait),
    waitingRun(WORKER, 'Worker asks its parent', 'a0000000-0000-4000-8000-000000004712', routed.wait, {
      delegation: {
        role: 'worker', parentRunId: PARENT, permissions: [],
        workspace: { ownerRunId: WORKER, resourceId: randomUUID(), kind: 'owned-isolated', path: join(dataRoot, '.ai/cezar/worktrees', WORKER), branch: `cez/${WORKER.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
      },
    }),
    {
      id: PARENT, title: 'Parent of the worker', titleSummary: 'Parent of the worker', task: 'Parent of the worker', workflow: 'quick-task', runner: 'claude',
      // Waiting on its worker: a live parent keeps the worker's question routed to it.
      status: RUN_STATUS.waiting, createdAt: now, tokensUsed: 0, archived: false, steps: [],
      delegation: {
        role: 'root', permissions: [], receipts: [{ workerId: WORKER, requestId: randomUUID(), requestHash: 'a'.repeat(64) }],
        wait: { id: randomUUID(), workerIds: [WORKER], deadline: new Date(Date.now() + 3_600_000).toISOString(), phase: 'parked', outcomes: [] },
      },
    },
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(dataRoot, { CEZ_AUTONAME: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const diagnostics = captureFixtureServer(server)
  try {
    baseUrl = await waitForFixtureServer(server)
  } catch (error) {
    throw new Error(`${String(error)}\nFixture startup: ${JSON.stringify(diagnostics())}`, { cause: error })
  }
  project = await bootProjectId(baseUrl)
  // A waiting run holds no slot, so the four start together and each parks at its question.
  ;[livePage, liveSide, chosenPage, chosenSide] = await Promise.all([startLiveTask(), startLiveTask(), startLiveTask(), startLiveTask()])
  browser = AgentBrowser.open(`e2e-question-tab-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

const path = (id: string, tab = '') => `/p/${project}/tasks/${id}${tab ? `/${tab}` : ''}`
const questionTab = (id: string) => `[data-slot="run-tabs"] a[href="${path(id, 'question')}"]`

/** Open a task with the side-pane switch set first: `off` (the default), or `on`. */
/** On a phone Session's dock starts folded to the strip: tap the Question tab open. */
function unfoldPinned() {
  browser.waitForFunction(`document.querySelector('[data-slot="card-dock-tab"]') !== null && document.querySelector(${JSON.stringify(PINNED)}) === null`)
  browser.click('[data-slot="card-dock-tab"]')
  browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
}

function open(id: string, width: number, height: number, pane: 'on' | 'off' = 'off', tab = '') {
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}${path(id)}`)
  browser.evaluate(`(() => {
    localStorage.removeItem('cez-side-pane'); localStorage.removeItem('cez-side-tab');
    // The Question pane takes the task's shared width: the task's saved entry, else the last width.
    localStorage.removeItem('cez-preview-tasks'); localStorage.removeItem('cez.preview.pane-width');
    ${pane === 'on' ? `localStorage.setItem('cez-side-pane', 'on');` : ''}
  })()`)
  browser.goto(`${baseUrl}${path(id, tab)}`)
  browser.waitForFunction(`window.__cezIdle === true`)
}

/** The page shows `tab` of task `id`: its URL and the layout's rendered route in one snapshot.
 *  The router commits a navigation in a React transition, after the URL changes, so the URL alone
 *  can lead the page (hearsay-tools/squawk#5271). */
function routeShown(id: string, tab: 'session' | 'question' = 'session') {
  const expected = path(id, tab === 'session' ? '' : tab)
  return browser.waitForValue(`location.pathname === ${JSON.stringify(expected)} && document.querySelector('[data-slot="task-layout"]')?.dataset.taskRoute === ${JSON.stringify(tab)}`,
    (value): value is true => value === true, { failure: `the page did not show ${expected}` })
}

/** The Question view's box, its card's box and the window's own scroll. */
interface ViewSample {
  view: { top: number; bottom: number }
  card: { top: number; bottom: number }
  context: { scrolls: boolean; scrollTop: number; height: number } | null
  header: number
  windowScroll: number
  viewport: number
  folded: string | null
}

const viewSample = `(() => {
  const view = document.querySelector(${JSON.stringify(VIEW)});
  const card = document.querySelector(${JSON.stringify(VIEW_CARD)});
  if (!view || !card || document.fonts.status !== 'loaded') return null;
  const context = view.querySelector('[data-slot="question-view-context"]');
  const header = document.querySelector('[data-slot="run-tabs"]');
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) } };
  return {
    view: box(view), card: box(card),
    context: context ? { scrolls: context.scrollHeight > context.clientHeight + 1, scrollTop: Math.round(context.scrollTop), height: Math.round(context.getBoundingClientRect().height) } : null,
    header: header ? Math.round(header.getBoundingClientRect().bottom) : 0,
    windowScroll: Math.round(document.scrollingElement.scrollTop),
    viewport: innerHeight,
    folded: card.dataset.folded ?? null,
  };
})()`

function sampleView(matcher: (value: ViewSample) => boolean = () => true): ViewSample {
  return waitForSettledSample<ViewSample>(browser, viewSample, (value) => value !== null && matcher(value as ViewSample), VIEW_CARD)
}

/** The PR's evidence: one viewport screenshot in each theme, the dark one first. */
function shootBothThemes(name: string) {
  waitForVisibleTransitions(browser)
  browser.screenshot(join(artifacts, `${name}-dark.png`), { viewport: true })
  browser.evaluate(`document.documentElement.classList.add('light')`)
  waitForVisibleTransitions(browser)
  browser.screenshot(join(artifacts, `${name}-light.png`), { viewport: true })
  browser.evaluate(`document.documentElement.classList.remove('light')`)
  waitForVisibleTransitions(browser)
}

/** Pick the first option of the view's question and send it. */
function answerFromView(scope: string) {
  browser.waitForFunction(`document.querySelector('${scope} [data-slot="ask-question"] button') !== null`)
  const label = browser.evaluate(`document.querySelector('${scope} [data-slot="ask-question"] button').textContent.trim()`) as string
  browser.click(`${scope} [data-slot="ask-question"] button`)
  browser.evaluate(`(() => {
    const send = [...document.querySelectorAll('${scope} [data-slot="ask-footer"] button')].find(el => el.textContent.includes('Send answer'));
    if (send && !send.disabled) send.click();
  })()`)
  return label
}

const COMMENT = 'A comment typed in Session'

/**
 * Choose the second option in Session's pinned card and keep it unsent. The live question has one
 * question, so an option sends on one tap; an open comment turns that off, and the draft carries
 * the comment too.
 */
function chooseInSession() {
  browser.click(`${PINNED} [data-slot="ask-add-comment"]`)
  browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-additional-comment"]') !== null`)
  browser.fill(`${PINNED} [data-slot="ask-additional-comment"]`, COMMENT)
  const option = `${PINNED} [data-slot="ask-options"] > button:nth-of-type(2)`
  const label = browser.evaluate(`document.querySelector('${option}').firstElementChild.textContent.trim()`) as string
  browser.click(option)
  expect(pressedOptions(PINNED)).toEqual([label])
  return label
}

/** The labels of the pressed options in `scope`'s question, once one is pressed. */
function pressedOptions(scope: string) {
  return browser.waitForValue(`(() => {
    const pressed = [...document.querySelectorAll('${scope} [data-slot="ask-options"] > button[aria-pressed="true"]')];
    return pressed.length > 0 ? pressed.map(el => el.firstElementChild.textContent.trim()) : null;
  })()`, (value): value is string[] => Array.isArray(value), { failure: `no option is chosen in ${scope}` })
}

/** The view shows Session's choice and comment; its Send answer sends them, and Session shows the answer. */
function answerChoiceFromView(id: string, scope: string, label: string) {
  expect(pressedOptions(scope)).toEqual([label])
  expect(browser.waitForValue(`document.querySelector('${scope} [data-slot="ask-additional-comment"]')?.value ?? null`, (value): value is string => value === COMMENT))
    .toBe(COMMENT)
  browser.evaluate(`[...document.querySelectorAll('${scope} [data-slot="ask-footer"] button')].find(el => el.textContent.trim() === 'Send answer').click()`)
  routeShown(id)
  browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}) && el.textContent.includes(${JSON.stringify(COMMENT)}))`)
}

describe('the Question tab', () => {
  it('answers a live question from the whole-page view at 1440 px with the side pane off', () => {
    open(livePage, 1440, 900, 'off')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    expect(browser.count(`${questionTab(livePage)} [data-slot="question-tab-dot"]`)).toBe(1)
    browser.click(questionTab(livePage))
    routeShown(livePage, 'question')
    const view = sampleView()
    // The view takes the page under the header; Session is not mounted.
    expect(view.view.top).toBeGreaterThanOrEqual(view.header)
    expect(view.view.bottom).toBeLessThanOrEqual(view.viewport + 1)
    expect(view.folded).toBe(view.context !== null ? 'false' : null)
    expect(browser.count(SESSION)).toBe(0)
    expect(browser.evaluate(`document.querySelector('${questionTab(livePage)}').getAttribute('aria-current')`)).toBe('page')
    shootBothThemes('question-1440-pane-off')
    const label = answerFromView(VIEW)
    routeShown(livePage)
    browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}))`)
    expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).toBeNull()
  })

  it('answers a live question from the side pane at 1440 px: Session stays mounted, its card folds to one row', () => {
    open(liveSide, 1440, 900, 'on')
    browser.waitForFunction(`document.querySelector('${SESSION}') !== null && document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    expect(browser.evaluate(`(window.__sessionMount = document.querySelector('${SESSION}')) !== null`)).toBe(true)
    browser.click(questionTab(liveSide))
    routeShown(liveSide, 'question')
    browser.waitForFunction(`document.querySelector('${SIDE_QUESTION} ${VIEW}') !== null`)
    // Session's dock shows only the strip with Question active; one answer form shows, in the side pane.
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) === null && document.querySelector('[data-slot="card-dock-tab"][aria-selected="true"]') !== null`)
    expect(browser.count('[data-slot="ask-question"]')).toBe(1)
    expect(browser.count(`${SIDE_QUESTION} [data-slot="ask-question"]`)).toBe(1)
    expect(browser.evaluate(`document.querySelector('${SESSION}') === window.__sessionMount`)).toBe(true)
    // An open tab: the side tab is never saved as Question.
    expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).not.toBe('question')
    shootBothThemes('question-1440-pane-on')
    const label = answerFromView(SIDE_QUESTION)
    routeShown(liveSide)
    browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}))`)
    expect(browser.evaluate(`document.querySelector('${SESSION}') === window.__sessionMount && window.__sessionMount.isConnected`)).toBe(true)
    expect(browser.count(SIDE_QUESTION)).toBe(0)
    expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).not.toBe('question')
  })

  it('answers from the whole-page view at 1440 px with the side pane off, after it chose an option in Session', () => {
    open(chosenPage, 1440, 900, 'off')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    const label = chooseInSession()
    browser.click(questionTab(chosenPage))
    routeShown(chosenPage, 'question')
    browser.waitForFunction(`document.querySelector('${VIEW_CARD}') !== null`)
    expect(browser.count(SESSION)).toBe(0)
    answerChoiceFromView(chosenPage, VIEW, label)
  })

  it('answers from the side pane at 1440 px, after it chose an option in Session: the view shows the choice', () => {
    open(chosenSide, 1440, 900, 'on')
    browser.waitForFunction(`document.querySelector('${SESSION}') !== null && document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    const label = chooseInSession()
    browser.click(questionTab(chosenSide))
    routeShown(chosenSide, 'question')
    browser.waitForFunction(`document.querySelector('${SIDE_QUESTION} ${VIEW_CARD}') !== null`)
    // One answer form: Session's dock shows only the strip with Question active, the view beside it holds the choice.
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) === null && document.querySelector('[data-slot="card-dock-tab"][aria-selected="true"]') !== null`)
    expect(browser.count('[data-slot="ask-question"]')).toBe(1)
    answerChoiceFromView(chosenSide, SIDE_QUESTION, label)
    expect(browser.count(SIDE_QUESTION)).toBe(0)
  })

  it('keeps the reply text typed in Session\'s question card as the view\'s reply', () => {
    open(WAITING, 1440, 900, 'off')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    browser.click(`${PINNED} [data-slot="ask-mode-reply"]`)
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-free-text"] textarea') !== null`)
    browser.fill(`${PINNED} [data-slot="ask-free-text"] textarea`, 'A reply typed in Session')
    browser.click(questionTab(WAITING))
    routeShown(WAITING, 'question')
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-mode-reply"]') !== null`)
    if (browser.count(`${VIEW} textarea`) === 0) browser.click(`${VIEW} [data-slot="ask-mode-reply"]`)
    expect(browser.waitForValue(`document.querySelector('${VIEW} textarea')?.value ?? null`, (value): value is string => value === 'A reply typed in Session'))
      .toBe('A reply typed in Session')
  })

  it('walks the tab at 1024 px with no side pane: the context scrolls and the card stays in view', () => {
    open(WAITING, 1024, 768, 'on')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    // Below 1280 px the side pane cannot show, so Session's card starts open in the dock.
    expect(browser.evaluate(`document.querySelector('[data-slot="card-dock-tab"]')?.getAttribute('aria-selected') ?? null`)).toBe('true')
    browser.click(`${PINNED} [data-slot="ask-show-context"]`)
    routeShown(WAITING, 'question')
    const before = sampleView((value) => value.context !== null)
    expect(before.context?.scrolls).toBe(true)
    expect(before.context?.scrollTop).toBe(0)
    expect(before.folded).toBe('false')
    expect(before.card.bottom).toBeLessThanOrEqual(before.viewport + 1)
    expect(before.view.top).toBeGreaterThanOrEqual(before.header)
    expect(browser.text(`${VIEW} [data-slot="ask-context"]`)).toContain('Context paragraph 40:')
    shootBothThemes('question-1024')
    // Folding the Question view card on desktop gives the long context almost the full pane.
    browser.click(`${VIEW} [data-slot="ask-fold"]`)
    const foldedDesktop = sampleView((value) => value.folded === 'true')
    expect(foldedDesktop.card.bottom - foldedDesktop.card.top).toBeLessThanOrEqual(60)
    expect(foldedDesktop.context!.height).toBeGreaterThan(before.context!.height + 100)
    shootBothThemes('question-1024-folded')
    browser.click(`${VIEW} [data-slot="ask-folded-row"]`)
    sampleView((value) => value.folded === 'false')
    browser.evaluate(`(() => { const context = document.querySelector('${VIEW} [data-slot="question-view-context"]'); context.scrollTop = context.scrollHeight })()`)
    const after = sampleView((value) => (value.context?.scrollTop ?? 0) > 0)
    // The context scrolled inside its own region; the card and the page did not move.
    expect(after.card).toEqual(before.card)
    expect(after.windowScroll).toBe(0)
    // `Show where it was asked` goes back to Session at the question's place.
    browser.click(`${VIEW} [data-slot="ask-show-origin"]`)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(path(WAITING))} && document.querySelector('[data-slot="ask-origin"]') !== null`)
    browser.waitForValue(`document.activeElement === document.querySelector('[data-slot="ask-origin"]')`,
      (value): value is true => value === true, { failure: 'Session did not focus the place the question was asked' })
  })

  it('walks the tab at 390 px: Question tab is reachable without scrolling, Context opens the view, and its card folds to read the context', () => {
    open(WAITING, 390, 844, 'on')
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-strip"]') !== null`)
    // Directly after Session and wholly inside the phone tab row without horizontal scrolling.
    expect(browser.waitForValue(`(() => {
      if (document.fonts.status !== 'loaded') return null;
      const row = document.querySelector('[data-slot="run-tabs"]');
      const question = row?.querySelector(${JSON.stringify(questionTab(WAITING))});
      if (!row || !question) return null;
      const links = [...row.querySelectorAll(':scope > a')];
      const rowBox = row.getBoundingClientRect();
      const qBox = question.getBoundingClientRect();
      return {
        index: links.indexOf(question),
        scrollLeft: Math.round(row.scrollLeft),
        visibleWithoutScroll: qBox.left >= rowBox.left - 1 && qBox.right <= rowBox.right + 1,
        touchHeight: qBox.height >= 44,
        touchWidth: qBox.width >= 44,
      };
    })()`)).toEqual({ index: 1, scrollLeft: 0, visibleWithoutScroll: true, touchHeight: true, touchWidth: true })
    shootBothThemes('question-tab-session-390')
    // Tapping the Question tab directly opens the view without scrolling the tab row.
    browser.click(questionTab(WAITING))
    routeShown(WAITING, 'question')
    sampleView((value) => value.context !== null)
    // Back on Session, Context opens the same Question view under the header.
    browser.click(`[data-slot="run-tabs"] a[href="${path(WAITING)}"]`)
    routeShown(WAITING)
    unfoldPinned()
    expect(browser.text(`${PINNED} [data-slot="ask-show-context"]`)).toBe('Context')
    browser.click(`${PINNED} [data-slot="ask-show-context"]`)
    routeShown(WAITING, 'question')
    const view = sampleView((value) => value.context !== null)
    expect(view.view.top).toBeGreaterThanOrEqual(view.header)
    expect(view.folded).toBe('false')
    expect(browser.count(`${VIEW} [data-slot="ask-fold"]`)).toBe(1)
    expect(view.windowScroll).toBe(0)
    // hearsay-tools/squawk#4933: on a phone the view scrolls as one page; the context does not
    // scroll on its own, and at the end of the scroll the whole card, its last option and its
    // footer are in view, the last option above the footer.
    expect(view.context?.scrolls).toBe(false)
    // Below 768 px the question's tag sits above its heading, so the heading keeps the full width.
    expect(browser.evaluate(`(() => { const start = document.querySelector('${VIEW} [data-slot="ask-step-start"]');
      const [tag, heading] = start.children; return { stacked: tag.getBoundingClientRect().bottom <= heading.getBoundingClientRect().top + 1,
        startsTheRow: Math.round(heading.getBoundingClientRect().left) === Math.round(start.getBoundingClientRect().left) } })()`))
      .toEqual({ stacked: true, startsTheRow: true })
    expect(browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight;
      const footer = view.querySelector('[data-slot="ask-footer"]').getBoundingClientRect();
      const last = [...view.querySelectorAll('[data-slot="ask-options"] > *')].at(-1).getBoundingClientRect();
      const card = view.querySelector('[data-slot="ask-card"]').getBoundingClientRect();
      return { scrolled: view.scrollTop > 0, lastAboveFooter: last.bottom <= footer.top + 1, cardInView: card.bottom <= innerHeight + 1,
        footerInView: footer.bottom <= innerHeight + 1, windowScroll: Math.round(document.scrollingElement.scrollTop) } })()`))
      .toEqual({ scrolled: true, lastAboveFooter: true, cardInView: true, footerInView: true, windowScroll: 0 })
    shootBothThemes('question-390-end')
    // The phone card's one-row header and footer, with touch-sized controls and no overflow.
    expect(browser.evaluate(`(() => {
      const rows = (selector) => new Set([...document.querySelectorAll(selector)].filter(el => el.checkVisibility() && el.getBoundingClientRect().width > 1)
        .map(el => { const box = el.getBoundingClientRect(); return Math.round((box.top + box.height / 2) / 12) })).size;
      const card = document.querySelector('${VIEW_CARD}');
      return { compact: card.querySelector('[data-slot="ask-header"]').dataset.compact ?? null,
        header: rows('${VIEW} [data-slot="ask-header"] > :is(a, button, div)'), footer: rows('${VIEW} [data-slot="ask-footer"] button'),
        rowsFit: [...card.querySelectorAll('[data-slot="ask-header"], [data-slot="ask-footer"]')].every(el => el.scrollWidth <= el.clientWidth) };
    })()`)).toEqual({ compact: 'true', header: 1, footer: 1, rowsFit: true })
    shootBothThemes('question-390')
    // Fold the card so the reader gets the screen for the context, then reopen it.
    browser.click(`${VIEW} [data-slot="ask-fold"]`)
    const folded = sampleView((value) => value.folded === 'true')
    expect(folded.card.bottom - folded.card.top).toBeLessThanOrEqual(60)
    expect(folded.card.bottom - folded.card.top).toBeGreaterThanOrEqual(44)
    expect(folded.context!.height).toBeGreaterThan(844 * 0.6)
    shootBothThemes('question-390-folded')
    browser.click(`${VIEW} [data-slot="ask-folded-row"]`)
    sampleView((value) => value.folded === 'false')
  })


  // A step change shows the new step on a phone: the footer stays on the screen when the step
  // fits, and the step's first line is in view in the scroller that holds it.
  const stepInView = (scope: string) => `(() => {
    const card = document.querySelector('${scope}');
    const start = card?.querySelector('[data-slot="ask-step-start"]');
    const footer = card?.querySelector('[data-slot="ask-footer"]');
    if (!start || !footer || document.fonts.status !== 'loaded') return null;
    const body = card.querySelector('[data-slot="ask-body"]').getBoundingClientRect();
    const head = start.getBoundingClientRect(), foot = footer.getBoundingClientRect();
    return { step: card.querySelector('[data-slot="ask-step-indicator"]')?.textContent ?? null,
      startInView: head.top >= Math.max(0, body.top) - 1 && head.bottom <= innerHeight + 1, footerInView: foot.top >= 0 && foot.bottom <= innerHeight + 1 };
  })()`
  // The phone footer's step actions hold Next, then Send answer once every question has an answer.
  const tapNext = (scope: string) => {
    const next = `${scope} [data-slot="ask-step-actions"] > button:first-child`
    expect(browser.text(next)).toBe('Next')
    browser.click(next)
  }

  it('fits short context, four described options and the footer inside 390 × 844 at the top of the page', () => {
    open(SHORT, 390, 844, 'off', 'question')
    sampleView((value) => value.context !== null && value.folded === 'false')
    expect(browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = 0;
      const buttons = [...view.querySelectorAll('[data-slot="ask-footer"] button')].filter(el => el.checkVisibility());
      return { top: view.scrollTop, labels: buttons.map(el => el.textContent.trim()),
        footerInView: buttons.length > 0 && buttons.every(el => el.getBoundingClientRect().bottom <= innerHeight),
        cardInView: view.querySelector('[data-slot="ask-card"]').getBoundingClientRect().bottom <= innerHeight } })()`))
      .toMatchObject({ top: 0, labels: expect.arrayContaining(['Stop']), footerInView: true, cardInView: true })
    shootBothThemes('question-390-short')
  })

  // hearsay-tools/squawk#5053: 390 × 500 is a phone with its keyboard open (the viewport shrinks
  // under the keyboard). A growing reply keeps the footer on the screen and the typed line above it.
  it('keeps the reply footer and the typed line in view as a long reply grows at 390 × 500', () => {
    open(WAITING, 390, 500, 'off', 'question')
    sampleView((value) => value.context !== null && value.folded === 'false')
    browser.click(`${VIEW} [data-slot="ask-mode-reply"]`)
    const reply = `${VIEW} [data-slot="ask-free-text"] textarea`
    browser.fill(reply, Array.from({ length: 14 }, (_, index) => `Reply line ${index + 1}`).join('\n'))
    // Enter types a new line at the caret, so the browser scrolls the caret into view.
    browser.press('Enter')
    expect(browser.waitForValue(`(() => {
      const view = document.querySelector('${VIEW}'), area = document.querySelector('${reply}');
      if (!area?.value.endsWith('14\\n')) return null;
      const box = view.getBoundingClientRect(), footer = view.querySelector('[data-slot="ask-footer"]').getBoundingClientRect();
      const send = [...view.querySelectorAll('[data-slot="ask-footer"] button')].find(el => el.textContent.includes('Send'));
      return { scrolled: view.scrollTop > 0, footerInView: footer.top >= box.top - 1 && footer.bottom <= Math.min(innerHeight, box.bottom) + 1,
        sendShown: send !== undefined && send.getBoundingClientRect().bottom <= innerHeight + 1,
        typedLineAboveFooter: area.getBoundingClientRect().bottom <= footer.top + 1 };
    })()`, (value): value is object => value !== null)).toEqual({ scrolled: true, footerInView: true, sendShown: true, typedLineAboveFooter: true })
    shootBothThemes('question-reply-390x500')
  })

  it('shows the new step after Next at 390 px: the one-page view keeps the footer and the question in view', () => {
    open(STEPPED, 390, 844, 'off', 'question')
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-step-start"]') !== null`)
    tapNext(VIEW)
    tapNext(VIEW)
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-step-indicator"]')?.textContent === '3 of 4'`)
    // The reader scrolls to the end of the page, where the short third question and its footer are.
    browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight })()`)
    tapNext(VIEW)
    // The fourth question is taller: before the fix the page kept its offset, and its footer fell below the screen.
    expect(browser.waitForValue(stepInView(VIEW), (value): value is object => (value as { step: string } | null)?.step === '4 of 4'))
      .toEqual({ step: '4 of 4', startInView: true, footerInView: true })
    shootBothThemes('question-step-390')
  })

  it('shows the new step after Next at 390 px: Session\'s pinned card opens the next question at its first line', () => {
    open(STEPPED, 390, 844, 'off')
    unfoldPinned()
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-step-start"]') !== null`)
    // The reader scrolls the first question's options to their end inside the pinned card.
    expect(browser.evaluate(`(() => { const body = document.querySelector('${PINNED} [data-slot="ask-body"]'); body.scrollTop = body.scrollHeight; return body.scrollTop > 0 })()`)).toBe(true)
    tapNext(PINNED)
    // Before the fix the body kept its offset, so the second question opened with its first line scrolled away.
    expect(browser.waitForValue(stepInView(PINNED), (value): value is object => (value as { step: string } | null)?.step === '2 of 4'))
      .toEqual({ step: '2 of 4', startInView: true, footerInView: true })
    shootBothThemes('question-step-session-390')
  })

  it('shows a supervised task\'s question in the same tab, interactive with Supervisor notified', () => {
    open(WORKER, 1440, 900, 'off')
    browser.waitForFunction(`document.querySelector('[data-slot="ask-card"] [data-slot="ask-supervisor-notified"]') !== null`)
    expect(browser.count(`${questionTab(WORKER)} [data-slot="question-tab-dot"]`)).toBe(1)
    browser.click(questionTab(WORKER))
    routeShown(WORKER, 'question')
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-card"] [data-slot="ask-supervisor-notified"]') !== null`)
    sampleView()
    expect(browser.text(`${VIEW} [data-slot="ask-context"]`)).toContain('The worker found two ways to split the module.')
    // Interactive on the task's own page with the Supervisor notified badge (hearsay-tools/squawk#4779).
    expect(browser.text(`${VIEW} [data-slot="ask-supervisor-notified"]`)).toBe('Supervisor notified')
    expect(browser.count(`${VIEW} [data-slot="ask-mode-reply"]`)).toBe(1)
    expect(browser.count(`${VIEW} [data-slot="ask-card"] button`)).toBeGreaterThan(1)
    shootBothThemes('question-routed-1440')
    // Phone width: pinned card keeps one-row compact header with Supervisor notified pill visible.
    open(WORKER, 390, 844, 'off')
    unfoldPinned()
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-supervisor-notified"]') !== null`)
    expect(browser.text(`${PINNED} [data-slot="ask-supervisor-notified"]`)).toBe('Supervisor notified')
    shootBothThemes('question-supervised-390')
  })
})

import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS, STEP_STATUS, STEP_KIND } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { captureFixtureServer, spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { assistantWidthExpression } from './transcript-measurements'
import { pollFor, waitForStatus } from './poll'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample, waitForVisibleTransitions } from './visual-ready'
// fixture-server starts: 1

/**
 * The Needs you tab (hearsay-tools/squawk#5409) covers cards and standalone asks.
 * With the side pane off, below 1280 px and on a phone the action view takes the whole
 * page; with the side pane on, it shows beside Session and Session keeps only the strip. Two
 * dry-run tasks ask live questions, so an answer from the view is a real answer. A seeded worker
 * holds a question routed to its parent: the same tab shows its routed card. jsdom has no
 * layout, so the scroll owners, the jump row and the page geometry are measured here.
 */

// real-clock: the seeded records need a fixed createdAt; no check reads a date or an age.
const now = '2026-12-03T10:00:00.000Z'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/needs-you-tab')
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const MIXED = randomUUID()
const ASK = randomUUID()
const MERGE = randomUUID()
const SUPPORT = randomUUID()
const CLOSED = randomUUID()
const MERGE_TITLE = 'Merge the release after the staging checks pass'
const MERGE_CONTEXT = 'The staging checks passed on **the release branch**.'
const WAITING = 'abababab-4711-4222-8333-000000000001'
const WORKER = 'abababab-4711-4222-8333-000000000002'
const PARENT = 'abababab-4711-4222-8333-000000000003'
const STEPPED = 'abababab-4711-4222-8333-000000000004'
const PROOF = randomUUID()
const SHORT = 'abababab-4711-4222-8333-000000000005'
const CONTEXT = Array.from({ length: 40 }, (_, index) => `Context paragraph ${index + 1}: the proposal the question is about.`).join('\n\n')

const VIEW = '[data-slot="action-view"]'
const VIEW_CARD = `${VIEW} [data-slot="action-view-card"] [data-slot="ask-card"]`
const PINNED = '[data-slot="ask-card"][data-pinned="true"]'
const SESSION = '[data-slot="task-main"] [data-slot="thread-transcript"]'
const PANE = '[data-slot="needs-you-pane"]'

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

function releaseRun() {
  const sessionId = randomUUID()
  const questions = [{ header: 'Rollout', question: 'Where should we deploy first?', options: [{ label: 'Canary' }, { label: 'All regions' }] }]
  const ask = transcript(MIXED, sessionId, { context: CONTEXT, questions })
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${MIXED}.ndjson`), ask.ndjson)
  const card = (title: string, extra: Partial<SupervisorCard> = {}): SupervisorCard => ({
    id: randomUUID(), title, createdAt: now, updatedAt: now, createdByRunId: MIXED,
    phase: CARD_OPEN, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', payload: {}, ...extra,
  })
  return waitingRun(MIXED, 'Plan the release', sessionId, ask.wait, {
    cards: [
      card('Choose the deployment order', { id: ASK, kind: 'question', blocking: true, context: CONTEXT,
        payload: { questions, askSeq: ask.wait.askSeq, askRequestId: `ask-${MIXED}` } }),
      card(MERGE_TITLE, { id: MERGE, kind: 'merge_pr', authority: 'operator', pr: { owner: 'example', repo: 'release', number: 42 },
        context: MERGE_CONTEXT, payload: { prNumber: 42, prUrl: 'https://github.com/example/release/pull/42' } }),
      card('Verify the rollback plan', { blocking: true, context: CONTEXT }),
      card('Notify support', { id: SUPPORT }),
      card('Prepare the changelog', { id: CLOSED, phase: 'dismissed', resolvedAt: now }),
    ],
  })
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
  mkdirSync(join(dataRoot, '.ai/squawk/runs'), { recursive: true })
  const evidenceSession = randomUUID()
  const proof = transcript(PROOF, evidenceSession, {
    context: 'See [the proposal](README.md) for the changes.',
    questions: [{ header: 'Scope', question: 'Deploy this change?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  })
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${PROOF}.ndjson`), proof.ndjson)
  const waiting = transcript(WAITING, 'a0000000-0000-4000-8000-000000004711', {
    context: CONTEXT,
    questions: [{ header: 'Approach', question: 'Which approach should I take?', options: [{ label: 'Minimal', description: 'Small change' }, { label: 'Expanded', description: 'Wider change' }] }],
  })
  const routed = transcript(WORKER, 'a0000000-0000-4000-8000-000000004712', {
    context: 'The worker found two ways to split the module.',
    questions: [{ header: 'Split', question: 'Which split should the worker take?', options: [{ label: 'By route' }, { label: 'By feature' }] }],
  }, [{ type: 'supervisor-question-notified', stepId: 'task', supervisorRunId: PARENT, noticeId: randomUUID() }])
  const tall = (text: string) => `${text}: ${'The description runs over several lines on a phone so the option is tall. '.repeat(3)}Pushes the footer below the fold.`
  const stepped = transcript(STEPPED, 'a0000000-0000-4000-8000-000000004713', {
    context: CONTEXT,
    questions: [
      { header: 'Scope', question: 'How wide should the change be?', options: ['Minimal', 'Expanded', 'Rewrite', 'Split'].map(label => ({ label, description: tall(label) })) },
      { header: 'Risk', question: 'How should I land it?', options: ['Flag', 'Direct', 'Staged', 'Revert plan'].map(label => ({ label, description: tall(label) })) },
      { header: 'Tests', question: 'Which tests should I add?', options: [{ label: 'Unit' }, { label: 'E2E' }] },
      // Keep this step taller than the viewport even with the wider, unboxed answer list.
      { header: 'Docs', question: 'Where should the release notes, migration guide, and rollback checklist live for this change? The deployment team needs instructions for both production regions. Include the order of operations, the data checks before each step and the procedure to restore the previous version if a check fails. Which document should be the source for that procedure?', options: ['Spec', 'ADR', 'README', 'Guide'].map(label => ({ label, description: tall(label) })) },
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
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${SHORT}.ndjson`), short.ndjson)
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${STEPPED}.ndjson`), stepped.ndjson)
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${WAITING}.ndjson`), waiting.ndjson)
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${WORKER}.ndjson`), routed.ndjson)
  seedRuns(dataRoot, [
    releaseRun(),
    waitingRun(PROOF, 'Check the proposal', evidenceSession, proof.wait, { worktreePath: dataRoot }),
    waitingRun(WAITING, 'Answer a question with long context', 'a0000000-0000-4000-8000-000000004711', waiting.wait),
    waitingRun(STEPPED, 'Answer four questions with long context', 'a0000000-0000-4000-8000-000000004713', stepped.wait),
    waitingRun(SHORT, 'Answer four options with short context', 'a0000000-0000-4000-8000-000000004714', short.wait),
    waitingRun(WORKER, 'Worker asks its parent', 'a0000000-0000-4000-8000-000000004712', routed.wait, {
      delegation: {
        role: 'worker', parentRunId: PARENT, permissions: [],
        workspace: { ownerRunId: WORKER, resourceId: randomUUID(), kind: 'owned-isolated', path: join(dataRoot, '.ai/squawk/worktrees', WORKER), branch: `cez/${WORKER.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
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
    env: fixtureServeEnv(dataRoot, { HSQ_AUTONAME: '0' }),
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
const needsYouTab = (id: string) => `[data-slot="run-tabs"] a[href="${path(id, 'needs-you')}"]`

/** On a phone Session's dock starts folded to the strip: tap the Question pill open. */
function unfoldPinned() {
  browser.waitForFunction(`document.querySelector('[data-slot="card-dock-tab"]') !== null && document.querySelector(${JSON.stringify(PINNED)}) === null`)
  browser.click('[data-slot="card-dock-tab"]')
  browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
}

/** `dock` keeps the pane off and hides the column to exercise Session’s wide dock. */
function open(id: string, width: number, height: number, pane: 'on' | 'off' | 'dock' = 'off', tab = '') {
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}${path(id)}`)
  browser.evaluate(`(() => {
    localStorage.removeItem('cez-side-pane'); localStorage.removeItem('cez-side-tab');
    // The Needs you pane takes the task's shared width: the task's saved entry, else the last width.
    localStorage.removeItem('cez-preview-tasks'); localStorage.removeItem('cez.preview.pane-width');
    localStorage.setItem('cez-thread-facts', '${pane === 'dock' ? 'closed' : 'open'}');
    ${pane === 'on' ? `localStorage.setItem('cez-side-pane', 'on');` : ''}
  })()`)
  browser.goto(`${baseUrl}${path(id, tab)}`)
  browser.waitForFunction(`window.__cezIdle === true`)
}

/** The page shows `tab` of task `id`: its URL and the layout's rendered route in one snapshot.
 *  The router commits a navigation in a React transition, after the URL changes, so the URL alone
 *  can lead the page (hearsay-tools/squawk#5271). */
function routeShown(id: string, tab: 'session' | 'needs-you' = 'session') {
  const expected = path(id, tab === 'session' ? '' : tab)
  return browser.waitForValue(`location.pathname === ${JSON.stringify(expected)} && document.querySelector('[data-slot="task-layout"]')?.dataset.taskRoute === ${JSON.stringify(tab)}`,
    (value): value is true => value === true, { failure: `the page did not show ${expected}` })
}

/** The action view's box, its card's box and the window's own scroll. */
interface ViewSample {
  view: { top: number; bottom: number }
  card: { top: number; bottom: number }
  context: { top: number; bottom: number } | null
  scrollTop: number
  control: { top: number; bottom: number } | null
  header: number
  windowScroll: number
  viewport: number
}

const viewSample = `(() => {
  const view = document.querySelector(${JSON.stringify(VIEW)});
  const card = document.querySelector(${JSON.stringify(VIEW_CARD)});
  if (!view || !card || document.fonts.status !== 'loaded') return null;
  const context = view.querySelector('[data-slot="ask-context"]');
  const control = card.querySelector('[data-slot="ask-question"] [role="option"]:not(:disabled)');
  const header = document.querySelector('[data-slot="run-tabs"]');
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) } };
  return {
    view: box(view), card: box(card),
    context: context ? box(context) : null,
    header: header ? Math.round(header.getBoundingClientRect().bottom) : 0,
    windowScroll: Math.round(document.scrollingElement.scrollTop),
    viewport: innerHeight,
    scrollTop: Math.round(view.scrollTop),
    control: control ? box(control) : null,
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
  browser.waitForFunction(`document.querySelector('${scope} [data-slot="ask-question"] [role="option"]') !== null`)
  const label = browser.evaluate(`document.querySelector('${scope} [data-slot="ask-question"] [role="option"]').textContent.trim()`) as string
  browser.click(`${scope} [data-slot="ask-question"] [role="option"]`)
  browser.evaluate(`(() => {
    const send = [...document.querySelectorAll('${scope} [data-slot="ask-footer"] button')].find(el => el.textContent.trim().startsWith('Answer'));
    if (send && !send.disabled) send.click();
  })()`)
  return label
}

// Let the jump row settle after scrolling, before the browser aims the click.
function clickInView(selector: string) {
  browser.evaluate(`document.querySelector('${selector}').scrollIntoView({ block: 'center' })`)
  settleVisual(browser, selector, { idle: true })
  browser.click(selector)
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
  const option = `${PINNED} [data-slot="ask-options"] > [role="option"]:nth-of-type(2)`
  const clickedLabel = browser.evaluate(`document.querySelector('${option}').firstElementChild.textContent.trim()`) as string
  browser.click(option)
  expect(pressedOptions(PINNED)).toEqual([clickedLabel])
  browser.press('ArrowUp')
  browser.press('Enter')
  const expectedLabel = browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-options"] > [role="option"]:nth-of-type(1)').firstElementChild.textContent.trim()`) as string
  expect(pressedOptions(PINNED)).toEqual([expectedLabel])
  return expectedLabel
}

/** The labels of the pressed options in `scope`'s question, once one is pressed. */
function pressedOptions(scope: string) {
  return browser.waitForValue(`(() => {
    const pressed = [...document.querySelectorAll('${scope} [data-slot="ask-options"] > [role="option"][aria-selected="true"]')];
    return pressed.length > 0 ? pressed.map(el => el.firstElementChild.textContent.trim()) : null;
  })()`, (value): value is string[] => Array.isArray(value), { failure: `no option is chosen in ${scope}` })
}

/** The view shows Session's choice and comment; its Answer button sends them, and Session shows the answer. */
function answerChoiceFromView(id: string, scope: string, label: string) {
  expect(pressedOptions(scope)).toEqual([label])
  expect(browser.waitForValue(`document.querySelector('${scope} [data-slot="ask-additional-comment"]')?.value ?? null`, (value): value is string => value === COMMENT))
    .toBe(COMMENT)
  browser.evaluate(`[...document.querySelectorAll('${scope} [data-slot="ask-footer"] button')].find(el => el.textContent.trim().startsWith('Answer')).click()`)
  routeShown(id)
  browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}) && el.textContent.includes(${JSON.stringify(COMMENT)}))`)
}

const STRIP = '[data-slot="card-dock-strip"]'
const pill = (id: string) => `${STRIP} [data-slot="card-dock-tab"][data-tab-id="${id}"]`
const JUMP = '[data-slot="action-view-jump"]'
// The jump button stays mounted so the scroller never resizes: hidden means invisible and inert.
const JUMP_HIDDEN = `(() => { const jump = document.querySelector('${JUMP}'); return jump.inert && getComputedStyle(jump).visibility === 'hidden' })()`

function selected(id: string, text: string) {
  browser.waitForFunction(`document.querySelector('${pill(id)}[aria-selected="true"]') && document.querySelector('${VIEW}')?.textContent.includes(${JSON.stringify(text)})`)
  settleVisual(browser, VIEW, { idle: true })
  expect(browser.count(STRIP)).toBe(1)
  expect(browser.count(VIEW)).toBe(1)
}

/** Before navigation (index -1) the list itself owns the only visible outline. */
function expectOnlyAnswerOutline(selector: string, index: number) {
  browser.waitForFunction(`matchMedia('(forced-colors: active)').matches && (() => {
    const list = document.querySelector('${selector}')
    const rows = [...list.querySelectorAll('[role="option"]')]
    const target = ${index} === -1 ? list : rows[${index}]
    return list.matches(':focus-visible') && target && [list, ...rows].every(element => {
      const style = getComputedStyle(element)
      const visible = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 && style.outlineColor !== 'rgba(0, 0, 0, 0)'
      return element === target ? visible && style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2 : !visible
    })
  })()`)
}

const COLUMN = '[data-slot="column-panel"]'
const ACTIVITY = '[data-slot="run-activity-trigger"]'
const SWITCH = '[data-slot="run-tab-actions"] [data-slot="side-pane-switch"]'

function expectOneQuestion(destination: 'column' | 'dock') {
  const column = destination === 'column'
  const selector = `${column ? COLUMN : '[data-slot="card-dock-panel"]'} [data-slot="ask-options"]`
  settleVisual(browser, selector, { idle: true })
  expect(browser.count('[data-slot="ask-card"][data-resolved="false"]')).toBe(1)
  expect(browser.count(`${COLUMN}, [data-slot="card-dock-panel"]`)).toBe(1)
  expect(browser.count('[data-slot="decision-frame"]')).toBe(column ? 1 : 0)
  expect(browser.count(STRIP)).toBe(column ? 0 : 1)
}

describe('decisions beside Session', () => {
  it.each([[SHORT, 'question'], [MIXED, 'question-and-merge']] as const)('leaves 692 px for text and the message field with the list and decision open: %s', (id, name) => {
    open(id, 1440, 900)
    expectOneQuestion('column')
    expect(waitForSettledSample(browser, `(() => {
      const width = selector => document.querySelector(selector).getBoundingClientRect().width;
      const activity = document.querySelector('${ACTIVITY}');
      return {
        list: width('[data-slot="thread-task-list"]'), page: width('[data-slot="task-layout"]'),
        decision: width('#thread-facts[aria-label="Decision"]'), text: ${assistantWidthExpression()},
        composer: width('[data-slot="thread-composer-slot"]'), expanded: activity.getAttribute('aria-expanded'),
        controls: activity.getAttribute('aria-controls'), tabs: document.querySelectorAll('#thread-facts [role="tab"]').length,
      };
    })()`)).toEqual({ list: 248, page: 1192, decision: 452, text: 692, composer: 692, expanded: 'true', controls: 'thread-facts', tabs: 0 })
    shootBothThemes(`column-${name}-1440`)
  })

  it.each([[SHORT, 'one-decision'], [MIXED, 'second-decision']] as const)('fades the answers behind the buttons until the end of the list: %s', (id, name) => {
    const scroller = `${COLUMN} [data-slot="action-view"]`
    const state = () => waitForSettledSample(browser, `(() => {
      const view = document.querySelector('${scroller}'), panel = document.querySelector('${COLUMN}').getBoundingClientRect();
      const footer = view.querySelector('[data-slot="ask-footer"]'), box = footer.getBoundingClientRect();
      const last = [...view.querySelectorAll('[role="option"]')].at(-1).getBoundingClientRect();
      return { fade: getComputedStyle(footer, '::before').content !== 'none', hidden: last.bottom > box.top + 1, buttons: box.top > panel.top && box.bottom <= panel.bottom };
    })()`)
    const more = { fade: true, hidden: true, buttons: true }, end = { fade: false, hidden: false, buttons: true }
    open(id, 1440, 900)
    expectOneQuestion('column')
    expect(state()).toEqual(more)
    shootBothThemes(`column-more-${name}-1440`)
    browser.evaluate(`document.querySelector('${scroller}').scrollTop = 1e6`)
    expect(state()).toEqual(end)
    shootBothThemes(`column-end-${name}-1440`)
    browser.evaluate(`document.querySelector('${scroller}').scrollTop = 0`)
    expect(state()).toEqual(more)
    if (id !== SHORT) return
    // Only the height of the card changes here: the list neither scrolls nor changes.
    browser.setViewport(1440, 1400)
    expect(state()).toEqual(end)
    browser.setViewport(1440, 900)
    expect(state()).toEqual(more)
  })

  it('keeps the marked answer above the fade', () => {
    open(SHORT, 1440, 900)
    expectOneQuestion('column')
    browser.evaluate(`document.querySelector('${COLUMN} [data-slot="ask-options"]').focus({ preventScroll: true })`)
    for (let index = 0; index < 4; index += 1) {
      browser.press('ArrowDown')
      expect(waitForSettledSample(browser, `(() => {
        const footer = document.querySelector('${COLUMN} [data-slot="ask-footer"]'), list = document.querySelector('${COLUMN} [data-slot="ask-options"]');
        const marked = document.getElementById(list.getAttribute('aria-activedescendant'));
        const fade = getComputedStyle(footer, '::before');
        const top = footer.getBoundingClientRect().top - (fade.content === 'none' ? 0 : parseFloat(fade.height));
        return { index: [...list.querySelectorAll('[role="option"]')].indexOf(marked), clear: marked.getBoundingClientRect().bottom <= top + 1 };
      })()`)).toEqual({ index, clear: true })
    }
  })

  it('keeps the marked answer above the fade when the Send row grows during a scroll', () => {
    open(SHORT, 1440, 640)
    expectOneQuestion('column')
    browser.evaluate(`document.querySelector('${COLUMN} [data-slot="ask-options"]').focus({ preventScroll: true })`)
    browser.press('ArrowDown')
    browser.press('ArrowDown')
    const geometry = `
      const view = document.querySelector('${COLUMN} [data-slot="action-view"]');
      const footer = view.querySelector('[data-slot="ask-footer"]');
      const list = view.querySelector('[data-slot="ask-options"]');
      const marked = document.getElementById(list.getAttribute('aria-activedescendant'));
      const fade = getComputedStyle(footer, '::before');
      const gap = footer.getBoundingClientRect().top - parseFloat(fade.height) - marked.getBoundingClientRect().bottom;
    `
    const sample = () => waitForSettledSample<{ id: string; height: number; clear: boolean; focused: boolean }>(browser, `(() => {
      ${geometry}
      const clear = fade.content !== 'none' && gap >= -1 && marked.getBoundingClientRect().top >= view.getBoundingClientRect().top;
      return { id: marked.id, height: footer.offsetHeight, clear, focused: document.activeElement === list };
    })()`)
    browser.evaluate(`(() => { ${geometry} view.scrollTop += 8 - gap; })()`)
    const before = sample()
    expect(before).toMatchObject({ clear: true, focused: true })
    // Activate Add comment without moving focus. The new Send button wraps to a second row.
    const scrolled = browser.evaluate(`(() => {
      ${geometry}
      const start = view.scrollTop;
      view.scrollTop += 1;
      footer.querySelector('[data-slot="ask-add-comment"]').click();
      return view.scrollTop > start;
    })()`)
    expect(scrolled).toBe(true)
    const after = sample()
    expect(after.height).toBeGreaterThan(before.height)
    expect(after).toMatchObject({ id: before.id, clear: true, focused: true })
    shootBothThemes('column-send-growth-1440')
  })

  it('leaves a marked answer that was scrolled away when the card gets less height', () => {
    open(SHORT, 1440, 640)
    expectOneQuestion('column')
    browser.evaluate(`document.querySelector('${COLUMN} [data-slot="ask-options"]').focus({ preventScroll: true })`)
    browser.press('ArrowDown')
    const marked = (height: number) => {
      browser.setViewport(1440, height)
      return waitForSettledSample(browser, `(() => {
        const view = document.querySelector('${COLUMN} [data-slot="action-view"]'), first = view.querySelector('[role="option"]');
        const list = view.querySelector('[data-slot="ask-options"]');
        return { marked: list.getAttribute('aria-activedescendant') === first.id, away: first.getBoundingClientRect().top < view.getBoundingClientRect().top };
      })()`)
    }
    expect(marked(640)).toEqual({ marked: true, away: false })
    browser.evaluate(`document.querySelector('${COLUMN} [data-slot="action-view"]').scrollTop = 1e6`)
    expect(marked(640)).toEqual({ marked: true, away: true })
    expect(marked(560)).toEqual({ marked: true, away: true })
  })

  it('keeps a focused answer above the fade when the card moves to the column and gets less height', async () => {
    open(SHORT, 1404, 900)
    expectOneQuestion('dock')
    const card = '[data-slot="ask-card"][data-resolved="false"]'
    const answer = '[data-action="ask-written-answer"]'
    // The open comment keeps content below the answer, so the fade stays on.
    await pollFor(() => {
      if (!browser.evaluate(`!!document.querySelector('${card} [data-slot="ask-additional-comment"]')`)) browser.click(`${card} [data-slot="ask-add-comment"]`)
      if (browser.evaluate(`document.activeElement === document.querySelector('${card} ${answer}')`)) return true
      browser.click(`${card} ${browser.count(`${card} ${answer}`) ? answer : '[data-action="ask-write-answer"]'}`)
      return undefined
    }, () => 'the field of the written answer never took the focus')
    browser.evaluate(`document.querySelector('[data-slot="ask-body"]').scrollTop = 0`)
    browser.setViewport(1440, 900)
    expectOneQuestion('column')
    // A second decision takes height from the card in the same way as a lower window.
    for (const height of [900, 780]) {
      browser.setViewport(1440, height)
      expect(waitForSettledSample(browser, `(() => {
        const field = document.querySelector('${COLUMN} ${answer}'), footer = document.querySelector('${COLUMN} [data-slot="ask-footer"]');
        const box = field.getBoundingClientRect(), view = field.closest('[data-slot="action-view"]').getBoundingClientRect();
        const fade = getComputedStyle(footer, '::before');
        const top = footer.getBoundingClientRect().top - (fade.content === 'none' ? 0 : parseFloat(fade.height));
        return { focus: document.activeElement === field, fade: fade.content !== 'none', clear: box.bottom <= top + 1 && box.top >= view.top };
      })()`)).toEqual({ focus: true, fade: true, clear: true })
    }
  })

  it('folds every decision to one folded card over the facts and keeps the fold across ]', () => {
    open(MIXED, 1440, 900)
    expectOneQuestion('column')
    expect(browser.text('[data-slot="waiting-rows"] h3')).toMatch(/^After this$/i)
    expect(browser.text(`[data-card-row="${MERGE}"]`)).toContain(MERGE_TITLE)
    expect(browser.text('[data-card-row="__todo__"]')).toContain('To do · 2')
    browser.click(`${COLUMN} [data-action="decision-fold"]`)
    const folded = () => expect(waitForSettledSample(browser, `(() => {
      const facts = document.querySelector('#thread-facts:has([data-slot="run-activity-usage"])');
      if (!facts) return null;
      return {
        width: facts.getBoundingClientRect().width,
        rows: [...facts.querySelectorAll('button[data-card-row]')].filter(row => row.textContent.includes('waiting')).map(row => row.dataset.cardRow),
        panels: document.querySelectorAll('${COLUMN}, ${STRIP}').length,
      };
    })()`)).toEqual({ width: 452, rows: [ASK, MERGE, '__todo__'], panels: 0 })
    folded()
    expect(browser.evaluate(`document.activeElement.dataset.cardRow`)).toBe(ASK)
    browser.press(']')
    settleVisual(browser, STRIP)
    expect(browser.count('#thread-facts, [data-slot="card-dock-panel"]')).toBe(0)
    expect(browser.count(`${STRIP} [role="tab"]`)).toBe(3)
    browser.click(ACTIVITY)
    folded()
    browser.click(`[data-card-row="${MERGE}"]`)
    settleVisual(browser, `${COLUMN} [data-card-id="${MERGE}"] [data-field-control="select"]`)
    expect(browser.evaluate(`document.activeElement.dataset.slot`)).toBe('decision-frame')
    browser.click(`[data-card-row="${ASK}"]`)
    expectOneQuestion('column')
    browser.click(ACTIVITY)
    expectOneQuestion('dock')
    expect(waitForSettledSample(browser, `document.querySelector('${ACTIVITY}').getAttribute('aria-expanded')`)).toBe('false')
    browser.press(']')
    expectOneQuestion('column')
  })

  it('puts the only answer form in the dock beside Changes and in the column when Changes closes', () => {
    open(SHORT, 1440, 900, 'on')
    settleVisual(browser, '[data-slot="side-pane"][data-tab="changes"]', { idle: true })
    expectOneQuestion('dock')
    expect(browser.count('#thread-facts')).toBe(0)
    browser.click(SWITCH)
    expectOneQuestion('column')
    expect(waitForSettledSample(browser, `document.querySelector('[data-slot="side-pane"]') === null`)).toBe(true)
  })
})

describe('the Needs you tab', () => {
  for (const [width, height] of [[1440, 1000], [360, 640]] as const) {
    it(`scrolls the context and answer together at ${width} × ${height}`, () => {
      open(MIXED, width, height, 'off', `needs-you?card=${ASK}`)
      routeShown(MIXED, 'needs-you')
      selected(ASK, 'Context paragraph 40:')
      const tab = needsYouTab(MIXED)
      expect(browser.text(tab)).toContain('Needs you')
      expect(browser.text(`${tab} [data-slot="count"]`)).toBe('4')
      expect(browser.count(`${tab} [data-tone="pending"]`)).toBe(1)
      expect(browser.evaluate(`document.querySelector('${STRIP} [data-slot="card-dock-barrier"]')?.textContent`)).toContain('2 required')
      if (width === 360) {
        expect(browser.evaluate(`(() => {
          const list = document.querySelector('${STRIP} [data-slot="card-dock-tablist"]');
          return list.scrollWidth > list.clientWidth && getComputedStyle(list).overflowX === 'auto';
        })()`)).toBe(true)
      }
      expect(browser.evaluate(`[...document.querySelectorAll('${STRIP} [data-slot="card-dock-tab"]')].map(el => el.dataset.tabId)`)).toEqual([ASK, MERGE, '__todo__'])
      expect(browser.count(`[data-route="task-needs-you"] a[href*="/tasks/"]:not([href*="/tasks/${MIXED}"])`)).toBe(0)
      settleVisual(browser, JUMP, { idle: true })
      const before = sampleView()
      expect(before.scrollTop).toBe(0)
      expect(before.view.bottom).toBeLessThanOrEqual(before.viewport + 1)
      expect(browser.evaluate(`document.querySelector('${VIEW}').scrollWidth <= document.querySelector('${VIEW}').clientWidth + 1`)).toBe(true)
      expect(before.context!.top).toBeGreaterThanOrEqual(before.view.top - 1)
      expect(before.context!.bottom).toBeLessThanOrEqual(before.card.top + 1)
      expect(before.card.top).toBeGreaterThan(before.view.bottom)
      for (const theme of ['dark', 'light'] as const) {
        browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
        settleVisual(browser, VIEW, { theme, idle: true })
        waitForVisibleTransitions(browser)
        browser.screenshot(join(artifacts, `needs-you-${width}x${height}-${theme}.png`))
      }
      browser.evaluate(`document.documentElement.classList.remove('light')`)
      waitForVisibleTransitions(browser)
      expect(browser.text(JUMP)).toBe('Go to the answer')
      expect(waitForSettledSample(browser, `(() => {
        const jump = document.querySelector('${JUMP}');
        const box = jump.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        return box.top >= 0 && box.bottom <= innerHeight + 1 && box.left >= 0 && box.right <= innerWidth + 1
          && jump.contains(document.elementFromPoint(x, y));
      })()`, undefined, JUMP)).toBe(true)
      browser.click(JUMP)
      browser.waitForFunction(JUMP_HIDDEN)
      const after = sampleView()
      expect(after.scrollTop).toBeGreaterThan(0)
      expect(after.windowScroll).toBe(0)
      expect(Math.abs(before.context!.top - after.context!.top - after.scrollTop)).toBeLessThanOrEqual(1)
      expect(Math.abs(before.card.top - after.card.top - after.scrollTop)).toBeLessThanOrEqual(1)
      expect(after.control!.top).toBeGreaterThanOrEqual(after.view.top - 1)
      expect(after.control!.bottom).toBeLessThanOrEqual(after.view.bottom + 1)
      browser.evaluate(`document.querySelector('${VIEW}').scrollTop = 0`)
      settleVisual(browser, JUMP, { idle: true })
    })
  }

  it('shares the selected card with Session and opens each pill on the page', () => {
    open(MIXED, 1440, 1000, 'dock')
    const context = `${PINNED} [data-slot="ask-show-context"]`
    browser.waitForFunction(`document.querySelector('${context}') !== null`)
    expect(browser.evaluate(`document.querySelector('${context}').getAttribute('href')`)).toBe(`${path(MIXED, 'needs-you')}?card=${ASK}`)
    browser.goto(`${baseUrl}${path(MIXED, 'needs-you')}?card=${MERGE}`)
    selected(MERGE, 'The staging checks passed on the release branch.')
    const header = `${VIEW} [data-slot="action-header"]`
    expect(browser.text(pill(MERGE))).toContain(MERGE_TITLE)
    expect(browser.text(pill(MERGE))).toContain('Merge PR')
    expect(browser.text(`${header} h3`)).toContain(MERGE_TITLE)
    expect(browser.count(`${header} [data-slot="pill"]`)).toBe(0)
    expect(browser.text(`${header} [data-slot="pr-chip"]`)).toContain('#42')
    expect(browser.count(`${pill(MERGE)} time[data-slot="relative-time"]`)).toBe(1)
    // Saved before briefs were required: no brief, and the context stands once, folded.
    expect(browser.count(`${VIEW} [data-slot="pr-brief"]`)).toBe(0)
    expect(browser.count(`${VIEW} [data-slot="ask-context"]`)).toBe(0)
    expect(browser.count(`${VIEW} [data-slot="card-context"]:not([open])`)).toBe(1)
    const card = `${VIEW} [data-slot="action-view-card"]`
    expect(browser.text(`${card} [data-slot="card-options"] > summary`)).toContain('Merge target')
    expect(browser.evaluate(`document.querySelector('${card} [data-slot="card-options"]').open`)).toBe(false)
    expect(browser.text(`${card} [data-field-control="select"]`)).toContain('Repository default')
    browser.click(`[data-slot="run-tabs"] a[href="${path(MIXED)}"]`)
    routeShown(MIXED)
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-panel"] [data-card-id="${MERGE}"]') !== null`)
    browser.click(needsYouTab(MIXED))
    selected(MERGE, 'The staging checks passed on the release branch.')
    browser.click(pill('__todo__'))
    selected('__todo__', 'Verify the rollback plan')
    browser.waitForFunction(`document.querySelector('${VIEW}')?.textContent.includes('Notify support')`)
    settleVisual(browser, JUMP, { idle: true })
    browser.click(JUMP)
    browser.waitForFunction(JUMP_HIDDEN)
    expect(waitForSettledSample(browser, `(() => {
      const view = document.querySelector('${VIEW}');
      const button = view.querySelector('[data-action="card-submit"]').getBoundingClientRect();
      const frame = view.getBoundingClientRect();
      return view.scrollTop > 0 && button.top >= frame.top - 1 && button.bottom <= frame.bottom + 1;
    })()`, undefined, VIEW)).toBe(true)
    browser.click(pill(ASK))
    selected(ASK, 'Where should we deploy first?')
    browser.waitForFunction(`document.querySelector('${pill(ASK)}')?.dataset.blocking === 'true'`)
    expect(browser.text(pill(ASK))).not.toContain('Required')
    browser.click(pill(MERGE))
    selected(MERGE, 'The staging checks passed on the release branch.')
  })

  it('lays out the merge card on a phone with a full-width method select, stacked toggles and one folded Merge target', () => {
    open(MIXED, 360, 640, 'off', `needs-you?card=${MERGE}`)
    selected(MERGE, 'The staging checks passed on the release branch.')
    const sample = waitForSettledSample<{
      select: { x: number; w: number; h: number }
      toggles: { x: number; y: number; w: number; h: number }[]
      fold: { y: number; h: number; open: boolean; fields: string[] }
      lastControl: number
    } | null>(browser, `(() => {
      const card = document.querySelector(${JSON.stringify(`${VIEW} [data-slot="action-view-card"]`)});
      const select = card?.querySelector('[data-field-control="select"]');
      const fold = card?.querySelector('[data-slot="card-options"]');
      const rows = card ? [...card.querySelectorAll('[data-slot="card-toggles"] label')] : [];
      if (!card || !select || !fold || rows.length !== 2 || document.fonts.status !== 'loaded') return null;
      const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
      const summary = fold.querySelector(':scope > summary');
      return {
        select: box(select),
        toggles: rows.map(box),
        fold: { ...box(summary), open: fold.open, fields: [...fold.querySelectorAll('[data-field-id]')].map((el) => el.getAttribute('data-field-id')) },
        lastControl: Math.max(...rows.map((row) => row.getBoundingClientRect().bottom)),
      };
    })()`, (value) => value !== null, `${VIEW} [data-slot="action-view-card"]`)!
    expect(sample.select.w).toBeGreaterThanOrEqual(sample.toggles[0]!.w - 1)
    expect(sample.select.x).toBeCloseTo(sample.toggles[0]!.x, 0)
    expect(sample.select.h).toBeGreaterThanOrEqual(44)
    expect(sample.toggles[1]!.y).toBeGreaterThanOrEqual(sample.toggles[0]!.y + sample.toggles[0]!.h - 1)
    expect(sample.fold.open).toBe(false)
    expect(sample.fold.h).toBeGreaterThanOrEqual(44)
    expect(sample.fold.y).toBeGreaterThanOrEqual(sample.lastControl - 1)
    expect(sample.fold.fields).toEqual(['prUrl', 'expectedHeadRef', 'expectedHeadSha'])
  })

  it('keeps the dock closed and moves focus to the pane for every pill at 1280 px', () => {
    open(MIXED, 1280, 900, 'on', `needs-you?card=${ASK}`)
    selected(ASK, 'Context paragraph 40:')
    for (const [id, title] of [[MERGE, 'The staging checks passed on the release branch.'], ['__todo__', 'Verify the rollback plan'], [ASK, 'Where should we deploy first?']] as const) {
      browser.click(pill(id))
      selected(id, title)
      browser.waitForFunction(`document.querySelectorAll('${PANE} ${VIEW}').length === 1`)
      expect(browser.count('[data-slot="thread-dock"] [data-slot="card-dock-panel"]')).toBe(0)
      expect(waitForSettledSample(browser, `document.querySelector('${PANE}').contains(document.activeElement)`, undefined, VIEW)).toBe(true)
    }
  })

  it('scrolls to a linked manual item inside the To do group', () => {
    open(MIXED, 360, 640, 'off', `needs-you?card=${SUPPORT}`)
    selected('__todo__', 'Notify support')
    const item = `${VIEW} [data-card-id="${SUPPORT}"]`
    expect(waitForSettledSample(browser, `(() => {
      const view = document.querySelector('${VIEW}');
      const frame = view.getBoundingClientRect();
      const title = document.querySelector('${item} [data-slot="action-header"]').getBoundingClientRect();
      return view.scrollTop > 0 && title.top >= frame.top - 1 && title.bottom <= frame.bottom + 1;
    })()`, undefined, item)).toBe(true)
  })

  it('drops closed and unknown card ids and applies the first blocking arrival rule', () => {
    for (const id of [CLOSED, randomUUID()]) {
      open(MIXED, 1440, 1000, 'off', `needs-you?card=${id}`)
      selected(ASK, 'Where should we deploy first?')
      browser.waitForFunction(`!new URLSearchParams(location.search).has('card') && document.querySelector('${VIEW}') !== null`)
    }
  })

  it('replaces an empty tab with Session rather than leaving a redirect in history', () => {
    open(WAITING, 1440, 1000)
    routeShown(WAITING)
    browser.goto(`${baseUrl}${path(PARENT, 'needs-you')}`)
    routeShown(PARENT)
    browser.waitForFunction(`document.querySelector('${needsYouTab(PARENT)}') === null`)
    browser.evaluate('history.back()')
    routeShown(WAITING)
  })

  it('answers a live question from the whole-page view at 1440 px with the side pane off', async () => {
    open(livePage, 1440, 900, 'dock')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    expect(browser.count(`${needsYouTab(livePage)} [data-tone="pending"]`)).toBe(1)
    browser.click(needsYouTab(livePage))
    routeShown(livePage, 'needs-you')
    const view = sampleView()
    // The view takes the page under the header; Session is not mounted.
    expect(view.view.top).toBeGreaterThanOrEqual(view.header)
    expect(view.view.bottom).toBeLessThanOrEqual(view.viewport + 1)
    expect(browser.count(SESSION)).toBe(0)
    expect(browser.evaluate(`document.querySelector('${needsYouTab(livePage)}').getAttribute('aria-current')`)).toBe('page')
    shootBothThemes('question-1440-pane-off')
    const list = `${VIEW} [data-slot="ask-options"]`
    const first = `${list} [role="option"]`
    const label = browser.evaluate(`document.querySelector('${first}').firstElementChild.textContent.trim()`) as string
    browser.evaluate(`document.querySelector('${list}').focus()`)
    browser.press('Tab')
    browser.press('Shift+Tab')
    const outline = `getComputedStyle(document.querySelector('${list}')).outlineColor`
    browser.waitForFunction(`document.querySelector('${list}').matches(':focus-visible') && ${outline} !== 'rgba(0, 0, 0, 0)'`)
    await browser.withOwnPage(async ({ sessionId }, request) => {
      const features = [{ name: 'forced-colors', value: 'active' }]
      await request('Emulation.setEmulatedMedia', { features }, sessionId)
      try {
        expectOnlyAnswerOutline(list, -1)
        browser.press('ArrowDown')
        expectOnlyAnswerOutline(list, 0)
        browser.press('ArrowDown')
        expectOnlyAnswerOutline(list, 1)
      } finally {
        await request('Emulation.setEmulatedMedia', { features: [] }, sessionId)
      }
    })
    browser.press('ArrowUp')
    browser.waitForFunction(`${outline} === 'rgba(0, 0, 0, 0)' && getComputedStyle(document.querySelector('${first}')).boxShadow !== 'none'`)
    // Hold the real answer before the server can replace the question with Session.
    browser.evaluate(`(() => {
      const send = window.fetch;
      const gate = new Promise(resolve => { window.releaseAnswer = resolve });
      window.answerPosts = 0;
      window.fetch = async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
        if ((init?.method ?? input.method) === 'POST' && path.includes('/runs/${livePage}/') &&
            (path.endsWith('/submit') || path.endsWith('/messages'))) {
          window.answerPosts++;
          await gate;
        }
        return send(input, init);
      };
      window.restoreFetch = () => { window.fetch = send };
    })()`)
    try {
      browser.press('Enter')
      browser.waitForFunction(`window.answerPosts > 0 && document.querySelector('${first}')?.disabled`)
      expect(browser.evaluate(`document.activeElement === document.querySelector('${list}')`)).toBe(true)
      // Pending clears the mark. Try to mark and activate the first option again.
      browser.press('ArrowDown')
      browser.press('Enter')
      expect(waitForSettledSample(browser, `window.answerPosts`, undefined, list)).toBe(1)
      browser.evaluate('window.releaseAnswer()')
      routeShown(livePage)
      browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}))`)
      expect(browser.evaluate('window.answerPosts')).toBe(1)
      expect(browser.evaluate(`[...document.querySelectorAll('[data-slot="user-bubble"]')].filter(el => el.textContent.includes(${JSON.stringify(label)})).length`)).toBe(1)
    } finally {
      browser.evaluate('window.releaseAnswer(); window.restoreFetch()')
    }
    expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).toBeNull()
  })

  it('answers a live question from the side pane at 1440 px: Session stays mounted, its dock shows only the strip', () => {
    open(liveSide, 1440, 900, 'on')
    browser.waitForFunction(`document.querySelector('${SESSION}') !== null && document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    expect(browser.evaluate(`(window.__sessionMount = document.querySelector('${SESSION}')) !== null`)).toBe(true)
    browser.click(needsYouTab(liveSide))
    routeShown(liveSide, 'needs-you')
    browser.waitForFunction(`document.querySelector('${PANE} ${VIEW}') !== null`)
    // Session's dock shows only the strip with Question active; one answer form shows, in the side pane.
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) === null && document.querySelector('[data-slot="card-dock-tab"][aria-selected="true"]') !== null`)
    expect(browser.count('[data-slot="ask-question"]')).toBe(1)
    expect(browser.count(`${PANE} [data-slot="ask-question"]`)).toBe(1)
    expect(browser.evaluate(`document.querySelector('${SESSION}') === window.__sessionMount`)).toBe(true)
    // An open tab: the side tab is never saved as Needs you.
    expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).not.toBe('needs-you')
    shootBothThemes('question-1440-pane-on')
    const label = answerFromView(PANE)
    routeShown(liveSide)
    browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}))`)
    expect(browser.evaluate(`document.querySelector('${SESSION}') === window.__sessionMount && window.__sessionMount.isConnected`)).toBe(true)
    expect(browser.count(PANE)).toBe(0)
    expect(browser.evaluate(`localStorage.getItem('cez-side-tab')`)).not.toBe('needs-you')
  })

  it('answers from the whole-page view at 1440 px with the side pane off, after it chose an option in Session', () => {
    open(chosenPage, 1440, 900, 'dock')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    const label = chooseInSession()
    browser.click(needsYouTab(chosenPage))
    routeShown(chosenPage, 'needs-you')
    browser.waitForFunction(`document.querySelector('${VIEW_CARD}') !== null`)
    expect(browser.count(SESSION)).toBe(0)
    answerChoiceFromView(chosenPage, VIEW, label)
  })

  it('answers from the side pane at 1440 px, after it chose an option in Session: the view shows the choice', () => {
    open(chosenSide, 1440, 900, 'on')
    browser.waitForFunction(`document.querySelector('${SESSION}') !== null && document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    const label = chooseInSession()
    browser.click(needsYouTab(chosenSide))
    routeShown(chosenSide, 'needs-you')
    browser.waitForFunction(`document.querySelector('${PANE} ${VIEW_CARD}') !== null`)
    // One answer form: Session's dock shows only the strip with Question active, the view beside it holds the choice.
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) === null && document.querySelector('[data-slot="card-dock-tab"][aria-selected="true"]') !== null`)
    expect(browser.count('[data-slot="ask-question"]')).toBe(1)
    answerChoiceFromView(chosenSide, PANE, label)
    expect(browser.count(PANE)).toBe(0)
  })

  it('keeps the reply text typed in Session\'s question card as the view\'s reply', () => {
    open(WAITING, 1440, 900, 'dock')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    browser.click(`${PINNED} [data-slot="ask-mode-reply"]`)
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-free-text"] textarea') !== null`)
    browser.fill(`${PINNED} [data-slot="ask-free-text"] textarea`, 'A reply typed in Session')
    browser.click(needsYouTab(WAITING))
    routeShown(WAITING, 'needs-you')
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-mode-reply"]') !== null`)
    if (browser.count(`${VIEW} textarea`) === 0) browser.click(`${VIEW} [data-slot="ask-mode-reply"]`)
    expect(browser.waitForValue(`document.querySelector('${VIEW} textarea')?.value ?? null`, (value): value is string => value === 'A reply typed in Session'))
      .toBe('A reply typed in Session')
  })

  it('walks the tab at 1024 px with no side pane: Show context opens the page and origin returns to Session', () => {
    open(WAITING, 1024, 768, 'on')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null`)
    // Below 1280 px the side pane cannot show, so Session's card starts open in the dock.
    expect(browser.evaluate(`document.querySelector('[data-slot="card-dock-tab"]')?.getAttribute('aria-selected') ?? null`)).toBe('true')
    browser.click(`${PINNED} [data-slot="ask-show-context"]`)
    routeShown(WAITING, 'needs-you')
    const before = sampleView((value) => value.context !== null)
    expect(before.scrollTop).toBe(0)
    expect(before.card.top).toBeGreaterThan(before.view.bottom)
    expect(browser.text(`${VIEW} [data-slot="ask-context"]`)).toContain('Context paragraph 40:')
    // `Show where it was asked` goes back to Session at the question's place.
    clickInView(`${VIEW} [data-slot="ask-show-origin"]`)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(path(WAITING))} && document.querySelector('[data-slot="ask-origin"]') !== null`)
    browser.waitForValue(`document.activeElement === document.querySelector('[data-slot="ask-origin"]')`,
      (value): value is true => value === true, { failure: 'Session did not focus the place the question was asked' })
  })

  it('stacks the origin label on two lines in a question header narrower than 360 px', () => {
    open(WAITING, 360, 640, 'off', 'needs-you')
    routeShown(WAITING, 'needs-you')
    const origin = `${VIEW_CARD} [data-slot="ask-header"][data-compact] [data-slot="ask-show-origin"]`
    browser.waitForFunction(`document.querySelector('${origin}') !== null`)
    browser.evaluate(`document.querySelector('${origin}').scrollIntoView({ block: 'center' })`)
    expect(waitForSettledSample(browser, `(() => {
      const button = document.querySelector('${origin}');
      const dock = button.closest('[data-slot="action-view-card"]');
      const header = button.closest('[data-slot="ask-header"]');
      const box = button.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(button);
      const lines = [...text.getClientRects()].filter(rect => rect.width && rect.height);
      return {
        narrow: dock.clientWidth < 360,
        label: button.textContent.trim(),
        lines: new Set(lines.map(rect => rect.top)).size,
        fits: lines.every(rect => rect.top >= box.top && rect.bottom <= box.bottom) && header.scrollWidth <= header.clientWidth,
      };
    })()`, undefined, origin)).toEqual({ narrow: true, label: 'Where asked', lines: 2, fits: true })
  })

  it('walks the tab at 390 px: Needs you tab is reachable without scrolling, Context opens the view, and the footer is reachable', () => {
    open(WAITING, 390, 844, 'on')
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-strip"]') !== null`)
    // Directly after Session and wholly inside the phone tab row without horizontal scrolling.
    expect(browser.waitForValue(`(() => {
      if (document.fonts.status !== 'loaded') return null;
      const row = document.querySelector('[data-slot="run-tabs"]');
      const question = row?.querySelector(${JSON.stringify(needsYouTab(WAITING))});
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
    // Tapping the Needs you tab directly opens the view without scrolling the tab row.
    browser.click(needsYouTab(WAITING))
    routeShown(WAITING, 'needs-you')
    sampleView((value) => value.context !== null)
    // Back on Session, Context opens the same action view under the header.
    browser.click(`[data-slot="run-tabs"] a[href="${path(WAITING)}"]`)
    routeShown(WAITING)
    // Returning to Session keeps the same selected question, even on a phone.
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-show-context"]') !== null`)
    expect(browser.text(`${PINNED} [data-slot="ask-show-context"]`)).toBe('Context')
    browser.click(`${PINNED} [data-slot="ask-show-context"]`)
    routeShown(WAITING, 'needs-you')
    const view = sampleView((value) => value.context !== null)
    expect(view.view.top).toBeGreaterThanOrEqual(view.header)
    expect(view.windowScroll).toBe(0)
    // hearsay-tools/squawk#4933: on a phone the view scrolls as one page; the context does not
    // scroll on its own, and at the end of the scroll the whole card, its last option and its
    // footer are in view, the last option above the footer.
    expect(view.context!.bottom).toBeLessThanOrEqual(view.card.top + 1)
    // Below 768 px the question's tag sits above its heading, so the heading keeps the full width.
    expect(browser.evaluate(`(() => { const start = document.querySelector('${VIEW} [data-slot="ask-step-start"]');
      const [tag, heading] = start.children; return { stacked: tag.getBoundingClientRect().bottom <= heading.getBoundingClientRect().top + 1,
        startsTheRow: Math.round(heading.getBoundingClientRect().left) === Math.round(start.getBoundingClientRect().left) } })()`))
      .toEqual({ stacked: true, startsTheRow: true })
    browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight })()`)
    const endFacts = browser.waitForValue<Record<string, boolean | number>>(`(() => { const view = document.querySelector('${VIEW}');
      const footer = view.querySelector('[data-slot="ask-footer"]').getBoundingClientRect();
      const last = [...view.querySelectorAll('[data-slot="ask-options"] > *')].at(-1).getBoundingClientRect();
      const card = view.querySelector('[data-slot="ask-card"]').getBoundingClientRect();
      return { scrolled: view.scrollTop > 0, lastAboveFooter: last.bottom <= footer.top + 1, cardInView: card.bottom <= innerHeight + 1,
        footerInView: footer.bottom <= innerHeight + 1, windowScroll: Math.round(document.scrollingElement.scrollTop) } })()`, facts =>
      Boolean(facts.scrolled && facts.lastAboveFooter && facts.cardInView && facts.footerInView && facts.windowScroll === 0))
    expect(endFacts).toEqual({ scrolled: true, lastAboveFooter: true, cardInView: true, footerInView: true, windowScroll: 0 })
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
    clickInView(next)
  }

  it('keeps the footer reachable after short context and four described options at 390 × 844', () => {
    open(SHORT, 390, 844, 'off', 'needs-you')
    sampleView((value) => value.context !== null)
    expect(browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight;
      const buttons = [...view.querySelectorAll('[data-slot="ask-footer"] button')].filter(el => el.checkVisibility());
      return { labels: buttons.map(el => el.textContent.trim()),
        footerInView: buttons.length > 0 && buttons.every(el => el.getBoundingClientRect().bottom <= innerHeight),
        cardInView: view.querySelector('[data-slot="ask-card"]').getBoundingClientRect().bottom <= innerHeight } })()`))
      .toMatchObject({ labels: expect.arrayContaining(['Stop']), footerInView: true, cardInView: true })
    shootBothThemes('question-390-short')
  })

  // hearsay-tools/squawk#5053: 390 × 500 is a phone with its keyboard open (the viewport shrinks
  // under the keyboard). The footer follows the reply in the same scroller, without covering text.
  it('keeps the reply footer reachable below the typed line as a long reply grows at 390 × 500', () => {
    open(WAITING, 390, 500, 'off', 'needs-you')
    sampleView((value) => value.context !== null)
    browser.click(`${VIEW} [data-slot="ask-mode-reply"]`)
    const reply = `${VIEW} [data-slot="ask-free-text"] textarea`
    browser.fill(reply, Array.from({ length: 14 }, (_, index) => `Reply line ${index + 1}`).join('\n'))
    // Enter types a new line at the caret, so the browser scrolls the caret into view.
    browser.press('Enter')
    browser.waitForFunction(`document.querySelector('${reply}')?.value.endsWith('14\\n')`)
    browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight })()`)
    expect(waitForSettledSample(browser, `(() => {
      const view = document.querySelector('${VIEW}'), area = document.querySelector('${reply}');
      const box = view.getBoundingClientRect(), footer = view.querySelector('[data-slot="ask-footer"]').getBoundingClientRect();
      const send = [...view.querySelectorAll('[data-slot="ask-footer"] button')].find(el => el.textContent.includes('Send'));
      return { scrolled: view.scrollTop > 0, footerInView: footer.top >= box.top - 1 && footer.bottom <= Math.min(innerHeight, box.bottom) + 1,
        sendShown: send !== undefined && send.getBoundingClientRect().bottom <= innerHeight + 1,
        typedLineAboveFooter: area.getBoundingClientRect().bottom <= footer.top + 1 };
    })()`, undefined, VIEW)).toEqual({ scrolled: true, footerInView: true, sendShown: true, typedLineAboveFooter: true })
    shootBothThemes('question-reply-390x500')
  })

  it('keeps the marked last answer visible after arrow navigation in a tall phone list', () => {
    open(STEPPED, 390, 500, 'off', 'needs-you')
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-options"]') !== null`)
    const visibleLastRow = `(() => {
      const view = document.querySelector('${VIEW}');
      const footer = view?.querySelector('[data-slot="ask-footer"]');
      const last = view?.querySelector('[data-slot="ask-options"] [role="option"]:last-child');
      if (!view || !footer || !last) return null;
      const viewBox = view.getBoundingClientRect(), footerBox = footer.getBoundingClientRect(), rowBox = last.getBoundingClientRect();
      const top = Math.max(viewBox.top, 0), bottom = Math.min(viewBox.bottom, innerHeight, footerBox.top);
      return { inside: rowBox.top >= top - 1 && rowBox.bottom <= bottom + 1, marked: last.getAttribute('data-marked') === 'true' };
    })()`
    expect(browser.waitForValue<{ inside: boolean; marked: boolean } | null>(visibleLastRow, value => value?.inside === false)).toMatchObject({ inside: false })
    browser.evaluate(`document.querySelector('${VIEW} [data-slot="ask-options"]')?.focus({ preventScroll: true })`)
    browser.press('ArrowUp')
    expect(browser.waitForValue<{ inside: boolean; marked: boolean } | null>(visibleLastRow, value => value?.inside === true && value.marked)).toEqual({ inside: true, marked: true })
  })

  it('shows the new step after Next at 390 px: the page shows the question first and scrolls to the footer', () => {
    open(STEPPED, 390, 844, 'off', 'needs-you')
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-step-start"]') !== null`)
    tapNext(VIEW)
    tapNext(VIEW)
    browser.waitForFunction(`document.querySelector('${VIEW} [data-slot="ask-step-indicator"]')?.textContent === '3 of 4'`)
    // The reader scrolls to the end of the page, where the short third question and its footer are.
    browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight })()`)
    tapNext(VIEW)
    // The fourth question exceeds the viewport. Its footer scrolls with the options, never over them.
    expect(browser.waitForValue(stepInView(VIEW), (value): value is object => (value as { step: string } | null)?.step === '4 of 4'))
      .toEqual({ step: '4 of 4', startInView: true, footerInView: false })
    browser.evaluate(`(() => { const view = document.querySelector('${VIEW}'); view.scrollTop = view.scrollHeight })()`)
    browser.waitForFunction(`(${stepInView(VIEW)})?.footerInView === true`)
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
    expect(browser.count(`${needsYouTab(WORKER)} [data-tone="pending"]`)).toBe(1)
    expect(browser.count(`${COLUMN} [data-slot="ask-supervisor-notified"]`)).toBe(1)
    browser.click(needsYouTab(WORKER))
    routeShown(WORKER, 'needs-you')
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

it('keeps the reply from whole Needs you through evidence, both context controls, another tab and close', () => {
  open(PROOF, 1440, 900, 'off', 'needs-you')
  const link = `${VIEW} [data-slot="ask-context"] a`
  const reply = '[data-slot="ask-free-text"] textarea'
  browser.click(`${VIEW} [data-slot="ask-mode-reply"]`)
  browser.fill(reply, 'Keep the fallback')
  browser.click(link)
  const atDock = () => browser.waitForFunction(`document.querySelector('[data-slot="thread-dock"] ${reply}')?.value === 'Keep the fallback' && document.querySelector('[data-slot="side-pane"][data-tab="files"]') !== null`)
  atDock()
  browser.click(`${PINNED} [data-slot="ask-show-origin"]`)
  browser.waitForFunction(`document.querySelector('[data-slot="ask-origin"]') !== null`)
  atDock()
  browser.click(`${PINNED} [data-slot="ask-show-context"]`)
  browser.waitForFunction(`document.querySelector('${PANE} ${reply}')?.value === 'Keep the fallback'`)
  browser.click(`[data-slot="run-tabs"] a[href="${path(PROOF, 'files')}"]`)
  atDock()
  browser.click(SWITCH)
  routeShown(PROOF)
  browser.waitForFunction(`document.querySelector('${COLUMN} ${link}') !== null`)
  expect(waitForSettledSample(browser, `document.activeElement === document.querySelector('${link}') && document.querySelector('${reply}')?.value === 'Keep the fallback'`)).toBe(true)
})

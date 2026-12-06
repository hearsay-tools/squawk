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
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * The pinned pending question on a phone (hearsay-tools/squawk#4584): it folds to one row,
 * takes at most 70 % of the screen open with 96px of transcript left, shows one-row header and
 * footer, and the Jump button is a round 44px icon at the end edge. jsdom has no layout, so the
 * heights, rows and hit areas are measured here. Two seeded waiting tasks hold a four-option
 * question and a three-step question; a dry-run `mock:md` task brings a live second question.
 */

const FOUR_ID = 'abababab-4584-4222-8333-000000000001'
const STEPS_ID = 'abababab-4584-4222-8333-000000000002'
const BARE_ID = 'abababab-4584-4222-8333-000000000003'
// real-clock: the seeded records need a fixed createdAt; the fixture server and the browser run on the real clock, and no check reads a date or an age.
const now = '2026-11-30T10:00:00.000Z'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/phone-ask-card')
const LONG_THOUGHT = 'No tests are failing, and all seven named checks report current results for the busy class of the session context'

const FOUR_OPTIONS = [
  { label: 'Runner default', description: 'Everywhere. No collision with a model named auto or with the project default.' },
  { label: 'Default', description: 'Shortest. Reads the same as the project default in two lists.' },
  { label: 'Auto', description: 'Matches the effort value. Collides with a model named auto.' },
  { label: 'Keep both names', description: 'Leave "Default" in forms and "Runner default" in lists.' },
]
const STEP_QUESTIONS = [
  { header: 'Base', question: 'Which branch is the base?', options: [{ label: 'main' }, { label: 'develop' }] },
  { header: 'Scope', question: 'How wide should the change be?', options: [{ label: 'Minimal' }, { label: 'Expanded' }] },
  { header: 'Tests', question: 'Which tests should I add?', options: [{ label: 'Unit' }, { label: 'Browser' }] },
]

function transcript(runId: string, sessionId: string, ask: Record<string, unknown>) {
  const lines: Array<Record<string, unknown>> = [
    { type: 'step-start', stepId: 'task', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId, backend: 'claude', stepId: 'task' },
    { type: 'turn.started', turnId: 'turn_1', stepId: 'task' },
  ]
  for (let index = 1; index <= 24; index += 1) {
    lines.push({ type: 'item.completed', stepId: 'task', item: { kind: 'message', id: `update_${index}`, role: 'assistant', text: `Update ${index}: the empty choice has two names today, and I compared both.` } })
  }
  lines.push({ type: 'item.completed', stepId: 'task', item: { kind: 'reasoning', id: 'thinking', text: LONG_THOUGHT } })
  const card = { context: 'The proposal: one name everywhere.', ...ask }
  lines.push({ type: 'ask.requested', stepId: 'task', requestId: `ask-${runId}`, ...card })
  const askSeq = lines.length
  return {
    // The record's open wait carries the card, as a live `squawk_ask` wait does: a question waits.
    wait: { askSeq, ...card },
    ndjson: lines.map((line, index) => JSON.stringify({ ...line, seq: index + 1, ts: new Date(Date.parse(now) + index * 10).toISOString(), runId })).join('\n') + '\n',
  }
}

function waitingRun(id: string, title: string, sessionId: string, wait: Record<string, unknown>) {
  return {
    id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting, createdAt: now,
    tokensUsed: 0, archived: false,
    steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId }],
    waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn_1', ...wait }],
  } satisfies Partial<RunRecord> & { id: string }
}

const PINNED = '[data-slot="ask-card"][data-pinned="true"]'
const MAIN = `document.querySelector('[data-slot="thread-transcript"]')`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let project: string
let live: string

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-phone-ask-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# phone ask card e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  mkdirSync(join(dataRoot, '.ai/cezar/runs'), { recursive: true })
  const four = transcript(FOUR_ID, 'a0000000-0000-4000-8000-000000004584', {
    questions: [{ header: 'Label', question: 'Name for the empty model/effort choice (no flag sent; the runner CLI decides)?', options: FOUR_OPTIONS }],
  })
  const steps = transcript(STEPS_ID, 'a0000000-0000-4000-8000-000000004585', { questions: STEP_QUESTIONS })
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${FOUR_ID}.ndjson`), four.ndjson)
  // A question with no context (a Codex native question has none): the header shows the origin control.
  const bare = transcript(BARE_ID, 'a0000000-0000-4000-8000-000000004586', { context: undefined, questions: [STEP_QUESTIONS[0]] })
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${STEPS_ID}.ndjson`), steps.ndjson)
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${BARE_ID}.ndjson`), bare.ndjson)
  seedRuns(dataRoot, [
    waitingRun(FOUR_ID, 'Name the empty model choice', 'a0000000-0000-4000-8000-000000004584', four.wait),
    waitingRun(STEPS_ID, 'Answer three steps', 'a0000000-0000-4000-8000-000000004585', steps.wait),
    waitingRun(BARE_ID, 'Answer without context', 'a0000000-0000-4000-8000-000000004586', bare.wait),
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
  const response = await fetch(`${baseUrl}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'Ask how to go on. mock:md', workflow: 'quick-task' }),
  })
  expect(response.ok).toBe(true)
  live = ((await response.json()) as { id: string }).id
  await waitForStatus(baseUrl, live, ['waiting'])
  browser = AgentBrowser.open(`e2e-phone-ask-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

function openTask(id: string, width: number, height: number, theme: 'light' | 'dark' = 'dark') {
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}/p/${project}/tasks/${id}`)
  browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
  browser.goto(`${baseUrl}/p/${project}/tasks/${id}`)
  browser.waitForFunction(`document.querySelector(${JSON.stringify(PINNED)}) !== null && window.__cezIdle === true`)
}

/** Opens the task on a phone, where the question starts folded (Rubric v3 round 6), and taps it open. */
async function openUnfolded(id: string, width: number, height: number, theme: 'light' | 'dark' = 'dark') {
  openTask(id, width, height, theme)
  sample((value) => value.folded === 'true')
  await touchTap('[data-slot="ask-folded-row"]')
  return sample((value) => value.folded === 'false')
}

interface CardSample {
  folded: string | null
  card: number
  transcript: number
  viewport: number
  /** The question body scrolls inside the card. */
  bodyScrolls: boolean
  /** Distinct row tops of the visible header and footer controls. */
  headerRows: number
  footerRows: number
  /** No header or footer control is cut off at the card's edge. */
  rowsFit: boolean
  controls: { name: string; width: number; height: number }[]
}

const cardSample = `(() => {
  const card = document.querySelector(${JSON.stringify(PINNED)});
  const main = ${MAIN};
  if (!card || !main || document.fonts.status !== 'loaded') return null;
  const rows = (selector) => {
    const tops = [...card.querySelectorAll(selector)].filter(el => el.checkVisibility() && el.getBoundingClientRect().width > 1)
      .map(el => { const box = el.getBoundingClientRect(); return Math.round(box.top + box.height / 2) });
    return tops.reduce((count, top, index) => count + (tops.slice(0, index).some(other => Math.abs(other - top) < 12) ? 0 : 1), 0);
  };
  const body = card.querySelector('[data-slot="ask-body"]');
  return {
    folded: card.dataset.folded ?? null,
    card: card.getBoundingClientRect().height,
    transcript: main.getBoundingClientRect().height,
    viewport: innerHeight,
    bodyScrolls: body ? body.scrollHeight > body.clientHeight + 1 : false,
    headerRows: rows('[data-slot="ask-header"] > :is(a, button, div)'),
    footerRows: rows('[data-slot="ask-footer"] button'),
    rowsFit: [...card.querySelectorAll('[data-slot="ask-header"], [data-slot="ask-footer"]')].every(el => el.scrollWidth <= el.clientWidth),
    controls: [...card.querySelectorAll('a, button, textarea')].filter(el => el.checkVisibility())
      .map(el => { const box = el.getBoundingClientRect(); return { name: el.getAttribute('aria-label') ?? el.textContent.trim().slice(0, 24), width: box.width, height: box.height } }),
  };
})()`

function sample(matcher: (value: CardSample) => boolean = () => true): CardSample {
  return waitForSettledSample<CardSample>(browser, cardSample, (value) => value !== null && matcher(value as CardSample))
}

function expectTouchSized(controls: CardSample['controls']) {
  for (const control of controls) {
    expect(control.width, control.name).toBeGreaterThanOrEqual(44)
    expect(control.height, control.name).toBeGreaterThanOrEqual(44)
  }
}

function expectRoomForTranscript(value: CardSample) {
  expect(value.card).toBeLessThanOrEqual(value.viewport * 0.7)
  expect(value.transcript).toBeGreaterThanOrEqual(96)
}

/** A real touch tap on the element's centre: a phone focuses a tapped button late or never. */
async function touchTap(selector: string) {
  await browser.enableTouch()
  const point = waitForSettledSample<{ x: number; y: number }>(browser, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)}); if (!el || !el.checkVisibility()) return null;
    const box = el.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`, (value) => value !== null, selector)
  await browser.touchTapAt(point.x, point.y)
}

/** The PR's evidence: one viewport screenshot in each theme, the dark one first. */
function shootBothThemes(name: string) {
  browser.screenshot(join(artifacts, `${name}-dark.png`), { viewport: true })
  const settled = `document.getAnimations().every(animation => !(animation instanceof CSSTransition))`
  browser.evaluate(`document.documentElement.classList.add('light')`)
  browser.waitForFunction(settled)
  browser.screenshot(join(artifacts, `${name}-light.png`), { viewport: true })
  browser.evaluate(`document.documentElement.classList.remove('light')`)
  browser.waitForFunction(settled)
}

function clickFooter(label: string) {
  browser.evaluate(`[...document.querySelectorAll('${PINNED} [data-slot="ask-footer"] button')].find(el => el.textContent.trim().startsWith(${JSON.stringify(label)})).click()`)
}

function activeSlot(): string | null {
  return browser.evaluate(`document.activeElement?.dataset.slot ?? document.activeElement?.textContent?.trim() ?? null`) as string | null
}

describe('the phone pending question', () => {
  it('shows four described options whole at 390 × 844 within 70 % of the screen, in one-row header and footer', async () => {
    for (const theme of ['dark', 'light'] as const) {
      const open = await openUnfolded(FOUR_ID, 390, 844, theme)
      expect(open.bodyScrolls).toBe(false)
      expectRoomForTranscript(open)
      expect(open.headerRows).toBe(1)
      expect(open.footerRows).toBe(1)
      expectTouchSized(open.controls)
      expect(browser.evaluate(`document.querySelector('[data-slot="ask-show-context"]').getAttribute('aria-label')`)).toBe('Show context')
      expect(browser.text('[data-slot="ask-show-context"]')).toBe('Context')
      // The one-tap hint shows without wrapping buttons; the label and the paused line stay hidden.
      expect(open.rowsFit).toBe(true)
      expect(browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-hint"]')?.checkVisibility() ?? false`)).toBe(true)
      expect(browser.text(`${PINNED} [data-slot="ask-hint"]`)).toBe('Tap an option to send.')
      expect(browser.evaluate(`[...document.querySelectorAll('[data-slot="paused-hint"]')].some(el => el.checkVisibility())`)).toBe(false)
      expect(browser.evaluate(`[...document.querySelectorAll('${PINNED} [data-slot="ask-header"] span')].some(el => el.textContent === 'Needs your answer' && el.getBoundingClientRect().width > 1)`)).toBe(false)
      browser.screenshot(join(artifacts, `open-390-${theme}.png`), { viewport: true })
    }
  })

  it('folds to one row the transcript can scroll above, and a tap opens it with the comment kept', async () => {
    await openUnfolded(FOUR_ID, 390, 844)
    clickFooter('+ Add comment')
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-additional-comment"]') !== null`)
    browser.fill(`${PINNED} [data-slot="ask-additional-comment"]`, 'Keep this comment')
    await touchTap(`${PINNED} [data-slot="ask-fold"]`)
    const folded = sample((value) => value.folded === 'true')
    expect(folded.card).toBeLessThanOrEqual(60)
    expect(folded.card).toBeGreaterThanOrEqual(44)
    expect(browser.evaluate(`document.querySelector('[data-slot="ask-folded-row"]').getAttribute('aria-expanded')`)).toBe('false')
    expect(browser.text('[data-slot="ask-folded-row"]')).toContain('Name for the empty model/effort choice')
    // One line with an ellipsis: the text box clips its own overflow.
    expect(browser.evaluate(`(() => { const text = document.querySelector('[data-slot="ask-folded-row"] .truncate'); return text.scrollWidth > text.clientWidth && text.getBoundingClientRect().height < 24 })()`)).toBe(true)
    // The transcript has the room above the row and scrolls.
    const scrolled = browser.evaluate(`(() => { const main = ${MAIN}; main.scrollTop = 0; return main.scrollHeight > main.clientHeight && main.getBoundingClientRect().height > 844 * 0.6 })()`)
    expect(scrolled).toBe(true)
    shootBothThemes('folded-390')
    await touchTap('[data-slot="ask-folded-row"]')
    sample((value) => value.folded === 'false')
    expect(browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-additional-comment"]')?.value ?? null`)).toBe('Keep this comment')
    expect(activeSlot()).toBe('ask-fold')
  })

  it('starts folded and "Go to the question" opens the card and focuses its first option', async () => {
    openTask(FOUR_ID, 390, 844)
    const folded = sample((value) => value.folded === 'true')
    expect(folded.card).toBeLessThanOrEqual(60)
    expect(folded.transcript).toBeGreaterThan(844 * 0.6)
    shootBothThemes('start-folded-390')
    browser.evaluate(`document.querySelector('[data-slot="ask-go-to-question"]').scrollIntoView({ block: 'center', behavior: 'instant' })`)
    await touchTap('[data-slot="ask-go-to-question"]')
    sample((value) => value.folded === 'false')
    browser.waitForValue(`document.activeElement === document.querySelector('${PINNED} [data-slot="ask-question"] button')`,
      (value): value is true => value === true, { failure: 'Go to the question did not focus the first option' })
  })

  it('shows a round 44px Jump button at the end edge that opens a folded card on the question', async () => {
    openTask(FOUR_ID, 390, 844)
    sample((value) => value.folded === 'true')
    browser.evaluate(`(() => {
      ${MAIN}.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      window.__cezThreadScrollTo(0)
    })()`)
    const jump = waitForSettledSample<{ width: number; height: number; left: number; textStart: number; radius: number; name: string }>(browser, `(() => {
      const button = document.querySelector('[data-slot="jump-to-latest"]');
      const text = document.querySelector('[data-slot="session-conversation"] [data-slot="assistant-message"]');
      if (!button || !text) return null;
      const box = button.getBoundingClientRect();
      return { width: box.width, height: box.height, left: box.left, textStart: text.getBoundingClientRect().left,
        radius: parseFloat(getComputedStyle(button).borderTopLeftRadius), name: button.textContent };
    })()`, (value) => value !== null)
    expect(jump.width).toBe(44)
    expect(jump.height).toBe(44)
    expect(jump.radius).toBeGreaterThanOrEqual(22)
    expect(jump.left).toBeGreaterThan(390 / 2)
    expect(jump.left).toBeGreaterThan(jump.textStart)
    expect(jump.name).toBe('Jump to latest (1 question pending)')
    shootBothThemes('jump-390')
    await touchTap('[data-slot="jump-to-latest"]')
    sample((value) => value.folded === 'false')
    browser.waitForValue(`document.activeElement === document.querySelector('${PINNED} [data-slot="ask-question"] button')`,
      (value): value is true => value === true, { failure: 'the jump did not focus the first option' })
  })

  it('keeps a long Thinking line on one line with an ellipsis at 390 px', () => {
    openTask(FOUR_ID, 390, 844)
    browser.evaluate(`document.querySelector('[data-slot="reasoning"]').scrollIntoView({ block: 'center', behavior: 'instant' })`)
    const row = waitForSettledSample<{ height: number; clipped: boolean; ellipsis: string }>(browser, `(() => {
      const reasoning = document.querySelector('[data-slot="reasoning"]');
      const preview = reasoning?.querySelector('.truncate');
      if (!preview) return null;
      return { height: reasoning.getBoundingClientRect().height, clipped: preview.scrollWidth > preview.clientWidth,
        ellipsis: getComputedStyle(preview).textOverflow };
    })()`, (value) => value !== null)
    expect(row).toMatchObject({ clipped: true, ellipsis: 'ellipsis' })
    expect(row.height).toBeLessThanOrEqual(28)
    shootBothThemes('thinking-390')
  })

  it('shows the position of a folded stepped question and keeps its chosen answers', async () => {
    await openUnfolded(STEPS_ID, 390, 844)
    browser.click(`${PINNED} [data-slot="ask-question"] button`)
    clickFooter('Next')
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-question"]')?.getAttribute('aria-label') === 'How wide should the change be?'`)
    const open = sample((value) => value.folded === 'false')
    expectRoomForTranscript(open)
    expect(open.headerRows).toBe(1)
    expect(open.rowsFit).toBe(true)
    await touchTap(`${PINNED} [data-slot="ask-fold"]`)
    sample((value) => value.folded === 'true')
    expect(browser.text('[data-slot="ask-folded-position"]')).toBe('2 of 3')
    expect(browser.text('[data-slot="ask-folded-row"]')).toContain('How wide should the change be?')
    shootBothThemes('stepped-folded-390')
    await touchTap('[data-slot="ask-folded-row"]')
    sample((value) => value.folded === 'false')
    clickFooter('Back')
    browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-question"]')?.getAttribute('aria-label') === 'Which branch is the base?'`)
    expect(browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-question"] button[aria-pressed="true"]')?.textContent ?? null`)).toBe('main')
  })

  it('measures the stepped footer at 390 and 320 px: the step controls keep the first row', async () => {
    const footerSample = (primary: string) => browser.evaluate(`(() => {
      const footer = document.querySelector('${PINNED} [data-slot="ask-footer"]');
      const buttons = [...footer.querySelectorAll('button')].filter(el => el.checkVisibility());
      const top = (el) => Math.round(el.getBoundingClientRect().top);
      const primary = buttons.find(el => el.textContent.includes(${JSON.stringify(primary)}));
      return { height: Math.round(footer.getBoundingClientRect().height), primaryOnFirstRow: top(primary) === top(buttons[0]),
        labels: buttons.filter(el => top(el) === top(buttons[0])).map(el => el.textContent.trim()) };
    })()`) as { height: number; primaryOnFirstRow: boolean; labels: string[] }
    for (const width of [390, 320]) {
      expectRoomForTranscript(await openUnfolded(STEPS_ID, width, 844))
      expect(browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-hint"]')?.checkVisibility() ?? false`), `stepped hint at ${width}px`).toBe(true)
      expect(browser.text(`${PINNED} [data-slot="ask-hint"]`)).toBe('Choose an answer, then send.')
      const first = footerSample('Next')
      expect(first.primaryOnFirstRow, `Next at ${width}px`).toBe(true)
      clickFooter('Next')
      clickFooter('Next')
      browser.waitForFunction(`document.querySelector('${PINNED} [data-slot="ask-question"]')?.getAttribute('aria-label') === 'Which tests should I add?'`)
      const last = sample((value) => value.folded === 'false')
      expectRoomForTranscript(last)
      expect(last.rowsFit).toBe(true)
      const lastFooter = footerSample('Send answer')
      expect(lastFooter.primaryOnFirstRow, `Send answer at ${width}px`).toBe(true)
      expect(lastFooter.labels[0], `Back starts the first row at ${width}px`).toBe('Back')
      expectTouchSized(last.controls)
      if (width === 390) shootBothThemes('stepped-last-390')
      console.info(`stepped footer at ${width}px: first step ${first.height}px (${first.labels.join(', ')}), last step ${lastFooter.height}px (first row: ${lastFooter.labels.join(', ')})`)
    }
  })

  it('keeps one-row header and footer with Finish and Stop at 320 px, and touch-sized controls', async () => {
    for (const width of [390, 320]) {
      const open = await openUnfolded(live, width, 640)
      expect(open.headerRows, `header at ${width}px`).toBe(1)
      expect(open.footerRows, `footer at ${width}px`).toBe(1)
      expect(open.rowsFit, `rows fit at ${width}px`).toBe(true)
      expect(browser.evaluate(`[...document.querySelectorAll('${PINNED} [data-slot="ask-footer"] button')].map(el => el.textContent.trim())`)).toEqual(['+ Add comment', 'Finish', 'Stop'])
      expectTouchSized(open.controls)
      expectRoomForTranscript(open)
      browser.screenshot(join(artifacts, `open-${width}-live.png`), { viewport: true })
    }
  })

  // hearsay-tools/squawk#4912: a phone has no hover tooltip, so the origin control carries a visible label.
  it('keeps the header one row for a question without context at 320 px, with the origin control labelled', async () => {
    const open = await openUnfolded(BARE_ID, 320, 640)
    expect(open.headerRows).toBe(1)
    expect(open.rowsFit).toBe(true)
    expectTouchSized(open.controls)
    expect(browser.count(`${PINNED} [data-slot="ask-show-context"]`)).toBe(0)
    expect(browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-show-origin"]').textContent.trim()`)).toBe('Where asked')
    await touchTap(`${PINNED} [data-slot="ask-fold"]`)
    sample((value) => value.folded === 'true')
  })

  it.each([
    { height: 844, compact: false },
    { height: 640, compact: true },
  ])('keeps the reply field and its Send button visible with a 280px soft keyboard at 390 × $height', async ({ height, compact }) => {
    await openUnfolded(live, 390, height)
    browser.click('[data-slot="ask-mode-reply"]')
    browser.fill('[data-slot="thread-composer-slot"]:not([hidden]) textarea', 'A reply with the keyboard open')
    browser.evaluate(`document.documentElement.style.setProperty('--kb', '280px')`)
    try {
      browser.waitForFunction(`document.querySelector('[data-route="task-thread"]')?.dataset.keyboardOpen === 'true'`)
      const state = waitForSettledSample<{ compact: boolean; field: boolean; send: boolean }>(browser, `(() => {
        const slot = document.querySelector('[data-slot="thread-composer-slot"]:not([hidden])');
        const field = slot?.querySelector('textarea');
        const send = slot?.querySelector('[data-slot="composer-submit-row"] button:last-child');
        if (!field || !send) return null;
        const visible = (el) => { const box = el.getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          return box.top >= 0 && box.bottom <= ${height} - 280 + 1 && !!hit && (hit === el || el.contains(hit)) };
        return { compact: document.querySelector('[data-route="task-thread"]').dataset.compactViewport === 'true', field: visible(field), send: visible(send) };
      })()`, (value) => value !== null)
      expect(state).toEqual({ compact, field: true, send: true })
    } finally {
      browser.evaluate(`document.documentElement.style.setProperty('--kb', '0px')`)
      browser.click('[data-slot="ask-mode-options"]')
    }
  })

  it('starts a new question folded after the earlier one was tapped open', async () => {
    await openUnfolded(live, 390, 844)
    browser.click('[data-slot="ask-mode-options"]')
    const earlier = browser.evaluate(`document.querySelector(${JSON.stringify(PINNED)}).dataset.askId`) as string
    const response = await fetch(`${baseUrl}/api/v1/runs/${live}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Go on. mock:ask' }),
    })
    expect(response.ok).toBe(true)
    browser.waitForFunction(`(() => { const card = document.querySelector(${JSON.stringify(PINNED)}); return card !== null && card.dataset.askId !== ${JSON.stringify(earlier)} })()`)
    expect(sample().folded).toBe('true')
  })

  it('keeps the desktop card, pill and Thinking row at 1280 px, and allows folding the card', () => {
    openTask(FOUR_ID, 1280, 900)
    expect(browser.count(`${PINNED} [data-slot="ask-fold"]`)).toBe(1)
    expect(browser.evaluate(`document.querySelector(${JSON.stringify(PINNED)}).dataset.folded ?? null`)).toBe('false')
    expect(browser.evaluate(`document.querySelector('${PINNED} [data-slot="ask-hint"]')?.checkVisibility() ?? false`)).toBe(true)
    expect(browser.text('[data-slot="ask-show-context"]')).toBe('Show context')
    browser.screenshot(join(artifacts, 'desktop-1280.png'), { viewport: true })
    browser.click(`${PINNED} [data-slot="ask-fold"]`)
    const folded = sample((value) => value.folded === 'true')
    expect(folded.card).toBeLessThanOrEqual(60)
    expect(folded.card).toBeGreaterThanOrEqual(44)
    browser.screenshot(join(artifacts, 'desktop-1280-folded.png'), { viewport: true })
    browser.click(`${PINNED} [data-slot="ask-folded-row"]`)
    sample((value) => value.folded === 'false')
    expect(activeSlot()).toBe('ask-fold')
  })
})

// real-clock: fixed offsets from test boot for realistic ages in screenshots; no clock-boundary assertions.
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * Multi-question cards browser E2E (hearsay-tools/squawk#5232):
 * - Two open question cards show two distinct dock links and keep independent drafts.
 * - `Write a reply` on a card submits only that card.
 * - With several open, a plain composer message closes no card (spec R4).
 * - Activity drawer lists every open question card.
 * - Desktop (1280×800) and mobile (360×640) screenshots in light and dark themes.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/multi-question-cards')
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const ts = (offsetSec: number) => new Date(Date.now() + offsetSec * 1_000).toISOString()

const Q1_QUESTIONS = [
  {
    header: 'Target',
    question: 'Which environment should receive this release?',
    options: [
      { label: 'Staging', description: 'Safe soak' },
      { label: 'Production', description: 'Live traffic' },
    ],
  },
]
const Q1_CONTEXT = 'Staging soak passed with zero regressions. Pick the release target.'

const Q2_QUESTIONS = [
  {
    header: 'Suites',
    question: 'Which verification suites must run?',
    options: [
      { label: 'Unit', description: 'Fast checks' },
      { label: 'E2E', description: 'Browser suite' },
    ],
    multiSelect: true,
  },
]
const Q2_CONTEXT = 'Pick which verification suites run before cutover.'

const fixture = () => ({
  runId: randomUUID(),
  q1Id: randomUUID(),
  q2Id: randomUUID(),
})
type Fixture = ReturnType<typeof fixture>

const shown = fixture()
const live = fixture()

function seedTwoQuestionsTranscript(dataRoot: string, runId: string, req1: string, req2: string): [number, number] {
  const baseMs = Date.now() - 120_000
  const events: Array<Record<string, unknown>> = [
    { type: 'step-start', stepId: 'task', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId: `sess-${runId}`, backend: 'claude', stepId: 'task' },
    { type: 'turn.started', turnId: 'turn_1', stepId: 'task' },
    { type: 'ask.requested', stepId: 'task', requestId: req1, context: Q1_CONTEXT, questions: Q1_QUESTIONS },
    { type: 'ask.requested', stepId: 'task', requestId: req2, context: Q2_CONTEXT, questions: Q2_QUESTIONS },
  ]
  const ndjson = events
    .map((event, index) => JSON.stringify({ ...event, seq: index + 1, ts: new Date(baseMs + index * 100).toISOString(), runId }))
    .join('\n') + '\n'
  mkdirSync(join(dataRoot, '.ai/cezar/runs'), { recursive: true })
  seedTranscript(join(dataRoot, '.ai/cezar/runs', `${runId}.ndjson`), ndjson)
  return [4, 5]
}

function makeTwoQuestionRun(f: Fixture, title: string, age: number, seqs: [number, number]): Partial<RunRecord> & { id: string } {
  const [q1Seq, q2Seq] = seqs
  const wait1Id = randomUUID()
  const wait2Id = randomUUID()
  const mkCard = (id: string, over: Partial<SupervisorCard>): SupervisorCard => ({
    id,
    kind: 'question',
    authority: 'supervisor',
    blocking: true,
    notify: 'while-open',
    phase: CARD_OPEN,
    title: 'Question',
    payload: {},
    createdAt: ts(-120 - age),
    updatedAt: ts(-120 - age),
    createdByRunId: f.runId,
    ...over,
  })
  return {
    id: f.runId,
    title,
    titleSummary: title,
    task: title,
    workflow: 'quick-task',
    workflowDef: { name: 'quick-task', source: 'built-in', steps: [{ id: 'task', name: 'Do the task', prompt: '{{task}}' }] },
    runner: 'claude',
    status: RUN_STATUS.waiting,
    currentStepId: 'task',
    createdAt: ts(-300 - age),
    tokensUsed: 0,
    steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId: `sess-${f.runId}`, backend: 'claude' }],
    waits: [
      {
        id: wait1Id,
        kind: WAIT_KIND.card,
        source: WAIT_SOURCE.agent,
        via: WAIT_VIA.squawk_action,
        turnId: 'turn_1',
        cardIds: [f.q1Id],
        registeredAt: ts(-120 - age),
        phase: WAIT_PHASE.open,
      },
      {
        id: wait2Id,
        kind: WAIT_KIND.card,
        source: WAIT_SOURCE.agent,
        via: WAIT_VIA.squawk_action,
        turnId: 'turn_1',
        cardIds: [f.q2Id],
        registeredAt: ts(-119 - age),
        phase: WAIT_PHASE.open,
      },
    ],
    cards: [
      mkCard(f.q1Id, {
        title: 'Target',
        context: Q1_CONTEXT,
        waitId: wait1Id,
        payload: { questions: Q1_QUESTIONS, askSeq: q1Seq, askRequestId: `ask-q1-${f.runId}` },
      }),
      mkCard(f.q2Id, {
        title: 'Suites',
        context: Q2_CONTEXT,
        waitId: wait2Id,
        payload: { questions: Q2_QUESTIONS, askSeq: q2Seq, askRequestId: `ask-q2-${f.runId}` },
      }),
    ],
  }
}

let root: string
let server: ChildProcess
let base: string
let project: string
let browser: AgentBrowser

function snap(name: string, selector: string, theme: 'dark' | 'light') {
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
  settleVisual(browser, selector, { theme })
  browser.screenshot(join(artifacts, `${name}.png`))
}

beforeAll(async () => {
  const deadline = Date.now() + 140_000
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-multi-q-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(root, 'README.md'), '# multi-question cards e2e fixture\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')

  const shownSeqs = seedTwoQuestionsTranscript(root, shown.runId, `ask-q1-${shown.runId}`, `ask-q2-${shown.runId}`)
  const liveSeqs = seedTwoQuestionsTranscript(root, live.runId, `ask-q1-${live.runId}`, `ask-q2-${live.runId}`)
  seedRuns(root, [
    makeTwoQuestionRun(shown, 'Release rollout questions', 0, shownSeqs),
    makeTwoQuestionRun(live, 'Interactive release questions', 600, liveSeqs),
  ])

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(root, { CEZ_AUTONAME: '0' }), stdio: 'ignore' }, { deadline })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  mkdirSync(artifacts, { recursive: true })
  browser = AgentBrowser.open(`e2e-multi-q-${process.pid}`)
  browser.setViewport(1280, 800)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('Multi-question cards (hearsay-tools/squawk#5232)', () => {
  it('shows two open question cards in thread dock and Activity drawer across desktop and 360×640 light/dark', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.runId}`)
    const desktop = waitForSettledSample(browser, `(() => {
      const strip = document.querySelector('[data-slot="card-dock-strip"]');
      const composer = document.querySelector('[data-slot="thread-composer-slot"]');
      const card = document.querySelector('[data-card-id="${shown.q1Id}"][data-card-view="question"]');
      if (!strip || !composer || !card) return null;
      return {
        heading: strip.querySelector('[data-slot="card-dock-heading"]')?.textContent?.trim() ?? null,
        tabs: [...strip.querySelectorAll('[data-slot="card-dock-tab"]')].map((n) => ({
          id: n.getAttribute('data-tab-id'),
          label: n.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
          selected: n.getAttribute('aria-selected'),
        })),
        composerVisible: !composer.hasAttribute('hidden'),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    })()`) as {
      heading: string | null
      tabs: { id: string | null; label: string; selected: string | null }[]
      composerVisible: boolean
      overflow: boolean
    }
    browser.recordLayout('two-questions-desktop', {
      dock: '[data-slot="thread-dock"]',
      strip: '[data-slot="card-dock-strip"]',
      card: `[data-card-id="${shown.q1Id}"][data-card-view="question"]`,
      composer: '[data-slot="thread-composer-slot"]',
    })
    expect(desktop.heading).toBe('Needs you · 2')
    expect(desktop.tabs).toEqual([
      { id: shown.q1Id, label: 'Question · Target (required)', selected: 'true' },
      { id: shown.q2Id, label: 'Question · Suites (required)', selected: 'false' },
    ])
    expect(desktop.composerVisible).toBe(true)
    expect(desktop.overflow).toBe(false)

    snap('two-questions-desktop-dark', '[data-slot="thread-dock"]', 'dark')
    snap('two-questions-desktop-light', '[data-slot="thread-dock"]', 'light')

    browser.setViewport(360, 640)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.runId}`)
    const mobileStrip = waitForSettledSample(browser, `(() => {
      const strip = document.querySelector('[data-slot="card-dock-strip"]');
      if (!strip) return null;
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        panelOpen: document.querySelector('[data-slot="card-dock-panel"]') !== null,
        tabCount: strip.querySelectorAll('[data-slot="card-dock-tab"]').length,
      };
    })()`) as { overflow: boolean; panelOpen: boolean; tabCount: number }
    browser.recordLayout('two-questions-mobile-strip', {
      dock: '[data-slot="thread-dock"]',
      strip: '[data-slot="card-dock-strip"]',
      composer: '[data-slot="thread-composer-slot"]',
    })
    expect(mobileStrip).toEqual({ overflow: false, panelOpen: false, tabCount: 2 })
    snap('two-questions-mobile-strip-dark', '[data-slot="thread-dock"]', 'dark')
    snap('two-questions-mobile-strip-light', '[data-slot="thread-dock"]', 'light')

    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${shown.q1Id}"]`)
    const mobileOpen = waitForSettledSample(browser, `(() => {
      const card = document.querySelector('[data-card-id="${shown.q1Id}"][data-card-view="question"]');
      const composer = document.querySelector('[data-slot="thread-composer-slot"]');
      if (!card || !composer) return null;
      const cardBox = card.getBoundingClientRect();
      const compBox = composer.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        composerVisible: !composer.hasAttribute('hidden'),
        noOverlap: cardBox.bottom <= compBox.top + 1,
      };
    })()`) as { overflow: boolean; composerVisible: boolean; noOverlap: boolean }
    browser.recordLayout('two-questions-mobile-open', {
      dock: '[data-slot="thread-dock"]',
      strip: '[data-slot="card-dock-strip"]',
      card: `[data-card-id="${shown.q1Id}"][data-card-view="question"]`,
      composer: '[data-slot="thread-composer-slot"]',
    })
    expect(mobileOpen).toEqual({ overflow: false, composerVisible: true, noOverlap: true })
    snap('two-questions-mobile-open-dark', '[data-slot="thread-dock"]', 'dark')
    snap('two-questions-mobile-open-light', '[data-slot="thread-dock"]', 'light')

    // Activity drawer lists both open question cards and switches cleanly between them.
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/activity`)
    const rowSel = `[data-activity-row="${shown.runId}"]`
    browser.waitForFunction(`document.querySelector('${rowSel} [data-slot="activity-triage-trigger"]') !== null`)
    browser.click(`${rowSel} [data-slot="activity-triage-trigger"]`)
    const drawer = waitForSettledSample(browser, `(() => {
      const el = document.querySelector('[data-slot="activity-triage-drawer"]');
      if (!el) return null;
      const tabs = [...el.querySelectorAll('[data-slot="card-dock-tab"]')].map((n) => ({
        id: n.getAttribute('data-tab-id'),
        label: n.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
      }));
      if (tabs.length < 2) return null;
      return {
        tabs,
        hasContext: el.querySelector('[data-slot="ask-context"]')?.textContent?.includes('Staging soak passed') ?? false,
      };
    })()`) as { tabs: { id: string | null; label: string }[]; hasContext: boolean }
    expect(drawer.tabs).toEqual([
      { id: shown.q1Id, label: 'Question · Target (required)' },
      { id: shown.q2Id, label: 'Question · Suites (required)' },
    ])
    expect(drawer.hasContext).toBe(true)

    snap('two-questions-drawer-desktop-dark', '[data-slot="activity-triage-drawer"]', 'dark')
    snap('two-questions-drawer-desktop-light', '[data-slot="activity-triage-drawer"]', 'light')
    browser.setViewport(360, 640)
    snap('two-questions-drawer-mobile-dark', '[data-slot="activity-triage-drawer"]', 'dark')
    snap('two-questions-drawer-mobile-light', '[data-slot="activity-triage-drawer"]', 'light')

    browser.setViewport(1280, 800)
    browser.click(`[data-slot="activity-triage-drawer"] [data-slot="card-dock-tab"][data-tab-id="${shown.q2Id}"]`)
    browser.waitForFunction(`document.querySelector('[data-slot="activity-triage-drawer"] [data-slot="ask-context"]')?.textContent?.includes('verification suites run before cutover') === true`)
  })

  it('keeps per-card drafts, sends plain composer messages with no askSeq (R4), and submits Write a reply for only that card', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${live.runId}`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.q1Id}"][data-card-view="question"]') !== null`)

    // Draft a Write a reply on Q1, switch to Q2, draft a separate Write a reply on Q2, switch back to Q1.
    browser.click(`[data-card-id="${live.q1Id}"] [data-slot="ask-mode-reply"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.q1Id}"] [data-slot="ask-free-text"] textarea') !== null`)
    browser.fill(`[data-card-id="${live.q1Id}"] [data-slot="ask-free-text"] textarea`, 'Hold release until morning.')

    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${live.q2Id}"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.q2Id}"] [data-slot="ask-mode-reply"]') !== null`)
    browser.click(`[data-card-id="${live.q2Id}"] [data-slot="ask-mode-reply"]`)
    expect(browser.waitForValue(`document.querySelector('[data-card-id="${live.q2Id}"] [data-slot="ask-free-text"] textarea')?.value ?? null`, (v): v is string => v === '')).toBe('')
    browser.fill(`[data-card-id="${live.q2Id}"] [data-slot="ask-free-text"] textarea`, 'Run unit suite only.')

    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${live.q1Id}"]`)
    expect(browser.waitForValue(`document.querySelector('[data-card-id="${live.q1Id}"] [data-slot="ask-free-text"] textarea')?.value ?? null`, (v): v is string => v === 'Hold release until morning.')).toBe('Hold release until morning.')

    // Plain composer sends with NO askSeq (spec R4) and closes NEITHER question card.
    browser.fill('[data-slot="thread-composer-slot"] textarea', 'Check staging logs first.')
    browser.waitForFunction(`!document.querySelector('[data-slot="thread-composer-slot"] [data-slot="composer-submit-row"] button:last-child')?.disabled`)
    browser.click('[data-slot="thread-composer-slot"] [data-slot="composer-submit-row"] button:last-child')
    browser.waitForFunction(`document.querySelector('[data-slot="thread-composer-slot"] textarea')?.value === ''`)
    const afterPlain = waitForSettledSample(browser, `({
      tabs: [...document.querySelectorAll('[data-slot="card-dock-tab"]')].map((n) => n.getAttribute('data-tab-id')),
      q1Reply: document.querySelector('[data-card-id="${live.q1Id}"] [data-slot="ask-free-text"] textarea')?.value ?? null,
    })`) as { tabs: (string | null)[]; q1Reply: string | null }
    expect(afterPlain).toEqual({
      tabs: [live.q1Id, live.q2Id],
      q1Reply: 'Hold release until morning.',
    })

    // Submitting Write a reply on Q1 closes ONLY Q1 and leaves Q2 open with its own draft intact.
    browser.evaluate(`([...document.querySelectorAll('[data-card-id="${live.q1Id}"] [data-slot="ask-footer"] button')].find((b) => b.textContent?.includes('Send reply'))).click()`)
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-tab"][data-tab-id="${live.q1Id}"]') === null`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.q2Id}"] [data-slot="ask-free-text"] textarea')?.value === 'Run unit suite only.'`)
    expect(browser.count('[data-slot="card-dock-tab"]')).toBe(1)
  })
})

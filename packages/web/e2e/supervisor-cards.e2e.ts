// real-clock: fixed offsets from test boot for realistic ages in screenshots; no clock-boundary assertions.
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import type { CardAttachment } from '@open-mercato/cezar-api-client/contract/card-attachments'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { withFiniteLive } from './finite-live'
import { ids, needsYouApi } from './fixtures/needs-you'
import { dismissWithEscape } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { TASK_LIST } from './desktop-bar.testkit'
// fixture-server starts: 1

/**
 * Supervisor Cards S1b browser E2E: grouped card stack (blocking barrier, operator card, compact
 * manual checklist with safe link pill and Markdown context), D1 "& continue" button copy, live
 * submit/dismiss + resumeRefusal notice, Needs you 5-tier ordering with badges & honest execution
 * dots, Activity action links, and desktop + mobile (360×640) light/dark layout & screenshots.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/supervisor-cards')
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const ts = (offsetSec: number) => new Date(Date.now() + offsetSec * 1_000).toISOString()

const fixtureIds = () => ({
  run: {
    barrier: randomUUID(),
    review: randomUUID(),
    opOnly: randomUUID(),
    manualDone: randomUUID(),
    activityCard: randomUUID(),
    questionStack: randomUUID(),
    askQuestion: randomUUID(),
  },
  card: {
    blk1: randomUUID(),
    blk2: randomUUID(),
    op1: randomUUID(),
    man1: randomUUID(),
    opOnly: randomUUID(),
    doneAlways: randomUUID(),
    doneDismiss: randomUUID(),
    actCard: randomUUID(),
    qCard: randomUUID(),
    qManual: randomUUID(),
    qStart: randomUUID(),
    askQ: randomUUID(),
    askStart: randomUUID(),
    askManual: randomUUID(),
    askManual2: randomUUID(),
    askManual3: randomUUID(),
  },
})
type FixtureIds = ReturnType<typeof fixtureIds>
interface Box { x: number; y: number; w: number; h: number }

// The server is shared by every test in this file, and the tests run in any order
// (--sequence.shuffle, hearsay-tools/squawk#5155). The read-only tests read `shown`; the tests
// that submit or dismiss cards change only `live`.
const shown = fixtureIds()
const live = fixtureIds()
const LIVE_AGE_SEC = 600

const mkCard = (id: string, runId: string, over: Partial<SupervisorCard>): SupervisorCard => ({
  id, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', phase: CARD_OPEN,
  title: 'Verify rollout', payload: {}, createdAt: ts(-120), updatedAt: ts(-120), createdByRunId: runId, ...over,
})

const mkRun = (id: string, title: string, over: Partial<RunRecord>): Partial<RunRecord> & { id: string } => ({
  id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude',
  status: RUN_STATUS.done, createdAt: ts(-300), finishedAt: ts(-60), tokensUsed: 0, steps: [], ...over,
})

const ASK_VIEW_QUESTIONS = [
  { header: 'Target', question: 'Which environment should receive this release?', options: [{ label: 'Staging', description: 'Safe soak' }, { label: 'Production', description: 'Live traffic' }] },
  { header: 'Suites', question: 'Which verification suites must run?', options: [{ label: 'Unit' }, { label: 'E2E' }], multiSelect: true },
]
const ASK_VIEW_CONTEXT = 'Staging soak passed with zero regressions. Pick the release target and verification suites.'

function seedAskQuestionTranscript(dataRoot: string, runId: string, requestId: string, ask: { context: string; questions: unknown[] } = { context: ASK_VIEW_CONTEXT, questions: ASK_VIEW_QUESTIONS }): number {
  const baseMs = Date.now() - 120_000
  const events: Array<Record<string, unknown>> = [
    { type: 'step-start', stepId: 'task', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId: `sess-${runId}`, backend: 'claude', stepId: 'task' },
    { type: 'turn.started', turnId: 'turn_1', stepId: 'task' },
    { type: 'ask.requested', stepId: 'task', requestId, ...ask },
  ]
  const ndjson = events
    .map((event, index) => JSON.stringify({ ...event, seq: index + 1, ts: new Date(baseMs + index * 100).toISOString(), runId }))
    .join('\n') + '\n'
  mkdirSync(join(dataRoot, '.ai/squawk/runs'), { recursive: true })
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${runId}.ndjson`), ndjson)
  return events.length
}

/** The seven task runs of one fixture set; `age` shifts every timestamp back by that many seconds.
 *  A run's cards open when its turn ends, or when the run starts if it did not finish. */
function cardRuns(f: FixtureIds, age: number, askSeq: number): (Partial<RunRecord> & { id: string })[] {
  const askRequestId = `ask-${f.run.askQuestion}`
  const cardWaitId = randomUUID()
  const runs = [
    mkRun(f.run.barrier, 'Release cutover checklist', {
      createdAt: ts(-500 - age),
      finishedAt: ts(-120 - age),
      cards: [
        mkCard(f.card.blk1, f.run.barrier, { blocking: true, title: 'Approve database migration plan' }),
        mkCard(f.card.blk2, f.run.barrier, { blocking: true, title: 'Confirm rollback window' }),
        mkCard(f.card.op1, f.run.barrier, {
          kind: 'start_task', authority: 'operator', notify: 'always', title: 'Start post-deploy smoke suite',
          payload: { task: 'Run post-deploy smoke suite on staging', title: 'Post-deploy smoke suite', workflow: 'quick-task', effort: 'high', worktree: true },
        }),
        mkCard(f.card.man1, f.run.barrier, {
          notify: 'always', title: 'Confirm production DNS cutover',
          context: 'Verify **staging health** before flipping DNS.',
          payload: { url: 'https://status.example.com/dns', linkLabel: 'DNS runbook' },
        }),
      ],
    }),
    mkRun(f.run.review, 'Audit webhook retry headers', { status: RUN_STATUS.review, createdAt: ts(-400 - age) }),
    mkRun(f.run.opOnly, 'Provision staging queue', {
      createdAt: ts(-300 - age),
      finishedAt: ts(-90 - age),
      cards: [mkCard(f.card.opOnly, f.run.opOnly, {
        kind: 'start_task', authority: 'operator', title: 'Launch queue worker',
        context: 'The staging queue is provisioned. **Start** to launch a new top-level worker task that bootstraps the queue worker, verifies its health checks, and reports the first processed message back to this thread.',
        payload: { task: 'Bootstrap staging queue worker and verify health checks', title: 'Staging queue worker', workflow: 'quick-task', worktree: false },
      })],
    }),
    mkRun(f.run.manualDone, 'Publish release notes', {
      createdAt: ts(-200 - age),
      finishedAt: ts(-80 - age),
      cards: [
        mkCard(f.card.doneAlways, f.run.manualDone, { notify: 'always', title: 'Confirm release notes published', payload: { url: 'https://example.com/releases', linkLabel: 'Release notes' } }),
        mkCard(f.card.doneDismiss, f.run.manualDone, { notify: 'while-open', title: 'Archive old release draft' }),
      ],
    }),
    mkRun(f.run.activityCard, 'Verify billing alerts', {
      createdAt: ts(-100 - age),
      finishedAt: ts(-50 - age),
      cards: [mkCard(f.card.actCard, f.run.activityCard, { notify: 'while-open', title: 'Confirm billing alert routing' })],
    }),
    mkRun(f.run.questionStack, 'Cutover decision and checks', {
      status: RUN_STATUS.waiting,
      finishedAt: undefined,
      createdAt: ts(-50 - age),
      cards: [
        mkCard(f.card.qCard, f.run.questionStack, {
          kind: 'question',
          blocking: true,
          notify: 'while-open',
          title: 'Target · Suites · Notes',
          context: 'Choose the **deployment target**, required test suites, and any cutover note.',
          payload: {
            questions: [
              { id: 'env', header: 'Target', question: 'Which environment should receive this release?', options: [{ label: 'Staging', description: 'Safe soak' }, { label: 'Production', description: 'Live traffic' }] },
              { id: 'suites', header: 'Suites', question: 'Which verification suites must run?', options: [{ label: 'Unit' }, { label: 'E2E' }, { label: 'Canary' }], multiSelect: true },
              { id: 'notes', header: 'Notes', question: 'Any rollout notes for the operator?' },
            ],
          },
        }),
        mkCard(f.card.qManual, f.run.questionStack, {
          blocking: true,
          title: 'Confirm on-call engineer acknowledged',
        }),
        mkCard(f.card.qStart, f.run.questionStack, {
          kind: 'start_task',
          authority: 'operator',
          notify: 'while-open',
          title: 'Run post-cutover verification',
          payload: { task: 'Verify production dashboards and alert rules after cutover', title: 'Post-cutover verification', workflow: 'quick-task', worktree: false },
        }),
      ],
    }),
    mkRun(f.run.askQuestion, 'Release target question view', {
      status: RUN_STATUS.waiting,
      finishedAt: undefined,
      createdAt: ts(-40 - age),
      steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId: `sess-${f.run.askQuestion}` }],
      waits: [
        {
          id: randomUUID(),
          kind: WAIT_KIND.human,
          source: WAIT_SOURCE.agent,
          via: WAIT_VIA['ask-line'],
          registeredAt: ts(-40 - age),
          phase: WAIT_PHASE.open,
          turnId: 'turn_1',
          askSeq,
          context: ASK_VIEW_CONTEXT,
          questions: ASK_VIEW_QUESTIONS,
        },
        {
          id: cardWaitId,
          kind: WAIT_KIND.card,
          source: WAIT_SOURCE.agent,
          via: WAIT_VIA.squawk_action,
          turnId: 'turn_1',
          cardIds: [f.card.askQ, f.card.askManual],
          registeredAt: ts(-40 - age),
          phase: WAIT_PHASE.open,
        },
      ],
      cards: [
        mkCard(f.card.askQ, f.run.askQuestion, {
          kind: 'question',
          blocking: true,
          notify: 'while-open',
          title: 'Target · Suites',
          context: ASK_VIEW_CONTEXT,
          waitId: cardWaitId,
          payload: {
            questions: ASK_VIEW_QUESTIONS,
            askSeq,
            askRequestId,
          },
        }),
        mkCard(f.card.askStart, f.run.askQuestion, {
          kind: 'start_task',
          authority: 'operator',
          notify: 'while-open',
          title: 'Run post-release smoke suite',
          payload: { task: 'Run the post-release smoke suite against staging and verify alerts', title: 'Post-release smoke suite', workflow: 'quick-task', worktree: true },
        }),
        mkCard(f.card.askManual, f.run.askQuestion, {
          blocking: true,
          title: 'Confirm canary alert dashboard',
          waitId: cardWaitId,
        }),
        mkCard(f.card.askManual2, f.run.askQuestion, {
          title: 'Verify production status page',
          context: 'Confirm **all regions** show operational before posting notes.',
          payload: { url: 'https://status.example.com/prod', linkLabel: 'Status page' },
        }),
        mkCard(f.card.askManual3, f.run.askQuestion, {
          title: 'Notify release channel',
        }),
      ],
    }),
  ]
  return runs.map(run => {
    const opened = run.finishedAt ?? run.createdAt ?? ts(-age)
    return { ...run, cards: run.cards?.map(card => ({ ...card, createdAt: opened, updatedAt: opened })) }
  })
}

// One archived run holds the cards with attachments: an archived run keeps its dock and stays out
// of the task list's Needs you rows, which the tier test orders.
const attached = { run: randomUUID(), question: randomUUID(), manual: randomUUID(), gone: randomUUID() }

/** A 640×360 PNG: a page with a header bar and three panels, so a picture on a card reads as one. */
function pagePng(): Buffer {
  const [width, height] = [640, 360]
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const panel = y > 90 && y < 320 && x % 210 > 20
      const color = y < 50 ? [79, 70, 229] : panel ? [199, 210, 254] : [248, 250, 252]
      rows.set(color, y * (width * 3 + 1) + 1 + x * 3)
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

/** Publishes both files through the CLI, as an agent does, and seeds the run that shows them. */
function attachedRun(dataRoot: string): Partial<RunRecord> & { id: string } {
  const publish = (name: string, content: string | Buffer) => {
    const source = join(dataRoot, name)
    writeFileSync(source, content)
    const published = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
      cwd: dataRoot, encoding: 'utf8',
      env: { ...fixtureServeEnv(dataRoot), HSQ_TASK_ID: attached.run, HSQ_ARTIFACTS_DIR: join(dataRoot, '.ai/squawk/runs', `${attached.run}-artifacts`) },
    })) as { id: string }
    rmSync(source)
    return { runId: attached.run, artifactId: published.id }
  }
  const attachments: CardAttachment[] = [
    { type: 'image', artifact: publish('overview.png', pagePng()), alt: 'The new overview page at desktop width' },
    { type: 'table', columns: ['Option', 'Time to load', 'Files changed', 'Risk', 'Rollback'], rows: [
      ['Keep the current page', '2.4 s', '0', 'None', 'Not needed'],
      ['Split the page in two', '1.1 s', '14', 'Old bookmarks open the first part only', 'Revert one commit'],
    ] },
    { type: 'checklist', items: [{ text: 'Unit and browser tests pass', checked: true }, { text: 'Checked on a phone', checked: true }, { text: 'Help page updated', checked: false }] },
    { type: 'markdown', text: 'The split keeps **every link** except one.\n\n- `/overview` opens the first part\n- <b>HTML</b> stays text, ![chart](https://images.example.com/chart.png) does not load' },
    { type: 'artifact', artifact: publish('report.html', '<!doctype html><title>Load times</title><h1>Load times</h1>'), label: 'Load time report' },
  ]
  const askRequestId = `ask-${attached.run}`
  const ask = {
    context: 'The overview page loads slowly. The table compares both options.',
    questions: [{ header: 'Split', question: 'Split the overview page in two?', options: [{ label: 'Split it', description: 'Faster page' }, { label: 'Keep it', description: 'No change' }] }],
  }
  const askSeq = seedAskQuestionTranscript(dataRoot, attached.run, askRequestId, ask)
  return mkRun(attached.run, 'Split the overview page', {
    archived: true,
    status: RUN_STATUS.waiting,
    finishedAt: undefined,
    cards: [
      mkCard(attached.question, attached.run, {
        kind: 'question', blocking: true, title: 'Split', context: ask.context, attachments,
        payload: { questions: ask.questions, askSeq, askRequestId },
      }),
      mkCard(attached.manual, attached.run, { title: 'Look at the new overview page', context: 'Check the page before it ships.', attachments }),
      mkCard(attached.gone, attached.run, {
        title: 'Read the first draft',
        attachments: [{ type: 'image', artifact: { runId: attached.run, artifactId: randomUUID() }, alt: 'The first draft' }, { type: 'markdown', text: 'The draft was replaced.' }],
      }),
    ],
  })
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
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-cards-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(root, 'README.md'), '# supervisor cards e2e fixture\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')

  const shownAskSeq = seedAskQuestionTranscript(root, shown.run.askQuestion, `ask-${shown.run.askQuestion}`)
  const liveAskSeq = seedAskQuestionTranscript(root, live.run.askQuestion, `ask-${live.run.askQuestion}`)
  // Keep 6 `shown` runs, using `askQuestion` as the tier-1 question run.
  const shownRuns = cardRuns(shown, 0, shownAskSeq).filter(run => run.id !== shown.run.questionStack)
  // Keep `shown.run.activityCard` completed for the honest done-dot assertion, while `live.run.activityCard`
  // waits on a timer so it stays on Working and verifies the non-blocking action link in both scopes.
  const liveRuns = cardRuns(live, LIVE_AGE_SEC, liveAskSeq)
    .filter(run => run.id !== live.run.review)
    .map(run => run.id === live.run.activityCard
      ? {
          ...run,
          status: RUN_STATUS.waiting,
          finishedAt: undefined,
          waits: [{ id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: ts(-100 - LIVE_AGE_SEC), phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 3600, deadline: ts(3600) }],
        }
      : run)
  seedRuns(root, [...shownRuns, ...liveRuns, attachedRun(root)])

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(root), stdio: 'ignore' }, { deadline })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  mkdirSync(artifacts, { recursive: true })
  browser = AgentBrowser.open(`e2e-cards-${process.pid}`)
  browser.setViewport(1280, 800)
  // The wide desktop cases below exercise the dock with the column hidden.
  browser.goto(`${base}/p/${encodeURIComponent(project)}/finished`)
  browser.evaluate(`localStorage.setItem('cez-thread-facts', 'closed')`)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('Supervisor Cards S1b', () => {
  it('orders Needs you by 5 tiers with amber section dot, amber decision diamonds and urgent tint', () => {
    browser.goto(`${base}/p/${encodeURIComponent(project)}/needs-you`)
    const shownRunIds = Object.entries(shown.run)
      .filter(([key]) => key !== 'questionStack')
      .map(([, id]) => id)
    const completedRunIds = [shown.run.barrier, shown.run.opOnly, shown.run.manualDone, shown.run.activityCard]
    const order = waitForSettledSample(browser, `(() => {
      const own = new Set(${JSON.stringify(shownRunIds)});
      const completed = new Set(${JSON.stringify(completedRunIds)});
      const pageGroups = [...document.querySelectorAll('[data-slot="needs-you-group"]')]
        .map(g => {
          const rows = [...g.querySelectorAll('[data-slot="needs-you-row"]')];
          const amber = rows.length > 0 && rows.every(row => row.querySelector('[data-slot="decision-diamond"][data-tone="pending"]'));
          return { id: g.dataset.runId, amber };
        })
        .filter(g => own.has(g.id));
      if (pageGroups.length < own.size) return null;
      return {
        pageIds: pageGroups.map(g => g.id),
        allAmber: pageGroups.every(g => g.amber),
        doneDiamondCount: pageGroups.filter(g => completed.has(g.id) && g.amber).length,
      };
    })()`) as { pageIds: string[]; allAmber: boolean; doneDiamondCount: number }

    expect(order.pageIds).toEqual([shown.run.barrier, shown.run.askQuestion, shown.run.review, shown.run.opOnly, shown.run.manualDone, shown.run.activityCard])
    expect(order.allAmber).toBe(true)
    expect(order.doneDiamondCount).toBe(4)

    browser.setViewport(1440, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${attached.run}`)
    const list = waitForSettledSample(browser, `(() => {
      const own = new Set(${JSON.stringify(shownRunIds)});
      const bucket = document.querySelector('${TASK_LIST} [data-slot="quick-list-bucket"][data-bucket="Needs you"]');
      if (!bucket) return null;
      const rows = [...bucket.querySelectorAll('[data-slot="task-row"]')]
        .filter(r => own.has(r.getAttribute('data-run-id')));
      if (rows.length < own.size) return null;
      return {
        tone: bucket.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone') ?? null,
        ids: rows.map(r => r.getAttribute('data-run-id')),
      };
    })()`) as { tone: string | null; ids: string[] }
    expect(list.tone).toBe('pending')
    expect(list.ids).toEqual([shown.run.askQuestion, shown.run.barrier, shown.run.review, shown.run.opOnly, shown.run.activityCard, shown.run.manualDone])

    snap('tasks-desktop-dark', '[data-slot="quick-list-bucket"][data-bucket="Needs you"]', 'dark')
    snap('tasks-desktop-light', '[data-slot="quick-list-bucket"][data-bucket="Needs you"]', 'light')
  })

  it('renders the card dock in task thread across desktop and mobile light/dark themes', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.run.barrier}`)
    const dock = waitForSettledSample(browser, `(() => {
      const el = document.querySelector('[data-slot="supervisor-card-stack"]');
      if (!el) return null;
      return {
        heading: el.querySelector('[data-slot="card-dock-heading"]')?.textContent?.trim() ?? null,
        barrier: el.querySelector('[data-slot="card-dock-barrier"]')?.textContent?.trim() ?? null,
        tabs: [...el.querySelectorAll('[data-slot="card-dock-tab"]')].map(n => ({
          label: n.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
          selected: n.getAttribute('aria-selected'),
          blocking: n.getAttribute('data-blocking'),
        })),
        openCards: el.querySelectorAll('[data-slot="supervisor-card"]').length,
        hasContinue: [...el.querySelectorAll('[data-action="card-submit"]')].map(b => b.textContent?.trim()),
      };
    })()`) as { heading: string | null; barrier: string | null; tabs: { label: string; selected: string | null; blocking: string | null }[]; openCards: number; hasContinue: string[] }

    expect(dock.heading).toBe('Needs you · 4')
    expect(dock.barrier).toBe('2 required before the task resumes')
    expect(dock.tabs).toEqual([
      { label: 'Post-deploy smoke suite', selected: 'false', blocking: null },
      { label: 'To do3 (required)', selected: 'true', blocking: 'true' },
    ])
    // Blocking manual items open under To do first, with the 2 blocking items above the non-blocking one.
    expect(dock.openCards).toBe(3)
    expect(dock.hasContinue).toContain('Done & continue')
    expect(browser.evaluate(`document.querySelector('[data-slot="card-link-pill"]')?.getAttribute('href') ?? null`)).toBe('https://status.example.com/dns')

    // Switch to Start task -> only Start task opens with D1 "& continue" copy.
    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${shown.card.op1}"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${shown.card.op1}"]') !== null`)
    expect(browser.evaluate(`document.querySelectorAll('[data-slot="supervisor-card"]').length`)).toBe(1)
    expect(browser.evaluate(`document.querySelector('[data-card-id="${shown.card.op1}"] [data-action="card-submit"]')?.textContent?.trim()`)).toBe('Start task & continue')

    snap('thread-stack-desktop-dark', '[data-slot="supervisor-card-stack"]', 'dark')
    snap('thread-stack-desktop-light', '[data-slot="supervisor-card-stack"]', 'light')

    // Switch back to To do and fold by clicking active tab -> strip stays, panel disappears.
    browser.click('[data-slot="card-dock-tab"][data-tab-id="__todo__"]')
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-todo"]') !== null`)
    browser.click('[data-slot="card-dock-tab"][data-tab-id="__todo__"]')
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-panel"]') === null`)

    browser.setViewport(360, 640)
    browser.click('[data-slot="card-dock-tab"][data-tab-id="__todo__"]')
    const mobile = waitForSettledSample(browser, `(() => {
      const el = document.querySelector('[data-slot="supervisor-card-stack"]');
      if (!el || !el.querySelector('[data-slot="card-dock-todo"]')) return null;
      const buttons = [...el.querySelectorAll('button')].map(b => {
        const r = b.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height) };
      });
      return { overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, buttons };
    })()`) as { overflow: boolean; buttons: { w: number; h: number }[] }
    expect(mobile.overflow).toBe(false)
    expect(mobile.buttons.length).toBeGreaterThan(0)
    for (const b of mobile.buttons) {
      expect(b.h).toBeGreaterThanOrEqual(44)
      expect(b.w).toBeGreaterThanOrEqual(44)
    }

    snap('thread-stack-mobile-dark', '[data-slot="supervisor-card-stack"]', 'dark')
    snap('thread-stack-mobile-light', '[data-slot="supervisor-card-stack"]', 'light')
    browser.setViewport(1280, 800)
  })

  it('opens Needs you for a non-blocking launch card alone, without a pending dot', () => {
    browser.setViewport(1024, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.run.opOnly}`)
    const tab = `[data-slot="run-tabs"] a[href$="/tasks/${shown.run.opOnly}/needs-you"]`
    settleVisual(browser, tab, { idle: true })
    expect(browser.text(`${tab} [data-slot="count"]`)).toBe('1')
    expect(browser.count(`${tab} [data-tone="pending"]`)).toBe(0)
    browser.click(tab)
    const view = '[data-route="task-needs-you"] [data-slot="action-view"]'
    settleVisual(browser, `${view} [data-slot="action-view-card"] [data-slot="execution-options"]`, { idle: true })
    expect(browser.text(`${view} [data-slot="action-header"]`)).toContain('Optional')
  })

  it('fits each card in the 452 px column with its buttons in view and no horizontal scroll', async () => {
    browser.setViewport(1440, 900)
    browser.evaluate(`localStorage.removeItem('cez-thread-facts')`)
    const task = (id: string) => `${base}/p/${encodeURIComponent(project)}/tasks/${id}`
    const check = (kind: string, ready: string) => {
      const panel = '[data-slot="column-panel"]'
      settleVisual(browser, `${panel} ${ready}`, { idle: true })
      const geometry = waitForSettledSample(browser, `(() => {
        const root = document.documentElement;
        const view = document.querySelector('${panel} [data-slot="action-view"]');
        const bounds = view.getBoundingClientRect();
        const actions = [...view.querySelectorAll('[data-slot="card-actions"] button, [data-slot="ask-footer"] button')];
        return {
          width: document.querySelector('#thread-facts')?.getBoundingClientRect().width ?? 0,
          pageOverflow: root.scrollWidth - root.clientWidth, cardOverflow: view.scrollWidth - view.clientWidth,
          visible: actions.length > 0 && actions.every(button => {
            const box = button.getBoundingClientRect();
            return box.height > 0 && box.top >= bounds.top && box.bottom <= Math.min(innerHeight, bounds.bottom) + 1;
          }),
        };
      })()`)
      expect(geometry, kind).toEqual({ width: 452, pageOverflow: 0, cardOverflow: 0, visible: true })
      browser.screenshot(join(artifacts, `column-${kind}.png`), { viewport: true })
    }
    try {
      browser.goto(task(attached.run))
      check('question', '[data-slot="card-attachments"] img')
      browser.goto(task(shown.run.activityCard))
      check('todo', '[data-slot="card-dock-todo"]')
      browser.goto(task(shown.run.opOnly))
      browser.click('[data-slot="column-panel"] [data-slot="execution-options"] > summary')
      check('launch', '[data-field-id="title"] input')
      for (const [mode, ready] of [['capture', 'pr-facts'], ['threads', 'review-thread-comment'], ['fields', 'card-fields']] as const) {
        await withFiniteLive(browser, () => browser.goto(task(ids.release)), needsYouApi(project, mode))
        check(mode === 'capture' ? 'merge' : mode, `[data-slot="${ready}"]`)
      }
    } finally {
      browser.evaluate(`localStorage.setItem('cez-thread-facts', 'closed')`)
    }
  })

  it('moves a focused title from the column into the newly registered Needs you pane', () => {
    const path = `/p/${encodeURIComponent(project)}/tasks/${shown.run.opOnly}`
    const field = '[data-field-id="title"] input'
    browser.setViewport(1440, 900)
    browser.evaluate(`localStorage.removeItem('cez-thread-facts')`)
    try {
      browser.goto(`${base}${path}`)
      browser.click('[data-slot="column-panel"] [data-slot="execution-options"] > summary')
      browser.fill(field, 'Verify staging')
      // Activate both controls without moving focus to either of them first.
      browser.evaluate(`(() => {
        const input = document.querySelector('[data-slot="column-panel"] ${field}');
        input.focus(); input.setSelectionRange(2, 8, 'backward');
        document.querySelector('[data-slot="run-tab-actions"] [data-slot="side-pane-switch"]').click();
        document.querySelector('[data-slot="run-tabs"] a[href="${path}/needs-you"]').click();
      })()`)
      expect(waitForSettledSample(browser, `(() => {
        const input = document.querySelector('[data-slot="needs-you-pane"] ${field}');
        return input && [input.value, document.activeElement === input, input.selectionStart, input.selectionEnd, input.selectionDirection];
      })()`)).toEqual(['Verify staging', true, 2, 8, 'backward'])
    } finally {
      browser.evaluate(`localStorage.removeItem('cez-side-pane'); localStorage.setItem('cez-thread-facts', 'closed')`)
    }
  })

  it('keeps the edit of a finished task’s optional card across the 1188 px boundary and the whole Needs you page', () => {
    const path = `/p/${encodeURIComponent(project)}/tasks/${shown.run.opOnly}`
    const title = `[data-card-id="${shown.card.opOnly}"] [data-field-id="title"] input`
    const edit = 'Run the staging worker'
    const settings = `[data-card-id="${shown.card.opOnly}"] [data-slot="execution-options"]`
    const position = (width: number) => {
      browser.setViewport(width + 248, 900)
      const slot = width === 1187 ? 'card-dock-panel' : 'column-panel'
      expect(waitForSettledSample(browser, `(() => {
        const field = document.querySelector('[data-slot="${slot}"] ${title}');
        if (!field) return null;
        return {
          value: field.value, focus: document.activeElement === field, copies: document.querySelectorAll('${title}').length,
          thread: document.querySelector('[data-slot="task-layout"]').clientWidth,
          column: document.querySelector('#thread-facts')?.getBoundingClientRect().width ?? 0,
          strip: !!document.querySelector('[data-slot="card-dock-strip"]'),
        };
      })()`)).toEqual({ value: edit, focus: true, copies: 1, thread: width, column: width === 1187 ? 0 : 452, strip: width === 1187 })
    }
    browser.evaluate(`localStorage.removeItem('cez-thread-facts')`)
    try {
      browser.setViewport(1440, 900)
      browser.goto(`${base}${path}`)
      browser.click(`[data-slot="column-panel"] ${settings} > summary`)
      browser.fill(title, edit)
      position(1187)
      position(1188)
      browser.click(`[data-slot="run-tabs"] a[href="${path}/needs-you"]`)
      browser.click(`[data-route="task-needs-you"] ${settings} > summary`)
      expect(waitForSettledSample(browser, `document.querySelector('${title}')?.value`)).toBe(edit)
      expect(browser.count('[data-slot="thread-dock"]')).toBe(0)
    } finally {
      browser.evaluate(`localStorage.setItem('cez-thread-facts', 'closed')`)
    }
  })

  it('names the start_task card once and puts Worktree and Autonomous side by side on a wide card', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.run.opOnly}`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${shown.card.opOnly}"] [data-slot="execution-options"] > summary') !== null`)
    browser.click(`[data-card-id="${shown.card.opOnly}"] [data-slot="execution-options"] > summary`)
    const sample = waitForSettledSample(browser, `(() => {
      const card = document.querySelector('[data-card-id="${shown.card.opOnly}"]');
      const settings = card?.querySelector('[data-slot="execution-options"]');
      if (!card || !settings?.open || !card.querySelector('[data-slot="engine-row"] [data-slot$="pill"]')) return null;
      const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
      return {
        tab: document.querySelector('[data-slot="card-dock-tab"][aria-selected="true"]')?.textContent?.trim() ?? null,
        heading: card.querySelector('h3')?.textContent?.trim() ?? null,
        rows: [...card.querySelectorAll('[data-slot="card-toggles"] label')].map((el) => box(el)),
        title: box(card.querySelector('[data-field-id="title"]')),
        workflow: box(card.querySelector('[data-field-id="workflow"]')),
      };
    })()`) as { tab: string | null; heading: string | null; rows: Box[]; title: Box; workflow: Box }
    browser.recordLayout('start-task-settings-wide', {
      toggles: `[data-card-id="${shown.card.opOnly}"] [data-slot="card-toggles"] label`,
      title: `[data-card-id="${shown.card.opOnly}"] [data-field-id="title"]`,
      workflow: `[data-card-id="${shown.card.opOnly}"] [data-field-id="workflow"]`,
    })
    expect(sample.tab).toBe('Staging queue worker')
    expect(sample.heading).toBe('Staging queue worker')
    expect(sample.rows).toHaveLength(2)
    expect(sample.rows[1]!.y).toBeCloseTo(sample.rows[0]!.y, 0)
    expect(sample.rows[1]!.x).toBeGreaterThan(sample.rows[0]!.x + sample.rows[0]!.w - 1)
    expect(sample.rows[0]!.x).toBeCloseTo(sample.title.x, 0)
    expect(sample.rows[1]!.x + sample.rows[1]!.w).toBeCloseTo(sample.workflow.x + sample.workflow.w, 0)
  })

  it('lays out the start_task card on a phone: arrives as strip only, then the editor is a preview row and the switch rows span the card with no overlap', () => {
    browser.setViewport(360, 640)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.run.opOnly}`)
    // Phone arrival shows only the strip until tapped.
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-strip"]') !== null`)
    expect(browser.evaluate(`document.querySelector('[data-slot="card-dock-panel"]') === null`)).toBe(true)
    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${shown.card.opOnly}"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${shown.card.opOnly}"] [data-slot="execution-options"] > summary') !== null`)
    // Execution settings start folded; open them so the switch rows are measured.
    browser.click(`[data-card-id="${shown.card.opOnly}"] [data-slot="execution-options"] > summary`)
    const sample = waitForSettledSample(browser, `(() => {
      const card = document.querySelector('[data-card-id="${shown.card.opOnly}"]');
      const launch = card?.querySelector('[data-slot="task-launch"]');
      if (!card || !launch || !card.querySelector('[data-slot="engine-row"] [data-slot$="pill"]')) return null;
      const settings = launch.querySelector('[data-slot="execution-options"]');
      if (!settings?.open) return null;
      const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
      return {
        card: box(card),
        items: [...launch.children].map((el) => box(el)),
        rows: [...launch.querySelectorAll('[data-slot="card-toggles"] label')].map((el) => box(el)),
        switches: [...card.querySelectorAll('[role="switch"]')].map((el) => box(el)),
        switchRowRoles: [...launch.querySelectorAll('[data-slot="card-toggles"] label')].map((el) => el.getAttribute('role')),
        pills: [...card.querySelectorAll('[data-slot="engine-row"] [data-slot$="pill"]')].length,
        pillLabels: ['runner', 'model', 'effort'].map((name) => card.querySelector('[data-slot="engine-row"] [data-slot="' + name + '-pill"] [data-slot="picker-label"]')?.textContent ?? ''),
        engine: Object.fromEntries(['runner', 'model', 'effort'].map((name) => [name, box(card.querySelector('[data-slot="engine-row"] [data-slot="' + name + '-pill"]') ?? card)])),
        inlineEditor: card.querySelector('[data-slot="composer"]') !== null,
        attach: card.querySelector('[aria-label="Attach files"]') !== null,
        preview: card.querySelector('[data-slot="card-detail-preview"]')?.textContent ?? null,
      };
    })()`) as {
      card: Box
      items: Box[]
      rows: Box[]
      switches: Box[]
      switchRowRoles: (string | null)[]
      pills: number
      pillLabels: string[]
      engine: Record<'runner' | 'model' | 'effort', Box>
      inlineEditor: boolean
      attach: boolean
      preview: string | null
    }
    browser.recordLayout('start-task-phone', {
      card: `[data-card-id="${shown.card.opOnly}"]`,
      toggles: `[data-card-id="${shown.card.opOnly}"] [data-slot="card-toggles"] label`,
      runner: `[data-card-id="${shown.card.opOnly}"] [data-slot="runner-pill"]`,
      model: `[data-card-id="${shown.card.opOnly}"] [data-slot="model-pill"]`,
      effort: `[data-card-id="${shown.card.opOnly}"] [data-slot="effort-pill"]`,
    })
    expect(sample.rows).toHaveLength(2)
    expect(sample.switches).toHaveLength(2)
    expect(sample.switchRowRoles).toEqual([null, null])
    for (const row of sample.rows) {
      expect(row.w).toBeGreaterThanOrEqual(sample.card.w - 48)
      expect(row.h).toBeGreaterThanOrEqual(44)
    }
    for (const toggle of sample.switches) expect(toggle.w).toBeLessThan(sample.card.w / 2)
    expect(sample.pills).toBeGreaterThanOrEqual(2)
    // The compact pill row: one full-width labelled pill per line, Runner, Model, Effort.
    expect(sample.engine.model.y).toBeGreaterThanOrEqual(sample.engine.runner.y + sample.engine.runner.h)
    expect(sample.engine.effort.y).toBeGreaterThanOrEqual(sample.engine.model.y + sample.engine.model.h)
    for (const pill of [sample.engine.model, sample.engine.effort]) {
      expect(pill.x).toBeCloseTo(sample.engine.runner.x, 0)
      expect(pill.w).toBeCloseTo(sample.engine.runner.w, 0)
    }
    expect(sample.pillLabels[0]).toMatch(/^Runner · /)
    expect(sample.pillLabels[1]).toMatch(/^Model · /)
    expect(sample.pillLabels[2]).toMatch(/^Effort · /)
    expect(sample.inlineEditor).toBe(false)
    expect(sample.attach).toBe(false)
    expect(sample.preview).toContain('Task prompt')
    sample.items.forEach((a, i) => {
      for (const b of sample.items.slice(i + 1)) {
        const apart = a.y + a.h <= b.y + 1 || b.y + b.h <= a.y + 1 || a.x + a.w <= b.x + 1 || b.x + b.w <= a.x + 1
        expect(apart).toBe(true)
      }
    })
    // The panel scrolls itself under the strip: bring the preview row back before tapping it.
    browser.evaluate(`document.querySelector('[data-slot="card-dock-panel"]').scrollTop = 0`)
    // The preview row opens the editor in a bottom sheet: the Composer without Attach.
    const preview = `[data-card-id="${shown.card.opOnly}"] [data-slot="card-detail-preview"]`
    browser.click(preview)
    browser.waitForFunction(`document.querySelector('[role="dialog"] [data-slot="composer"] textarea') !== null`)
    const focusedTitle = waitForSettledSample(browser, `(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const title = dialog.querySelector('[data-slot="sheet-title"]');
      return {
        focused: title === document.activeElement,
        labelsDialog: dialog.getAttribute('aria-labelledby') === title.id,
        text: title.textContent,
      };
    })()`)
    expect(focusedTitle).toEqual({ focused: true, labelsDialog: true, text: 'Staging queue worker' })
    expect(browser.evaluate(`document.querySelector('[role="dialog"] [aria-label="Attach files"]') === null`)).toBe(true)
    snap('start-task-sheet-mobile-dark', '[role="dialog"]', 'dark')
    snap('start-task-sheet-mobile-light', '[role="dialog"]', 'light')
    dismissWithEscape(browser, { content: '[role="dialog"]', focus: preview })
    // Composer stays inside the 360×640 viewport and reachable while the tall Start task form is open.
    browser.recordLayout('start-task-open-phone', {
      dock: '[data-slot="thread-dock"]',
      panel: '[data-slot="card-dock-panel"]',
      composer: '[data-slot="composer"]',
    })
    const composerReach = browser.evaluate(`(() => {
      const panel = document.querySelector('[data-slot="card-dock-panel"]');
      const composer = document.querySelector('[data-slot="composer"]');
      const field = composer?.querySelector('textarea');
      const submit = composer?.querySelector('[data-slot="composer-submit-row"] button, button[type="submit"]');
      if (!panel || !composer || !field || !submit) return null;
      const box = composer.getBoundingClientRect();
      const fb = field.getBoundingClientRect();
      const sb = submit.getBoundingClientRect();
      const fHit = document.elementFromPoint(fb.x + fb.width / 2, fb.y + fb.height / 2);
      const sHit = document.elementFromPoint(sb.x + sb.width / 2, sb.y + sb.height / 2);
      return {
        panelScrolls: panel.clientHeight > 0 && panel.scrollHeight > panel.clientHeight,
        inView: box.top >= 0 && box.bottom <= 640 + 1,
        fieldHit: fHit === field,
        submitInView: sb.top >= 0 && sb.bottom <= 640 + 1,
        submitHit: !!sHit && (sHit === submit || submit.contains(sHit) || (submit.disabled && !!submit.parentElement?.contains(sHit))),
      };
    })()`) as { panelScrolls: boolean; inView: boolean; fieldHit: boolean; submitInView: boolean; submitHit: boolean } | null
    expect(composerReach).toEqual({
      panelScrolls: true,
      inView: true,
      fieldHit: true,
      submitInView: true,
      submitHit: true,
    })
    // The card's own Start button stays on screen and takes the tap (it fell below a phone screen's bottom edge).
    // Start stays disabled (pointer-events: none) until the engine field resolves; sample it enabled.
    const startReach = waitForSettledSample(browser, `(() => {
      const button = document.querySelector('[data-card-id="${shown.card.opOnly}"] [data-action="card-submit"]');
      if (!button || button.disabled) return null;
      const r = button.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { inView: r.top >= 0 && r.bottom <= window.innerHeight, hit: hit !== null && button.contains(hit) };
    })()`) as { inView: boolean; hit: boolean }
    expect(startReach).toEqual({ inView: true, hit: true })
    snap('start-task-thread-mobile-dark', '[data-slot="thread-dock"]', 'dark')
    snap('start-task-thread-mobile-light', '[data-slot="thread-dock"]', 'light')
    browser.setViewport(1280, 800)
  })

  it('dismisses a card and shows resumeRefusal when submitting a notify:always card with no session', () => {
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${live.run.manualDone}`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.doneDismiss}"]') !== null`)

    browser.click(`[data-card-id="${live.card.doneDismiss}"] [data-action="card-dismiss"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.doneDismiss}"]') === null`)

    browser.click(`[data-card-id="${live.card.doneAlways}"] [data-action="card-submit"]`)
    const notice = waitForSettledSample(browser, `document.querySelector('[data-slot="card-resume-notice"]')?.textContent?.trim() ?? null`) as string
    expect(notice).toContain('no resumable agent session')
  })

  it('links non-blocking actions to Needs you in the current In flight scope', () => {
    const badge = `[data-slot="flight-row"][data-run-id="${live.run.activityCard}"] [data-slot="flight-actions"]`
    for (const scope of [`/p/${encodeURIComponent(project)}`, '']) {
      browser.goto(`${base}${scope}/working`)
      const action = browser.waitForValue(`(() => {
        const link = document.querySelector('${badge}');
        return link ? { href: link.getAttribute('href'), text: link.textContent } : null;
      })()`)
      expect(action).toEqual({ href: `${scope}/needs-you`, text: '1 action' })
    }
  })

  it('submits multi-card blocking barrier in order and launches an edited start_task with provenance header', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${live.run.barrier}`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.blk1}"]') !== null`)
    browser.click(`[data-card-id="${live.card.blk1}"] [data-action="card-submit"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.blk1}"]') === null`)
    expect(browser.evaluate(`document.querySelector('[data-card-id="${live.card.blk2}"]') !== null`)).toBe(true)
    browser.click(`[data-card-id="${live.card.blk2}"] [data-action="card-submit"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.blk2}"]') === null`)
    // Both blocking items are closed, while non-blocking man1 remains in To do -> To do stays open (D3) with no blocking dot.
    expect(browser.evaluate(`document.querySelector('[data-slot="card-dock-tab"][data-blocking="true"]') === null`)).toBe(true)

    // Edit start_task declarative fields on opOnly and submit to launch a top-level task with proposedByRunId provenance
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${live.run.opOnly}`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.opOnly}"] [data-slot="execution-options"] > summary') !== null`)
    browser.click(`[data-card-id="${live.card.opOnly}"] [data-slot="execution-options"] > summary`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.opOnly}"] [data-field-id="title"] input') !== null`)
    browser.fill(`[data-card-id="${live.card.opOnly}"] [data-field-id="title"] input`, 'Operator-edited queue worker')
    browser.click(`[data-card-id="${live.card.opOnly}"] [data-action="card-submit"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.opOnly}"]') === null`)

    // Open the newly created task from the task list and verify provenance line + link back
    browser.setViewport(1440, 800)
    const launchedId = waitForSettledSample(browser, `(() => {
      const rows = [...document.querySelectorAll('${TASK_LIST} [data-slot="task-row"]')];
      const match = rows.find((r) => r.textContent?.includes('Operator-edited queue worker'));
      return match?.getAttribute('data-run-id') ?? null;
    })()`) as string
    expect(launchedId).toMatch(/^[0-9a-f-]{36}$/)

    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${launchedId}`)
    const provenance = waitForSettledSample<{ text: string; name: string; href: string }>(
      browser,
      `(() => {
      const el = document.querySelector('[data-slot="proposed-by-provenance"]');
      const link = document.querySelector('[data-slot="proposed-by-link"]');
      if (!el || !link) return null;
      return { text: el.textContent?.trim() ?? '', name: link.getAttribute('aria-label') ?? '', href: link.getAttribute('href') ?? '' };
    })()`,
      (sample) => sample.text.includes('Provision staging queue'),
    )
    expect(provenance.text).toContain('Proposed by')
    expect(provenance.text).toContain('Provision staging queue')
    expect(provenance.name).toBe('Proposed by task Provision staging queue, approved by operator')
    expect(provenance.href).toContain(`/tasks/${live.run.opOnly}`)

    snap('provenance-desktop-dark', '[data-slot="run-header"]', 'dark')
    snap('provenance-desktop-light', '[data-slot="run-header"]', 'light')
  })

  it('renders combined question + action card dock with single/multi-select/free-text, zero duplicate chrome, 44px mobile targets, and resolves barrier', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${live.run.questionStack}`)
    const initial = waitForSettledSample(browser, `(() => {
      const stack = document.querySelector('[data-slot="supervisor-card-stack"]');
      if (!stack) return null;
      const qCard = stack.querySelector('[data-card-id="${live.card.qCard}"]');
      if (!qCard) return null;
      return {
        barrier: stack.querySelector('[data-slot="card-dock-barrier"]')?.textContent?.trim() ?? null,
        duplicateAskCards: document.querySelectorAll('[data-slot="ask-card"]').length,
        submitDisabled: Boolean(qCard.querySelector('[data-action="card-submit"]')?.hasAttribute('disabled')),
        tabCount: stack.querySelectorAll('[data-slot="card-dock-tab"]').length,
      };
    })()`) as { barrier: string | null; duplicateAskCards: number; submitDisabled: boolean; tabCount: number }
    expect(initial.barrier).toBe('2 required before the task resumes')
    expect(initial.duplicateAskCards).toBe(0)
    expect(initial.submitDisabled).toBe(true)
    expect(initial.tabCount).toBe(3)

    // Interact with single-select, multi-select, and open text fields inside the unified question card
    browser.evaluate(`([...document.querySelectorAll('[data-card-id="${live.card.qCard}"] button')].find(b => b.textContent?.includes('Staging'))).click()`)
    browser.waitForFunction(`([...document.querySelectorAll('[data-card-id="${live.card.qCard}"] button')].find(b => b.textContent?.includes('Staging')))?.getAttribute('aria-pressed') === 'true'`)
    browser.evaluate(`([...document.querySelectorAll('[data-card-id="${live.card.qCard}"] button')].find(b => b.textContent?.includes('Unit'))).click()`)
    browser.waitForFunction(`([...document.querySelectorAll('[data-card-id="${live.card.qCard}"] button')].find(b => b.textContent?.includes('Unit')))?.getAttribute('aria-pressed') === 'true'`)
    browser.evaluate(`([...document.querySelectorAll('[data-card-id="${live.card.qCard}"] button')].find(b => b.textContent?.includes('E2E'))).click()`)
    browser.waitForFunction(`([...document.querySelectorAll('[data-card-id="${live.card.qCard}"] button')].find(b => b.textContent?.includes('E2E')))?.getAttribute('aria-pressed') === 'true'`)
    browser.fill(`[data-card-id="${live.card.qCard}"] textarea`, 'Proceed once staging soak is green')

    snap('question-stack-desktop-dark', '[data-slot="supervisor-card-stack"]', 'dark')
    snap('question-stack-desktop-light', '[data-slot="supervisor-card-stack"]', 'light')

    browser.setViewport(360, 640)
    const mobileCheck = waitForSettledSample(browser, `(() => {
      const card = document.querySelector('[data-card-id="${live.card.qCard}"]');
      if (!card) return null;
      const controls = [...card.querySelectorAll('button, input, textarea')].map(el => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName, w: Math.round(r.width), h: Math.round(r.height) };
      });
      return { overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, controls };
    })()`) as { overflow: boolean; controls: { tag: string; w: number; h: number }[] }
    expect(mobileCheck.overflow).toBe(false)
    expect(mobileCheck.controls.length).toBeGreaterThan(0)
    for (const c of mobileCheck.controls) {
      expect(c.h).toBeGreaterThanOrEqual(44)
      expect(c.w).toBeGreaterThanOrEqual(44)
    }

    snap('question-stack-mobile-dark', '[data-slot="supervisor-card-stack"]', 'dark')
    snap('question-stack-mobile-light', '[data-slot="supervisor-card-stack"]', 'light')

    // Submit question -> next blocking card (To do holding qManual) opens automatically; submitting qManual opens the next card.
    browser.setViewport(1280, 800)
    browser.click(`[data-card-id="${live.card.qCard}"] [data-action="card-submit"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.qCard}"]') === null`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.qManual}"]') !== null`)
    browser.click(`[data-card-id="${live.card.qManual}"] [data-action="card-submit"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${live.card.qManual}"]') === null`)
    // With no blocking card left and To do closed, the dock opens the remaining Start task card.
    browser.waitForFunction(`document.querySelector('[data-slot="supervisor-card-stack"]')?.getAttribute('data-open-tab') === '${live.card.qStart}'`)
    expect(browser.evaluate(`document.querySelector('[data-card-id="${live.card.qStart}"] [data-action="card-submit"]') !== null`)).toBe(true)
  })

  it('draws the 5-card dock (question, start_task, 3 manual items) in thread across desktop and 360×640 light/dark', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.run.askQuestion}`)
    const threadView = waitForSettledSample(browser, `(() => {
      const card = document.querySelector('[data-card-id="${shown.card.askQ}"][data-card-view="question"]');
      const ask = card?.querySelector('[data-slot="ask-card"]');
      const composer = document.querySelector('[data-slot="thread-composer-slot"]');
      const strip = document.querySelector('[data-slot="card-dock-strip"]');
      if (!card || !ask || !composer || !strip) return null;
      return {
        heading: strip.querySelector('[data-slot="card-dock-heading"]')?.textContent?.trim() ?? null,
        tabs: [...strip.querySelectorAll('[data-slot="card-dock-tab"]')].map(n => ({
          label: n.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
          selected: n.getAttribute('aria-selected'),
          blocking: n.getAttribute('data-blocking'),
        })),
        hasStepPills: ask.querySelector('[data-slot="ask-step-pills"]') !== null,
        hasShowContext: ask.querySelector('[data-slot="ask-show-context"]') !== null,
        hasWriteReply: ask.querySelector('[data-slot="ask-mode-reply"]') !== null,
        composerHidden: composer.hasAttribute('hidden'),
        barrier: strip.querySelector('[data-slot="card-dock-barrier"]')?.textContent?.trim() ?? null,
      };
    })()`) as {
      heading: string | null
      tabs: { label: string; selected: string | null; blocking: string | null }[]
      hasStepPills: boolean
      hasShowContext: boolean
      hasWriteReply: boolean
      composerHidden: boolean
      barrier: string | null
    }

    expect(threadView.heading).toBe('Needs you · 5')
    expect(threadView.tabs).toEqual([
      { label: 'Question (required)', selected: 'true', blocking: 'true' },
      { label: 'Post-release smoke suite', selected: 'false', blocking: null },
      { label: 'To do3 (required)', selected: 'false', blocking: 'true' },
    ])
    expect(threadView.hasStepPills).toBe(true)
    expect(threadView.hasShowContext).toBe(true)
    expect(threadView.hasWriteReply).toBe(true)
    expect(threadView.composerHidden).toBe(false)
    expect(threadView.barrier).toBe('2 required before the task resumes')

    snap('card-dock-desktop-dark', '[data-slot="thread-dock"]', 'dark')
    snap('card-dock-desktop-light', '[data-slot="thread-dock"]', 'light')

    // Write a reply renders inline inside the question card while the plain thread composer stays visible.
    browser.click(`[data-card-id="${shown.card.askQ}"] [data-slot="ask-mode-reply"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${shown.card.askQ}"] [data-slot="ask-free-text"] textarea') !== null && !document.querySelector('[data-slot="thread-composer-slot"]')?.hasAttribute('hidden')`)
    browser.click(`[data-card-id="${shown.card.askQ}"] [data-slot="ask-mode-options"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${shown.card.askQ}"] [data-slot="ask-free-text"]') === null`)

    // 360×640 phone: fresh arrival shows strip only (no open card); tapping Question opens the mobile card.
    browser.setViewport(360, 640)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${shown.run.askQuestion}`)
    const mobileStrip = waitForSettledSample(browser, `(() => {
      const strip = document.querySelector('[data-slot="card-dock-strip"]');
      if (!strip) return null;
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        panelOpen: document.querySelector('[data-slot="card-dock-panel"]') !== null,
        heading: strip.querySelector('[data-slot="card-dock-heading"]')?.textContent?.trim() ?? null,
        tabCount: strip.querySelectorAll('[data-slot="card-dock-tab"]').length,
      };
    })()`) as { overflow: boolean; panelOpen: boolean; heading: string | null; tabCount: number }
    browser.recordLayout('card-dock-mobile-strip', {
      dock: '[data-slot="thread-dock"]',
      strip: '[data-slot="card-dock-strip"]',
      tablist: '[data-slot="card-dock-tablist"]',
    })
    expect(mobileStrip.overflow).toBe(false)
    expect(mobileStrip.panelOpen).toBe(false)
    expect(mobileStrip.heading).toBe('Needs you · 5')
    expect(mobileStrip.tabCount).toBe(3)

    snap('card-dock-mobile-strip-dark', '[data-slot="thread-dock"]', 'dark')
    snap('card-dock-mobile-strip-light', '[data-slot="thread-dock"]', 'light')

    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${shown.card.askQ}"]`)
    const mobileThread = waitForSettledSample(browser, `(() => {
      const card = document.querySelector('[data-card-id="${shown.card.askQ}"][data-card-view="question"]');
      const ask = card?.querySelector('[data-slot="ask-card"]');
      if (!ask) return null;
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        hasOptions: ask.querySelector('[data-slot="ask-options"]') !== null,
      };
    })()`) as { overflow: boolean; hasOptions: boolean }
    expect(mobileThread.overflow).toBe(false)
    expect(mobileThread.hasOptions).toBe(true)

    snap('card-dock-mobile-open-dark', '[data-slot="thread-dock"]', 'dark')
    snap('card-dock-mobile-open-light', '[data-slot="thread-dock"]', 'light')

    // Short landscape viewport with no soft keyboard: dock strip stays visible so the user can
    // still switch between open cards and fold the panel.
    browser.setViewport(640, 360)
    const landscape = waitForSettledSample(browser, `(() => {
      const root = document.querySelector('[data-route="task-thread"]');
      const strip = document.querySelector('[data-slot="card-dock-strip"]');
      if (!root || !strip || root.dataset.compactViewport !== 'true') return null;
      const box = strip.getBoundingClientRect();
      return {
        keyboardOpen: root.dataset.keyboardOpen ?? null,
        stripVisible: box.height > 0 && getComputedStyle(strip).display !== 'none',
      };
    })()`) as { keyboardOpen: string | null; stripVisible: boolean }
    expect(landscape.keyboardOpen).toBeNull()
    expect(landscape.stripVisible).toBe(true)
    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${shown.card.askStart}"]`)
    browser.waitForFunction(`document.querySelector('[data-card-id="${shown.card.askStart}"]') !== null`)
    browser.click(`[data-slot="card-dock-tab"][data-tab-id="${shown.card.askStart}"]`)
    browser.waitForFunction(`document.querySelector('[data-slot="card-dock-panel"]') === null`)
  })

  it.each([
    ['desktop', 1280, 800],
    ['mobile', 360, 640],
  ] as const)('draws the five attachment types on a question card and a manual card at %s size, light and dark', (size, width, height) => {
    browser.setViewport(width, height)
    for (const [name, id] of [['question', attached.question], ['manual', attached.manual]] as const) {
      browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${attached.run}`)
      const tab = `[data-slot="card-dock-tab"][data-tab-id="${name === 'question' ? id : '__todo__'}"]`
      settleVisual(browser, tab, { idle: true })
      if (browser.evaluate(`document.querySelector('${tab}').getAttribute('aria-selected')`) !== 'true') browser.click(tab)
      const card = `[data-card-id="${id}"]${name === 'question' ? '[data-card-view="question"]' : ''}`
      if (name === 'question') {
        // Session's dock is short: its link names the attachments and opens them in Needs you.
        const link = `${card} [data-slot="ask-show-context"]`
        settleVisual(browser, link)
        expect(browser.text(link)).toBe(size === 'mobile' ? 'Context + 5' : 'Show context and 5 attachments')
        expect(browser.count(`${card} [data-slot="card-attachments"]`)).toBe(0)
        // Both named options are whole and on top. A phone scrolls to "Other", with or without attachments.
        expect(waitForSettledSample(browser, `[...document.querySelectorAll('${card} [data-slot="ask-options"] [role="option"]')].slice(0, 2).map(option => {
          const box = option.getBoundingClientRect();
          return [box.top + 2, box.bottom - 2].every(y => option.contains(document.elementFromPoint(box.left + box.width / 2, y)));
        })`)).toEqual([true, true])
        for (const theme of ['dark', 'light'] as const) snap(`attachments-question-session-${size}-${theme}`, card, theme)
        browser.click(link)
        settleVisual(browser, `[data-route="task-needs-you"] ${card} [data-slot="card-attachments"]`, { idle: true })
        for (const theme of ['dark', 'light'] as const) snap(`attachments-question-${size}-top-${theme}`, card, theme)
        // The attachments push the answer down; the bar brings it back and focuses it.
        const jump = '[data-slot="action-view-jump"]'
        settleVisual(browser, jump, { idle: true })
        browser.click(jump)
        browser.waitForFunction(`document.querySelector('${jump}').inert`)
        expect(waitForSettledSample(browser, `(() => {
          const focused = document.activeElement;
          return focused?.closest('${card} [data-slot="ask-question"]') ? focused.textContent : null;
        })()`)).toContain('Split it')
      }
      browser.evaluate(`document.querySelector('${card} [data-type="image"]').scrollIntoView({ block: 'start' })`)
      browser.waitForFunction(`document.querySelector('${card} [data-type="image"] img')?.naturalWidth === 640`)
      const drawn = waitForSettledSample(browser, `(() => {
        const card = document.querySelector('${card}');
        const table = card.querySelector('[data-type="table"] [role="region"]');
        return {
          types: [...card.querySelectorAll('[data-slot="card-attachment"]')].map(node => node.dataset.type),
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          tableInside: table.getBoundingClientRect().right <= card.getBoundingClientRect().right + 1,
          note: card.querySelector('[data-type="markdown"]').textContent,
          external: performance.getEntriesByType('resource').filter(entry => entry.name.includes('images.example.com')).length,
          report: card.querySelector('[data-type="artifact"] a')?.getAttribute('href') ?? null,
        };
      })()`) as { types: string[]; overflow: boolean; tableInside: boolean; note: string; external: number; report: string | null }
      expect(drawn).toMatchObject({ types: ['image', 'table', 'checklist', 'markdown', 'artifact'], overflow: false, tableInside: true, external: 0 })
      expect(drawn.note).toContain('<b>HTML</b> stays text')
      expect(drawn.report).toMatch(new RegExp(`/tasks/${attached.run}/report\\?artifact=`))
      if (name === 'manual') {
        // The row with "Dismiss" and "Done" follows the attachments and stays in view at each end of them.
        for (const [type, block] of [['image', 'start'], ['artifact', 'end']] as const) {
          browser.evaluate(`document.querySelector('${card} [data-type="${type}"]').scrollIntoView({ block: '${block}' })`)
          expect(waitForSettledSample(browser, `['card-dismiss', 'card-submit'].map(action => {
            const button = document.querySelector('${card} [data-action="' + action + '"]');
            const box = button.getBoundingClientRect();
            const after = document.querySelector('${card} [data-slot="card-attachments"]').compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING;
            return after !== 0 && [box.top + 2, box.bottom - 2].every(y => button.contains(document.elementFromPoint(box.left + box.width / 2, y)));
          })`)).toEqual([true, true])
        }
        // The last link now lies behind that row; focus brings it clear.
        browser.evaluate(`document.querySelector('${card} [data-type="artifact"] a').focus()`)
        expect(waitForSettledSample(browser, `(() => {
          const link = document.activeElement;
          const box = link.getBoundingClientRect();
          return [box.top + 2, box.bottom - 2].every(y => link.contains(document.elementFromPoint(box.left + box.width / 2, y)));
        })()`)).toBe(true)
      }
      for (const theme of ['dark', 'light'] as const) {
        browser.evaluate(`document.querySelector('${card} [data-type="image"]').scrollIntoView({ block: 'start' })`)
        snap(`attachments-${name}-${size}-${theme}`, card, theme)
        browser.evaluate(`document.querySelector('${card} [data-type="artifact"]').scrollIntoView({ block: 'end' })`)
        snap(`attachments-${name}-${size}-end-${theme}`, card, theme)
      }
    }
    // A deleted artifact leaves its card usable.
    const gone = `[data-card-id="${attached.gone}"]`
    browser.waitForFunction(`document.querySelector('${gone} [data-slot="card-attachment-notice"]')?.textContent.includes('Attachment no longer available')`)
    expect(browser.evaluate(`document.querySelector('${gone} [data-action="card-submit"]').disabled`)).toBe(false)
    for (const theme of ['dark', 'light'] as const) {
      browser.evaluate(`document.querySelector('${gone}').scrollIntoView({ block: 'end' })`)
      snap(`attachments-missing-${size}-${theme}`, gone, theme)
    }
    browser.setViewport(1280, 800)
  })
})

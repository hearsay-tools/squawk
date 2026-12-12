import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDeliveryControl } from '../../cezar/scripts/mock-delivery-control.mjs'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor, waitForStatus } from './poll'
import { chooseSelectOption } from './settings-control'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample, waitForVisibleTransitions } from './visual-ready'
// fixture-server starts: 1

/**
 * The live activity view (spec .ai/specs/2026-11-05-live-activity-view.md, slice S8) on a real
 * dry-run cockpit. The store holds a peer request between two root tasks, a root that waits on a
 * peer (`cez message wait --peer`) and a worker that asks its parent; a live task runs and holds
 * its turn. The test reads the cards' now-box verbs, the text form of the lines (never their
 * geometry), whether the waiter is listed behind the task it waits for, and the rail's open requests. Then it closes the peer
 * request through the cockpit's own route and waits until the view drops the line and the rail
 * entry, with no reload: the activity topic carries the change.
 *
 * Not covered here, on purpose:
 * - A CI wait. The dry-run `gh` answers every check as passed and `--watch` exits at once, so a
 *   seeded open PR wait resolves within seconds of boot. The CI now box is covered by the now-box
 *   unit tests (`packages/web/src/routes/activity/now-box.test.ts`).
 * - The reply comet. A reply needs a live agent session's delegation token. This test closes the
 *   request by cancelling its recipient (outcome `cancelled`: the leave path). The motion unit
 *   tests of slice S6 cover the reply comet.
 */

const HOLD = 'activity-e2e-hold'
const hourAhead = new Date(Date.now() + 3_600_000).toISOString()
const minuteAgo = new Date(Date.now() - 60_000).toISOString()
// real-clock: the service and the browser render ages against their own live clocks, and every
// date here is an offset from now, so no calendar day boundary changes what the spec sees.
// An age near the widest `span()` text ("5h 30m"), next to the running task's "12s".
const hoursAgo = new Date(Date.now() - 5.5 * 3_600_000).toISOString()
const WAIT_SECONDS = 1800

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/activity-drawer')
/** A question with a context far longer than the drawer: its transcript holds the card, and its
 *  open wait carries it (`questionWaits`), so `Open task` goes to the Question tab. */
const askerId = randomUUID()
const askerSession = randomUUID()
const CONTEXT = Array.from({ length: 40 }, (_, index) => `Context paragraph ${index + 1}: the proposal the question is about.`).join('\n\n')
const ASKER_QUESTIONS = [{ header: 'Approach', question: 'Which approach should I take?', options: [{ label: 'Minimal', description: 'Small change' }, { label: 'Expanded', description: 'Wider change' }] }]

function askerTranscript(): { askSeq: number; ndjson: string } {
  const lines: Array<Record<string, unknown>> = [
    { type: 'step-start', stepId: 'task', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId: askerSession, backend: 'claude', stepId: 'task' },
    { type: 'turn.started', turnId: 'turn-1', stepId: 'task' },
    { type: 'ask.requested', stepId: 'task', requestId: `ask-${askerId}`, context: CONTEXT, questions: ASKER_QUESTIONS },
  ]
  return {
    askSeq: lines.length,
    ndjson: lines.map((line, index) => JSON.stringify({ ...line, seq: index + 1, ts: new Date(Date.parse(minuteAgo) + index * 10).toISOString(), runId: askerId })).join('\n') + '\n',
  }
}

const senderId = randomUUID()
const recipientId = randomUUID()
const parentId = randomUUID()
const workerId = randomUUID()
const waiterId = randomUUID()
const timerOutsideId = randomUUID()
const cmdLongId = randomUUID()
const cmdShortId = randomUUID()
const titles = {
  sender: 'Schema migration',
  recipient: 'API contract review',
  waiter: 'Schema rollout',
  // Long enough to wrap past two lines on a phone: the title clamps (hearsay-tools/squawk#4585).
  parent: 'Parser coordinator that splits the grammar into modules and keeps every legacy entry point working',
  worker: 'Parser worker',
}

const peerRequest = {
  // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
  id: randomUUID(), senderRunId: senderId, recipientRunId: recipientId, kind: 'request', relationship: 'peer',
  text: 'Is the API contract frozen?', createdAt: minuteAgo, deadline: hourAhead, requestHash: 'a'.repeat(64), state: 'accepted',
} as const
// A routed worker question carries no deadline.
const familyRequest = {
  // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
  id: randomUUID(), senderRunId: workerId, recipientRunId: parentId, kind: 'request',
  text: 'Which parser entry point should I keep?', createdAt: minuteAgo, requestHash: 'b'.repeat(64), state: 'accepted',
} as const

type RootDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'root' }>
type WorkerWait = NonNullable<RootDelegation['wait']>
/** A parked wait far from its deadline: recovery re-arms it, and nothing resolves it while the test runs. */
const parked = (target: Pick<WorkerWait, 'workerIds'> & Partial<Pick<WorkerWait, 'requestIds'>>): WorkerWait =>
  ({ id: randomUUID(), deadline: hourAhead, phase: 'parked', outcomes: [], ...target })
const record = (id: string, title: string, extra: Partial<RunRecord>) =>
  ({ id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting, createdAt: minuteAgo, tokensUsed: 0, steps: [], ...extra } satisfies Partial<RunRecord>)

let root: string
let controlRoot: string
let server: ChildProcess
let base: string
let project: string
let browser: AgentBrowser
let runningId: string
/** A dry-run task waiting on a live question: an answer from the drawer is a real answer. */
let liveAskId: string
let releaseHold: (() => void) | undefined

beforeAll(async () => {
  const deadline = Date.now() + 140_000
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-activity-'))
  controlRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-activity-control-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(root, 'README.md'), '# activity e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  mkdirSync(join(root, '.ai/cezar/runs'), { recursive: true })
  const asker = askerTranscript()
  seedTranscript(join(root, '.ai/cezar/runs', `${askerId}.ndjson`), asker.ndjson)
  const seedNow = Date.now()
  const fiveMinutesAgo = new Date(seedNow - 5 * 60_000).toISOString()
  const fourMinutesAgo = new Date(seedNow - 4 * 60_000).toISOString()
  const ninetyMinutesAgo = new Date(seedNow - 90 * 60_000).toISOString()
  const fifteenMinutesAhead = new Date(seedNow + 15 * 60_000).toISOString()
  seedRuns(root, [
    record(askerId, 'Answer a question with long context', {
      steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId: askerSession }],
      waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: minuteAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        askSeq: asker.askSeq, context: CONTEXT, questions: ASKER_QUESTIONS }],
    }),
    // Waits for the peer's reply: "Waiting for reply".
    record(senderId, titles.sender, {
      delegation: { role: 'root', permissions: [], receipts: [], conversation: { messages: [peerRequest], outcomes: [] }, wait: parked({ workerIds: [], requestIds: [peerRequest.id] }) },
    }),
    // Owes the reply and asks the user: "Needs you".
    record(recipientId, titles.recipient, {
      delegation: { role: 'root', permissions: [], receipts: [] },
      waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: minuteAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        questions: [{ header: 'Scope', question: 'Ship the contract before the migration?' }] }],
    }),
    // Waits for the recipient to write or settle: "Waiting for a peer", listed behind the recipient.
    record(waiterId, titles.waiter, {
      delegation: { role: 'root', permissions: [], receipts: [] },
      waits: [{ id: randomUUID(), kind: WAIT_KIND.task, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: minuteAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: new Date(Date.parse(minuteAgo) + WAIT_SECONDS * 1000).toISOString(), timeoutSeconds: WAIT_SECONDS, ids: [recipientId], mode: 'any', for: ['message', 'settled'], relation: 'peer', revisions: [{ taskId: recipientId, revision: 0 }], outcomes: [] }],
    }),
    // Waits for its worker, which asks it a question: "Waiting for workers" and "Asks parent".
    record(parentId, titles.parent, {
      startedAt: hoursAgo,
      delegation: {
        role: 'root', permissions: [], receipts: [{ workerId, requestId: randomUUID(), requestHash: 'c'.repeat(64) }],
        conversation: { messages: [familyRequest], outcomes: [] }, wait: parked({ workerIds: [workerId] }),
      },
    }),
    record(workerId, titles.worker, {
      delegation: {
        role: 'worker', parentRunId: parentId, permissions: [],
        workspace: { ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated', path: join(root, '.ai/cezar/worktrees', workerId), branch: `cez/${workerId.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
        wait: parked({ workerIds: [], requestIds: [familyRequest.id] }),
      },
    }),
    // Three Waiting outside rows with varied detail and age widths (timer + two command waits).
    record(timerOutsideId, 'Coordinate Spec 018 Fifth Slice (D35-D43)', {
      waits: [{ id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: fiveMinutesAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: fifteenMinutesAhead, seconds: 900, note: 'Candidate CI 49032088953 (cand/018-actions-r2 2e12a569)' }],
    }),
    record(cmdLongId, '375: coordinating TS fix for remote batch sizing', {
      waits: [{ id: randomUUID(), kind: WAIT_KIND.process, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: ninetyMinutesAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: hourAhead, timeoutSeconds: 7200, pid: process.pid, note: 'Read paired benchmark results and exact cache timings' }],
    }),
    record(cmdShortId, 'evaluating reusable squeal github action', {
      waits: [{ id: randomUUID(), kind: WAIT_KIND.process, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: fourMinutesAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: hourAhead, timeoutSeconds: 3600, pid: process.pid, note: 'Check 49032088953 on 2e12a569ac; holding landing' }],
    }),
  ])
  // The running task's mock holds its turn until the test releases it, so the task stays
  // `running` for the whole spec without a timed turn.
  const control = createDeliveryControl(controlRoot, { kind: 'hold-response', match: HOLD })
  releaseHold = control.release
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(root, { CEZ_MOCK_DELIVERY_CONTROL: control.path }), stdio: 'ignore' }, { deadline })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  const created = await fetch(`${base}/api/v1/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: `${HOLD}: keep this task running`, workflow: 'quick-task' }),
  })
  runningId = ((await created.json()) as { id: string }).id
  await waitForStatus(base, runningId, ['running'], { deadline })
  await pollFor(async () => control.held() || undefined, () => 'cezar e2e: the running task never reached its held turn', { deadline })
  const asked = await fetch(`${base}/api/v1/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'Ask how to go on. mock:md', workflow: 'quick-task' }),
  })
  liveAskId = ((await asked.json()) as { id: string }).id
  await waitForStatus(base, liveAskId, ['waiting'], { deadline })
  mkdirSync(artifacts, { recursive: true })
  browser = AgentBrowser.open(`e2e-activity-${process.pid}`)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  releaseHold?.()
  browser?.close()
  await stopFixtureServer(server)
  for (const dir of [root, controlRoot]) if (dir) rmSync(dir, { recursive: true, force: true })
})

type CardFacts = { verb: string | null; lines: string[] }
type BoardFacts = {
  cards: Record<'sender' | 'recipient' | 'waiter' | 'parent' | 'running', CardFacts | null>
  /** The waiter is listed behind the task it waits for. */
  waitsBehind: boolean
  worker: { line: string; lines: string[] } | null
  rail: { id: string; text: string }[]
  openChip: string | null
}

/** One page read of the project board: each card's verb and the text form of its own lines (not
 *  its workers'), whether the waiter is listed behind its peer, the worker row, the rail's open requests
 *  and the open-requests chip. */
const board = () => {
  return `(() => {
  const ids = ${JSON.stringify({ sender: senderId, recipient: recipientId, waiter: waiterId, parent: parentId, running: runningId })};
  const texts = (el, selector) => [...el.querySelectorAll(selector)].map(li => li.textContent.trim());
  const card = id => {
    const el = document.querySelector('[data-activity-card="' + id + '"]');
    return el ? {
      verb: el.querySelector('[data-slot="activity-verb"]')?.textContent?.trim() ?? null,
      lines: texts(el, ':scope > [data-slot="activity-line-text"] li'),
    } : null;
  };
  const row = document.querySelector('[data-slot="activity-worker"][data-run="${workerId}"]');
  return {
    cards: Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, card(id)])),
    waitsBehind: document.querySelector('[data-behind="${recipientId}"] [data-activity-card="${waiterId}"]') !== null,
    worker: row ? {
      line: row.querySelector('[data-slot="activity-worker-line"]')?.textContent?.trim() ?? '',
      lines: texts(row, '[data-slot="activity-line-text"] li'),
    } : null,
    rail: [...document.querySelectorAll('[data-slot="activity-open-requests"] [data-slot="activity-request"]')]
      .map(entry => ({ id: entry.dataset.request, text: entry.textContent })),
    openChip: document.querySelector('[data-slot="activity-chip"][data-chip="Open requests"] strong')?.textContent ?? null,
  };
})()`
}

/** The triage drawer's box, its Question view's context and card, and whether its own body scrolls. */
interface DrawerSample {
  width: number
  right: number
  card: { top: number; bottom: number }
  context: { bottom: number; scrolls: boolean; scrollTop: number }
  bodyScrolls: boolean
  replyMode: boolean
  href: string | null
  viewport: number
}

const drawerSample = `(() => {
  const drawer = document.querySelector('[data-slot="activity-triage-drawer"]');
  const view = drawer?.querySelector('[data-slot="question-view"]');
  const card = view?.querySelector('[data-slot="question-view-card"] [data-slot="ask-card"]');
  const context = view?.querySelector('[data-slot="question-view-context"]');
  const body = drawer?.querySelector('[data-slot="activity-triage-body"]');
  if (!drawer || !card || !context || !body || document.fonts.status !== 'loaded') return null;
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) } };
  const rect = drawer.getBoundingClientRect();
  return {
    width: Math.round(rect.width), right: Math.round(rect.right), card: box(card),
    context: { bottom: box(context).bottom, scrolls: context.scrollHeight > context.clientHeight + 1, scrollTop: Math.round(context.scrollTop) },
    bodyScrolls: body.scrollHeight > body.clientHeight + 1,
    replyMode: card.querySelector('[data-slot="ask-mode-reply"]') !== null,
    href: [...drawer.querySelectorAll('a')].find(a => a.textContent.includes('Open task'))?.getAttribute('href') ?? null,
    viewport: innerHeight,
  };
})()`

function sampleDrawer(matcher: (value: DrawerSample) => boolean = () => true): DrawerSample {
  return waitForSettledSample<DrawerSample>(browser, drawerSample, (value) => value !== null && matcher(value), '[data-slot="activity-triage-drawer"]')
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

describe('activity view', () => {
  it('shows the cards, the lines and the open requests, and drops a request when it closes', async () => {
    browser.goto(`${base}/p/${project}/activity`)
    const before = browser.waitForValue<BoardFacts>(board(), facts =>
      facts !== null && Object.values(facts.cards).every(card => card !== null) && facts.worker !== null && facts.rail.length === 2,
    { failure: 'the activity board never showed every card, the worker row and two open requests' })

    expect(before.cards.running?.verb).toBe('Running')
    expect(before.cards.sender).toEqual({ verb: 'Waiting for reply', lines: [`Waiting for a reply from ${titles.recipient}`] })
    expect(before.cards.recipient).toEqual({ verb: 'Needs answer', lines: [`${titles.sender} waits for your reply`, `${titles.waiter} waits for you to write`] })
    expect(before.cards.waiter).toEqual({ verb: 'Waiting for a peer', lines: [`Waiting for a message from ${titles.recipient}`] })
    expect(before.waitsBehind).toBe(true)
    expect(before.cards.parent).toEqual({ verb: 'Waiting for workers', lines: [`${titles.worker} waits for your reply`] })
    expect(before.worker?.line).toContain('Asks parent')
    expect(before.worker?.line).toContain(familyRequest.text)
    expect(before.worker?.lines).toEqual([`Waiting for a reply from ${titles.parent}`])
    expect(new Set(before.rail.map(entry => entry.id))).toEqual(new Set([peerRequest.id, familyRequest.id]))
    expect(before.rail.find(entry => entry.id === peerRequest.id)?.text).toContain(peerRequest.text)
    expect(before.rail.find(entry => entry.id === familyRequest.id)?.text).toContain(familyRequest.text)
    expect(before.openChip).toBe('2')

    // Clicking Answer opens the inline triage drawer on Activity without navigating away.
    browser.click(`[data-activity-card="${recipientId}"] [data-slot="activity-triage-trigger"]`)
    expect(browser.waitForValue<boolean>(`(() => {
      const drawer = document.querySelector('[data-slot="activity-triage-drawer"]');
      const closeBtn = drawer?.querySelector('button[aria-label="Close triage drawer"]');
      if (!drawer || !closeBtn || !drawer.textContent.includes('Ship the contract before the migration?')) return false;
      const drawerRect = drawer.getBoundingClientRect();
      const closeRect = closeBtn.getBoundingClientRect();
      return closeRect.width > 0 && closeRect.right <= window.innerWidth && Math.abs(drawerRect.right - window.innerWidth) <= 1;
    })()`, undefined, { failure: 'clicking Answer never opened the triage drawer inside the viewport with the question' })).toBe(true)
    expect(browser.waitForValue<string>('location.pathname')).toBe(`/p/${project}/activity`)
    browser.click('[data-slot="activity-triage-drawer"] button[aria-label="Close triage drawer"]')
    expect(browser.waitForValue<boolean>(`document.querySelector('[data-slot="activity-triage-drawer"]') === null`)).toBe(true)

    // Cancelling the recipient stores `cancelled` in the sender's ledger, and the topic sends the
    // next snapshot. The view must drop the line and the rail entry without a reload.
    const cancelled = await fetch(`${base}/api/v1/runs/${recipientId}/cancel`, { method: 'POST' })
    expect(cancelled.ok).toBe(true)
    await waitForStatus(base, recipientId, ['cancelled'])
    const after = browser.waitForValue<BoardFacts>(board(), facts =>
      facts !== null && facts.cards.recipient === null && facts.rail.length === 1 && facts.cards.sender !== null && facts.cards.sender.lines.length === 0,
    { failure: 'the closed peer request never left the activity view' })

    expect(after.rail.map(entry => entry.id)).toEqual([familyRequest.id])
    expect(after.cards.parent?.lines).toEqual([`${titles.worker} waits for your reply`])
    expect(after.worker?.lines).toEqual([`Waiting for a reply from ${titles.parent}`])
    expect(after.openChip).toBe('1')
  })

  it('aligns Waiting outside status, detail and age columns across rows and shows command running time once', () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/activity`)
    const sample = waitForSettledSample<{
      rows: Array<{ id: string; nowLeft: number; detailRight: number; ageRight: number; detail: string; age: string }>
      overflow: boolean
    }>(
      browser,
      `(() => {
        const ids = ${JSON.stringify([timerOutsideId, cmdLongId, cmdShortId])};
        const rows = ids.map((id) => {
          const row = document.querySelector('[data-slot="activity-outside"] [data-activity-row="' + id + '"]');
          const nowLine = row?.querySelector('[data-slot="activity-now-line"]');
          const detail = row?.querySelector('[data-slot="activity-detail"]');
          const age = row?.querySelector('[data-slot="activity-age"]');
          if (!nowLine || !detail || !age) return null;
          return {
            id,
            nowLeft: Math.round(nowLine.getBoundingClientRect().left),
            detailRight: Math.round(detail.getBoundingClientRect().right),
            ageRight: Math.round(age.getBoundingClientRect().right),
            detail: detail.textContent?.trim() ?? '',
            age: age.textContent?.trim() ?? '',
          };
        });
        if (rows.some((entry) => entry === null) || document.fonts.status !== 'loaded') return null;
        return { rows, overflow: document.documentElement.scrollWidth > window.innerWidth };
      })()`,
      (value) => value !== null,
      '[data-slot="activity-outside"]',
    )

    expect(sample.overflow).toBe(false)
    const [timerRow, longCmdRow, shortCmdRow] = sample.rows
    expect(Math.abs(timerRow!.nowLeft - longCmdRow!.nowLeft)).toBeLessThanOrEqual(1)
    expect(Math.abs(timerRow!.nowLeft - shortCmdRow!.nowLeft)).toBeLessThanOrEqual(1)
    expect(Math.abs(timerRow!.detailRight - longCmdRow!.detailRight)).toBeLessThanOrEqual(1)
    expect(Math.abs(timerRow!.detailRight - shortCmdRow!.detailRight)).toBeLessThanOrEqual(1)
    expect(Math.abs(timerRow!.ageRight - longCmdRow!.ageRight)).toBeLessThanOrEqual(1)
    expect(Math.abs(timerRow!.ageRight - shortCmdRow!.ageRight)).toBeLessThanOrEqual(1)

    expect(timerRow!.detail).toMatch(/^Wakes /)
    expect(longCmdRow!.detail).toMatch(/^Deadline /)
    expect(longCmdRow!.detail).not.toContain('Running')
    expect(longCmdRow!.age).toMatch(/^1h [345]\dm$/)
    expect(shortCmdRow!.detail).toMatch(/^Deadline /)
    expect(shortCmdRow!.detail).not.toContain('Running')
    expect(shortCmdRow!.age).toMatch(/^\d+m$/)

    browser.screenshotElement('[data-slot="activity-outside"]', join(artifacts, 'outside-1440-dark.png'))
    browser.evaluate(`document.documentElement.classList.add('light')`)
    waitForVisibleTransitions(browser)
    browser.screenshotElement('[data-slot="activity-outside"]', join(artifacts, 'outside-1440-light.png'))
    browser.evaluate(`document.documentElement.classList.remove('light')`)
    waitForVisibleTransitions(browser)
  })

  it('shows the unified supervision queue in the global view with project grouping and scope switching', () => {
    browser.goto(`${base}/activity`)
    const rows = browser.waitForValue<Record<string, string | null>>(`(() => {
      const verb = id => document.querySelector('[data-activity-row="' + id + '"] [data-slot="activity-verb"]')?.textContent?.trim() ?? null;
      const facts = { running: verb(${JSON.stringify(runningId)}), parent: verb(${JSON.stringify(parentId)}), sender: verb(${JSON.stringify(senderId)}) };
      return Object.values(facts).every(Boolean) ? facts : null;
    })()`, undefined, { failure: 'the global view never listed the supervision rows' })
    expect(rows.running).toBe('Running')
    expect(rows.parent).toBe('Waiting for workers')

    browser.click('[data-slot="activity-group-toggle"]')
    expect(browser.waitForValue<boolean>(`document.querySelector('[data-slot="activity-project-group"][data-project="${project}"]') !== null`))
      .toBe(true)

    chooseSelectOption(browser, '[data-slot="activity-scope"]', project)
    expect(browser.waitForValue<string>(`document.querySelector('[data-route="activity"] [data-activity-card="${parentId}"]') ? location.pathname : null`))
      .toBe(`/p/${project}/activity`)
    chooseSelectOption(browser, '[data-slot="activity-scope"]', '')
    expect(browser.waitForValue<string>(`document.querySelector('[data-route="activity-global"] [data-activity-row="${parentId}"]') ? location.pathname : null`))
      .toBe('/activity')
  })

  it('answers a question from the triage drawer: 576 px wide, the answer controls stay in view with a long context', () => {
    const drawer = '[data-slot="activity-triage-drawer"]'
    const view = `${drawer} [data-slot="question-view"]`
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/activity`)
    browser.click(`[data-activity-card="${askerId}"] [data-slot="activity-triage-trigger"]`)
    const wide = sampleDrawer((value) => value.context.scrolls)
    expect(wide.width).toBe(576)
    expect(wide.right).toBe(1440)
    // The card stays in view under the scrolling context; the drawer's own body does not scroll.
    expect(wide.card.top).toBeGreaterThanOrEqual(wide.context.bottom - 1)
    expect(wide.card.bottom).toBeLessThanOrEqual(wide.viewport)
    expect(wide.context.scrollTop).toBe(0)
    expect(wide.bodyScrolls).toBe(false)
    expect(wide.replyMode).toBe(false)
    expect(wide.href).toBe(`/p/${project}/tasks/${askerId}/question`)
    expect(browser.text(`${view} [data-slot="ask-context"]`)).toContain('Context paragraph 40:')
    shootBothThemes('drawer-1440')
    browser.evaluate(`(() => { const context = document.querySelector('${view} [data-slot="question-view-context"]'); context.scrollTop = context.scrollHeight })()`)
    const scrolled = sampleDrawer((value) => value.context.scrollTop > 0)
    // The context scrolled in its own region; the card did not move.
    expect(scrolled.card).toEqual(wide.card)

    browser.evaluate(`document.querySelector('${view} [data-slot="question-view-context"]').scrollTop = 0`)
    browser.setViewport(390, 844)
    const phone = sampleDrawer((value) => value.width === 390 && value.context.scrollTop === 0)
    expect(phone.right).toBe(390)
    // hearsay-tools/squawk#4933: on a phone the view scrolls as one page; the context does not
    // scroll on its own, and at the end of the scroll the whole card is in view.
    expect(phone.context.scrolls).toBe(false)
    expect(phone.bodyScrolls).toBe(false)
    browser.evaluate(`(() => { const el = document.querySelector('${view}'); el.scrollTop = el.scrollHeight })()`)
    const phoneEnd = sampleDrawer((value) => value.card.bottom <= value.viewport)
    expect(phoneEnd.bodyScrolls).toBe(false)
    expect(browser.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true)
    shootBothThemes('drawer-390')
    browser.click(`${drawer} button[aria-label="Close triage drawer"]`)
    browser.waitForFunction(`document.querySelector('${drawer}') === null`)

    // A live question, answered from the drawer's `question` card view: the drawer closes and the task gets the answer.
    browser.setViewport(1440, 900)
    browser.click(`[data-activity-card="${liveAskId}"] [data-slot="activity-triage-trigger"]`)
    const qCard = `${drawer} [data-slot="supervisor-card"][data-card-kind="question"][data-card-view="question"]`
    const option = `${qCard} [data-slot="ask-question"] button`
    const label = waitForSettledSample<string>(
      browser,
      `(() => {
        const el = document.querySelector(${JSON.stringify(option)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return null;
        return (el.firstElementChild?.textContent ?? el.textContent).trim();
      })()`,
      (value) => value.length > 0,
      drawer,
    )
    browser.click(option)
    browser.evaluate(`(() => {
      const send = [...document.querySelectorAll('${qCard} [data-slot="ask-footer"] button')].find(el => el.textContent.includes('Answer') || el.textContent.includes('Send answer'));
      if (send && !send.disabled) send.click();
    })()`)
    browser.waitForFunction(`document.querySelector('${drawer}') === null`)
    expect(browser.waitForValue<string>('location.pathname')).toBe(`/p/${project}/activity`)
    browser.goto(`${base}/p/${project}/tasks/${liveAskId}`)
    browser.waitForFunction(`[...document.querySelectorAll('[data-slot="user-bubble"]')].some(el => el.textContent.includes(${JSON.stringify(label)}))`)
  })

  it('keeps dark, light, and 360x640 mobile layouts free of horizontal overflow', () => {
    browser.goto(`${base}/activity`)
    browser.waitForValue<boolean>(`document.querySelector('[data-activity-row="${parentId}"]') !== null`)
    const darkBg = browser.waitForValue<string>('getComputedStyle(document.body).backgroundColor')
    const lightBg = browser.waitForValue<string>(`(() => {
      document.documentElement.classList.add('light');
      return getComputedStyle(document.body).backgroundColor;
    })()`)
    expect(lightBg).not.toBe(darkBg)
    browser.waitForValue<boolean>(`(() => { document.documentElement.classList.remove('light'); return true; })()`)

    browser.setViewport(360, 640)
    settleVisual(browser, '[data-route="activity-global"]', { idle: true })
    const mobile = waitForSettledSample<{ overflow: boolean; toggleHeight: number }>(
      browser,
      `(() => {
        const toggle = document.querySelector('[data-slot="activity-group-toggle"]');
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          toggleHeight: toggle ? Math.round(toggle.getBoundingClientRect().height) : 0,
        };
      })()`,
      () => true,
      '[data-route="activity-global"]',
    )
    expect(mobile.overflow).toBe(false)
    expect(mobile.toggleHeight).toBeGreaterThanOrEqual(44)

    // hearsay-tools/squawk#4585: the Select, Group and Legend share one row of 44 px controls, and a
    // long title shows two lines inside a link of at least 44 × 44 px.
    const phone = browser.waitForValue<{ controls: number[][]; links: number[][]; parentLines: number; clamped: boolean }>(`(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.width), Math.round(r.height)] };
      const controls = [...document.querySelectorAll('[data-slot="activity-header-actions"] > *')].map(box);
      const links = [...document.querySelectorAll('[data-activity-row] h3 a')].map(box);
      const text = document.querySelector('[data-activity-row="${parentId}"] h3 a > span');
      if (!text || controls.length !== 3) return null;
      const line = parseFloat(getComputedStyle(text).lineHeight);
      return { controls, links, parentLines: Math.round(text.getBoundingClientRect().height / line), clamped: text.scrollHeight > text.clientHeight };
    })()`)
    expect(new Set(phone.controls.map(([top]) => top)).size).toBe(1)
    for (const [, width, height] of [...phone.controls, ...phone.links]) {
      expect(width).toBeGreaterThanOrEqual(44)
      expect(height).toBeGreaterThanOrEqual(44)
    }
    expect(phone.parentLines).toBe(2)
    expect(phone.clamped).toBe(true)
    browser.setViewport(1440, 900)
  })
})

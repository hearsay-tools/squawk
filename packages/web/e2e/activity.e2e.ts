import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDeliveryControl } from '../../cezar/scripts/mock-delivery-control.mjs'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor, waitForStatus } from './poll'
import { openSwitchPanel, switchAllProjects, switchRow } from './desktop-bar.testkit'
import { seedRuns } from './seed-runs'
import { settleVisual, waitForSettledSample, waitForVisibleTransitions } from './visual-ready'
import { spawnViteFixture, stopViteFixture, viteFixturePath, waitForViteFixture } from './vite-fixture'
import { codePlace } from './code-place'
import { flightBoard, freezeSweepAt45 } from './fixtures/flight'
// fixture-server starts: 1

const HOLD = 'activity-e2e-hold'
const hourAhead = new Date(Date.now() + 3_600_000).toISOString()
const minuteAgo = new Date(Date.now() - 60_000).toISOString()
// real-clock: the service and the browser render ages against their own live clocks, and every
// date here is an offset from now, so no calendar day boundary changes what the spec sees.
const hoursAgo = new Date(Date.now() - 5.5 * 3_600_000).toISOString()
const WAIT_SECONDS = 1800

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/activity')
const senderId = randomUUID()
const recipientId = randomUUID()
const parentId = randomUUID()
const workerId = randomUUID()
const waiterId = randomUUID()
const timerId = randomUUID()
const cmdLongId = randomUUID()
const cmdShortId = randomUUID()
const stopTargetId = randomUUID()
const titles = {
  sender: 'Schema migration',
  recipient: 'API contract review',
  waiter: 'Schema rollout',
  // Long enough to wrap past two lines on a phone: the title must stay on one line.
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

const reportFacts = { updatedAt: minuteAgo, fingerprint: { pullRequests: [], workers: [] } }

let root: string
let controlRoot: string
let server: ChildProcess
let base: string
let project: string
let browser: AgentBrowser
let runningId: string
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
  mkdirSync(join(root, '.ai/squawk/runs'), { recursive: true })
  const seedNow = Date.now()
  const fiveMinutesAgo = new Date(seedNow - 5 * 60_000).toISOString()
  const fourMinutesAgo = new Date(seedNow - 4 * 60_000).toISOString()
  const ninetyMinutesAgo = new Date(seedNow - 90 * 60_000).toISOString()
  const fifteenMinutesAhead = new Date(seedNow + 15 * 60_000).toISOString()
  seedRuns(root, [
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
    // Waits for the recipient to write or settle: "Waiting for 1 task".
    record(waiterId, titles.waiter, {
      delegation: { role: 'root', permissions: [], receipts: [] },
      waits: [{ id: randomUUID(), kind: WAIT_KIND.task, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: minuteAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: new Date(Date.parse(minuteAgo) + WAIT_SECONDS * 1000).toISOString(), timeoutSeconds: WAIT_SECONDS, ids: [recipientId], mode: 'any', for: ['message', 'settled'], relation: 'peer', revisions: [{ taskId: recipientId, revision: 0 }], outcomes: [] }],
    }),
    // Waits for its worker, which asks it a question: "Waiting for 1 worker".
    record(parentId, titles.parent, {
      startedAt: hoursAgo,
      report: { headline: 'The grammar split is in progress', ...reportFacts },
      delegation: {
        role: 'root', permissions: [], receipts: [{ workerId, requestId: randomUUID(), requestHash: 'c'.repeat(64) }],
        conversation: { messages: [familyRequest], outcomes: [] }, wait: parked({ workerIds: [workerId] }),
      },
    }),
    record(workerId, titles.worker, {
      delegation: {
        role: 'worker', parentRunId: parentId, permissions: [],
        workspace: { ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated', path: join(root, '.ai/squawk/worktrees', workerId), branch: `cez/${workerId.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
        wait: parked({ workerIds: [], requestIds: [familyRequest.id] }),
      },
    }),
    record(timerId, 'Coordinate Spec 018', {
      report: { headline: 'The candidate waits for CI', ...reportFacts },
      waits: [{ id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: fiveMinutesAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: fifteenMinutesAhead, seconds: 900, note: 'Candidate CI 49032088953 (cand/018-actions-r2 2e12a569)' }],
    }),
    record(stopTargetId, 'Review release build results', {
      waits: [{ id: randomUUID(), kind: WAIT_KIND.process, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: minuteAgo, phase: WAIT_PHASE.open, turnId: 'turn-1',
        deadline: hourAhead, timeoutSeconds: 3600, pid: process.pid, note: 'Read the release build log' }],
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
    { env: fixtureServeEnv(root, { HSQ_MOCK_DELIVERY_CONTROL: control.path }), stdio: 'ignore' }, { deadline })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  const created = await fetch(`${base}/api/v1/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: `${HOLD}: keep this task running`, workflow: 'quick-task' }),
  })
  runningId = ((await created.json()) as { id: string }).id
  await waitForStatus(base, runningId, ['running'], { deadline })
  await pollFor(async () => control.held() || undefined, () => 'cezar e2e: the running task never reached its held turn', { deadline })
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

const list = '[data-slot="flight-list"]'
const row = (id: string) => `[data-slot="flight-row"][data-run-id="${id}"]`
const parent = row(parentId)
const readyParent = `document.querySelector('${parent} [data-slot="flight-last"]')?.textContent === '1 worker'`
const count = `[data-station="working"] [data-slot="station-count"]`

/** Measure all rows, not just the visible ones. Long titles can truncate; a stage or age must fit. */
function checkLayout() {
  const layout = waitForSettledSample(browser, `(() => {
    const rows = [...document.querySelectorAll('[data-slot="flight-row"]')];
    const broken = rows.filter(el => {
      const title = el.querySelector('[data-slot="flight-title"]');
      const stage = el.querySelector('[data-slot="flight-stage"]');
      const last = el.querySelector('[data-slot="flight-last"]');
      const box = title.getBoundingClientRect();
      return !box.width || box.height > parseFloat(getComputedStyle(title).lineHeight) + 1
        || !stage || stage.scrollWidth > stage.clientWidth + 1 || last.scrollWidth > last.clientWidth + 1
        || box.right > stage.getBoundingClientRect().left || stage.getBoundingClientRect().right > last.getBoundingClientRect().left;
    });
    return { broken: broken.map(el => el.dataset.runId), overflow: document.documentElement.scrollWidth > innerWidth };
  })()`, undefined, list)
  expect(layout).toEqual({ broken: [], overflow: false })
}

function checkTimerRow() {
  const result = waitForSettledSample(browser, `(() => {
    const row = document.querySelector('${row(timerId)}');
    const cells = ['flight-title', 'flight-stage', 'flight-last'].map(slot => row.querySelector('[data-slot="' + slot + '"]'));
    return cells.map(cell => ({
      text: cell.innerText.trim(),
      fits: cell.clientWidth > 0 && cell.scrollWidth <= cell.clientWidth + 1 &&
        cell.scrollHeight <= parseFloat(getComputedStyle(cell).lineHeight) + 1,
    }));
  })()`, undefined, list)
  expect(result).toEqual([
    { text: 'Coordinate Spec 018', fits: true },
    { text: 'No stage', fits: true },
    { text: expect.stringMatching(/^Timer · \d\d:\d\d$/), fits: true },
  ])
}

function photograph(label: string, measure: () => void) {
  for (const theme of ['dark', 'light']) {
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    measure()
    waitForVisibleTransitions(browser)
    browser.screenshot(join(artifacts, `${label}-${theme}.png`))
  }
}

function checkComposerInView() {
  const side = '.flight-side'
  settleVisual(browser, side)
  browser.evaluate(`document.querySelector('${side}').scrollTop = document.querySelector('${side}').scrollHeight`)
  expect(waitForSettledSample(browser, `(() => {
    const panel = document.querySelector('${side}');
    const input = panel.querySelector('textarea').getBoundingClientRect();
    const send = panel.querySelector('[data-slot="composer-submit-row"]').getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    return { input: input.top >= bounds.top, send: send.bottom <= Math.min(innerHeight, bounds.bottom),
      panel: bounds.bottom <= innerHeight + 1 };
  })()`, undefined, side)).toEqual({ input: true, send: true, panel: true })
}

describe('In flight', () => {
  it('stops only the task named in the lock question', async () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/working`)
    browser.waitForFunction(readyParent)
    browser.click(`${row(stopTargetId)} [data-slot="flight-stage"]`)
    const stop = '[data-slot="flight-lock"] [aria-label="Stop"]'
    browser.waitForFunction(`document.querySelector('${stop}')?.disabled === false`)
    browser.click(stop)
    browser.waitForFunction(`document.querySelector('[role="alertdialog"]') !== null`)
    expect(browser.text('[role="alertdialog"]')).toContain('Review release build results')
    await waitForStatus(base, stopTargetId, ['waiting'])
    browser.click('[role="alertdialog"] [data-slot="alert-dialog-action"]')
    await waitForStatus(base, stopTargetId, ['cancelled'])
    browser.waitForFunction(`!document.querySelector('${row(stopTargetId)}') && ${readyParent}`)
    expect(browser.text(`${row(cmdLongId)} [data-slot=flight-last]`)).toBe('command')
    expect(browser.text('[data-slot="flight-lock"]')).toContain('has left In flight')
  })

  it('lists only working roots and their waits, removes a cancelled task live and opens from calm Tower', async () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/working`)
    browser.waitForFunction(`${readyParent} && document.querySelector('${row(senderId)} [data-slot="flight-stage"]') !== null`)
    expect(browser.count(`${row(senderId)} [data-slot=flight-last][title="Waiting for reply"]`)).toBe(1)
    const last = (id: string) => browser.text(`${row(id)} [data-slot=flight-last]`)
    expect(last(waiterId)).toBe('1 task')
    expect(last(timerId)).toContain('Timer ·')
    for (const id of [cmdShortId, cmdLongId]) expect(last(id)).toBe('command')
    expect(browser.count(`${row(runningId)} [role="img"][aria-label="Running"]`)).toBe(1)
    expect(browser.count(`${row(workerId)}, ${row(recipientId)}`)).toBe(0)
    expect(browser.count('[data-route="working"] table')).toBe(0)
    browser.setViewport(1100, 900)
    browser.waitForFunction(`document.querySelector('.flight-side .flight-sweep')?.getAnimations().length > 0`)
    browser.evaluate(freezeSweepAt45)
    expect(waitForSettledSample(browser, `(() => {
      const side = document.querySelector('.flight-side');
      return side.scrollWidth > side.clientWidth + 1;
    })()`, undefined, '.flight-side')).toBe(false)
    const cancel = async (id: string) => {
      const response = await fetch(`${base}/api/v1/runs/${id}/cancel`, { method: 'POST' })
      expect(response.ok).toBe(true)
      await waitForStatus(base, id, ['cancelled'])
    }
    await cancel(cmdShortId)
    browser.waitForFunction(`!document.querySelector('${row(cmdShortId)}') && ${readyParent}`)
    await cancel(recipientId)
    browser.goto(`${base}/p/${project}/`)
    const link = `[data-route="needs-you"] a[href="/p/${project}/working"]`
    browser.waitForFunction(`document.querySelector('${link}')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`)
    browser.click(link)
    browser.waitForFunction(`document.querySelector('[data-route="working"]') && ${readyParent} && location.pathname === '/p/${project}/working'`)
  })

  it('switches scopes, searches without recounting and opens a row at wide and phone widths', () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/working?group=status`)
    browser.waitForFunction(readyParent)
    expect(browser.text(`${parent} [data-slot="flight-detail"]`)).toBeTruthy()
    expect(browser.text(`${parent} [data-slot="flight-last"]`)).toBe('1 worker')
    // The project switch keeps the station, and the search of the old scope goes.
    openSwitchPanel(browser)
    browser.click(`${switchRow(project)} a`)
    browser.waitForFunction(`document.querySelector('[data-route="working"]') && ${readyParent} && location.pathname === '/p/${project}/working'`)
    openSwitchPanel(browser)
    browser.click(`${switchAllProjects()} a`)
    browser.waitForFunction(`document.querySelector('[data-route="global-working"]') && ${readyParent} && location.pathname === '/working'`)
    settleVisual(browser, list)
    const heading = '[data-route="global-working"] h1'
    const total = browser.text(count)
    expect(browser.text(heading)).toBe(`${total} tasks in flight`)
    const input = '[aria-label="Search working tasks across projects"]'
    browser.fill(input, 'Parser coordinator')
    browser.waitForFunction(`${readyParent} && document.querySelectorAll('[data-slot="flight-row"]').length === 1`)
    expect(browser.text(count)).toBe(total)
    expect(browser.text(heading)).toBe(`${total} tasks in flight`)
    browser.fill(input, '')
    browser.waitForFunction(`document.querySelector('${row(runningId)}') !== null`)
    for (const width of [1440, 768, 390, 360]) {
      browser.setViewport(width, width === 1440 ? 900 : width === 360 ? 640 : 844)
      browser.goto(`${base}/p/${project}/working`)
      browser.waitForFunction(readyParent)
      checkLayout()
      expect(browser.evaluate(`document.querySelector('${parent} a').getAttribute('href')`)).toBe(`/p/${project}/tasks/${parentId}`)
      browser.click(`${parent} [data-slot="flight-stage"]`)
      if (width >= 1100) {
        browser.waitForFunction(`document.querySelector('[data-slot="flight-lock"]')?.textContent.includes('Parser coordinator')`)
        expect(browser.count('[data-slot="flight-dial"]')).toBe(0)
        browser.press('Escape')
        browser.waitForFunction(`document.querySelector('[data-slot="flight-lock"]') === null && document.querySelector('[data-slot="flight-dial"]') !== null`)
        browser.click('[data-slot="flight-mark"][aria-label*="Coordinate Spec"]')
        browser.waitForFunction(`document.querySelector('${row(timerId)}[aria-current="true"]') !== null`)
        expect(browser.text('[data-slot="flight-lock"]')).toContain('Coordinate Spec')
        browser.waitForFunction(`document.querySelector('[data-slot="flight-lock"] textarea') !== null`)
        photograph('timer-1440', checkTimerRow)
        browser.setViewport(1100, 900)
        browser.waitForFunction(`document.querySelector('[data-slot="flight-lock"] textarea') !== null`)
        checkLayout()
        photograph('timer-1100', checkTimerRow)
        browser.click(`${parent} [data-slot="flight-title"]`)
      }
      browser.waitForFunction(`document.querySelector('[data-slot="run-header"]') && location.pathname === '/p/${project}/tasks/${parentId}'`)
    }
  })

  it('delivers the lock message to the selected task from All projects', async () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/working`)
    browser.waitForFunction(readyParent)
    browser.click(`${row(runningId)} [data-slot="flight-stage"]`)
    const lock = '[data-slot="flight-lock"]'
    const field = `${lock} textarea`
    browser.waitForFunction(`document.querySelector('${field}')?.disabled === false`)
    checkComposerInView()
    const message = 'Report the next checkpoint from In flight'
    browser.fill(field, message)
    settleVisual(browser, lock)
    browser.click(`${lock} [aria-label="Send"]`)
    browser.waitForFunction(`document.querySelector('${field}')?.value === ''`)
    const history = await fetch(`${base}/api/v1/p/${project}/runs/${runningId}/history`)
    expect(history.ok).toBe(true)
    expect(await history.json()).toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ type: 'user-message', text: message })]),
    })
  })

  it('fits the measured 30-task mix with long project names in one line in both themes', async () => {
    // Render the actual component: the dry-run store cannot produce this mix of live stages.
    const name = 'flight-mix'
    const fixture = spawnViteFixture({ name,
      html: '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main id="root"></main><script type="module" src="./fixture.tsx"></script></body></html>',
      tsx: flightBoard,
    })
    try {
      browser.setViewport(1440, 900)
      browser.goto(`${await waitForViteFixture(fixture)}${viteFixturePath({ name })}`)
      browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-row"]').length === 30`)
      expect(browser.count('[data-slot="flight-detail"]')).toBe(0)
      for (const [width, height] of [[1440, 900], [768, 900], [390, 844]] as const) {
        browser.setViewport(width, height)
        for (const size of width === 768 ? [30] : [30, 9, 0]) {
          browser.evaluate(`window.draw(${size})`)
          browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-row"]').length === ${size}
            && Boolean(document.querySelector('[data-slot="flight-dial"]')) === ${width === 1440}
            && Boolean(document.querySelector('[data-slot="flight-lock"]')) === false`)
          if (size === 0) settleVisual(browser, '[data-slot="flight-empty"]')
          photograph(`flight-${size}-${width}`, () => {
            if (size > 0) checkLayout()
            if (size > 0) expect(codePlace(browser, '[data-slot="flight-row"]', '[data-slot="flight-title"]')).toBe(width === 390 ? 'below' : 'before')
            if (size === 30) expect(browser.evaluate(`new Set([...document.querySelectorAll('[data-slot="flight-title"]')].map(el => el.getBoundingClientRect().left)).size`)).toBe(1)
          })
        }
      }
      browser.setViewport(1440, 800)
      browser.evaluate('window.draw(3)')
      browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-row"]').length === 3`)
      browser.click('[data-slot="flight-row"]:has([aria-label="Running"]) [data-slot="flight-stage"]')
      browser.waitForFunction(`document.querySelector('[data-slot="flight-lock"] textarea')
        && document.querySelector('[data-slot="flight-lock"]').textContent.includes('2 running, 4 done')`)
      photograph('flight-tall-lock', checkComposerInView)

      browser.evaluate('window.draw(30)')
      browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-row"]').length === 30
        && document.querySelector('[data-slot="flight-lock"] textarea') !== null`)
      settleVisual(browser, list)
      expect(browser.evaluate(`(() => {
        const side = document.querySelector('.flight-side');
        const top = side.getBoundingClientRect().top;
        const last = [...document.querySelectorAll('[data-slot="flight-row"]')].at(-1);
        last.scrollIntoView({ block: 'end' });
        return last.getBoundingClientRect().bottom <= innerHeight + 1 && side.getBoundingClientRect().top === top;
      })()`)).toBe(true)
    } finally {
      await stopViteFixture(fixture)
    }
  })
})

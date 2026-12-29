import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedRuns, recordedRun } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { captureFixtureServer, spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { largeThreadEvents } from './fixtures/make-large-thread'
import recordJson from './fixtures/thread-run.record.json'
import { waitForStatus } from './poll'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { openSessionActivity } from './session-activity'
import { HISTORY_BOUNDARY_SLACK_PX, isNearHistoryStart } from '../src/routes/task-thread/thread-scroll'
// fixture-server starts: 1
const record = recordedRun(recordJson)




const repoRoot = resolve(import.meta.dirname, '../../..')
const artifactsDir = resolve(repoRoot, '.ai/qa/artifacts_e2e')
const sessionId = `e2e-progressive-history-${process.pid}`
const RUN_ID = 'cccccccc-1111-4222-8333-dddddddddddd'
const RUN_B_ID = 'eeeeeeee-1111-4222-8333-ffffffffffff'
const RUN_LONG_PROMPT_ID = 'dddddddd-1111-4222-8333-eeeeeeeeeeee'
const REKEY_RUN_ID = 'aaaaaaaa-1111-4222-8333-eeeeeeeeeeee'
const LONG_PROMPT_OPENING = 'Mobile long-prompt opening requirement'
const LONG_PROMPT_TEXT = Array.from(
  { length: 85 },
  (_, index) =>
    `${index === 0 ? LONG_PROMPT_OPENING : `Requirement ${index + 1}`}: verify that mobile progressive history scrolls smoothly to the boundary without a tall opening prompt hiding older items.`,
).join('\n\n')
const RUN = ({
  ...record,
  id: RUN_ID,
  title: 'Progressively page a very long session',
  titleSummary: 'Progressively page a long session',
  task: 'Inspect a long session without downloading the archive.',
  status: RUN_STATUS.running,
  pinned: true,
  finishedAt: undefined,
  // Same local day as the rewritten event `ts` below. The record fixture's createdAt is
  // 2026-07-14; events are restamped to 2026-07-30. After #435 that 16-day gap inserted a
  // day-separator as the first non-task row, and `preserves a virtual history anchor
  // behind the task prefix` timed out waiting on `turn-seq-2768:day-separator`.
  createdAt: '2026-07-30T00:00:00.000Z',
  steps: [record.steps[0]!],
  pullRequestUrl: undefined,
} satisfies Partial<RunRecord>)
const RUN_B = ({
  ...RUN,
  id: RUN_B_ID,
  title: 'Restore a second long session without jumping',
  titleSummary: 'Restore a second long session',
  task: 'Keep a second long session at its cached reading position.',
} satisfies Partial<RunRecord>)
const BASE_TS = Date.parse(RUN.createdAt)
const RUN_LONG_PROMPT = ({
  ...RUN,
  id: RUN_LONG_PROMPT_ID,
  title: 'Mobile long prompt progressive history',
  titleSummary: 'Mobile long prompt history',
  task: LONG_PROMPT_TEXT,
  status: RUN_STATUS.done,
  finishedAt: new Date(BASE_TS + 300_000).toISOString(),
} satisfies Partial<RunRecord>)

const contextPrefix = [
  {
    type: 'turn.started',
    turnId: 'context-turn',
    stepId: 'task',
  },
  {
    type: 'plan.updated',
    stepId: 'task',
    entries: [{ content: 'Keep the current plan visible', status: 'in_progress' }],
  },
  {
    type: 'item.started',
    stepId: 'task',
    item: {
      kind: 'tool',
      id: 'history-agent',
      name: 'Task',
      toolKind: 'task',
      title: 'Task: watch current history work',
      status: RUN_STATUS.running,
    },
  },
]

const stampEvents = (list: ReadonlyArray<Record<string, unknown>>) =>
  list.map((event, index) => ({
    ...event,
    seq: index + 1,
    ts: new Date(BASE_TS + index * 10).toISOString(),
  }))
const events = stampEvents([...contextPrefix, ...largeThreadEvents(300)])
const longPromptEvents = stampEvents(largeThreadEvents(55))

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let bootProject: string
let serverDiagnostics: ReturnType<typeof captureFixtureServer> | undefined
let startupError: string | undefined
let healthReady = false
let healthReadyAfterMs: number | undefined

function retainServerDiagnostics(): string {
  const path = join(artifactsDir, 'progressive-history-startup.json')
  mkdirSync(artifactsDir, { recursive: true })
  writeFileSync(path, JSON.stringify({ baseUrl, dataRoot, healthReady, healthReadyAfterMs, startupError, child: serverDiagnostics?.() }, null, 2))
  return path
}

const cursorRequestCount = `performance.getEntriesByType('resource').filter((entry) => {
  const url = new URL(entry.name)
  return url.pathname.endsWith('/runs/${RUN_ID}/history') && url.searchParams.has('cursor')
}).length`

function activateHistoryBoundary(): void {
  browser.evaluate(`document.querySelector('[data-slot="history-boundary"] button').focus()`)
  browser.press('Enter')
}

type HistoryAnchor = {
  key: string
  text: string
  top: number
  scrollTop: number
  maxTop: number
  virtualized: string | null
  mountedRows: number
}

const MAIN = `document.querySelector('[data-slot="thread-transcript"]')`

function historyAnchorSample(rowExpr: string): string {
  return `(() => {
    const main = ${MAIN}
    const rows = document.querySelector('[data-slot="thread-rows"]')
    const row = ${rowExpr}
    if (!main || !row) return null
    return {
      key: row.dataset.rowKey,
      text: row.textContent,
      top: row.getBoundingClientRect().top,
      scrollTop: main.scrollTop,
      maxTop: main.scrollHeight - main.clientHeight,
      virtualized: rows?.dataset.virtualized ?? null,
      mountedRows: main.querySelectorAll('[data-slot="thread-row"]').length,
    }
  })()`
}

function historyAnchorDiagnostics(): string {
  return JSON.stringify(
    browser.evaluate(`(() => {
      const main = ${MAIN}
      return {
        idle: window.__cezIdle,
        mountedKeys: [...document.querySelectorAll('[data-slot="thread-row"][data-row-key]')].map(
          (row) => row.dataset.rowKey,
        ),
        scrollTop: main?.scrollTop ?? null,
        scrollHeight: main?.scrollHeight ?? null,
        clientHeight: main?.clientHeight ?? null,
        retainedPages: document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages ?? null,
        virtualized: document.querySelector('[data-slot="thread-rows"]')?.dataset.virtualized ?? null,
      }
    })()`),
  )
}

function waitUntilCockpitIdle(): void {
  try {
    browser.waitForStable(`window.__cezIdle !== false`, { holdMs: 50 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}\n${historyAnchorDiagnostics()}`)
  }
}

function settleHistoryAnchor(rowExpr: string): HistoryAnchor {
  try {
    return browser.waitForStable(
      `(() => {
        const main = ${MAIN}
        if (!main) return null
        return ${historyAnchorSample(rowExpr)}
      })()`,
      { holdMs: 200 },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}\n${historyAnchorDiagnostics()}`)
  }
}

function parkAndSettleHistoryStart(): HistoryAnchor {
  // Start the unpin gesture away from the boundary, even when a previous prepend kept it near.
  // Virtua may remeasure rows after this numeric end request, changing the final maximum.
  // The safety condition for the wheel is outside the history arm, not an exact live tail.
  browser.evaluate(`(() => {
    const main = ${MAIN}
    window.__cezThreadScrollTo(main.scrollHeight - main.clientHeight)
  })()`)
  waitForSettledSample(browser, `(() => { const main = ${MAIN}; return main && { scrollTop:main.scrollTop, clientHeight:main.clientHeight, maxTop:main.scrollHeight-main.clientHeight } })()`,
    (sample: { scrollTop: number; clientHeight: number } | null) => sample !== null && !isNearHistoryStart(sample))
  browser.evaluate(`(() => {
    const main = ${MAIN}
    // Recheck in the same browser task as the wheel: this gesture must not consume history.
    if (main.scrollTop < Math.max(${HISTORY_BOUNDARY_SLACK_PX}, main.clientHeight)) {
      throw new Error('unpin gesture is still inside the history boundary arm')
    }
    main.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
    // Virtua ignores a raw scrollTop write; the e2e seam goes through the scroll owner.
    if (typeof window.__cezThreadScrollTo !== 'function') {
      throw new Error('e2e thread scroll seam is missing from the cockpit bundle')
    }
    window.__cezThreadScrollTo(0)
  })()`)
  browser.waitForValue(
    `document.querySelector('[data-slot="thread-transcript"]')?.scrollTop ?? null`,
    (top): top is number => typeof top === 'number' && top <= 2,
  )
  return settleHistoryAnchor(`main.querySelector('[data-slot="thread-row"][data-row-key]')`)
}

function settleNamedHistoryAnchor(key: string): HistoryAnchor {
  return settleHistoryAnchor(
    `main.querySelector(${JSON.stringify(`[data-slot="thread-row"][data-row-key="${key}"]`)})`,
  )
}

type ArrivalSample = { top: number; maxTop: number }

/** Capture every destination-transcript animation frame around a client-side task switch. The
 *  switch is a click on the row of the task list, or, on a phone, which has no list, a history
 *  entry that the router follows. */
function navigateAndSampleArrival(runId: string, via: 'list' | 'history' = 'list'): ArrivalSample[] {
  const href = `/p/${bootProject}/tasks/${runId}`
  browser.evaluate(`(() => {
    const link = document.querySelector(${JSON.stringify(`[data-slot="thread-task-list"] a[href="${href}"]`)})
    if (${via === 'list'} && !link) throw new Error('missing task navigation link: ${href}')
    const samples = []
    let attempts = 0
    const sample = () => {
      attempts += 1
      const main = document.querySelector('[data-slot="thread-transcript"]')
      const destination = document.querySelector(
        ${JSON.stringify(`[data-route="task-thread"][data-run-id="${runId}"]`)},
      )
      const ready = destination?.querySelector('[data-slot="thread-rows"]')
      if (main && ready) {
        samples.push({
          top: main.scrollTop,
          maxTop: main.scrollHeight - main.clientHeight,
        })
      }
      if (samples.length < 6 && attempts < 120) requestAnimationFrame(sample)
      else document.documentElement.dataset.e2eArrival = JSON.stringify(samples)
    }
    delete document.documentElement.dataset.e2eArrival
    requestAnimationFrame(sample)
    if (${via === 'list'}) link.click()
    else {
      history.pushState({}, '', ${JSON.stringify(href)})
      window.dispatchEvent(new PopStateEvent('popstate'))
    }
  })()`)
  const packed = browser.waitForValue(
    `document.documentElement.dataset.e2eArrival || null`,
    (value): value is string => typeof value === 'string' && value.length > 2,
  )
  browser.evaluate(`delete document.documentElement.dataset.e2eArrival`)
  return JSON.parse(packed) as ArrivalSample[]
}

function parkCurrentThread(): number {
  return Number(browser.evaluate(`(() => {
    const main = document.querySelector('[data-slot="thread-transcript"]')
    main.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
    main.scrollTop = Math.max(160, Math.round((main.scrollHeight - main.clientHeight) / 2))
    main.dispatchEvent(new Event('scroll', { bubbles: true }))
    return main.scrollTop
  })()`))
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-progressive-history-'))
  mkdirSync(join(dataRoot, '.ai/squawk/runs'), { recursive: true })
  // Keep seeded worktree paths inside this fixture root rather than the captured snapshot's /tmp path.
  seedRuns(dataRoot, [RUN, RUN_B, RUN_LONG_PROMPT, { ...RUN, id: REKEY_RUN_ID, title: 'Read one turn across history pages' }].map(run => ({ ...run, worktreePath: join(dataRoot, '.ai/squawk/worktrees', run.id) })))
  for (const runId of [RUN_ID, RUN_B_ID]) {
    seedTranscript(
      join(dataRoot, '.ai/squawk/runs', `${runId}.ndjson`),
      events.map((event) => JSON.stringify(event)).join('\n') + '\n',
    )
  }
  seedTranscript(
    join(dataRoot, '.ai/squawk/runs', `${RUN_LONG_PROMPT_ID}.ndjson`),
    longPromptEvents.map((event) => JSON.stringify(event)).join('\n') + '\n',
  )

  // The newest 100 notes follow turn.started. Page two reveals preceding notes
  // whose implicit turn absorbs that opening. The note sequence IDs stay the same.
  const notes = Array.from({ length: 240 }, (_, i) => ({ type: 'note', message: `History checkpoint ${i}.` }))
  const splitTurn = stampEvents([
    ...notes.slice(0, 110),
    { type: 'turn.started', stepId: 'task', turnId: 'split-turn' },
    ...notes.slice(110),
  ])
  seedTranscript(
    join(dataRoot, '.ai/squawk/runs', `${REKEY_RUN_ID}.ndjson`),
    splitTurn.map(event => JSON.stringify(event)).join('\n') + '\n',
  )

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: ['ignore', 'pipe', 'pipe'] },
  )
  serverDiagnostics = captureFixtureServer(server)
  try {
    baseUrl = await waitForFixtureServer(server)
    healthReady = true
    healthReadyAfterMs = serverDiagnostics().elapsedMs
  } catch (error) {
    startupError = error instanceof Error ? error.message : String(error)
    const path = retainServerDiagnostics()
    throw new Error(`${startupError}\nFixture startup: ${JSON.stringify(serverDiagnostics())}\nDiagnostics: ${path}`, { cause: error })
  }
  retainServerDiagnostics()
  bootProject = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
  // This stored running fixture is recovered through a real dry-run continuation. Query
  // idle can be true before that continuation publishes its waiting/PR update, which rewrites
  // the header pill and the Session activity card's status and Workspace rows
  // (hearsay-tools/cezarion#1333); establish that completed layout before measuring a paging
  // anchor, including when the preceding tail-paint test is filtered out.
  await waitForStatus(baseUrl, RUN_ID, ['waiting'])
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (serverDiagnostics) retainServerDiagnostics()
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

beforeEach(() => {
  browser.goto(`${baseUrl}/p/${bootProject}/tasks/${RUN_ID}`)
  browser.waitForFunction(
    `document.querySelector('[data-route="task-thread"]') !== null &&
     document.querySelector('[data-slot="thread-rows"]') !== null`,
  )
  browser.waitForFunction(
    `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '1' &&
     document.querySelector('[data-slot="history-boundary"] button:not([disabled])') !== null`,
  )
  openSessionActivity(browser)
  // The recovered run asks Next step. At 1,440 px only Task and Branch sit under the
  // question. Fold it to restore the full facts before measuring the history anchor.
  browser.click('[data-slot="column-panel"] [data-slot="action-header"] button')
  browser.waitForFunction(`document.querySelector('[data-slot="run-activity-workspace"]') !== null &&
    !/^(Running|Queued)/.test(document.querySelector('[data-slot="run-header"] [data-slot="pill"]')?.textContent ?? 'Running')`)
  waitUntilCockpitIdle()
  settleVisual(browser, '[data-slot="run-header"]', { idle: true })
  settleVisual(browser, '[data-slot="run-activity-dock"]', { idle: true })
  browser.press('Escape')
  browser.waitForFunction(`document.querySelector('[data-slot="run-activity-popover"]') === null`)
})

describe('progressive long-session history', () => {
  it('paints the current tail and docks without requesting an earlier page', () => {
    expect(Number(browser.evaluate(cursorRequestCount))).toBe(0)
    openSessionActivity(browser)
    // Both live in the one Session activity panel now (#402): the section heads carry the meters,
    // and the plan's own entries appear once its row is opened.
    expect(browser.text('[data-slot="run-activity-subagents"] > button')).toContain('1 running')
    // A programmatic toggle: this spec's thread is still settling into follow-tail, so a
    // coordinate click can land on whatever scrolled under the pointer.
    browser.evaluate(`document.querySelector('[data-slot="run-activity-plan"] > button').click()`)
    browser.waitForFunction(`document.querySelector('[data-slot="plan-list"]') !== null`)
    expect(browser.text('[data-slot="run-activity-plan"]')).toContain('Keep the current plan visible')
    expect(browser.count('[data-slot="thread-row"]')).toBeLessThan(300)
    browser.screenshot(join(artifactsDir, 'progressive-history-tail.png'), { viewport: true })
  })

  it('loads exactly one page, preserves the visible anchor, and bounds retained pages', async () => {
    const before = parkAndSettleHistoryStart()
    expect(before.key).toBeTruthy()
    expect(before.scrollTop).toBeLessThanOrEqual(2)

    activateHistoryBoundary()
    browser.waitForFunction(`${cursorRequestCount} === 1`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '2'`,
    )
    waitUntilCockpitIdle()
    const after = settleNamedHistoryAnchor(before.key)
    expect(
      Math.abs(after.top - before.top),
      `anchor jumped ${Math.abs(after.top - before.top)}px ${JSON.stringify({ before, after })}`,
    ).toBeLessThan(2)

    expect(Number(browser.evaluate(cursorRequestCount))).toBe(1)
    browser.screenshot(join(artifactsDir, 'progressive-history-earlier-page.png'), { viewport: true })
    waitUntilCockpitIdle()
    settleNamedHistoryAnchor(before.key)
  })

  it('consumes one upward intent without cascading while the boundary remains near', async () => {
    // Establish this test's own first page; it must also work when selected alone.
    browser.goto(`${baseUrl}/p/${bootProject}/tasks/${RUN_ID}`)
    browser.waitForFunction(`document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '1'`)
    waitUntilCockpitIdle()
    const initial = parkAndSettleHistoryStart()
    activateHistoryBoundary()
    browser.waitForFunction(`document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '2'`)
    waitUntilCockpitIdle()
    settleNamedHistoryAnchor(initial.key)
    const before = parkAndSettleHistoryStart()
    // Observe throughout response consumption and anchoring, not just at request initiation.
    let fetchRestored = false
    try {
      browser.evaluate(`(() => {
        const nativeFetch = window.fetch;
        window.__historyFetchBefore = nativeFetch;
        window.__historyCycle = { started: 0, completed: 0, pending: 0 };
        window.fetch = async (...args) => {
          const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
          const history = url.pathname.endsWith('/runs/${RUN_ID}/history') && url.searchParams.has('cursor');
          if (!history) return nativeFetch(...args);
          const cycle = window.__historyCycle;
          cycle.started++; cycle.pending++;
          try {
            const response = await nativeFetch(...args);
            await response.clone().text();
            cycle.completed++;
            return response;
          } finally { cycle.pending--; }
        };
        const main = document.querySelector('[data-slot="thread-transcript"]');
        main.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      })()`)
      browser.waitForValue(`({ cycle: window.__historyCycle, pages: document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages, top: document.querySelector('[data-slot="thread-transcript"]')?.scrollTop, requests: ${cursorRequestCount} })`, (s: { cycle: { completed: number; pending: number }; pages: string }) => s.cycle.completed >= 1 && s.cycle.pending === 0 && s.pages === '3')
      waitUntilCockpitIdle()
      const after = settleNamedHistoryAnchor(before.key)
      expect(Math.abs(after.top - before.top), JSON.stringify({ before, after })).toBeLessThan(2)
      const cycle = browser.waitForStable(`window.__historyCycle`, { holdMs: 200 })
      expect(cycle).toEqual({ started: 1, completed: 1, pending: 0 })
      expect(Number(browser.evaluate(cursorRequestCount))).toBe(2)
    } finally {
      fetchRestored = browser.evaluate(`(() => {
        const previous = window.__historyFetchBefore;
        if (previous) window.fetch = previous;
        const restored = window.fetch === previous;
        delete window.__historyFetchBefore;
        delete window.__historyCycle;
        return restored;
      })()`) as boolean
    }
    expect(fetchRestored).toBe(true)
    expect(browser.evaluate(`Object.hasOwn(window, '__historyCycle')`)).toBe(false)
    expect(browser.evaluate(`Object.hasOwn(window, '__historyFetchBefore')`)).toBe(false)
  })

  it('retains loaded pages and jumps straight back to the tail without reloading or refetching', () => {
    // Capture the live tail's last row before paging up (the recovered dry-run continuation appends
    // rows past the seeded tail, so virtualized mode mounts the true live end rather than the older marker).
    const tailRowKey = String(browser.evaluate(
      `[...document.querySelectorAll('[data-slot="thread-row"][data-row-key]')].at(-1)?.dataset.rowKey ?? ''`,
    ))
    expect(tailRowKey).not.toBe('')
    let page = Number(browser.evaluate(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages`,
    ))
    while (page < 5) {
      page += 1
      activateHistoryBoundary()
      browser.waitForFunction(
        `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '${page}'`,
      )
    }
    expect(Number(browser.evaluate(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages`,
    ))).toBe(5)
    browser.evaluate(`document.querySelector('[data-slot="thread-transcript"]').scrollTop = 0`)
    browser.waitForFunction(`document.querySelector('[data-slot="jump-to-latest"]') !== null`)
    const historyRequestsBefore = Number(browser.evaluate(
      `performance.getEntriesByType('resource').filter((entry) => new URL(entry.name).pathname.endsWith('/runs/${RUN_ID}/history')).length`,
    ))
    browser.evaluate(`(() => {
      window.__sawThreadReload = false
      const observer = new MutationObserver(() => {
        if (document.querySelector('[data-slot="centered-state"]') !== null) window.__sawThreadReload = true
      })
      observer.observe(document.body, { childList: true, subtree: true })
      window.__stopReloadObserver = () => observer.disconnect()
    })()`)
    try {
      browser.click('[data-slot="jump-to-latest"]')
      browser.waitForFunction(`document.querySelector(${JSON.stringify(`[data-slot="thread-row"][data-row-key="${tailRowKey}"]`)}) !== null`)
      browser.waitForFunction(
        `(() => { const m = document.querySelector('[data-slot="thread-transcript"]'); return Math.abs(m.scrollHeight - m.clientHeight - m.scrollTop) < 2 })()`,
      )
      browser.waitForFunction(`document.querySelector('[data-slot="jump-to-latest"]') === null`)
      expect(browser.evaluate(`window.__sawThreadReload`)).toBe(false)
      expect(Number(browser.evaluate(
        `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages`,
      ))).toBe(5)
      const historyRequestsAfter = Number(browser.evaluate(
        `performance.getEntriesByType('resource').filter((entry) => new URL(entry.name).pathname.endsWith('/runs/${RUN_ID}/history')).length`,
      ))
      expect(historyRequestsAfter).toBe(historyRequestsBefore)
    } finally {
      browser.evaluate(`window.__stopReloadObserver?.(); delete window.__stopReloadObserver; delete window.__sawThreadReload`)
    }
    expect(browser.evaluate(`Object.hasOwn(window, '__stopReloadObserver')`)).toBe(false)
    expect(browser.evaluate(`Object.hasOwn(window, '__sawThreadReload')`)).toBe(false)
  })

  it('switches between cached and live-tail threads without a near-zero destination frame', () => {
    // Establish the first run's departure state as a live-tail cache entry before warming
    // the second run.
    browser.evaluate(`(() => {
      const main = document.querySelector('[data-slot="thread-transcript"]')
      main.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }))
      main.scrollTop = main.scrollHeight - main.clientHeight
      main.dispatchEvent(new Event('scroll', { bubbles: true }))
    })()`)
    browser.waitForFunction(
      `(() => { const main = document.querySelector('[data-slot="thread-transcript"]'); return main.scrollHeight - main.scrollTop - main.clientHeight < 80 })()`,
    )

    // Warm both query caches first. The destination transcript, not a loading placeholder, is
    // the surface whose paint ordering this regression measures.
    const firstTailArrival = navigateAndSampleArrival(RUN_B_ID)
    expect(firstTailArrival.at(-1)!.maxTop - firstTailArrival.at(-1)!.top).toBeLessThan(80)
    const parked = parkCurrentThread()
    expect(parked).toBeGreaterThan(100)

    const liveTailArrival = navigateAndSampleArrival(RUN_ID)
    expect(Math.min(...liveTailArrival.map(({ top }) => top))).toBeGreaterThan(40)
    expect(liveTailArrival.at(-1)!.maxTop - liveTailArrival.at(-1)!.top).toBeLessThan(80)

    const cachedArrival = navigateAndSampleArrival(RUN_B_ID)
    expect(Math.min(...cachedArrival.map(({ top }) => top))).toBeGreaterThan(40)
    expect(Math.abs(cachedArrival[0]!.top - parked)).toBeLessThan(200)
    expect(Math.abs(cachedArrival.at(-1)!.top - parked)).toBeLessThan(200)
    browser.screenshot(join(artifactsDir, 'progressive-history-thread-switch.png'), { viewport: true })

    browser.setViewport(390, 844)
    const mobileTailArrival = navigateAndSampleArrival(RUN_ID, 'history')
    expect(Math.min(...mobileTailArrival.map(({ top }) => top))).toBeGreaterThan(40)
    expect(mobileTailArrival.at(-1)!.maxTop - mobileTailArrival.at(-1)!.top).toBeLessThan(80)
    browser.screenshot(join(artifactsDir, 'progressive-history-thread-switch-mobile.png'), {
      viewport: true,
    })
    browser.setViewport(1440, 900)
  }, 90_000)

  it.each([360, 1440])('withholds task while hasOlder and preserves a virtual history anchor at %ipx', (width) => {
    browser.setViewport(width, width === 360 ? 640 : 900)
    browser.goto(`${baseUrl}/p/${bootProject}/tasks/${RUN_ID}?thread=virtual`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '1' &&
       document.querySelector('[data-slot="thread-rows"]')?.dataset.virtualized === 'true'`,
    )
    waitUntilCockpitIdle()
    parkAndSettleHistoryStart()
    // While hasOlder is true, task is withheld and the history boundary sits directly above row 0.
    expect(browser.evaluate(`(() => {
      const boundary = document.querySelector('[data-slot="history-boundary"]')
      const firstRow = document.querySelector('[data-slot="thread-row"][data-row-key]')
      return {
        hasTask: document.querySelector('[data-row-key="task"]') !== null,
        firstKey: firstRow?.dataset.rowKey ?? null,
        boundaryAboveFirstRow: boundary !== null && firstRow !== null && boundary.getBoundingClientRect().bottom <= firstRow.getBoundingClientRect().top + 1,
      }
    })()`)).toMatchObject({ hasTask: false, boundaryAboveFirstRow: true })

    const before = settleHistoryAnchor(`main.querySelector('[data-slot="thread-row"][data-row-key]')`)
    expect(before.key).not.toBe('task')
    const invoked = browser.evaluate(`(() => {
      const main = ${MAIN}
      const button = document.querySelector('[data-slot="history-boundary"] button')
      const scrollTop = main.scrollTop
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      return {
        before: scrollTop,
        after: main.scrollTop,
        focused: document.activeElement === button,
      }
    })()`) as { before: number; after: number; focused: boolean }
    expect(invoked.focused, JSON.stringify(invoked)).toBe(false)
    expect(Math.abs(invoked.after - invoked.before), JSON.stringify(invoked)).toBeLessThan(2)
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '2'`,
    )
    const after = settleNamedHistoryAnchor(before.key)
    expect(Math.abs(after.top - before.top), JSON.stringify({ before, after })).toBeLessThan(2)
    parkAndSettleHistoryStart()
    expect(browser.evaluate(`document.querySelector('[data-row-key="task"]') === null`)).toBe(true)
    expect(waitForSettledSample(browser, `(() => {
      const rows = [...document.querySelectorAll('[data-slot="thread-row"]')]
        .filter(row => getComputedStyle(row).visibility === 'visible')
        .map(row => row.getBoundingClientRect())
      return rows.length > 0 && rows.every((row, index) => index === 0 || row.top >= rows[index - 1].bottom - 1)
    })()`)).toBe(true)
    browser.setViewport(1440, 900)
  }, 90_000)

  it.each([360, 1440])('preserves the same entry when Load earlier items changes its row key at %ipx', (width) => {
    browser.setViewport(width, width === 360 ? 640 : 900)
    browser.goto(`${baseUrl}/p/${bootProject}/tasks/${REKEY_RUN_ID}?thread=virtual`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '1' &&
       document.querySelector('[data-slot="thread-rows"]')?.dataset.virtualized === 'true'`,
    )
    waitUntilCockpitIdle()
    const before = parkAndSettleHistoryStart()
    expect(before.text).toMatch(/^History checkpoint [0-9]+[.]$/)
    activateHistoryBoundary()
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '2'`,
    )
    waitUntilCockpitIdle()
    const after = settleHistoryAnchor(
      `[...main.querySelectorAll('[data-slot="thread-row"]')].find(row => row.textContent === ${JSON.stringify(before.text)})`,
    )
    expect(after.key).not.toBe(before.key)
    expect(after.text).toBe(before.text)
    expect(Math.abs(after.top - before.top), JSON.stringify({ before, after })).toBeLessThanOrEqual(2)
    browser.screenshot(join(artifactsDir, `progressive-history-key-change-${width}.png`), { viewport: true })
    browser.setViewport(1440, 900)
  }, 90_000)

  it('reaches the history boundary past a long prompt on mobile 390x844 and reveals task at the start', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}/p/${bootProject}/tasks/${RUN_LONG_PROMPT_ID}`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages === '1' &&
       document.querySelector('[data-slot="history-boundary"] button:not([disabled])') !== null`,
    )
    waitUntilCockpitIdle()

    // Task is withheld while older pages exist, so scrolling to the top reaches the boundary directly.
    const beforeLoad = parkAndSettleHistoryStart()
    expect(beforeLoad.scrollTop).toBeLessThanOrEqual(2)
    expect(beforeLoad.key).not.toBe('task')
    expect(browser.evaluate(`(() => {
      const main = ${MAIN}
      const boundary = document.querySelector('[data-slot="history-boundary"]')
      const firstRow = main.querySelector('[data-slot="thread-row"][data-row-key]')
      return {
        hasTask: document.querySelector('[data-row-key="task"]') !== null,
        nearStart: main.scrollTop < Math.max(${HISTORY_BOUNDARY_SLACK_PX}, main.clientHeight),
        boundaryVisible: boundary !== null && boundary.getBoundingClientRect().bottom > main.getBoundingClientRect().top,
        boundaryAboveFirstRow: boundary !== null && firstRow !== null && boundary.getBoundingClientRect().bottom <= firstRow.getBoundingClientRect().top + 1,
      }
    })()`)).toEqual({
      hasTask: false,
      nearStart: true,
      boundaryVisible: true,
      boundaryAboveFirstRow: true,
    })
    browser.screenshot(join(artifactsDir, 'progressive-history-mobile-long-prompt-before.png'), { viewport: true })

    // Trigger progressive loading with a multi-frame upward touch swipe (sub-pixel + continuing frames).
    const swipeUp = () => browser.evaluate(`(() => {
      const main = ${MAIN}
      const touch = (y) => new Touch({ identifier: 1, target: main, clientX: 195, clientY: y, pageX: 195, pageY: y })
      main.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [touch(200)], changedTouches: [touch(200)] }))
      for (const y of [200.5, 201, 202, 220, 260]) {
        main.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [touch(y)], changedTouches: [touch(y)] }))
      }
      main.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [touch(260)] }))
    })()`)

    swipeUp()
    browser.waitForFunction(
      `document.querySelector('[data-slot="history-start"]') !== null ||
       Number(document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages ?? '0') >= 2`,
    )
    waitUntilCockpitIdle()
    const afterFirstLoad = settleNamedHistoryAnchor(beforeLoad.key)
    expect(Math.abs(afterFirstLoad.top - beforeLoad.top), JSON.stringify({ beforeLoad, afterFirstLoad })).toBeLessThan(2)

    // Keep loading until the oldest page is reached (history-start replaces history-boundary).
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const reachedStart = browser.evaluate(`document.querySelector('[data-slot="history-start"]') !== null`) as boolean
      if (reachedStart) break
      const retainedBefore = Number(browser.evaluate(`document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages ?? '0'`))
      parkAndSettleHistoryStart()
      swipeUp()
      browser.waitForFunction(
        `document.querySelector('[data-slot="history-start"]') !== null ||
         Number(document.querySelector('[data-slot="history-boundary"]')?.dataset.retainedPages ?? '0') > ${retainedBefore}`,
      )
      waitUntilCockpitIdle()
    }

    browser.waitForFunction(`document.querySelector('[data-slot="history-start"]') !== null`)
    // Scroll to the top of the completed history and verify the long opening task prompt is now present with clean layout.
    browser.evaluate(`window.__cezThreadScrollTo(0)`)
    browser.waitForValue(
      `document.querySelector('[data-slot="thread-transcript"]')?.scrollTop ?? null`,
      (top): top is number => typeof top === 'number' && top <= 2,
    )
    waitUntilCockpitIdle()
    expect(waitForSettledSample(browser, `(() => {
      const task = document.querySelector('[data-row-key="task"]')
      return task !== null &&
        getComputedStyle(task).visibility === 'visible' &&
        task.getBoundingClientRect().height > 1000 &&
        task.textContent.includes(${JSON.stringify(LONG_PROMPT_OPENING)})
    })()`)).toBe(true)
    expect(waitForSettledSample(browser, `(() => {
      const rows = [...document.querySelectorAll('[data-slot="thread-row"]')]
        .filter(row => getComputedStyle(row).visibility === 'visible')
        .map(row => row.getBoundingClientRect())
      return rows.length > 0 && rows.every((row, index) => index === 0 || row.top >= rows[index - 1].bottom - 1)
    })()`)).toBe(true)
    browser.screenshot(join(artifactsDir, 'progressive-history-mobile-long-prompt-after.png'), { viewport: true })
    browser.setViewport(1440, 900)
  }, 90_000)
})

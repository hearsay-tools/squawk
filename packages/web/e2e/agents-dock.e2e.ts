import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns, recordedRun } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, squawkCli, fixtureServeEnv } from './agent-browser'
import recordJson from './fixtures/subagents-run.record.json'
// fixture-server starts: 1

const record = recordedRun(recordJson)

/**
 * The grouped sub-agent display (spec `.ai/specs/2026-07-20-grouped-subagent-display.md`,
 * #474) in a real browser, against a real Squawk serving a run whose transcript is a REAL
 * NDJSON file — `fixtures/subagents-run.ndjson`, the verbatim output of a `mock:subagents`
 * dry run (two parallel `Task` spawns whose children carry `parent_tool_use_id`).
 *
 * Same boot-own-server doctrine as task-thread-fixture.ts: the store reads `runs.json` once at
 * startup, so the fixture must exist before boot, and a terminal (`done`) status keeps
 * `recover()` from touching the run. The server replays it over the per-run SSE stream exactly
 * as it would for any finished run, so this covers the full pipe — store → SSE replay →
 * reducer → collector → dock → the agent view inside Activity.
 *
 * This is the one check the unit gate cannot make: `npm test` never boots the app, so a dock
 * that is correct in jsdom but unmounted in the real cockpit would pass everything else.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-agents-dock-${process.pid}`

const RUN = record
const RUN_ID: string = RUN.id

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-agents-'))
  mkdirSync(join(dataRoot, '.ai/squawk/runs'), { recursive: true })
  seedRuns(dataRoot, [RUN])
  // Derive a long attributed child stream from the real `mock:subagents` recording. The
  // source fixture stays verbatim; this test adds scale without pretending the runner emitted
  // data it cannot currently attribute (notably images, whose persisted v1 line has no parent).
  const recorded = readFileSync(
    resolve(import.meta.dirname, 'fixtures/subagents-run.ndjson'),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  const taskCompletion = recorded.findIndex(
    (event) =>
      event.type === 'item.completed' &&
      (event.item as { id?: string } | undefined)?.id === 'toolu_task_a_1',
  )
  const longChildren = Array.from({ length: 34 }, (_, index) => ({
    type: 'item.completed',
    item: {
      kind: 'tool',
      id: `toolu_sub_long_${index}`,
      name: 'Bash',
      toolKind: 'execute',
      title: `Ran long check ${index + 1}`,
      status: 'completed',
      output: `long check ${index + 1} passed`,
      exitCode: 0,
      parentItemId: 'toolu_task_a_1',
    },
    stepId: 'task',
  }))
  recorded.splice(taskCompletion, 0, ...longChildren)
  const scaled = recorded
    .map((event, index) =>
      JSON.stringify({
        ...event,
        seq: index + 1,
        ts: new Date(Date.UTC(2026, 6, 21, 10, 0, index)).toISOString(),
      }),
    )
    .join('\n')
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${RUN_ID}.ndjson`), `${scaled}\n`)

  server = spawnFixtureServer([
      squawkCli,
      'serve',
      '--repo',
      dataRoot,
      '--port',
      '0',
      '--no-open',
    ],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

/** Since #402 the fan-out is a SECTION of the one Session activity card, not a dock of its own:
 *  the card owns the outer collapse, the section owns its rows and its odometer. */
const TRIGGER = '[data-slot="run-activity-trigger"], [data-slot="run-activity-trigger-mobile"]'
const DOCK = '[data-slot="run-activity-subagents"]'
const METER = `${DOCK} [data-slot="run-activity-meta"]`
const ROW = '[data-slot="agent-item"]'
/** One agent inside the Activity tab (hearsay-tools/squawk#4712). */
const AGENT = '[data-slot="activity-agent"]'

function settledClick(selector: string): void {
  // agent-browser samples coordinates before dispatch. Let pending scroll/layout
  // settle so the pointer reaches the intended control instead of the composer.
  browser.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`)
  browser.click(selector)
}

/** Open the header Activity panel so the Subagents row exists, leaving the section closed. */
function revealSubagentSection(): void {
  browser.waitForFunction(`document.querySelector('${TRIGGER}') !== null`)
  if (browser.evaluate(`document.querySelector('${TRIGGER}').getAttribute('aria-expanded')`) === 'false') {
    settledClick(TRIGGER)
  }
  browser.waitForFunction(`document.querySelector('${TRIGGER}')?.getAttribute('aria-expanded') === 'true'`)
  browser.waitForFunction(`document.querySelector('${DOCK} > button') !== null`)
}

function clickThreadControl(selector: string): void {
  browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', behavior: 'instant' })`)
  browser.waitForFunction(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)})
    const rect = target.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return rect.top >= 0 && rect.bottom <= innerHeight && target.contains(hit)
  })()`)
  settledClick(selector)
}

describe('the Agents dock against a replayed fan-out', () => {
  it('docks both sub-agents with status count, type badge, activity and tool count', () => {
    browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}`)
    // The section mounts only once the replay has produced the fan-out.
    revealSubagentSection()
    expect(browser.evaluate(`document.querySelector('${DOCK} > button').getAttribute('aria-expanded')`)).toBe('false')
    expect(browser.text(`${DOCK} > button`)).toContain('2 completed')
    clickThreadControl(`${DOCK} > button`)
    browser.waitForFunction(`document.querySelectorAll('${ROW}').length === 2`)

    const rows = JSON.parse(
      browser.evaluate(`JSON.stringify([...document.querySelectorAll('${ROW}')].map((row) => ({
        text: row.textContent,
        type: row.querySelector('[data-slot="agent-type"]')?.textContent,
        tools: row.querySelector('[data-slot="agent-tools"]')?.textContent,
      })))`) as string,
    ) as Array<{ text: string; type?: string; tools?: string | undefined }>

    expect(rows[0]!.text).toContain('Audit the auth flow')
    expect(rows[0]!.type).toBe('general-purpose')
    expect(rows[0]!.tools).toBe('36 tools')
    expect(rows[1]!.text).toContain('Review the store layer')
    expect(rows[1]!.type).toBe('code-reviewer')
    expect(rows[1]!.tools).toBe('1 tool')

    // The transcript keeps its Task cards — the dock is ADDITIVE (spec Q4), not a relocation.
    expect(browser.evaluate(`document.querySelectorAll('[data-slot="tool-card"]').length > 0`)).toBe(true)

    browser.screenshot(join(artifactsDir, 'agents-dock-expanded.png'))
  }, 120_000)

  it('a row opens that agent inside Activity with its output and nobody else’s; the back row returns to the list (hearsay-tools/squawk#4712)', () => {
    browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}`)
    revealSubagentSection()
    clickThreadControl(`${DOCK} > button`)
    browser.waitForFunction(`document.querySelectorAll('${ROW}').length === 2`)

    // The second agent's row: a link to its view inside the Activity tab, not a dialog opener.
    expect(browser.evaluate(`document.querySelector('${ROW}:nth-of-type(2) a').hasAttribute('aria-haspopup')`)).toBe(false)
    clickThreadControl(`${ROW}:nth-of-type(2) a`)
    browser.waitForFunction(`location.pathname.endsWith('/overview/agent/toolu_task_b_1') && document.querySelector('${AGENT}') !== null`)
    // The popover closed, and no sheet opened.
    expect(browser.evaluate(`document.querySelector('[data-slot="run-activity-popover"]') === null && document.querySelector('[role="dialog"]') === null`)).toBe(true)

    const view = browser.evaluate(`document.querySelector('${AGENT}').textContent`) as string
    expect(view).toContain('Review the store layer')
    expect(view).toContain('code-reviewer')
    // Its own tool call…
    expect(view).toContain('runs/store')
    // …and not the FIRST agent's, which is the whole point of a per-agent view.
    expect(view).not.toContain('src/middleware.ts')
    settleVisual(browser, AGENT, { idle: true })
    browser.screenshot(join(artifactsDir, 'agents-dock-agent-view.png'))

    // The back row returns to the Activity list.
    browser.click('[data-slot="activity-back"]')
    browser.waitForFunction(`location.pathname.endsWith('/overview') && document.querySelector('${AGENT}') === null && document.querySelector('[data-slot="activity-page"] ${DOCK}') !== null`)
  }, 120_000)

  // Rule: .ai/specs/2026-07-21-shared-session-renderer.md (scroll ownership).
  it('the long agent panel scrolls, detaches from follow-tail, and exposes the jump pill', () => {
    // The agent's own route: a refresh or a shared link opens the same view.
    browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}/overview/agent/toolu_task_a_1`)
    browser.waitForFunction(`document.querySelector('${AGENT} [data-slot="transcript-viewport"]') !== null`)
    // The shared transcript folds completed streaks; open the actual earlier-tools
    // disclosure before measuring a deliberately long child transcript.
    settledClick(`${AGENT} [data-slot="tool-streak"] button`)
    browser.waitForFunction(`document.querySelector('${AGENT} [data-slot="tool-streak"] [aria-expanded="true"]') !== null`)
    const metrics = JSON.parse(
      waitForSettledSample(browser, `JSON.stringify((() => {
        const el = document.querySelector('${AGENT} [data-slot="transcript-viewport"]')
        const style = getComputedStyle(el)
        return {
          overflowY: style.overflowY,
          scrollbarGutter: style.scrollbarGutter,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }
      })())`) as string,
    ) as { overflowY: string; scrollbarGutter: string; scrollHeight: number; clientHeight: number }
    browser.screenshot(join(artifactsDir, 'agents-dock-long-before-scroll.png'), { viewport: true })
    writeFileSync(join(artifactsDir, 'agents-dock-long-metrics.json'), JSON.stringify(metrics, null, 2))
    expect(metrics.overflowY).toBe('auto')
    expect(metrics.scrollbarGutter).toContain('stable')
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)

    browser.evaluate(`(() => {
      const el = document.querySelector('${AGENT} [data-slot="transcript-viewport"]')
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })()`)
    browser.waitForFunction(`document.querySelector('${AGENT} [data-slot="jump-to-latest"]') !== null`)
    browser.screenshot(join(artifactsDir, 'agents-dock-long-transcript.png'))
    settledClick(`${AGENT} [data-slot="jump-to-latest"]`)
  }, 120_000)

  it('collapses to a one-line odometer in the popover', () => {
    browser.setViewport(1155, 900)
    browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}`)
    revealSubagentSection()
    clickThreadControl(`${DOCK} > button`)
    browser.waitForFunction(`document.querySelectorAll('${ROW}').length === 2`)

    clickThreadControl(`${DOCK} > button`)
    browser.waitForFunction(`document.querySelectorAll('${ROW}').length === 0`)
    expect(browser.evaluate(`document.querySelector('${METER}').textContent`)).toBe('2 of 2 complete')
    expect(
      browser.evaluate(`document.querySelector('${DOCK} > button').getAttribute('aria-expanded')`),
    ).toBe('false')

    browser.screenshot(join(artifactsDir, 'agents-dock-collapsed.png'))
  }, 120_000)
})

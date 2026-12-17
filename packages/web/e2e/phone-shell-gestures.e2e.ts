import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1
// real-clock: the seeded runs are dated relative to the live server's clock.

/**
 * The phone shell's gestures against a live Squawk, with real CDP touch input: pull to refresh on
 * a list screen resyncs live data without a reload, a left-edge swipe on a list screen opens the
 * nav drawer, and a left-edge swipe on a pushed task screen goes back only in standalone display
 * mode. jsdom has no layout and no browser pan, so these are measured here.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/phone-shell-gestures')
const PHONE = { width: 390, height: 844 }
const RUN_ID = 'gesture-task'
const DRAWER = '[data-slot="mobile-nav-drawer"]'
const CARD = `[data-route="finished"] [data-slot="task-card"][data-run-id="${RUN_ID}"] a[href]`

let root: string
let base: string
let project: string
let server: ChildProcess
let browser: AgentBrowser

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const record = (id: string, status: RunRecord['status']) => ({
  id, title: `Gesture ${id}`, workflow: 'default', task: `gesture ${id}`, status,
  createdAt: ago(60 * 60_000), finishedAt: ago(30 * 60_000), tokensUsed: 0, archived: false, steps: [],
} satisfies Partial<RunRecord>)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-shell-gestures-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-m', 'fixture')
  seedRuns(root, [record(RUN_ID, RUN_STATUS.done), record('gesture-other', RUN_STATUS.review)])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`e2e-phone-shell-gestures-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

async function openList(theme: 'light' | 'dark'): Promise<void> {
  browser.setViewport(PHONE.width, PHONE.height)
  browser.goto(`${base}/p/${project}/finished`)
  browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
  browser.goto(`${base}/p/${project}/finished`)
  browser.waitForFunction(`document.querySelector(${JSON.stringify(CARD)}) !== null && window.__cezIdle === true`)
  await browser.enableTouch()
}

/** A point in the middle of `<main>`, `dy` below its top. */
function inMain(dy: number): { x: number; y: number } {
  const top = waitForSettledSample<number>(browser, `document.querySelector('[data-slot="main"]')?.getBoundingClientRect().top ?? null`, (value) => value !== null)
  return { x: PHONE.width / 2, y: top + dy }
}

/** Finger moves from `from`, `dx`/`dy` in `steps` even steps. */
function path(from: { x: number; y: number }, dx: number, dy: number, steps = 8) {
  return [from, ...Array.from({ length: steps }, (_, step) => ({ x: from.x + (dx * (step + 1)) / steps, y: from.y + (dy * (step + 1)) / steps }))]
}

const apiReads = `performance.getEntriesByType('resource').filter(entry => entry.name.includes('/api/')).length`

describe('phone shell gestures', () => {
  it.each(['dark', 'light'] as const)('pulls to refresh a list screen: a live resync, not a reload (%s)', async (theme) => {
    await openList(theme)
    browser.evaluate(`window.__gestureMarker = true`)
    const before = browser.evaluate(apiReads) as number
    const armed = await browser.touchDrag(path(inMain(240), 0, 160), {
      whileDown: `document.querySelector('[data-slot="pull-refresh"]')?.hasAttribute('data-armed') || null`,
      whileHeld: () => browser.screenshot(join(artifacts, `pull-armed-${theme}-390.png`)),
    })
    expect(armed).toBe(true)
    browser.waitForFunction(`document.querySelector('[data-slot="pull-refresh"]')?.dataset.phase === 'idle' && (${apiReads}) > ${before}`)
    expect(browser.evaluate(`window.__gestureMarker === true`)).toBe(true)
  })

  it.each(['dark', 'light'] as const)('opens the nav drawer with a swipe from the left edge of a list screen (%s)', async (theme) => {
    await openList(theme)
    const start = { x: 3, y: inMain(320).y }
    const past = await browser.touchDrag(path(start, 140, 6), {
      whileDown: `document.querySelector('[data-slot="edge-swipe"]')?.hasAttribute('data-past') || null`,
      whileHeld: () => browser.screenshot(join(artifacts, `edge-menu-${theme}-390.png`)),
    })
    expect(past).toBe(true)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)})?.checkVisibility() === true`)
    browser.screenshot(join(artifacts, `drawer-open-${theme}-390.png`))
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)}) === null`)
  })

  it('opens the nav drawer with a short fast fling from the left edge, timed by input time', async () => {
    await openList('dark')
    // 60px, under COMMIT_PX, in four moves 16ms apart by their input stamps but 120ms apart in
    // real time: only gesture code that reads the event's `timeStamp` sees a fling.
    await browser.touchDrag(path({ x: 3, y: inMain(320).y }, 60, 2, 4), { stepMs: 120, inputGapMs: 16 })
    browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)})?.checkVisibility() === true`)
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)}) === null`)
  })

  it('leaves a vertical scroll that starts at the edge alone', async () => {
    await openList('dark')
    await browser.touchDrag(path({ x: 3, y: inMain(320).y }, 4, -120))
    expect(waitForSettledSample(browser, `document.querySelectorAll(${JSON.stringify(DRAWER)}).length`)).toBe(0)
  })

  it('goes back with a left-edge swipe on a pushed task screen, only in standalone mode', async () => {
    await openList('dark')
    const onTask = `location.pathname.includes('/tasks/${RUN_ID}') && document.querySelector('[data-slot="mobile-back"]') !== null`
    browser.click(CARD)
    browser.waitForFunction(onTask)
    // A browser tab: the same swipe is the browser's own back, so the shell leaves it.
    await browser.touchDrag(path({ x: 3, y: 420 }, 160, 4))
    expect(waitForSettledSample(browser, `(${onTask}) && document.querySelector('[data-slot="edge-swipe"]') !== null`)).toBe(true)
    browser.click('[data-slot="mobile-back"]')
    browser.waitForFunction(`document.querySelector(${JSON.stringify(CARD)}) !== null`)

    // Installed to the Home Screen: iOS reports it as `navigator.standalone`.
    browser.evaluate(`Object.defineProperty(Navigator.prototype, 'standalone', { configurable: true, get: () => true }) && true`)
    browser.click(CARD)
    browser.waitForFunction(onTask)
    const past = await browser.touchDrag(path({ x: 3, y: 420 }, 160, 4), {
      whileDown: `document.querySelector('[data-slot="edge-swipe"][data-kind="back"]')?.hasAttribute('data-past') || null`,
      whileHeld: () => browser.screenshot(join(artifacts, 'edge-back-dark-390.png')),
    })
    expect(past).toBe(true)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(CARD)}) !== null && !location.pathname.includes('/tasks/')`)
  })
})

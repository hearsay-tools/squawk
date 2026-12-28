import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { openGroundSheet, GROUND_SHEET } from './phone-sheets.testkit'
import { pathShown } from './route-shown'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1
// real-clock: the seeded runs are dated relative to the live server's clock.

/**
 * The phone shell's gestures against a live Squawk, with real CDP touch input: pull to refresh on
 * a list screen resyncs live data without a reload, a left-edge swipe on a list screen does
 * nothing, and a left-edge swipe on a pushed task screen goes back only in standalone display
 * mode. jsdom has no layout and no browser pan, so these are measured here.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/phone-shell-gestures')
const PHONE = { width: 390, height: 844 }
const RUN_ID = 'gesture-task'
const CARD = `[data-route="finished"] [data-slot="hangar-read-row"][data-run-id="${RUN_ID}"] a[href]`

let root: string
let base: string
let project: string
let server: ChildProcess
let browser: AgentBrowser

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const record = (id: string, status: RunRecord['status']) => ({
  id, title: `Gesture ${id}`, workflow: 'default', task: `gesture ${id}`, status,
  // A read result: an unread one stands in the column above the table, and these tests open its card.
  createdAt: ago(60 * 60_000), finishedAt: ago(30 * 60_000), seenAt: ago(20 * 60_000), tokensUsed: 0, archived: false, steps: [],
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

function linkPoint(link: string) {
  return browser.waitForStable<{ x: number; y: number }>(`(() => {
    const a = document.querySelector('${link}')
    if (!a) return null
    a.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = a.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
    return a.contains(document.elementFromPoint(x, y)) ? { x, y } : null
  })()`, { holdMs: 150, failure: 'No visible task link' })
}

/** Finger moves from `from`, `dx`/`dy` in `steps` even steps. */
function path(from: { x: number; y: number }, dx: number, dy: number, steps = 8) {
  return [from, ...Array.from({ length: steps }, (_, step) => ({ x: from.x + (dx * (step + 1)) / steps, y: from.y + (dy * (step + 1)) / steps }))]
}

const apiReads = `performance.getEntriesByType('resource').filter(entry => entry.name.includes('/api/')).length`

/** What a swipe from the edge can leave behind: a sheet, the hint of the gesture, another page. */
const edgeSwipeDid = `({ dialogs: document.querySelectorAll('[role="dialog"]').length, hints: document.querySelectorAll('[data-slot="edge-swipe"][data-past]').length, path: location.pathname })`

const hint = `document.querySelector('[data-slot="station-swipe"]')`
const station = (name: string) => `/p/${project}/${name}`

describe('phone shell gestures', () => {
  it('crosses In flight both ways and swipes over a decision without opening its task', async () => {
    await openList('dark')
    // This project has no GitHub remote: Hangar is the last station.
    await browser.touchDrag(path(inMain(320), -140, 0))
    expect(waitForSettledSample(browser, `${hint} === null && document.querySelector('main').dataset.routePath`)).toBe(station('finished'))
    expect(browser.evaluate(`getComputedStyle(document.querySelector("main")).touchAction`)).toBe('pan-y pinch-zoom')
    // Approach the axis lock in 3 px steps. The browser must not take over the swipe.
    const slowStart = path(inMain(320), 12, 0, 4)
    await browser.touchDrag([...slowStart, ...path(inMain(320), 140, 0).slice(1)])
    pathShown(browser, station('working'))
    await browser.touchDrag(path(inMain(320), 140, 0))
    pathShown(browser, station('needs-you'))
    const link = '[data-slot="decision-frame"] footer a[href$="/tasks/gesture-other"]'
    const point = linkPoint(link)
    await browser.touchDrag(path(point, -110, 0))
    pathShown(browser, station('working'))
    await browser.touchDrag(path(inMain(320), -140, 0))
    pathShown(browser, station('finished'))
  })

  it('keeps native horizontal scrolling inside the station page', async () => {
    await openList('light')
    // Hangar has no wide table in this fixture. Give it a nested overflow area.
    browser.evaluate(`(() => {
      const strip = document.createElement('div')
      strip.id = 'scroll-strip'
      strip.style.cssText = 'height:80px;overflow-x:auto'
      const content = document.createElement('div')
      content.style.cssText = 'height:60px;width:900px'
      strip.append(content)
      document.querySelector('main').prepend(strip)
      strip.scrollLeft = 300
    })()`)
    const strip = `document.getElementById('scroll-strip')`
    const from = inMain(30)
    browser.waitForFunction(`${strip}.contains(document.elementFromPoint(${from.x}, ${from.y})) && ${strip}.scrollLeft === 300`)
    await browser.touchDrag(path(from, 120, 0))
    expect(waitForSettledSample(browser, `${hint} === null && document.querySelector('main').dataset.routePath`)).toBe(station('finished'))
    expect(waitForSettledSample<number>(browser, `${strip}.scrollLeft`)).toBeLessThan(300)
  })

  it('returns from a short drag but opens the same neighbor with a quick flick', async () => {
    await openList('light')
    const drag = path(inMain(320), 60, 2, 4)
    const held = await browser.touchDrag(drag, {
      stepMs: 120,
      whileDown: `!${hint}?.hasAttribute('data-past') && document.querySelector('main').getBoundingClientRect().x > 0 && ${hint}?.textContent`,
    })
    expect(held).toBe('In flight')
    browser.waitForFunction(`${hint} === null && document.querySelector('main').getBoundingClientRect().x === 0`)
    expect(browser.url()).toBe(base + station('finished'))
    await browser.touchDrag(drag, { stepMs: 120, inputGapMs: 16 })
    pathShown(browser, station('working'))
  })

  it('does not navigate behind a sheet or on a 768px touch screen', async () => {
    await openList('dark')
    openGroundSheet(browser)
    await browser.touchDrag(path(inMain(320), 120, 0))
    expect(waitForSettledSample(browser, `Boolean(document.querySelector('${GROUND_SHEET}')) && document.querySelector('main').dataset.routePath`)).toBe(station('finished'))
    browser.setViewport(768, 844)
    browser.waitForFunction(`document.querySelector('[data-slot="edge-swipe"]') === null`)
    await browser.touchDrag(path(inMain(320), 120, 0))
    expect(waitForSettledSample(browser, `${hint} === null && document.querySelector('main').dataset.routePath`)).toBe(station('finished'))
  })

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

  it.each([
    { how: 'a long swipe', run: () => browser.touchDrag(path({ x: 3, y: inMain(320).y }, 140, 6)) },
    // 60px in four moves 16ms apart by their input stamps: a fling.
    { how: 'a short fast fling', run: () => browser.touchDrag(path({ x: 3, y: inMain(320).y }, 60, 2, 4), { stepMs: 120, inputGapMs: 16 }) },
  ])('does nothing on $how from the left edge of a list screen', async ({ run }) => {
    await openList('dark')
    await run()
    expect(waitForSettledSample(browser, edgeSwipeDid)).toEqual({ dialogs: 0, hints: 0, path: `/p/${project}/finished` })
  })

  it('leaves a vertical scroll that starts at the edge alone', async () => {
    await openList('dark')
    await browser.touchDrag(path({ x: 3, y: inMain(320).y }, 4, -120))
    expect(waitForSettledSample(browser, edgeSwipeDid)).toEqual({ dialogs: 0, hints: 0, path: `/p/${project}/finished` })
  })

  it('goes back with a left-edge swipe on a pushed task screen, only in standalone mode', async () => {
    await openList('dark')
    const onTask = `location.pathname.includes('/tasks/${RUN_ID}') && document.querySelector('[data-slot="mobile-back"]') !== null`
    // Small sideways drift must not eat the tap that opens the task.
    await browser.touchDrag(path(linkPoint(CARD), 3, 0, 1))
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
      whileDown: `document.querySelector('[data-slot="edge-swipe"]')?.hasAttribute('data-past') || null`,
      whileHeld: () => browser.screenshot(join(artifacts, 'edge-back-dark-390.png')),
    })
    expect(past).toBe(true)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(CARD)}) !== null && !location.pathname.includes('/tasks/')`)
  })
})

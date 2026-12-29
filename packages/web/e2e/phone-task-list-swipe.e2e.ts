import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pathShown } from './route-shown'
import { openGroundSheet } from './phone-sheets.testkit'
import { pollFor } from './poll'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

// real-clock: the seeded results are dated relative to the fixture server's clock.
// Real CDP input over Hangar read results. Without Intake, only a right swipe changes station.

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/phone-task-list-swipe')
const now = Date.now()
const ago = (ms: number) => new Date(now - ms).toISOString()
const finishedRun = (id: string, title: string, minutesAgo: number, extra: Partial<RunRecord> = {}) => ({
  id,
  title,
  workflow: 'default',
  task: title,
  status: RUN_STATUS.done,
  createdAt: ago((minutesAgo + 5) * 60_000),
  finishedAt: ago(minutesAgo * 60_000),
  // Read, so its card is in the list and not among the unread results.
  seenAt: ago(minutesAgo * 60_000),
  tokensUsed: 1_000,
  archived: false,
  steps: [],
  ...extra,
} satisfies Partial<RunRecord>)

const longTitle = 'Keep unsaved edits when switching between task editors'
const FIXTURE = [
  // Keep the list taller than the viewport even after the archive tests.
  finishedRun('ph-0', longTitle, 10),
  ...Array.from({ length: 20 }, (_, i) => finishedRun(`ph-${i + 1}`, `Finished task ${i + 1}`, 11 + i)),
]

const CARD = '[data-slot="hangar-read-row"]'
const cardSel = (id: string) => `${CARD}[data-run-id="${id}"]`
const hint = `document.querySelector('[data-slot="station-swipe"]')`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let project: string

const stored = async (id: string, signal?: AbortSignal) => {
  const response = await fetch(`${baseUrl}/api/v1/runs/${id}`, { signal: signal ?? null })
  return await response.json() as { archived?: boolean }
}

/** The card's box, settled after scrolling it into view. */
const box = (id: string) => {
  browser.waitForFunction(`document.querySelector('${cardSel(id)}') !== null`)
  browser.evaluate(`document.querySelector('${cardSel(id)}').scrollIntoView({ block: 'center' })`)
  return waitForSettledSample<{ right: number; cy: number; width: number }>(browser, `(() => {
    const card = document.querySelector('${cardSel(id)}')
    if (!card || card.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)) return null
    const r = card.getBoundingClientRect()
    return r.bottom <= innerHeight && r.top >= 0 ? { right: r.right, cy: r.top + r.height / 2, width: r.width } : null
  })()`, (value) => value !== null, cardSel(id))
}

/** A left swipe from near the card's right edge by `dx` px, in six slow moves (never a fling). */
const leftSwipe = (r: { right: number; cy: number }, dx: number) => {
  const start = { x: r.right - 30, y: r.cy }
  return browser.touchDrag(
    [start, ...Array.from({ length: 6 }, (_, i) => ({ x: start.x - (dx * (i + 1)) / 6, y: r.cy }))],
    { stepMs: 150 },
  )
}

async function open(path: string, theme: 'light' | 'dark', reducedMotion = false) {
  browser.setViewport(390, 844)
  browser.setReducedMotion(reducedMotion, theme)
  await browser.enableTouch()
  browser.goto(`${baseUrl}${path}`)
  browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
  browser.goto(`${baseUrl}${path}`)
  browser.waitForFunction(`document.querySelector('${CARD}') !== null && window.__cezIdle === true`)
}

function focusUndo(toast: string) {
  const undo = `${toast} [data-slot="toast-action"]`
  browser.waitForFunction(`document.querySelector('${undo}') !== null`)
  browser.evaluate(`document.querySelector('${undo}').focus()`)
  browser.waitForFunction(`document.activeElement?.matches('${undo}') === true`)
  return undo
}

/** Keep the real Undo toast alive through viewport changes. Ground takes focus last. */
function checkUndoPlacement() {
  const toast = '[data-slot="toast"]:has([data-slot="toast-action"])'
  focusUndo(toast)
  const geometry = () => waitForSettledSample<{
    top: number; bottom: number; right: number; tabs: number; header: number; sheet: number; room: number
  }>(browser, `(() => {
    const rect = slot => document.querySelector('[data-slot="' + slot + '"]')?.getBoundingClientRect()
    const box = document.querySelector('${toast}')?.getBoundingClientRect()
    if (!box) return null
    const room = parseFloat(getComputedStyle(document.querySelector('[data-slot="toaster"]')).maxHeight)
    return { room, top: box.top, bottom: box.bottom, right: innerWidth - box.right,
      tabs: rect('mobile-tab-bar')?.top, header: rect('mobile-top-bar')?.bottom, sheet: rect('ground-sheet')?.top }
  })()`, value => value !== null, toast)

  const phone = geometry()
  expect(phone.tabs - phone.bottom).toBeCloseTo(12, 0)
  // Model the keyboard without shrinking the layout viewport or removing the tab bar.
  browser.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: 520 });
    visualViewport.dispatchEvent(new Event('resize'))`)
  try {
    const keyboard = geometry()
    expect(keyboard.bottom).toBeCloseTo(508, 0)
    expect(keyboard.bottom - keyboard.room - keyboard.header).toBeCloseTo(12, 0)
  } finally {
    browser.evaluate(`delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))`)
  }
  browser.setViewport(768, 844)
  expect(geometry()).toMatchObject({ top: 64, right: 16 })
  browser.setViewport(390, 844)
  openGroundSheet(browser)
  const ground = geometry()
  expect(ground.top - ground.header).toBeCloseTo(12, 0)
  expect(ground.bottom).toBeLessThan(ground.sheet)
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-phone-swipe-'))
  seedRuns(dataRoot, FIXTURE)
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(dataRoot), stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  project = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(`e2e-phone-task-list-swipe-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

async function archive(id: string) {
  box(id)
  browser.click(`${cardSel(id)} [data-task-control="menu"]`)
  browser.waitForFunction(`document.querySelector('[role="menu"]') !== null`)
  // A render can move focus. Repeat End, never the Enter that archives the result.
  await pollFor(() => {
    browser.press('End')
    const focused = browser.evaluate(`document.querySelector('[role="menuitem"][data-highlighted]:focus')?.innerText`)
    return focused === 'Archive' ? true : undefined
  }, () => `Archive did not take focus in the menu for ${id}`)
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${cardSel(id)}') === null && document.querySelector('[data-slot="toast-action"]') !== null`)
}

describe('phone gestures on Hangar', () => {
  it('stops at a read result without Intake and archives only from the menu', async () => {
    const hangar = `/p/${project}/finished`
    await open(hangar, 'light')
    const row = box('ph-1')
    await leftSwipe({ ...row, right: row.right - 72 }, 160)
    expect(waitForSettledSample(browser, `${hint} === null && document.querySelector('main').dataset.routePath`)).toBe(hangar)
    expect((await stored('ph-1')).archived).toBeFalsy()
    await archive('ph-1')
    expect(browser.waitForValue(`document.querySelector('[data-slot="toast"]')?.textContent ?? null`)).toContain('Archived "Finished task 1"')
    expect((await stored('ph-1')).archived).toBe(true)
    checkUndoPlacement()
  })

  it('uses the rendered 241px phone room and clears the short viewport after dismissal', async () => {
    await open(`/p/${project}/finished`, 'dark')
    await archive('ph-7')
    expect((await stored('ph-7')).archived).toBe(true)
    // Navigate in-app so the archive toast survives the switch to a real two-line task bar.
    box('ph-0')
    browser.click(`${cardSel('ph-0')} a`)
    browser.waitForFunction(`document.querySelector('[data-slot="mobile-run-title"] h1')?.textContent === '${longTitle}'`)
    const toast = '[data-slot="toast"]'
    const undo = focusUndo(toast)
    browser.evaluate(`(() => {
      const dock = document.createElement('footer')
      dock.dataset.slot = 'thread-dock'
      dock.style.cssText = 'position:fixed;inset:340px 0 auto;height:180px;pointer-events:none'
      document.body.append(dock)
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: 520 })
      visualViewport.dispatchEvent(new Event('resize'))
    })()`)
    const sample = waitForSettledSample<{ header: number; room: string; top: number; bottom: number; height: number }>(browser, `(() => {
      const box = document.querySelector('${toast}').getBoundingClientRect()
      const room = getComputedStyle(document.querySelector('[data-slot="toaster"]')).maxHeight
      const header = document.querySelector('[data-slot="mobile-top-bar"]').getBoundingClientRect().bottom
      return { header, room, top: box.top, bottom: box.bottom, height: box.height }
    })()`, value => value !== null, toast)
    expect(sample.header).toBe(75)
    expect(sample.room).toBe('241px')
    expect(sample.height).toBeGreaterThan(0)
    expect(sample.top).toBeGreaterThanOrEqual(sample.header + 12)
    expect(sample.bottom).toBeLessThanOrEqual(340 - 12)
    browser.screenshot(join(artifacts, 'toast-room-241-open-390.png'))
    browser.click(undo)
    browser.waitForFunction(`document.querySelector('${toast}') === null`)
    await pollFor(
      async signal => (await stored('ph-7', signal)).archived === false || undefined,
      () => 'Undo did not restore ph-7',
    )
    browser.screenshot(join(artifacts, 'toast-room-241-dismissed-390.png'))
  })

  it('Project Finished: a vertical drag scrolls and never moves or archives a card', async () => {
    await open(`/p/${project}/finished`, 'dark')
    const r = box('ph-3')
    // The list's scroller: the nearest ancestor that scrolls vertically, else the page.
    const scrollTop = `(() => {
      let el = document.querySelector('${cardSel('ph-3')}').parentElement
      while (el && !(el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement
      return (el ?? document.scrollingElement).scrollTop
    })()`
    const before = waitForSettledSample<number>(browser, scrollTop)
    // A little sideways drift before the first vertical move must not stop native scrolling.
    const x = r.right - 60, y = r.cy
    await browser.touchDrag([{ x, y }, { x: x + 3, y }, { x, y: y - 40 }, { x: x - 30, y: y - 120 }], { stepMs: 80 })
    expect(waitForSettledSample(browser, `${hint} === null && document.querySelector('main').dataset.routePath`)).toBe(`/p/${project}/finished`)
    // The drag was the browser's own pan: the list scrolled.
    expect(waitForSettledSample<number>(browser, scrollTop)).toBeGreaterThan(before)
    expect((await stored('ph-3')).archived).toBeFalsy()
  })

  it('All projects stops at Hangar, and a right swipe opens In flight without sliding under reduced motion', async () => {
    await open('/finished', 'light', true)
    await leftSwipe(box('ph-2'), 160)
    expect(waitForSettledSample(browser, `${hint} === null && document.querySelector('main').dataset.routePath`)).toBe('/finished')
    expect((await stored('ph-2')).archived).toBeFalsy()
    const { cy: y } = box('ph-2')
    const held = await browser.touchDrag([{ x: 80, y }, { x: 140, y }, { x: 240, y }], {
      whileDown: `${hint}?.hasAttribute('data-past') && { name: ${hint}.textContent, x: document.querySelector('main').getBoundingClientRect().x }`,
    })
    expect(held).toEqual({ name: 'In flight', x: 0 })
    pathShown(browser, '/working')
  })
})

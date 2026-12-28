import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { openGroundSheet } from './phone-sheets.testkit'
import { pollFor } from './poll'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * Swipe a finished task card left to archive it on the phone task lists (Project Tasks and All
 * tasks), as the sidebar row does (hearsay-tools/squawk#780 §7). Real CDP touch at 390×844, so `touch-action: pan-y`
 * and the browser's own panning apply; jsdom has neither.
 */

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
  // Not finished: it waits out a usage limit, so it has no swipe.
  finishedRun('ph-live', 'Waiting out a usage limit', 1, {
    status: RUN_STATUS.waiting, finishedAt: undefined, seenAt: undefined, autoResumeAt: new Date(now + 86_400_000).toISOString(),
  }),
  // 21 finished tasks leave 16 unarchived rows even when all 5 archiving tests run before the
  // vertical-drag scroll test under --sequence.shuffle, so the list always overflows 844px.
  finishedRun('ph-0', longTitle, 10),
  ...Array.from({ length: 20 }, (_, i) => finishedRun(`ph-${i + 1}`, `Finished task ${i + 1}`, 11 + i)),
]

const CARD = '[data-slot="hangar-read-row"]'
const SWIPE = '[data-slot="task-row-swipe"][data-swipe="on"]'
const cardSel = (id: string) => `${CARD}[data-run-id="${id}"]`
const surfaceSel = (id: string) => `${SWIPE}:has(> ${cardSel(id)})`
const actionSel = (id: string) => `${surfaceSel(id)} [data-slot="task-row-swipe-action"]`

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
const leftSwipe = (r: { right: number; cy: number }, dx: number, whileDown?: string) => {
  const start = { x: r.right - 24, y: r.cy }
  return browser.touchDrag(
    [start, ...Array.from({ length: 6 }, (_, i) => ({ x: start.x - (dx * (i + 1)) / 6, y: r.cy }))],
    { stepMs: 150, whileDown },
  )
}

async function open(path: string, theme: 'light' | 'dark', reducedMotion = false) {
  browser.setViewport(390, 844)
  browser.setReducedMotion(reducedMotion, theme)
  await browser.enableTouch()
  browser.goto(`${baseUrl}${path}`)
  browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
  browser.goto(`${baseUrl}${path}`)
  browser.waitForFunction(`document.querySelector('${SWIPE} > ${CARD}') !== null && window.__cezIdle === true`)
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

describe('swipe to archive on the phone task lists', () => {
  it('Project Finished: only finished cards swipe; a short swipe parks, a tap on Archive archives with Undo', async () => {
    await open(`/p/${project}/finished`, 'dark')
    expect(browser.count(`${SWIPE} > ${cardSel('ph-live')}`)).toBe(0)
    await leftSwipe(box('ph-1'), 60)
    const parked = browser.waitForValue<{ label: string }>(`(() => {
      const surface = document.querySelector('${surfaceSel('ph-1')}')
      const action = document.querySelector('${actionSel('ph-1')}')
      return surface?.dataset.phase === 'open' && action ? { label: action.textContent } : null
    })()`)
    expect(parked.label).toBe('Archive')
    // The drag started on the row menu. It opened neither the menu nor the task.
    expect(browser.count('[role="menu"]')).toBe(0)
    expect(browser.url()).toBe(`${baseUrl}/p/${project}/finished`)
    expect((await stored('ph-1')).archived).toBeFalsy()
    browser.screenshot(join(artifacts, 'project-tasks-parked-dark-390.png'))
    await open(`/p/${project}/finished`, 'light')
    await leftSwipe(box('ph-1'), 60)
    browser.waitForFunction(`document.querySelector('${surfaceSel('ph-1')}')?.dataset.phase === 'open'`)
    browser.screenshot(join(artifacts, 'project-tasks-parked-light-390.png'))
    browser.click(`${actionSel('ph-1')} button`)
    browser.waitForFunction(`document.querySelector('${cardSel('ph-1')}') === null`)
    expect(browser.waitForValue(`document.querySelector('[data-slot="toast"]')?.textContent ?? null`)).toContain('Archived "Finished task 1"')
    expect((await stored('ph-1')).archived).toBe(true)
    checkUndoPlacement()
  })

  it('uses the rendered 241px phone room and clears the short viewport after dismissal', async () => {
    await open(`/p/${project}/finished`, 'dark')
    await leftSwipe(box('ph-7'), 60)
    browser.waitForFunction(`document.querySelector('${surfaceSel('ph-7')}')?.dataset.phase === 'open'`)
    browser.click(`${actionSel('ph-7')} button`)
    browser.waitForFunction(`document.querySelector('[data-slot="toast"]') !== null`)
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

  it('Project Finished: a short fast fling archives, timed by input time', async () => {
    await open(`/p/${project}/finished`, 'dark')
    const r = box('ph-6')
    const start = { x: r.right - 24, y: r.cy }
    // 100px, under the release-to-archive width, in four moves 16ms apart by their input stamps
    // but 120ms apart in real time: only gesture code that reads the event's `timeStamp` sees a fling.
    await browser.touchDrag([start, ...Array.from({ length: 4 }, (_, i) => ({ x: start.x - (100 * (i + 1)) / 4, y: r.cy }))], { stepMs: 120, inputGapMs: 16 })
    browser.waitForFunction(`document.querySelector('${cardSel('ph-6')}') === null`)
    expect((await stored('ph-6')).archived).toBe(true)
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
    await browser.touchDrag([{ x: r.right - 24, y: r.cy }, { x: r.right - 30, y: r.cy - 40 }, { x: r.right - 60, y: r.cy - 120 }], { stepMs: 80 })
    const after = waitForSettledSample<{ transform: string; phase: string | undefined }>(browser, `(() => {
      const card = document.querySelector('${cardSel('ph-3')}')
      return { transform: card.style.transform, phase: card.closest('${SWIPE}')?.dataset.phase }
    })()`)
    expect(after).toEqual({ transform: '', phase: 'idle' })
    // The drag was the browser's own pan: the list scrolled.
    expect(waitForSettledSample<number>(browser, scrollTop)).toBeGreaterThan(before)
    expect((await stored('ph-3')).archived).toBeFalsy()
  })

  it('Workspace Finished: a long swipe shows "Release to archive" and archives on release', async () => {
    await open('/finished', 'dark')
    await leftSwipe(box('ph-5'), 60)
    browser.waitForFunction(`document.querySelector('${surfaceSel('ph-5')}')?.dataset.phase === 'open'`)
    browser.screenshot(join(artifacts, 'all-tasks-parked-dark-390.png'))
    const r = box('ph-2')
    const held = (await leftSwipe(r, r.width * 0.8,
      `(() => { const a = document.querySelector('${actionSel('ph-2')}'); return a?.dataset.past === 'true' ? a.textContent : null })()`,
    )) as string | null
    expect(held).toBe('Release to archive')
    browser.waitForFunction(`document.querySelector('${cardSel('ph-2')}') === null`)
    expect((await stored('ph-2')).archived).toBe(true)
  })

  it('Workspace Finished: with reduced motion the card does not animate, and the swipe still archives', async () => {
    await open('/finished', 'light', true)
    const r = box('ph-4')
    await leftSwipe(r, 60)
    browser.waitForFunction(`document.querySelector('${surfaceSel('ph-4')}')?.dataset.phase === 'open'`)
    expect(browser.evaluate(`getComputedStyle(document.querySelector('${cardSel('ph-4')}')).transitionDuration`)).toBe('0s')
    browser.screenshot(join(artifacts, 'all-tasks-parked-light-390.png'))
    browser.click(`${actionSel('ph-4')} button`)
    browser.waitForFunction(`document.querySelector('${cardSel('ph-4')}') === null`)
    expect((await stored('ph-4')).archived).toBe(true)
  })
})

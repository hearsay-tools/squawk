import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * Swipe down to close a bottom sheet on the phone (the tab bar's More sheet). Real CDP touch
 * (`touchDrag`), so the browser's own panning and `touch-action` apply as on a phone: a long
 * pull closes, a short slow pull snaps back, and a pull that starts on a row closes the sheet
 * and does not follow the row's link.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/phone-sheet-swipe')
const PHONE = { width: 360, height: 640 }
const MORE_TAB = '[data-slot="mobile-tab-bar"] [data-tab="more"]'
const SHEET = '[data-slot="more-sheet"]'

let root: string
let base: string
let project: string
let server: ChildProcess
let browser: AgentBrowser

type Box = { top: number; bottom: number; height: number; cx: number }

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-sheet-swipe-'))
  // No ambient GIT_* (a hook or `rebase --exec` sets GIT_DIR): setup writes only to the fixture.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { env, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-m', 'fixture')
  mkdirSync(join(root, '.ai/cezar'), { recursive: true })
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`phone-sheet-swipe-${process.pid}`)
  browser.setViewport(PHONE.width, PHONE.height)
  await browser.enableTouch()
  mkdirSync(artifacts, { recursive: true })
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

/** The settled box of a selector: present, no running animation, and still for a moment. */
const settledBox = (selector: string) => waitForSettledSample<Box>(browser, `(() => {
  const el = document.querySelector('${selector}')
  if (!el || el.getAnimations().some((animation) => animation.playState === 'running')) return null
  const r = el.getBoundingClientRect()
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height), cx: Math.round(r.left + r.width / 2) }
})()`)

async function openMore(): Promise<Box> {
  browser.goto(`${base}/p/${project}/`)
  const tab = settledBox(MORE_TAB)
  await browser.touchTapAt(tab.cx, tab.top + tab.height / 2)
  return settledBox(SHEET)
}

/** A slow straight pull down from `y` by `dy`, in six moves 120ms apart (no fling). */
const pull = (x: number, y: number, dy: number, whileDown?: string) =>
  browser.touchDrag(
    [{ x, y }, ...Array.from({ length: 6 }, (_, i) => ({ x, y: y + (dy * (i + 1)) / 6 }))],
    { stepMs: 120, whileDown },
  )

/** A touch stream with input times `gapMs` apart, whatever the protocol's own latency: each
 *  event carries its `timestamp`, which the page reads as the event's `timeStamp`. */
async function flick(points: ReadonlyArray<{ x: number; y: number }>, gapMs: number): Promise<void> {
  const url = browser.url()
  await browser.withCdp(async (request) => {
    const { targetInfos } = await request('Target.getTargets')
    const target = targetInfos.find((info: { type: string; url: string }) => info.type === 'page' && info.url === url)
    const { sessionId } = await request('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    const start = Date.now() / 1000
    const touch = (type: string, index: number, point?: { x: number; y: number }) => request('Input.dispatchTouchEvent', {
      type, timestamp: start + (index * gapMs) / 1000,
      touchPoints: point ? [{ x: Math.round(point.x), y: Math.round(point.y), id: 1 }] : [],
    }, sessionId)
    await touch('touchStart', 0, points[0])
    for (const [index, point] of points.slice(1).entries()) await touch('touchMove', index + 1, point)
    await touch('touchEnd', points.length)
    await request('Target.detachFromTarget', { sessionId })
  })
}

describe('swipe down to close a phone bottom sheet', () => {
  it('shows the grabber; light and dark screenshots', async () => {
    for (const theme of ['light', 'dark']) {
      browser.goto(`${base}/p/${project}/`)
      browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
      await openMore()
      const grabber = settledBox(`${SHEET} [data-slot="sheet-grabber"]`)
      expect(grabber.height).toBe(5)
      browser.screenshot(join(artifacts, `more-sheet-${theme}.png`))
    }
  })

  it('a slow pull past 30% closes the sheet, from the grabber', async () => {
    const sheet = await openMore()
    const path = browser.url()
    // Read while the finger is down: the sheet follows it.
    const offset = await pull(sheet.cx, sheet.top + 12, sheet.height * 0.45, `(() => {
      const t = getComputedStyle(document.querySelector('${SHEET}')).transform
      const y = t && t !== 'none' ? new DOMMatrix(t).m42 : 0
      return y > 40 ? Math.round(y) : null
    })()`)
    expect(offset).toBeGreaterThan(40)
    browser.waitForFunction(`document.querySelector('${SHEET}') === null`)
    expect(browser.url()).toBe(path)
  })

  it('a short fast flick closes the sheet', async () => {
    const sheet = await openMore()
    const x = sheet.cx
    const y = sheet.top + 12
    // 20% of the height, under the 30% threshold, in three moves 16ms apart (input time): a fling.
    const dy = sheet.height * 0.2
    await flick([{ x, y }, { x, y: y + dy / 3 }, { x, y: y + (2 * dy) / 3 }, { x, y: y + dy }], 16)
    browser.waitForFunction(`document.querySelector('${SHEET}') === null`)
  })

  it('a short slow pull snaps back to where the sheet rests', async () => {
    const sheet = await openMore()
    await pull(sheet.cx, sheet.top + 12, sheet.height * 0.15)
    const after = settledBox(SHEET)
    expect(after.bottom).toBe(sheet.bottom)
  })

  it('a pull that starts on a row closes the sheet without following the row link', async () => {
    const sheet = await openMore()
    const path = browser.url()
    const row = settledBox(`${SHEET} [data-slot="more-row"][data-more-row="/git"]`)
    await pull(row.cx, row.top + row.height / 2, sheet.height * 0.45)
    browser.waitForFunction(`document.querySelector('${SHEET}') === null`)
    expect(browser.url()).toBe(path)
  })
})

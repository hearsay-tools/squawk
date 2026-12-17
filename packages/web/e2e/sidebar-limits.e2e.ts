// real-clock: scheduled Working fixtures require future autoResumeAt timestamps relative to the live server clock; no clock-boundary assertions.
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { focusWithKeyboard } from './contrast'
// fixture-server starts: 1

/**
 * Sidebar task membership, uncapped Needs you, pinned-only Working/Finished, unpinning focus
 * recovery + page reachability, desktop/mobile folding, and saved `sidebarLimits` tolerance
 * (hearsay-tools/squawk#5454).
 */
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/sidebar-limits')
let browser: AgentBrowser
let server: ChildProcess
let root: string
let base: string
let project: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-sidebar-limits-'))
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  mkdirSync(artifacts, { recursive: true })
  const now = Date.now()
  const futureResume = new Date(now + 86_400_000).toISOString()
  const runs: Array<Partial<RunRecord> & { id: string }> = [
    // 11 unpinned Needs you rows + 1 pinned Needs you row (= 12 total, >10, never capped, pinned appears once).
    ...Array.from({ length: 11 }, (_, i) => ({
      id: `need-plain-${i}`,
      title: `Needs attention ${i + 1}`,
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.waiting,
      createdAt: new Date(now - (i + 1) * 60_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    })),
    {
      id: 'need-pinned',
      title: 'Pinned attention task',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.review,
      pinned: true,
      pinnedAt: new Date(now - 30_000).toISOString(),
      createdAt: new Date(now - 30_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
    // Working: 2 pinned + 1 unpinned (only pinned appear in sidebar; all 3 appear on /working).
    {
      id: 'work-pin-1',
      title: 'Pinned working 1',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.waiting,
      autoResumeAt: futureResume,
      pinned: true,
      pinnedAt: new Date(now - 20_000).toISOString(),
      createdAt: new Date(now - 20_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
    {
      id: 'work-pin-2',
      title: 'Pinned working 2',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.waiting,
      autoResumeAt: futureResume,
      pinned: true,
      pinnedAt: new Date(now - 25_000).toISOString(),
      createdAt: new Date(now - 25_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
    {
      id: 'work-unpinned',
      title: 'Unpinned working',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.waiting,
      autoResumeAt: futureResume,
      createdAt: new Date(now - 40_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
    // Finished: 2 pinned + 1 unpinned (only pinned appear in sidebar; all 3 appear on /finished).
    {
      id: 'done-pin-1',
      title: 'Pinned finished 1',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.done,
      pinned: true,
      pinnedAt: new Date(now - 10_000).toISOString(),
      createdAt: new Date(now - 10_000).toISOString(),
      finishedAt: new Date(now - 10_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
    {
      id: 'done-pin-2',
      title: 'Pinned finished 2',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.done,
      pinned: true,
      pinnedAt: new Date(now - 15_000).toISOString(),
      createdAt: new Date(now - 15_000).toISOString(),
      finishedAt: new Date(now - 15_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
    {
      id: 'done-unpinned',
      title: 'Unpinned finished',
      task: 'Sidebar fixture',
      workflow: 'quick-task',
      runner: 'claude',
      status: RUN_STATUS.done,
      createdAt: new Date(now - 50_000).toISOString(),
      finishedAt: new Date(now - 50_000).toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    },
  ]
  seedRuns(root, runs)
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  // Legacy stored sidebarLimits in ui-state must remain readable without error and never cap the sidebar.
  const putRes = await fetch(`${base}/api/v1/p/${project}/ui-state`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sidebarLimits: { overall: 3, needsYou: 1, finished: 1, working: 1 } }),
  })
  expect(putRes.ok).toBe(true)
  browser = AgentBrowser.open(`sidebar-limits-${process.pid}`)
}, 90_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

for (const width of [1440, 360]) for (const theme of ['light', 'dark']) {
  it(`${width}px ${theme}: shows uncapped Needs you, pinned-only Working/Finished, folds headings without navigating, and omits removed controls`, () => {
    browser.setViewport(width, width === 360 ? 640 : 900)
    browser.goto(`${base}/p/${project}/settings`)
    browser.waitForFunction(`document.querySelector('[data-route="settings"]') !== null`)
    browser.evaluate(`localStorage.setItem('cez-theme', '${theme}'); localStorage.removeItem('cez-sidebar-sections-collapsed'); document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
    browser.setReducedMotion()

    // Settings -> Sidebar limits section is removed from project settings navigation.
    expect(browser.count('a[href$="/settings/sidebar"]')).toBe(0)
    expect(browser.count('[data-slot="sidebar-settings"]')).toBe(0)

    browser.goto(`${base}/p/${project}/needs-you`)
    browser.waitForFunction(`document.querySelector('[data-route="needs-you"]') !== null`)
    if (width === 360) browser.click('button[aria-label^="Open projects"]')
    const container = width === 360 ? '[data-slot="drawer-tasks"]' : '[data-slot="sidebar"]'
    const state = browser.waitForValue<{
      buckets: string[]
      needsYouCount: number
      workingIds: string[]
      finishedIds: string[]
      pinnedAttentionCount: number
      hasPinnedBucket: boolean
      cutLinks: number
      sweepButtons: number
      headerAllLinks: number
      overflow: boolean
    }>(`(() => {
      const root = document.querySelector('${container} [data-slot="quick-list"]')
      if (!root) return null
      const buckets = [...root.querySelectorAll('[data-slot="quick-list-bucket"]')].map(el => el.dataset.bucket)
      const idsIn = (label) => [...root.querySelectorAll('[data-bucket="' + label + '"] [data-slot="task-row"]')].map(el => el.dataset.runId)
      const needsYouIds = idsIn('Needs you')
      if (needsYouIds.length !== 12) return null
      return {
        buckets,
        needsYouCount: needsYouIds.length,
        workingIds: idsIn('Working'),
        finishedIds: idsIn('Finished'),
        pinnedAttentionCount: root.querySelectorAll('[data-slot="task-row"][data-run-id="need-pinned"]').length,
        hasPinnedBucket: root.querySelector('[data-bucket="Pinned"]') !== null,
        cutLinks: root.querySelectorAll('[data-slot="section-cut-link"]').length,
        sweepButtons: root.querySelectorAll('[data-action="archive-group"]').length,
        headerAllLinks: root.querySelectorAll('[data-slot="quick-list-header"] a').length,
        overflow: document.documentElement.scrollWidth > innerWidth,
      }
    })()`)

    expect(state).toEqual({
      buckets: ['Needs you', 'Working', 'Finished'],
      needsYouCount: 12,
      workingIds: ['work-pin-1', 'work-pin-2'],
      finishedIds: ['done-pin-1', 'done-pin-2'],
      pinnedAttentionCount: 1,
      hasPinnedBucket: false,
      cutLinks: 0,
      sweepButtons: 0,
      headerAllLinks: 0,
      overflow: false,
    })

    settleVisual(browser, `${container} [data-slot="quick-list"]`, { theme: theme as 'light' | 'dark' })
    browser.screenshot(join(artifacts, `sidebar-${width}-${theme}.png`), { viewport: true })

    // Group headings remain fold/expand controls with 44px targets on mobile and never navigate.
    const needsToggle = `${container} [data-bucket="Needs you"] [data-slot="section-toggle"]`
    const toggleHeight = waitForSettledSample<number>(browser, `document.querySelector('${needsToggle}')?.getBoundingClientRect().height ?? null`)
    if (width === 360) expect(toggleHeight).toBeGreaterThanOrEqual(44)
    const beforePath = browser.evaluate('location.pathname') as string
    browser.click(needsToggle)
    expect(browser.waitForValue(`document.querySelector('${needsToggle}')?.getAttribute('aria-expanded')`, value => value === 'false')).toBe('false')
    expect(browser.evaluate('location.pathname')).toBe(beforePath)
    settleVisual(browser, `${container} [data-slot="quick-list"]`, { theme: theme as 'light' | 'dark' })
    browser.screenshot(join(artifacts, `sidebar-folded-${width}-${theme}.png`), { viewport: true })
    browser.click(needsToggle)
    expect(browser.waitForValue(`document.querySelector('${needsToggle}')?.getAttribute('aria-expanded')`, value => value === 'true')).toBe('true')
  }, 120_000)
}

it('unpinning a Working or Finished task removes its sidebar row with keyboard focus recovery while leaving it accessible on /working and /finished', async () => {
  try {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/needs-you`)
    browser.evaluate(`localStorage.removeItem('cez-sidebar-sections-collapsed')`)
    browser.goto(`${base}/p/${project}/needs-you`)
    browser.waitForFunction(`document.querySelector('[data-slot="sidebar"] [data-bucket="Working"] [data-run-id="work-pin-1"]') !== null`)

    // Unpin work-pin-1 from keyboard: row leaves sidebar and focus moves cleanly to sibling work-pin-2.
    focusWithKeyboard(browser, '[data-slot="sidebar"] [data-bucket="Working"] [data-run-id="work-pin-1"] [data-slot="pin-toggle"]')
    browser.press('Enter')
    const afterWorkUnpin = browser.waitForValue<{ gone: boolean; focusedRun: string | null; activeTag: string }>(`(() => {
      if (document.querySelector('[data-slot="sidebar"] [data-run-id="work-pin-1"]') !== null) return null
      const active = document.activeElement
      return {
        gone: true,
        focusedRun: active?.closest('[data-slot="task-row"]')?.dataset.runId ?? null,
        activeTag: active?.tagName ?? '',
      }
    })()`)
    expect(afterWorkUnpin).toEqual({ gone: true, focusedRun: 'work-pin-2', activeTag: 'A' })

    // Unpin done-pin-1 from keyboard: row leaves sidebar and focus moves cleanly to sibling done-pin-2.
    focusWithKeyboard(browser, '[data-slot="sidebar"] [data-bucket="Finished"] [data-run-id="done-pin-1"] [data-slot="pin-toggle"]')
    browser.press('Enter')
    const afterDoneUnpin = browser.waitForValue<{ gone: boolean; focusedRun: string | null; activeTag: string }>(`(() => {
      if (document.querySelector('[data-slot="sidebar"] [data-run-id="done-pin-1"]') !== null) return null
      const active = document.activeElement
      return {
        gone: true,
        focusedRun: active?.closest('[data-slot="task-row"]')?.dataset.runId ?? null,
        activeTag: active?.tagName ?? '',
      }
    })()`)
    expect(afterDoneUnpin).toEqual({ gone: true, focusedRun: 'done-pin-2', activeTag: 'A' })

    // Both unpinned tasks (plus the originally unpinned tasks) remain reachable on /working and /finished.
    browser.goto(`${base}/p/${project}/working`)
    const workingPageIds = browser.waitForValue<string[]>(`(() => {
      const ids = [...document.querySelectorAll('[data-route="working"] [data-run-id], [data-route="working"] [data-activity-row]')]
        .map(el => el.dataset.runId ?? el.dataset.activityRow)
      return ids.includes('work-pin-1') && ids.includes('work-unpinned') ? [...new Set(ids)].sort() : null
    })()`)
    expect(workingPageIds).toContain('work-pin-1')
    expect(workingPageIds).toContain('work-unpinned')

    browser.goto(`${base}/p/${project}/finished`)
    const finishedPageIds = browser.waitForValue<string[]>(`(() => {
      const ids = [...document.querySelectorAll('[data-route="finished"] [data-task-row="true"]')]
        .map(el => el.dataset.runId)
      return ids.includes('done-pin-1') && ids.includes('done-unpinned') ? ids.sort() : null
    })()`)
    expect(finishedPageIds).toContain('done-pin-1')
    expect(finishedPageIds).toContain('done-unpinned')
  } finally {
    // Restore pins so --sequence.shuffle leaves fixture state unchanged for the viewport tests.
    for (const id of ['work-pin-1', 'done-pin-1']) {
      await fetch(`${base}/api/v1/p/${project}/runs/${id}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      })
    }
  }
}, 120_000)

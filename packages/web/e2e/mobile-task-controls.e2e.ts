import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { seedRuns } from './seed-runs'
import { visibilitySampleExpression, waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv, getJson } from './agent-browser'
import { dismissWithEscape, focusWithKeyboard } from './contrast'
import { clearWithKeyboard } from './clear-field'
import { closeSheet, GROUND_SHEET, openGroundSheet, openSwitchSheet, SWITCH_SHEET } from './phone-sheets.testkit'
// fixture-server starts: 1

let browser: AgentBrowser
let server: ChildProcess
let root: string
let baseUrl: string
let project: string
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/mobile-task-controls')
const search = '[aria-label="Search tasks"]'
const viewLink = (view: string) => `[data-slot="hangar-view-link"][data-view="${view}"]`
const current = `document.querySelector('[data-slot="archive-total"]')?.getAttribute('aria-current')`
const actions = '[aria-label="Task actions"]'
const fixture = (id: string, status: RunRecord['status'], archived = false): RunRecord => ({
  id, title: `Needle ${id}`, task: `Needle ${id}`, workflow: 'quick-task', status,
  archived, createdAt: '2026-09-09T10:00:00Z', tokensUsed: 0, steps: [],
} satisfies Partial<RunRecord>)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-controls-'))
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  seedRuns(root, [
    fixture('done', 'done'), fixture('failed', 'failed'), fixture('cancelled', 'cancelled'),
    fixture('review', 'review'), fixture('old', 'done', true),
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  project = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(`controls-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

function settle(selector: string) {
  browser.waitForFunction(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target) return false;
    for (let el = target; el; el = el.parentElement)
      if (el.getAnimations().some(a => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)) return false;
    return true;
  })()`)
}

beforeEach(async () => {
  for (const id of ['done', 'failed', 'cancelled']) {
    const restored = await fetch(`${baseUrl}/api/v1/p/${project}/runs/${id}/archive`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: false }),
    })
    expect(restored.ok).toBe(true)
  }
  browser.setReducedMotion(false)
  browser.setViewport(360, 640)
  browser.goto(`${baseUrl}/p/${project}/finished`)
  browser.waitForFunction(`document.querySelector('[data-slot="hangar-read-row"]') !== null`)
})

describe('mobile Tasks controls', () => {
  it('exposes search and view selection without opening a sheet', () => {
    expect(browser.isVisible(search)).toBe(true)
    expect(browser.isVisible(viewLink('archived'))).toBe(true)
    browser.click(viewLink('archived'))
    browser.waitForFunction(`document.querySelector('${viewLink('active')}') !== null`)
    expect(browser.isVisible(viewLink('active'))).toBe(true)
    browser.click(viewLink('active'))
    browser.waitForFunction(`document.querySelector('${viewLink('archived')}') !== null`)
    expect(browser.count(`${SWITCH_SHEET}, ${GROUND_SHEET}`)).toBe(0)
    browser.fill(search, 'failed')
    const failed = browser.waitForValue(
      `[...document.querySelectorAll('[data-slot="hangar-read-row"]')].map(card => card.innerText)`,
      (cards: string[]) => cards.length === 1 && cards[0]!.includes('Needle failed'),
    )
    expect(failed).toHaveLength(1)
    expect(failed[0]).toContain('Needle failed')
    browser.fill(search, 'no matching task')
    expect(browser.waitForValue(
      `document.querySelector('[data-slot="tasks-empty"]')?.innerText ?? null`,
      (text: string | null) => text?.includes('No matching tasks') === true,
    )).toContain('No matching tasks')
    expect(browser.waitForValue(visibilitySampleExpression(search), (visible: boolean | null) => visible === true)).toBe(true)
  })

  it('retains the query and the view selection across both sheets and a resize', () => {
    browser.fill(search, 'Needle')
    browser.click(viewLink('archived'))
    openSwitchSheet(browser)
    closeSheet(browser, SWITCH_SHEET)
    openGroundSheet(browser)
    closeSheet(browser, GROUND_SHEET)
    expect(browser.waitForValue(`document.querySelector('${search}').value`, (query: string) => query === 'Needle')).toBe('Needle')
    expect(browser.evaluate(current)).toBe('page')
    browser.setViewport(1440, 900)
    expect(browser.waitForValue(`document.querySelector('${search}').value`, (query: string) => query === 'Needle')).toBe('Needle')
    expect(browser.count('[data-slot="archive-read-results"]')).toBe(0)
    browser.setViewport(360, 640)
    expect(browser.waitForValue(`document.querySelector('${search}').value`, (query: string) => query === 'Needle')).toBe('Needle')
    expect(browser.waitForValue(current, value => value === 'page')).toBe('page')
    expect(browser.count(actions)).toBe(0)
    expect(browser.count('[data-slot="task-card"]')).toBe(1)
  })

  it('closes a mobile actions menu on desktop resize without leaving a focus trap', () => {
    browser.click(actions)
    settle('[role="menuitem"]')
    browser.setViewport(1440, 900)
    browser.waitForFunction(`document.querySelector('[role="menuitem"]') === null`)
    browser.click(viewLink('archived'))
    expect(browser.waitForValue(current, value => value === 'page')).toBe('page')
  })

  for (const reduced of [false, true]) for (const density of ['comfortable', 'compact', 'ultra']) for (const theme of ['light', 'dark']) {
    it(`fits both viewports with keyboard focus and 44px mobile targets: ${theme}/${density}/${reduced ? 'reduced' : 'normal'}`, () => {
      browser.setReducedMotion(reduced)
      browser.evaluate(`document.documentElement.dataset.density = '${density}'; document.documentElement.classList.toggle('light', ${theme === 'light'})`)
      for (const width of [360, 1440]) {
        browser.setViewport(width, width === 360 ? 640 : 900)
        const bounds = waitForSettledSample(browser, `(() => {
          const header = document.querySelector('[data-route="finished"]');
          const nodes = [...header.querySelectorAll('header :is(input, button), [data-slot="hangar-read"] :is(input, button, a)')].filter(el => el.checkVisibility());
          return {
            overflow: document.documentElement.scrollWidth > innerWidth,
            controls: nodes.map(el => { const r = el.getBoundingClientRect(); return {width:r.width,height:r.height,left:r.left,right:r.right}; }),
            firstCard: document.querySelector('[data-slot="hangar-read-row"]')?.getBoundingClientRect().top
          };
        })()`) as { overflow: boolean; controls: { width: number; height: number; left: number; right: number }[]; firstCard: number }
        expect(bounds.overflow).toBe(false)
        for (const box of bounds.controls) {
          expect(box.left).toBeGreaterThanOrEqual(0)
          expect(box.right).toBeLessThanOrEqual(width)
          if (width === 360) {
            expect(box.width).toBeGreaterThanOrEqual(44)
            expect(box.height).toBeGreaterThanOrEqual(44)
          }
        }
        if (width === 360) expect(bounds.firstCard).toBeLessThan(640 - 44)
        focusWithKeyboard(browser, search)
        expect(browser.waitForValue(`document.querySelector('${search}').matches(':focus-visible')`, (focused: boolean) => focused === true)).toBe(true)
        browser.screenshot(join(artifacts, `${width}-${theme}-${density}-${reduced ? 'reduced' : 'normal'}.png`), { viewport: true })
        if (width === 360) {
          focusWithKeyboard(browser, actions)
          browser.press('Enter')
          const item = '[role="menuitem"]'
          browser.waitForFunction(`document.querySelector('${item}') !== null`)
          settle(item)
          expect(browser.evaluate(`document.activeElement.textContent`)).toContain('Archive read results')
          expect(waitForSettledSample(browser, `document.querySelector('${item}').getBoundingClientRect().height`)).toBeGreaterThanOrEqual(44)
          // The menu returns focus to its trigger one task after it unmounts (#410): wait for it.
          dismissWithEscape(browser, { content: item, focus: actions })
        }
      }
    })
  }

  it('archives matching read results through the real endpoint, with reduced motion', async () => {
    browser.setReducedMotion()
    browser.fill(search, 'done')
    focusWithKeyboard(browser, actions)
    browser.press('Enter')
    browser.press('Enter')
    browser.waitForFunction(`document.querySelector('${actions}') === null`)
    expect(browser.evaluate(`document.activeElement?.getAttribute('data-view')`)).toBe('archived')
    const first = await getJson<RunRecord[]>(`${baseUrl}/api/v1/runs`)
    expect(first.filter(run => run.archived).map(run => run.id).sort()).toEqual(['done', 'old'])
    expect(browser.evaluate(`document.querySelector('${search}').value`)).toBe('done')
    clearWithKeyboard(browser, search, `document.querySelector('${actions}') !== null`)
    browser.click(actions)
    browser.click('[role="menuitem"]')
    browser.waitForFunction(`document.querySelector('${actions}') === null`)
    const runs = await getJson<RunRecord[]>(`${baseUrl}/api/v1/runs`)
    expect(runs.filter(run => run.archived).map(run => run.id).sort()).toEqual(['cancelled', 'done', 'failed', 'old'])
    expect(runs.find(run => run.id === 'review')?.archived).toBe(false)
    browser.fill(search, 'done')
    browser.click(viewLink('archived'))
    expect(browser.waitForValue(
      `document.querySelector('[data-slot="task-card"]')?.innerText ?? null`,
      (text: string | null) => text?.includes('Needle done') === true,
    )).toContain('Needle done')
    clearWithKeyboard(browser, search, `document.querySelectorAll('[data-slot="task-card"]').length === 4`)
    expect(browser.count('[data-slot="task-card"]')).toBe(4)
    browser.screenshot(join(artifacts, 'archived-reduced-motion.png'), { viewport: true })
  })
})

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { servedRoot } from './served-project'
import { withFiniteLive } from './finite-live'
import { readSharedProjects, snapshotSharedHome, writeSharedProjects } from './workspace-registry'
import { applyContrastQaVariant, contrastQaVariants, contrastSampleExpression, restoreContrastQaDefaults, type ContrastSample } from './contrast'
/**
 * #620: the phone's top bar and project drawer, against the shared dry-run environment plus one
 * seeded second project (the way `project-rail.e2e.ts` seeds its own): a run in review, a failed
 * one and a finished one, all unread. Asserts what only a browser can: real geometry, the attention
 * badge on the menu button and the rows, the drawer's order and reach, and text contrast in both themes.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-mobile-projects-${process.pid}`
const BAR = '[data-slot="mobile-top-bar"]'
const MENU = `${BAR} button[aria-label^="Open projects"]`
const DRAWER = '[data-slot="mobile-nav-drawer"]'

let browser: AgentBrowser
let baseUrl: string
let projectId: string
let seedDir: string
let restoreHome: () => void

const OTHER = { id: 'e2e-mobile-other', name: 'e2e mobile other' }
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const record = (id: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}) => ({
  id,
  title: `mobile ${id}`,
  workflow: 'default',
  task: `mobile ${id}`,
  status,
  createdAt: ago(60 * 60_000),
  tokensUsed: 0,
  archived: false,
  steps: [],
  ...extra,
} satisfies Partial<RunRecord>)

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  projectId = await bootProjectId(baseUrl)
  restoreHome = snapshotSharedHome('config.json', 'ui-state.json')
  seedDir = mkdtempSync(join(tmpdir(), 'cezar-e2e-mobile-'))
  const otherRoot = join(seedDir, 'other')
  execFileSync('git', ['init', '-q', '-b', 'main', otherRoot], { stdio: 'ignore' })
  mkdirSync(join(otherRoot, '.ai/squawk'), { recursive: true })
  seedRuns(otherRoot, [
      record('mobile-review', RUN_STATUS.review, { finishedAt: ago(30 * 60_000) }),
      record('mobile-failed', RUN_STATUS.failed, { finishedAt: ago(20 * 60_000), error: 'boom' }),
      record('mobile-done', RUN_STATUS.done, { finishedAt: ago(10 * 60_000) }),
    ])
  const existingBoot = readSharedProjects().find((project) => project.id === projectId)
  writeSharedProjects([
    existingBoot ?? {
      id: projectId,
      root: servedRoot(),
      name: projectId,
      addedAt: '2026-07-20T00:00:00Z',
      lastOpenedAt: '2026-07-20T12:00:00Z',
      source: 'local',
    },
    { ...OTHER, root: otherRoot, addedAt: '2026-07-19T00:00:00Z', lastOpenedAt: '2026-07-19T12:00:00Z', source: 'local' },
  ])
  browser = AgentBrowser.open(sessionId)
})

afterAll(() => {
  if (browser) {
    restoreContrastQaDefaults(browser)
    browser.close()
  }
  restoreHome?.()
  if (seedDir) rmSync(seedDir, { recursive: true, force: true })
})

type Box = { left: number; top: number; right: number; bottom: number }
const overlaps = (a: Box | null, b: Box | null) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

const phoneVariants = contrastQaVariants.filter((variant) => variant.viewport.width === 360)

describe('mobile top bar and project drawer', () => {
  for (const variant of phoneVariants) {
    it(`lays out the bar and the drawer at 360x640, ${variant.theme}, ${variant.density}`, () => {
      browser.goto(`${baseUrl}/p/${projectId}/`)
      applyContrastQaVariant(browser, variant)
      // The other project's three runs arrive with the workspace runs index.
      browser.waitForFunction(`document.querySelector(${JSON.stringify(MENU)})?.getAttribute('aria-label') === 'Open projects. Elsewhere: 1 needs you, 1 failed, 1 finished'`)

      const bar = waitForSettledSample(browser, `(() => {
        const top = document.querySelector(${JSON.stringify(BAR)})
        const menu = document.querySelector(${JSON.stringify(MENU)}).getBoundingClientRect()
        const picker = top.querySelector('[data-slot="mobile-project-picker"]')?.getBoundingClientRect()
        const search = top.querySelector('[data-slot="mobile-search"]').getBoundingClientRect()
        return {
          menu: [menu.width, menu.height], picker: picker ? [picker.width, picker.height] : null,
          search: [search.width, search.height],
          overflow: document.documentElement.scrollWidth - innerWidth,
        }
      })()`) as { menu: number[]; picker: number[] | null; search: number[]; overflow: number }
      expect(bar.menu[0]).toBeGreaterThanOrEqual(44)
      expect(bar.menu[1]).toBeGreaterThanOrEqual(44)
      expect(bar.search[0]).toBeGreaterThanOrEqual(44)
      expect(bar.search[1]).toBeGreaterThanOrEqual(44)
      expect(bar.picker?.[1]).toBeGreaterThanOrEqual(44)
      expect(bar.overflow).toBeLessThanOrEqual(0)

      // The badge is the rail's: the most urgent count, then a dot for the next state, both clear
      // of the menu icon and of each other.
      const badge = waitForSettledSample(browser, `(() => {
        const menu = document.querySelector(${JSON.stringify(MENU)})
        const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
        const count = menu.querySelector('[data-slot="attention-count"]')
        const dot = menu.querySelector('[data-slot="attention-dot"]')
        return {
          count: count ? count.getAttribute('data-signal-tone') + ':' + count.textContent : null,
          dot: dot?.getAttribute('data-signal-tone') ?? null,
          counts: menu.querySelectorAll('[data-slot="attention-count"]').length,
          dots: menu.querySelectorAll('[data-slot="attention-dot"]').length,
          countBox: box(count), dotBox: box(dot), iconBox: box(menu.querySelector('svg')), menuBox: box(menu),
          picker: !!document.querySelector('[data-slot="mobile-project-picker"] [data-slot^="attention-"]') }
      })()`) as { count: string | null; dot: string | null; counts: number; dots: number; countBox: Box; dotBox: Box; iconBox: Box; menuBox: Box; picker: boolean }
      expect(badge.count).toBe('amber:1')
      expect(badge.dot).toBe('red')
      expect([badge.counts, badge.dots]).toEqual([1, 1])
      expect(badge.iconBox).not.toBeNull()
      expect(overlaps(badge.countBox, badge.dotBox), JSON.stringify(badge)).toBe(false)
      expect(overlaps(badge.countBox, badge.iconBox), JSON.stringify(badge)).toBe(false)
      expect(overlaps(badge.dotBox, badge.iconBox), JSON.stringify(badge)).toBe(false)
      for (const part of [badge.countBox, badge.dotBox]) {
        expect(part.left, JSON.stringify(badge)).toBeGreaterThanOrEqual(badge.menuBox.left)
        expect(part.right, JSON.stringify(badge)).toBeLessThanOrEqual(badge.menuBox.right)
        expect(part.top, JSON.stringify(badge)).toBeGreaterThanOrEqual(badge.menuBox.top)
        expect(part.bottom, JSON.stringify(badge)).toBeLessThanOrEqual(badge.menuBox.bottom)
      }
      // No count on the project button, ever.
      expect(badge.picker).toBe(false)

      browser.click(MENU)
      browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)})?.getBoundingClientRect().x === 0`)
      const drawer = waitForSettledSample(browser, `(() => {
        const root = document.querySelector(${JSON.stringify(DRAWER)})
        const rect = (selector) => root.querySelector(selector)?.getBoundingClientRect()
        const order = [...root.querySelectorAll('[data-slot="drawer-identity"], [data-slot="drawer-projects"], [data-slot="sidebar-content"], [data-slot="drawer-global"]')]
          .map((node) => node.getAttribute('data-slot'))
        const rows = [...root.querySelectorAll('[data-slot="drawer-project"]')].map((row) => row.getBoundingClientRect().height)
        const global = rect('[data-slot="drawer-global"]')
        const close = rect('button[aria-label="Close menu"]')
        return {
          order, rows, current: root.querySelectorAll('[data-slot="drawer-project"][aria-current="page"]').length,
          globalBottom: global.bottom, viewport: innerHeight,
          close: [close.width, close.height, close.right <= root.getBoundingClientRect().right],
          globalRows: [...root.querySelectorAll('[data-slot="drawer-global"] a, [data-slot="drawer-global"] button')].map((row) => [row.getAttribute('data-slot'), row.getBoundingClientRect().height]),
        }
      })()`) as { order: string[]; rows: number[]; current: number; globalBottom: number; viewport: number; close: [number, number, boolean]; globalRows: [string, number][] }
      // The drawer is projects only since #621: no `sidebar-content` (nav, quick list, New task) between them.
      expect(drawer.order).toEqual(['drawer-identity', 'drawer-projects', 'drawer-global'])
      expect(drawer.rows.length).toBe(2)
      for (const height of drawer.rows) expect(height).toBeGreaterThanOrEqual(44)
      expect(drawer.current).toBe(1)
      expect(drawer.globalBottom).toBeLessThanOrEqual(drawer.viewport)
      expect(drawer.close[0]).toBeGreaterThanOrEqual(44)
      expect(drawer.close[1]).toBeGreaterThanOrEqual(44)
      expect(drawer.close[2]).toBe(true)
      for (const [slot, height] of drawer.globalRows) expect(height, slot).toBeGreaterThanOrEqual(44)

      const other = browser.evaluate(`(() => {
        const row = document.querySelector('${DRAWER} [data-slot="drawer-project"][data-project-id="${OTHER.id}"]')
        return { state: row.querySelector('[data-slot="drawer-project-state"]').textContent,
          badge: [...row.querySelectorAll('[data-slot="attention-count"], [data-slot="attention-dot"]')].map((el) => el.getAttribute('data-slot') + ':' + el.getAttribute('data-signal-tone')),
          words: [...row.querySelectorAll('[data-tone]')].map((el) => el.getAttribute('data-tone') + ':' + getComputedStyle(el).color) }
      })()`) as { state: string; badge: string[]; words: string[] }
      expect(other.state).toBe('1 needs you·1 failed·1 finished')
      expect(other.badge).toEqual(['attention-count:amber', 'attention-dot:red'])
      expect(new Set(other.words.map((word) => word.split(':')[1])).size).toBe(3)

      // Text on the drawer's own surfaces: the section label and the current row's name.
      for (const [target, state] of [
        ['#drawer-projects-label', 'section label'],
        ['[data-slot="drawer-project"][aria-current="page"] span.font-semibold', 'current project name'],
        // #711: the selected row's state line, which `--soft-foreground` missed at 4.45 / 4.25:1.
        ['[data-slot="drawer-project"][aria-current="page"] [data-slot="drawer-project-state"]', 'current project state'],
        [`[data-slot="drawer-project"][data-project-id="${OTHER.id}"] [data-tone="red"]`, 'red state word'],
        [`[data-slot="drawer-project"][data-project-id="${OTHER.id}"] [data-tone="amber"]`, 'amber state word'],
      ] as const) {
        const sample = browser.evaluate(contrastSampleExpression(target)) as ContrastSample
        expect(sample.ratio, `${variant.id} ${state} ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(4.5)
      }
      browser.screenshot(`${artifactsDir}/mobile-projects-drawer-${variant.theme}.png`)

      browser.click(`${DRAWER} button[aria-label="Close menu"]`)
      browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)}) === null`)
    })
  }
})

/** A tool hint as the page shows it: a leading "install" capitalised, and each backticked
 *  command as a code chip whose text has no backticks. */
const shownHint = (hint: string | undefined) => !hint ? null : hint.replace(/^install\b/, 'Install').replace(/`([^`]+)`/g, '$1')

describe('phone Tools page (#621 follow-up)', () => {
  for (const variant of phoneVariants.filter((v) => v.density !== 'ultra')) {
    it(`reaches /tools from the drawer with status dots and the settings link, ${variant.theme}`, async () => {
      // One real probe answer with the last tool turned into a missing one, so the hint and
      // "Set up" have something to render whatever this machine has installed.
      const health = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as { checks: Array<Record<string, unknown>>; capabilities: Record<string, unknown> }
      // The live SharedWorker would push the real health snapshot over its socket and replace this
      // fixture in the query cache; `withFiniteLive` keeps every health read on the routed fixture.
      const missing = health.checks.length - 1
      health.checks[missing] = { name: health.checks[missing]!.name, available: false, hint: 'Install it and reload the cockpit.' }
      browser.routeJson('**/api/v1/health', health)
      try {
        await withFiniteLive(browser, () => {
          browser.goto(`${baseUrl}/p/${projectId}/`)
          applyContrastQaVariant(browser, variant)
          browser.waitForFunction(`document.querySelector(${JSON.stringify(MENU)}) !== null`)
          browser.click(MENU)
          // The drawer slides in: tap only once it has come to rest, or the tap lands on the overlay.
          browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)})?.getBoundingClientRect().left === 0`)
          browser.click(`${DRAWER} [data-slot="drawer-tools"]`)
          browser.waitForFunction(`document.querySelector(${JSON.stringify(DRAWER)}) === null && document.querySelector('[data-route="workspace-tools"] [data-slot="tool-row"]') !== null`)
          // Bring the section under the top bar.
          browser.evaluate(`document.querySelector('#tools-heading').scrollIntoView({ block: 'start' })`)
          browser.waitForFunction(`document.querySelector('[data-slot="tools-settings"]').getBoundingClientRect().top < 200`)

          const page = waitForSettledSample(browser, `(() => {
            const rows = [...document.querySelectorAll('[data-route="workspace-tools"] [data-slot="tool-row"]')]
            return {
              rows: rows.map((row) => ({ available: row.getAttribute('data-available'), tone: row.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone'), state: row.querySelector('dd > span')?.textContent, hint: row.querySelector('[data-slot="tool-hint"]')?.textContent ?? null, setup: row.querySelector('[data-slot="tool-setup"]')?.getBoundingClientRect().height ?? null })),
              settings: document.querySelector('[data-slot="tools-settings"]')?.getBoundingClientRect().height,
              overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            }
          })()`) as { rows: Array<{ available: string; tone: string; state: string; hint: string | null; setup: number | null }>; settings: number; overflow: boolean }
          expect(page.rows.length).toBe(health.checks.length)
          // Compare against the routed payload, not a fixed count: a CI runner may lack other tools too.
          page.rows.forEach((row, index) => {
            const check = health.checks[index]!
            const dryRun = typeof check.version === 'string' && /DRY_RUN=1\b/.test(check.version)
            if (row.available === 'true') {
              const expected = dryRun ? ['neutral', 'Simulated', null] : ['success', 'Installed', null]
              expect([row.tone, row.state, row.setup]).toEqual(expected)
            } else {
              const expectedTone = check.name === 'git' ? 'danger' : 'neutral'
              expect([row.tone, row.state, row.hint]).toEqual([expectedTone, 'Not installed', shownHint(check.hint as string | undefined)])
            }
          })
          expect(page.rows[missing]!.hint).toBe('Install it and reload the cockpit.')
          expect(page.rows.filter((row) => row.setup !== null)).toHaveLength(health.checks.filter((check) => check.available !== true).length)
          expect(page.rows.find((row) => row.setup !== null)!.setup).toBeGreaterThanOrEqual(44)
          expect(page.settings).toBeGreaterThanOrEqual(44)
          expect(page.overflow).toBe(false)

          browser.click('[data-slot="tools-settings"]')
          // Tool settings is the global Agents page, outside every project.
          browser.waitForFunction(`location.pathname === '/settings/global/agents' && document.querySelector('[data-route="settings-global-agents"]') !== null`)
        })
      } finally {
        browser.unroute('**/api/v1/health')
      }
    })
  }
})

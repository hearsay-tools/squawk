import { resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
import { AgentBrowser } from './agent-browser'
import { withFiniteLive } from './finite-live'
import { closeSheet, GROUND_SHEET, groundRow, openGroundSheet, openSwitchSheet, SWITCH_SHEET, waitForSheetGone } from './phone-sheets.testkit'
import { startProjectsFixture, type ProjectsFixture } from './projects-fixture'
import { applyContrastQaVariant, contrastQaVariants, contrastSampleExpression, restoreContrastQaDefaults, type ContrastSample } from './contrast'
/**
 * #620: the phone's top bar, its two sheets and the pushed bar, against its own dry-run server.
 * The open project has two tasks that wait. The second project has a run in review, a failed one
 * and a finished one, all unread. Asserts what only a browser can: real geometry, the counts, the
 * order and reach of the project switch, and text contrast in both themes.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-mobile-projects-${process.pid}`
const BAR = '[data-slot="mobile-top-bar"]'
const TAB_BAR = '[data-slot="mobile-tab-bar"]'
const ELSEWHERE = `${BAR} [data-slot="elsewhere-chip"]`
const ELSEWHERE_WORDS = '1 task in other projects needs you, 1 failed, 1 finished results unread in other projects'

let browser: AgentBrowser
let baseUrl: string
let projectId: string
let fixture: ProjectsFixture | undefined

const OTHER = { id: 'e2e-mobile-other', name: 'e2e mobile other' }
/** A task of the open project that waits; `mobile-waits` is the other one. */
const OPEN_TASK = 'mobile-open'
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
/** The age reads `2d` for the next 24 hours, so it cannot change while the file runs. */
const STABLE_AGE_MS = 2 * 86_400_000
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
  fixture = await startProjectsFixture('cezar-e2e-mobile-', [{ ...OTHER, lastOpenedAt: '2026-07-19T12:00:00Z' }],
    (rootOf) => {
      seedRuns(rootOf('boot'), [
        record(OPEN_TASK, RUN_STATUS.review, { title: 'Make the receipt parser faster', finishedAt: ago(12 * 60_000) }),
        record('mobile-waits', RUN_STATUS.review, { title: 'Fix the flaky address validator test', createdAt: ago(STABLE_AGE_MS), finishedAt: ago(STABLE_AGE_MS) }),
      ])
      seedRuns(rootOf(OTHER.id), [
        record('mobile-review', RUN_STATUS.review, { finishedAt: ago(30 * 60_000) }),
        record('mobile-failed', RUN_STATUS.failed, { finishedAt: ago(20 * 60_000), error: 'boom' }),
        record('mobile-done', RUN_STATUS.done, { finishedAt: ago(10 * 60_000) }),
      ])
    })
  ;({ baseUrl, bootProject: projectId } = fixture)
  browser = AgentBrowser.open(sessionId)
})

afterAll(async () => {
  if (browser) {
    restoreContrastQaDefaults(browser)
    browser.close()
  }
  await fixture?.stop()
})

const phoneVariants = contrastQaVariants.filter((variant) => variant.viewport.width === 360)

/** Open the project and wait until the workspace runs index has answered for the other one. */
function openProject(path = '/'): void {
  browser.goto(`${baseUrl}/p/${projectId}${path}`)
  browser.waitForFunction(`document.querySelector(${JSON.stringify(ELSEWHERE)})?.getAttribute('aria-label') === ${JSON.stringify(ELSEWHERE_WORDS)}`)
}

describe('mobile top bar and project switch', () => {
  for (const variant of phoneVariants) {
    it(`lays out the bar and the project switch at 360x640, ${variant.theme}, ${variant.density}`, () => {
      browser.setViewport(variant.viewport.width, variant.viewport.height)
      openProject()
      applyContrastQaVariant(browser, variant)

      const bar = waitForSettledSample(browser, `(() => {
        const top = document.querySelector(${JSON.stringify(BAR)})
        const parts = ['project-switch-button', 'elsewhere-chip', 'bar-search'].map((slot) => '[data-slot="' + slot + '"]').concat('[data-bar-item="new-task"]')
          .map((selector) => ({ selector, box: top.querySelector(selector).getBoundingClientRect() }))
        return {
          small: parts.filter(({ box }) => box.width < 44 || box.height < 44).map(({ selector }) => selector),
          misplaced: parts.filter(({ box }, i) => box.left < (i === 0 ? 0 : parts[i - 1].box.right) || box.right > innerWidth).map(({ selector }) => selector),
          chip: top.querySelector('[data-slot="elsewhere-chip"]').innerText.replace(/\\s+/g, ' ').trim(),
          name: top.querySelector('[data-slot="project-switch-name"]').textContent,
          overflow: document.documentElement.scrollWidth - innerWidth,
        }
      })()`) as { small: string[]; misplaced: string[]; chip: string; name: string; overflow: number }
      expect(bar).toMatchObject({ small: [], misplaced: [], name: 'boot' })
      // The counts, without the word "elsewhere".
      expect(bar.chip).toBe('1 1 1')
      expect(bar.overflow).toBeLessThanOrEqual(0)

      openSwitchSheet(browser)
      const row = (id: string) => `${SWITCH_SHEET} [data-slot="switch-host"] [data-slot="switch-project"][data-project-id="${id}"]`
      const sheet = waitForSettledSample(browser, `(() => {
        const root = document.querySelector(${JSON.stringify(SWITCH_SHEET)})
        const links = [...root.querySelectorAll('[data-slot="switch-link"]')]
        const footer = [...root.querySelectorAll('[data-slot="project-switch-panel"] > :last-child :is(a, button)')]
        return {
          order: [...root.querySelectorAll('[data-slot="switch-project"], [data-slot="switch-all-projects"]')].map((el) => el.dataset.projectId ?? 'all'),
          current: links.filter((link) => link.getAttribute('aria-current') === 'page').length,
          footer: footer.map((el) => el.textContent.trim()),
          small: [...links, ...footer].filter((el) => el.getBoundingClientRect().height < 44).map((el) => el.textContent),
          footerBottom: footer[0].getBoundingClientRect().bottom, viewport: innerHeight,
        }
      })()`) as { order: string[]; current: number; footer: string[]; small: string[]; footerBottom: number; viewport: number }
      expect(sheet).toMatchObject({ order: [OTHER.id, OTHER.id, projectId, OTHER.id, 'all'], current: 1, footer: ['Add project', 'Manage hosts'], small: [] })
      expect(sheet.footerBottom).toBeLessThanOrEqual(sheet.viewport)

      const counts = browser.evaluate(`[...document.querySelectorAll('${row(OTHER.id)} [data-slot="elsewhere-counts"] > span')].map((el) => el.textContent + ' ' + getComputedStyle(el).color)`) as string[]
      expect(counts.map((count) => count.split(' ')[0])).toEqual(['1', '1', '1'])
      expect(new Set(counts).size).toBe(3)

      // Text on the sheet's own surfaces, the muted second line of the selected row included (#711).
      for (const [target, state] of [
        [`${SWITCH_SHEET} [data-slot="switch-host"] > div`, 'host heading'],
        [`${row(projectId)} span.font-semibold.truncate`, 'current project name'],
        [`${row(projectId)} span.text-soft-foreground`, 'current project state'],
        [`${row(OTHER.id)} [data-slot="elsewhere-counts"] > span:first-child`, 'needs you count'],
        [`${row(OTHER.id)} [data-slot="elsewhere-counts"] > span:nth-child(2)`, 'failed count'],
        [`${row(OTHER.id)} [data-slot="elsewhere-counts"] > span:last-child`, 'finished count'],
      ] as const) {
        const sample = browser.evaluate(contrastSampleExpression(target)) as ContrastSample
        expect(sample.ratio, `${variant.id} ${state} ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(4.5)
      }
      closeSheet(browser, SWITCH_SHEET)
    })
  }
})

describe('the phone shell at 390×844', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`agrees on its counts, and has pictures of the bar, both sheets and the pushed bar, ${theme}`, () => {
      browser.setViewport(390, 844)
      openProject('/needs-you')
      browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
      openProject('/needs-you')
      const picture = (name: string) => browser.screenshot(`${artifactsDir}/phone-shell-${name}-${theme}.png`, { viewport: true })
      // Two tasks wait, with one decision each: the tab and the row of the open project say so.
      expect(browser.waitForValue(`document.querySelector('${TAB_BAR} [data-tab="/needs-you"]')?.getAttribute('aria-label')`, (words: string | null) => words !== null)).toBe('Tower, 2 decisions wait, the oldest for 2 days')
      picture('list')

      openSwitchSheet(browser)
      const row = `${SWITCH_SHEET} [data-slot="switch-project"][data-project-id="${projectId}"]`
      expect(browser.waitForValue(`[document.querySelector('${row} [data-slot="elsewhere-counts"]')?.textContent, document.querySelector('${row} [data-slot="switch-age"]')?.textContent]`)).toEqual(['2', '2d'])
      // The branch is whole: it ends before the place where the line would draw its ellipsis.
      expect(browser.waitForValue(`(() => {
        const branch = document.querySelector('${row} [data-slot="switch-branch"]')
        if (!branch) return null
        const line = branch.closest('.truncate').getBoundingClientRect(), box = branch.getBoundingClientRect()
        return { text: branch.textContent, whole: box.width > 0 && box.left >= line.left && box.right + 16 <= line.right }
      })()`)).toEqual({ text: 'main', whole: true })
      picture('switch')
      closeSheet(browser, SWITCH_SHEET)

      openGroundSheet(browser)
      picture('ground')
      closeSheet(browser, GROUND_SHEET)

      // The task on the screen waits too, and is not counted.
      browser.goto(`${baseUrl}/p/${projectId}/tasks/${OPEN_TASK}`)
      const chip = `${BAR} [data-slot="others-waiting"]`
      const facts = browser.waitForValue(`(() => {
        const chip = document.querySelector('${chip}')
        if (!chip || !document.querySelector('${BAR} [data-slot="mobile-run-title"]')) return null
        const box = chip.getBoundingClientRect()
        return { words: chip.getAttribute('aria-label'), text: chip.textContent, diamond: chip.querySelector('[data-glyph="diamond"]') !== null, big: box.width >= 44 && box.height >= 44, tabs: document.querySelectorAll('${TAB_BAR}').length, overflow: document.documentElement.scrollWidth > innerWidth }
      })()`)
      expect(facts).toEqual({ words: '1 other task needs you: open Tower', text: '1', diamond: true, big: true, tabs: 0, overflow: false })
      waitForSettledSample(browser, `document.querySelector('${chip}') !== null`)
      picture('pushed')
      browser.click(chip)
      browser.waitForFunction(`location.pathname === '/p/${projectId}/needs-you' && document.querySelector('${TAB_BAR}') !== null`)
    })
  }
})

/** A tool hint as the page shows it: a leading "install" capitalised, and each backticked
 *  command as a code chip whose text has no backticks. */
const shownHint = (hint: string | undefined) => !hint ? null : hint.replace(/^install\b/, 'Install').replace(/`([^`]+)`/g, '$1')

describe('phone Tools page (#621 follow-up)', () => {
  for (const variant of phoneVariants.filter((v) => v.density !== 'ultra')) {
    it(`reaches /tools from Ground with status dots and the settings link, ${variant.theme}`, async () => {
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
          openGroundSheet(browser)
          browser.click(groundRow('/tools'))
          waitForSheetGone(browser, GROUND_SHEET)
          browser.waitForFunction(`document.querySelector('[data-route="workspace-tools"] [data-slot="tool-row"]') !== null`)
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

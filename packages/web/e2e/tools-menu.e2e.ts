import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'

import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { pathShown } from './route-shown'
import { waitForSettledSample } from './visual-ready'
import { withFiniteLive } from './finite-live'
import { closeGroundMenu, goToGround, GROUND_MENU, groundItem, openGroundMenu, waitForHealth } from './desktop-bar.testkit'

/**
 * The Tools row of Ground and the Tools page (Step 4.2) against the shared dev env — a real `/api/v1/health` probing this
 * machine's actual toolchain. Nothing here hardcodes a tool name: the suite fetches the health
 * answer from Node (as smoke.e2e.ts does — `eval` cannot await) and asserts the page renders
 * exactly that, whatever this machine happens to have installed.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const runId = `e2e-tools-${process.pid}`

type Health = {
  version: string
  defaultRunner: string
  checks: Array<{ name: string; available: boolean; version?: string; hint?: string }>
}

/** The agent CLIs among `checks[]` — `gh` and `git` are rows too, but neither runs a task. Read
 *  from the server's `GET /api/v1/runners` in `beforeAll`. */
let runnerIds = new Set<string>()

/** Where a missing tool's row links: a runner to its card on global Settings → Agents, `git` and
 *  `gh` to their install guides (Agents has no card for them), any other tool nowhere. */
function expectedRecovery(name: string): string | null {
  if (runnerIds.has(name)) return `/settings/global/agents#agent-${name}`
  if (name === 'git') return 'https://git-scm.com/downloads'
  if (name === 'gh') return 'https://cli.github.com/'
  return null
}

/** What (if anything) puts the warning dot on the Tools row, derived from the live health answer the
 *  same way `toolsBlocker()` derives it: the dot is amber only when cez cannot start a task at all,
 *  not merely because an optional tool is absent. */
function blockerFor(health: Health): string | null {
  const runners = health.checks.filter((check) => runnerIds.has(check.name))
  if (runners.length > 0 && !runners.some((check) => check.available)) {
    return 'no agent CLI found — install one to run tasks'
  }
  const preferred = runners.find((check) => check.name === health.defaultRunner)
  if (preferred && !preferred.available) return `default runner (${health.defaultRunner}) not found`
  return null
}

let browser: AgentBrowser
let baseUrl: string
let health: Health
let bootProject: string

/** A flat route target under this server's own project prefix (multi-project spec, step 3.2):
 *  every project link is scoped. */
const scoped = (path: string) => `/p/${bootProject}${path}`

const PAGE = '[data-route="workspace-tools"]'

/** Holds every `/health` answer in the page until the test calls `answerHealth()`. */
const HOLD_HEALTH = `
  const fetchNow = window.fetch.bind(window)
  const answered = new Promise(resolve => { window.answerHealth = () => resolve() })
  window.fetch = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : input, location.href).pathname === '/api/v1/health') await answered
    return fetchNow(input, init)
  }`

const SECTION_BUTTONS = {
  newProject: `${PAGE} [data-action="new-project"]`,
  browsePlugins: `${PAGE} [data-slot="tools-plugins"]`,
}

type ToolsLayout = { tools: string[]; tops: number[] }

/** The tools listed, and where the buttons below them are; null until those buttons are drawn. */
const TOOLS_LAYOUT = `(() => {
  const tools = [...document.querySelectorAll('${PAGE} [data-tool]')].map(row => row.dataset.tool)
  const checkout = document.querySelector('${PAGE} [data-slot="projects-checkout"] [data-slot="path"]')
  const buttons = ${JSON.stringify(Object.values(SECTION_BUTTONS))}.map(selector => document.querySelector(selector))
  return checkout && buttons.every(Boolean) ? { tools, tops: buttons.map(button => button.getBoundingClientRect().top) } : null
})()`

/** Reads the layout on every frame and keeps each new set of button positions in `window.toolsFrames`. */
const RECORD_FRAMES = `(() => {
  const recorded = window.toolsFrames = { count: 0, tops: [] }
  const read = () => {
    const tops = ${TOOLS_LAYOUT}?.tops ?? null
    if (JSON.stringify(tops) !== JSON.stringify(recorded.tops.at(-1))) recorded.tops.push(tops)
    recorded.count += 1
    requestAnimationFrame(read)
  }
  requestAnimationFrame(read)
})()`

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  health = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as Health
  const registered = (await fetch(`${baseUrl}/api/v1/runners`).then((r) => r.json())) as RunnersResponse
  runnerIds = new Set(registered.runners.map((entry) => entry.id))
  bootProject = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(runId)
  browser.setViewport(1440, 900)
})

afterAll(() => {
  browser?.close()
})

describe('tools', () => {
  beforeAll(() => {
    browser.goto(baseUrl + scoped('/'))
    // The warning dot and the version are data-driven: they wait for the health answer.
    waitForHealth(browser)
  })

  it('summarizes the health answer on the Tools row of Ground', async () => {
    // Read health at assertion time: an earlier spec may have mutated defaultRunner in memory.
    const live = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as Health
    expect(live.checks.length).toBeGreaterThan(0)

    const blocker = blockerFor(live)
    openGroundMenu(browser)
    expect(browser.text(`${GROUND_MENU} [data-slot="version-chip"]`)).toBe(`v${live.version}`)
    const row = browser.evaluate(`(() => {
      const row = document.querySelector('${groundItem('/tools')}')
      return { title: row.getAttribute('title'), tone: row.querySelector('[data-slot="ground-tools-dot"]')?.dataset.tone ?? null }
    })()`)
    // The dot shows only for a task-blocking condition. A missing optional tool does not set it.
    expect(row).toEqual({ title: blocker, tone: blocker ? 'pending' : null })
    closeGroundMenu(browser)
  })

  it('opens a page listing exactly the tools /api/v1/health reports', () => {
    goToGround(browser, '/tools')
    browser.waitForFunction(`document.querySelectorAll('${PAGE} [data-slot="tool-row"]').length === ${health.checks.length}`)

    const rows = browser.evaluate(`[...document.querySelectorAll('${PAGE} [data-slot="tool-row"]')].map((row) => ({
      name: row.dataset.tool,
      available: row.dataset.available,
      state: row.querySelector('dd > span')?.textContent ?? null,
      line: row.querySelector('dd')?.textContent ?? null,
      dryRun: row.querySelector('[data-slot="tool-dry-run"]')?.textContent ?? null,
      dryRunTitle: row.querySelector('[data-slot="tool-dry-run"]')?.getAttribute('title') ?? null,
      hint: row.querySelector('[data-slot="tool-hint"]')?.textContent ?? null,
      setupHref: row.querySelector('[data-slot="tool-setup"]')?.getAttribute('href') ?? null,
    }))`) as Array<{
      name: string
      available: string
      state: string | null
      line: string | null
      dryRun: string | null
      dryRunTitle: string | null
      hint: string | null
      setupHref: string | null
    }>

    // The same names, in the same order, and none the server did not send.
    expect(rows.map((r) => r.name)).toEqual(health.checks.map((c) => c.name))

    for (const check of health.checks) {
      const row = rows.find((r) => r.name === check.name)
      expect(row?.available).toBe(String(check.available))
      if (check.available) {
        if (check.version && /\bHSQ_DRY_RUN\b/.test(check.version)) {
          expect(row?.dryRun).toBe('Dry run')
          expect(row?.dryRunTitle).toBe(check.version)
        } else {
          expect(row?.line).toBe(check.version ? `Installed· ${check.version}` : 'Installed')
        }
        expect(row?.setupHref).toBeNull()
      } else {
        expect(row?.state).toBe('Not installed')
        // The page draws backticked commands as code and capitalizes "install".
        if (check.hint) expect(row?.hint?.toLowerCase()).toBe(check.hint.replaceAll('`', '').toLowerCase())
        expect(row?.setupHref).toBe(expectedRecovery(check.name))
      }
    }

    browser.screenshot(`${artifactsDir}/tools-page.png`)
  })

  for (const [width, height] of [[1440, 900], [360, 780]] as const) {
    it(`keeps the sections below the tools in place when the probes answer, ${width}px`, async () => {
      const checks = health.checks.map(({ name }) => ({ name, available: true, version: '1.0' }))
      browser.routeJson('**/api/v1/health', { ...health, checks, forge: { kind: 'github', available: true } })
      try {
        browser.setViewport(width, height)
        await withFiniteLive(browser, () => {
          browser.goto(`${baseUrl}/tools`)
          const pending = waitForSettledSample<ToolsLayout>(browser, TOOLS_LAYOUT)
          browser.recordLayout('pending', SECTION_BUTTONS)
          browser.screenshot(`${artifactsDir}/tools-page-pending-${width}.png`)
          browser.evaluate(RECORD_FRAMES)
          browser.waitForFunction('window.toolsFrames.count > 1')
          browser.evaluate('window.answerHealth()')
          browser.waitForFunction(`document.querySelector('${PAGE} [data-slot="tool-row"]') !== null`)
          const answered = waitForSettledSample<ToolsLayout>(browser, TOOLS_LAYOUT)
          browser.recordLayout('answered', SECTION_BUTTONS)
          expect(browser.evaluate('window.toolsFrames.tops')).toEqual([pending.tops])
          expect(answered.tools).toEqual(pending.tools)
          browser.screenshot(`${artifactsDir}/tools-page-answered-${width}.png`)
        }, HOLD_HEALTH)
      } finally {
        browser.unroute('**/api/v1/health')
      }
    })
  }

  it('routes the Tool settings link of the Tools page to global Settings → Agents', () => {
    goToGround(browser, '/tools')
    const link = `${PAGE} [data-slot="tools-settings"]`
    browser.waitForFunction(`document.querySelector('${link}') !== null`)
    expect(browser.evaluate(`document.querySelector('${link}').getAttribute('href')`)).toBe('/settings/global/agents')

    browser.click(link)
    pathShown(browser, `/settings/global/agents`)
    browser.waitForFunction(`document.querySelector('[data-route="settings-global-agents"]') !== null`)
  })
})

import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS, STEP_STATUS, STEP_KIND } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
// fixture-server starts: 1

// A sidebar row's meta line truncates with an ellipsis, and Chromium keeps hit-testing a reference
// chip the ellipsis hid. A click on the blank space right of the `…` opened that hidden reference
// instead of the task's session. Since #922 the reference list fits itself into the line: what
// does not fit moves behind the +N button as a real link, so no reference is hidden by CSS any
// more. Real CSS and a real pointer: jsdom has neither layout nor paint.
const id = 'ellipsis-row'
const row = `[data-slot="task-row"][data-run-id="${id}"]`
const meta = `${row} [data-slot="task-row-meta"]`
const oscillationId = 'overflow-oscillation'
const oscillationRow = `[data-slot="task-row"][data-run-id="${oscillationId}"]`
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const originalArgs = process.env.AGENT_BROWSER_ARGS
let browser: AgentBrowser
let server: ChildProcess
let root: string
let base: string
let project: string

beforeAll(async () => {
  // References are links only where the pointer can hover (#617 01b). Headless Linux Chrome
  // reports a primary pointer that cannot, which would render them as inert text.
  process.env.AGENT_BROWSER_ARGS = [originalArgs, '--blink-settings=primaryHoverType=2'].filter(Boolean).join(',')
  root = mkdtempSync(join(tmpdir(), 'cez-ellipsis-click-'))
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  const finished = new Date(Date.now() - 60 * 60_000).toISOString()
  // Three references with long numbers: wider than the default 264px column's meta line.
  seedRuns(root, [
    ({
      id, title: 'Designing remote MCP operations', task: 'Designing remote MCP operations', workflow: 'quick-task',
      runner: 'claude', status: RUN_STATUS.failed, createdAt: finished, finishedAt: finished, tokensUsed: 0, archived: false, pinned: true,
      pullRequestUrl: 'https://github.com/o/r/pull/47240001',
      referencedPullRequestUrl: 'https://github.com/o/r/pull/47120002',
      referencedIssueUrl: 'https://github.com/o/r/issues/46390003',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent, status: STEP_STATUS.failed, iterations: 1, tokensUsed: 0, sessionId: 'ellipsis-fixture' }],
    } satisfies Partial<RunRecord>),
    ({
      id: oscillationId, title: 'deepening cockpit-place modules', task: 'deepening cockpit-place modules', workflow: 'quick-task',
      runner: 'claude', status: RUN_STATUS.done, createdAt: finished, finishedAt: finished, tokensUsed: 0, archived: false, pinned: true,
      diffStat: { adds: 2581, dels: 1932, files: 40 },
      pullRequests: Array.from({ length: 12 }, (_, index) => ({
        number: 5597 - index,
        url: `https://github.com/o/r/pull/${5597 - index}`,
        source: 'created' as const,
      })),
      cards: [{
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'manual',
        authority: 'supervisor',
        blocking: true,
        notify: 'while-open',
        phase: CARD_OPEN,
        title: 'Review rollout',
        payload: {},
        createdAt: finished,
        updatedAt: finished,
        createdByRunId: oscillationId,
      }],
      steps: [],
    } satisfies Partial<RunRecord>),
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`sidebar-ellipsis-click-${process.pid}`)
  browser.setViewport(1440, 900)
}, 90_000)

afterAll(async () => {
  browser?.close()
  if (originalArgs === undefined) delete process.env.AGENT_BROWSER_ARGS
  else process.env.AGENT_BROWSER_ARGS = originalArgs
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('sidebar meta line fitting', () => {
  it('fits its references without hiding any: the rest sit behind +N as real links', () => {
    browser.goto(`${base}/p/${project}`)
    // Settled, not first truth: the web font changes every width on the line, and the marks follow
    // it a ResizeObserver callback later.
    const point = waitForSettledSample<{ hover: boolean; fits: boolean; hit: string | null; firstChip: string | null; hidden: string[] }>(browser, `(() => {
      const line = document.querySelector(${JSON.stringify(meta)})
      const chip = line?.querySelector('[data-slot="pr-chip"]')
      const overflow = document.querySelector(${JSON.stringify(`${row} [data-slot="reference-overflow"]`)})
      if (!line || !chip || !overflow) return null
      const box = line.getBoundingClientRect(), first = chip.getBoundingClientRect()
      const x = Math.round(box.right - 2), y = Math.round(box.top + box.height / 2)
      const at = (px, py) => document.elementFromPoint(px, py)?.closest('a')?.getAttribute('href') ?? null
      const hidden = [...line.querySelectorAll(':scope > [data-ellipsis-hidden]')].map((el) => el.getAttribute('href') ?? el.textContent)
      return { hover: matchMedia('(hover: hover)').matches, fits: line.scrollWidth <= line.clientWidth, hit: at(x, y), firstChip: at(first.left + first.width / 2, first.top + first.height / 2), hidden }
    })()`, undefined, meta)
    expect(point.hover, 'references are links only under a hover-capable pointer').toBe(true)
    // The fitter keeps the whole reference line inside the column: no CSS ellipsis engages, so
    // nothing is hidden-but-hit-testable. If this fails, a reference fell out of the fit again.
    expect(point.fits, `marked hidden: ${point.hidden.join(', ')}`).toBe(true)
    expect(point.hidden).toEqual([])
    // The reference the line still paints stays a link. The line ends where the +N button and
    // the row actions start, so its right edge is free space or that painted reference, never
    // a reference nobody can see.
    expect(point.firstChip).toBe('https://github.com/o/r/pull/47240001')
    expect([null, point.firstChip]).toContain(point.hit)
    // The references the line could not fit stay reachable: the +N popover lists every one.
    browser.click(`${row} [data-slot="reference-overflow"]`)
    const destinations = browser.waitForValue<string[]>(`(() => {
      const list = document.querySelector('[data-slot="reference-overflow-list"]')
      return list ? [...list.querySelectorAll('a')].map(a => a.getAttribute('href')) : null
    })()`)
    expect(destinations).toEqual(['https://github.com/o/r/pull/47240001', 'https://github.com/o/r/pull/47120002', 'https://github.com/o/r/issues/46390003'])
  }, 60_000)

  it('does not flicker between +10 and +11 at the sidebar width where the two-chip fit boundary sits', () => {
    try {
      browser.goto(`${base}/p/${project}`)
      browser.waitForFunction(`document.querySelector(${JSON.stringify(oscillationRow)}) !== null`)
      browser.evaluate(`localStorage.setItem('cez-sidebar-width', '420')`)
      browser.goto(`${base}/p/${project}`)
      const wide = waitForSettledSample<{ overflow: string; chips: number; slack: number }>(browser, `(() => {
        const target = document.querySelector(${JSON.stringify(oscillationRow)})
        const line = target?.querySelector('[data-slot="task-row-meta"]')
        const list = line?.querySelector('[data-slot="reference-list"]')
        const overflow = target?.querySelector('[data-slot="reference-overflow"]')
        const chips = target?.querySelectorAll('[data-slot="pr-chip"]').length ?? 0
        if (!line || !list || !overflow || chips !== 2) return null
        return {
          overflow: overflow.textContent ?? '',
          chips,
          slack: line.getBoundingClientRect().right - list.getBoundingClientRect().right,
        }
      })()`, undefined, oscillationRow)
      expect(wide.overflow).toBe('+10')
      expect(wide.chips).toBe(2)

      // Place the sidebar right inside the boundary where 2 chips + `+10` overflows by ~1.5px,
      // while 2 chips + the narrower `+11` would have fit.
      const boundaryWidth = Math.max(369, Math.min(419, Math.floor(420 - wide.slack) - 1))
      browser.evaluate(`localStorage.setItem('cez-sidebar-width', '${boundaryWidth}')`)
      browser.goto(`${base}/p/${project}`)
      const settled = waitForSettledSample<{ chips: string[]; overflow: string }>(browser, `(() => {
        const target = document.querySelector(${JSON.stringify(oscillationRow)})
        const overflow = target?.querySelector('[data-slot="reference-overflow"]')
        if (!target || !overflow) return null
        return {
          chips: [...target.querySelectorAll('[data-slot="pr-chip"]')].map((chip) => chip.textContent ?? ''),
          overflow: overflow.textContent ?? '',
        }
      })()`, undefined, oscillationRow)
      expect(settled).toEqual({ chips: ['#5597'], overflow: '+11' })
    } finally {
      browser.evaluate(`localStorage.removeItem('cez-sidebar-width')`)
    }
  }, 60_000)
})

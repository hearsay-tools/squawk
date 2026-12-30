import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'

import { AgentBrowser, HOVER_POINTER_ARGS } from './agent-browser'
import { contrastSampleExpression, focusWithKeyboard, hoverVisiblePoint, type ContrastSample } from './contrast'
import { startProjectsFixture, type ProjectsFixture } from './projects-fixture'
import { pathShown, urlShown } from './route-shown'
import { BAR, BAR_SWITCH, SWITCH_PANEL, openSwitchPanel, switchAllProjects, switchRow, waitForBar } from './desktop-bar.testkit'
/**
 * The project switch of the desktop bar (hearsay-tools/squawk#5571), end to end: a needs-you run in
 * a project you are NOT standing in puts that project under Need you, its unread results put it under
 * Unread results, those rows open Tower and Hangar, the row under its host keeps the station or opens
 * the project's last page, and the bar is a desktop-only part.
 *
 * The other project is a throwaway git repo registered next to the boot project, with a
 * `.ai/squawk/runs.json` seeded before the server ever opens it. `GET /workspace/runs-index` reads
 * a project the process does not own straight from that file, so no server restart and no agent
 * run is involved. `review` is the state that needs the user; the `done` and `failed` rows have no
 * `seenAt`, so they are unread.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-project-rail-${process.pid}`
const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 390, height: 844 }

const OTHER = { id: 'e2e-rail-other', name: 'e2e rail other' }
const FILLERS = Array.from({ length: 14 }, (_, i) => ({ id: `e2e-rail-filler-${i}`, name: `Rail filler ${i}` }))

let browser: AgentBrowser
let baseUrl: string
let bootProject: string
let fixture: ProjectsFixture | undefined

const now = Date.now()
const ago = (ms: number) => new Date(now - ms).toISOString()
const record = (id: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}) => ({
  id,
  title: `rail ${id}`,
  workflow: 'default',
  task: `rail ${id}`,
  status,
  createdAt: ago(60 * 60_000),
  tokensUsed: 0,
  archived: false,
  steps: [],
  ...extra,
} satisfies Partial<RunRecord>)

beforeAll(async () => {
  fixture = await startProjectsFixture('cezar-e2e-rail-', [
    ...FILLERS,
    { ...OTHER, lastOpenedAt: '2026-07-19T12:00:00Z' },
  ], (rootOf) => seedRuns(rootOf(OTHER.id), [
    record('rail-review', RUN_STATUS.review, { finishedAt: ago(30 * 60_000) }),
    record('rail-failed', RUN_STATUS.failed, { finishedAt: ago(20 * 60_000), error: 'boom' }),
    record('rail-done', RUN_STATUS.done, { finishedAt: ago(10 * 60_000) }),
  ]))
  ;({ baseUrl, bootProject } = fixture)

  browser = AgentBrowser.open(sessionId, { launchArgs: HOVER_POINTER_ARGS })
  browser.setViewport(DESKTOP.width, DESKTOP.height)
})

afterAll(async () => {
  browser?.close()
  await fixture?.stop()
})

const link = (id: string) => `${switchRow(id)} [data-slot="switch-link"]`
const counts = (id: string) => `${switchRow(id)} [data-slot="elsewhere-counts"]`
const elsewhereChip = `${BAR} [data-slot="elsewhere-chip"]`

/** Load the boot project with the given theme, wait for the other project's signal and open the switch. */
function gotoSwitch(theme: 'dark' | 'light' = 'dark'): void {
  browser.goto(baseUrl + `/p/${bootProject}/`)
  browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)})`)
  browser.goto(baseUrl + `/p/${bootProject}/`)
  waitForOtherSignal()
  openSwitchPanel(browser)
  browser.waitForFunction(`document.querySelector('${counts(OTHER.id)}') !== null`)
}

const waitForOtherSignal = () => browser.waitForFunction(`document.querySelector('${elsewhereChip}') !== null`)

function switchTo(id: string): void {
  openSwitchPanel(browser)
  browser.click(link(id))
}

beforeEach(() => {
  browser.goto(baseUrl + `/p/${bootProject}/`)
  browser.evaluate(`localStorage.removeItem('cez-project-locations')`)
})

describe('project switch', () => {
  it('lists a non-current project under Need you, Unread results and its host, with the counts of each', () => {
    gotoSwitch()
    const rows = browser.waitForValue<{ group: string; counts: (string | null)[]; text: string }[]>(`[...document.querySelectorAll('${SWITCH_PANEL} [data-project-id="${OTHER.id}"]')].map((row) => ({
      group: row.closest('section').dataset.slot,
      counts: ['amber', 'red', 'green'].map((tone) => row.querySelector('[data-slot="elsewhere-counts"] .text-semantic-' + tone)?.textContent ?? null),
      text: row.querySelector('[data-slot="switch-link"]').textContent,
    }))`)
    expect(rows.map(({ group, counts }) => [group, counts])).toEqual([
      ['switch-need-you', ['1', null, null]], ['switch-results', [null, '1', '1']], ['switch-host', ['1', '1', '1']],
    ])
    expect(rows[0]!.text).toContain('1 task needs you')
    expect(rows[1]!.text).toContain('1 failed, 1 finished results unread')
    // The current project needs nothing from you, and says so.
    expect(browser.count(counts(bootProject))).toBe(0)
    expect(browser.evaluate(`document.querySelector('${link(bootProject)}').getAttribute('aria-current')`)).toBe('page')
  })

  it.each([
    { group: 'switch-need-you', page: 'needs-you' },
    { group: 'switch-results', page: 'finished' },
  ])('opens $page from $group, not the last page of the project', ({ group, page }) => {
    browser.evaluate(`localStorage.setItem('cez-project-locations', JSON.stringify({ ${JSON.stringify(OTHER.id)}: { projectId: ${JSON.stringify(OTHER.id)}, pathname: '/p/${OTHER.id}/workflows' } }))`)
    gotoSwitch()
    browser.click(`${SWITCH_PANEL} [data-slot="${group}"] [data-project-id="${OTHER.id}"] [data-slot="switch-link"]`)
    pathShown(browser, `/p/${OTHER.id}/${page}`)
  })

  it('switch activation replaces the current project and its page, including repeated activation', () => {
    const assertProject = () => {
      browser.waitForFunction(`document.querySelector('${SWITCH_PANEL}') === null`)
      pathShown(browser, `/p/${OTHER.id}/needs-you`)
      expect(browser.waitForValue(`document.querySelector('${BAR_SWITCH} [data-slot="project-switch-name"]')?.textContent`, value => value === OTHER.name)).toBe(OTHER.name)
      expect(browser.waitForValue(`document.querySelector('[data-route="needs-you"]')?.textContent.includes('rail rail-review') === true`)).toBe(true)
    }
    gotoSwitch()
    browser.click(link(OTHER.id))
    assertProject()
    openSwitchPanel(browser)
    browser.evaluate(`document.querySelector('${link(OTHER.id)}').focus()`)
    browser.press('Enter')
    assertProject()
    switchTo(OTHER.id)
    assertProject()
    browser.goto(baseUrl + `/p/${OTHER.id}/`)
    assertProject()
  })

  it('keeps the station from In flight and Hangar, not the last page of the project', () => {
    browser.evaluate(`localStorage.setItem('cez-project-locations', JSON.stringify({ ${JSON.stringify(OTHER.id)}: { projectId: ${JSON.stringify(OTHER.id)}, pathname: '/p/${OTHER.id}/workflows' } }))`)
    for (const station of ['working', 'finished']) {
      browser.goto(baseUrl + `/p/${bootProject}/${station}`)
      switchTo(OTHER.id)
      pathShown(browser, `/p/${OTHER.id}/${station}`)
      openSwitchPanel(browser)
      browser.click(`${switchAllProjects()} a`)
      pathShown(browser, `/${station}`)
    }
  })

  it('returns to each project\'s last page when switching, and keeps it across a reload (#728)', () => {
    browser.goto(baseUrl + `/p/${bootProject}/`)
    browser.evaluate(`localStorage.removeItem('cez-project-locations')`)
    const pathIs = (path: string) => urlShown(browser, path)
    // The controller files a page once the registry has validated its project, so a test that
    // navigates away at once would be racing the write it is about to depend on.
    const remembered = (id: string, path: string) =>
      browser.waitForValue(`JSON.parse(localStorage.getItem('cez-project-locations') ?? '{}')[${JSON.stringify(id)}]?.pathname`, value => value === path)
    waitForBar(browser)
    browser.goto(baseUrl + `/p/${bootProject}/skills`)
    pathIs(`/p/${bootProject}/skills`)
    remembered(bootProject, `/p/${bootProject}/skills`)
    // No memory for the other project yet: its home.
    switchTo(OTHER.id)
    pathIs(`/p/${OTHER.id}/needs-you`)
    browser.goto(baseUrl + `/p/${OTHER.id}/workflows`)
    pathIs(`/p/${OTHER.id}/workflows`)
    remembered(OTHER.id, `/p/${OTHER.id}/workflows`)
    // Global pages must not overwrite either memory.
    browser.goto(baseUrl + '/settings/global/appearance')
    pathShown(browser, '/settings/global/appearance')
    waitForBar(browser)
    switchTo(bootProject)
    pathIs(`/p/${bootProject}/skills`)
    switchTo(OTHER.id)
    pathIs(`/p/${OTHER.id}/workflows`)
    // Persisted: a reload lands the keyboard on the same remembered page.
    browser.goto(baseUrl + `/p/${bootProject}/skills`)
    pathIs(`/p/${bootProject}/skills`)
    openSwitchPanel(browser)
    browser.evaluate(`document.querySelector('${link(OTHER.id)}').focus()`)
    browser.press('Enter')
    pathIs(`/p/${OTHER.id}/workflows`)
    // A task page that still exists comes back whole, query and hash included.
    browser.goto(baseUrl + `/p/${OTHER.id}/tasks/rail-review?x=1#frag`)
    remembered(OTHER.id, `/p/${OTHER.id}/tasks/rail-review`)
    switchTo(bootProject)
    pathIs(`/p/${bootProject}/skills`)
    switchTo(OTHER.id)
    pathIs(`/p/${OTHER.id}/tasks/rail-review?x=1`)
    // A page the server confirms is gone degrades to the project home.
    browser.goto(baseUrl + `/p/${bootProject}/`)
    waitForOtherSignal()
    remembered(bootProject, `/p/${bootProject}/needs-you`)
    browser.evaluate(`localStorage.setItem('cez-project-locations', JSON.stringify({ ${JSON.stringify(OTHER.id)}: { projectId: ${JSON.stringify(OTHER.id)}, pathname: '/p/${OTHER.id}/tasks/deleted-run' } }))`)
    // The switch's links are resolved on render, so the seeded memory is picked up by a fresh load.
    browser.goto(baseUrl + `/p/${bootProject}/`)
    waitForOtherSignal()
    switchTo(OTHER.id)
    pathIs(`/p/${OTHER.id}/needs-you`)
    browser.evaluate(`localStorage.removeItem('cez-project-locations')`)
  })

  it('reaches Add project in the switch through a real Tab with no registered project (#1091)', () => {
    const ADD = `${SWITCH_PANEL} button[aria-label="Add project"]`
    // As it is whenever the boot project goes unregistered (a server booted inside a task worktree).
    fixture!.writeProjects([])
    try {
      browser.goto(baseUrl + `/p/${bootProject}/`)
      openSwitchPanel(browser)
      browser.waitForFunction(`document.querySelector('${ADD}') !== null && document.querySelector('${SWITCH_PANEL} [data-slot="switch-project"]') === null`)
      // Park focus further down, so the Tab comes from a predecessor and not from the search field.
      browser.evaluate(`document.querySelector('${SWITCH_PANEL} [data-slot="manage-hosts"]').focus()`)
      focusWithKeyboard(browser, ADD)
    } finally {
      fixture!.writeProjects(fixture!.projects)
    }
  })

  it('is hidden on mobile', () => {
    gotoSwitch()
    mkdirSync(artifactsDir, { recursive: true })
    browser.screenshot(join(artifactsDir, 'project-switch-desktop.png'), { viewport: true })
    browser.setViewport(MOBILE.width, MOBILE.height)
    try {
      // The shell mounts the bar from `md` only.
      browser.waitForFunction(`document.querySelector('${BAR}') === null && document.querySelector('[data-slot="mobile-top-bar"]') !== null`)
    } finally {
      browser.setViewport(DESKTOP.width, DESKTOP.height)
    }
  })

  for (const theme of ['dark', 'light'] as const) {
    // Rule: Accessibility rules (contrast; styles/accessibility.css).
    it(`keeps names and counts at 4.5:1 on default, hover and selected rows, ${theme}`, () => {
      const targets = (id: string) => [
        `${link(id)} span.truncate.font-semibold`,
        `${counts(id)} .text-semantic-amber`,
        `${counts(id)} .text-semantic-red`,
        `${counts(id)} .text-semantic-green`,
      ]
      const check = (state: string) => {
        for (const target of targets(OTHER.id)) {
          const sample = browser.evaluate(contrastSampleExpression(target)) as ContrastSample
          expect(sample.ratio, `${theme} ${state} ${target} ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(4.5)
        }
      }
      const fills = (ids: string[]) => browser.evaluate(`${JSON.stringify(ids.map((id) => switchRow(id)))}
        .map((selector) => getComputedStyle(document.querySelector(selector)).backgroundColor)`) as string[]
      // Default and hover: the other project's row while standing in the boot project. The search
      // field gives its lead row the hover fill, so the focus goes to the footer first.
      gotoSwitch(theme)
      browser.evaluate(`document.querySelector('${SWITCH_PANEL} [data-slot="manage-hosts"]').focus()`)
      browser.moveTo(0, 0)
      check('default')
      // A real pointer hover. The session launches with HOVER_POINTER_ARGS, so `(hover: hover)`
      // matches and Tailwind's `hover:` fill really paints; wait for it before sampling.
      hoverVisiblePoint(browser, link(OTHER.id))
      browser.waitForFunction(`getComputedStyle(document.querySelector('${link(OTHER.id)}')).backgroundColor !== 'rgba(0, 0, 0, 0)'`)
      check('hover')
      // Selected: the same row once it is the current project.
      browser.goto(baseUrl + `/p/${OTHER.id}/`)
      pathShown(browser, `/p/${OTHER.id}/needs-you`)
      openSwitchPanel(browser)
      browser.waitForFunction(`document.querySelector('${link(OTHER.id)}[aria-current="page"]') !== null && document.querySelector('${counts(OTHER.id)}') !== null`)
      browser.moveTo(0, 0)
      check('selected')
      // Contrast holds on a transparent row too, so compare the resting fills directly. A filler
      // row below the first is neither current nor the lead row of the search field.
      const [current, other] = fills([OTHER.id, FILLERS[5]!.id])
      expect(current, `${theme} current row fill`).not.toBe('rgba(0, 0, 0, 0)')
      expect(current, `${theme} current vs other row fill`).not.toBe(other)
      mkdirSync(artifactsDir, { recursive: true })
      browser.screenshot(join(artifactsDir, `project-switch-selected-${theme}.png`), { viewport: true })
      browser.evaluate(`localStorage.setItem('cez-theme', 'dark')`)
    })
  }
})

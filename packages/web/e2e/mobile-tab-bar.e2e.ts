import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectForge, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { applyContrastQaVariant, contrastQaVariants, contrastSampleExpression, restoreContrastQaDefaults, type ContrastSample } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { closeSheet, GROUND_SHEET, GROUND_TAB, groundRow, openGroundSheet, openSwitchSheet, SWITCH_SHEET, waitForSheetGone } from './phone-sheets.testkit'
import { pathShown } from './route-shown'
// fixture-server starts: 1

/**
 * #621: the phone's tab bar, Ground sheet, New task button and pushed task screen, against its own
 * fixture server so the opt-in Automations view can be switched on without touching
 * the shared env. Asserts what only a browser can: that every view is still reachable from the tab
 * bar or the Ground sheet, real 44px geometry, the pushed
 * screen's chrome and its way back, and AA text contrast in both themes.
 */

const PHONE = { width: 360, height: 640 }

const TAB_BAR = '[data-slot="mobile-tab-bar"]'
// New task lives on the Tasks page header's title row; nothing floats over the page.
const NEW_TASK = '[data-route="finished"] [data-slot="page-header"] [data-slot="new-task-inline"]'
const FLOATING_NEW_TASK = '[data-slot="mobile-new-task"]'
const TOP_BAR = '[data-slot="mobile-top-bar"]'
const BACK = `${TOP_BAR} [data-slot="mobile-back"]`

const RUN_ID = 'tab-bar-done'
const RUN_TITLE = 'Ship the phone tab bar'

let root: string
let base: string
let project: string
let server: ChildProcess
let browser: AgentBrowser
let forge = false
let automations = false

const scoped = (path: string) => `/p/${project}${path}`
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const record = (id: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}) => ({
  id, title: id === RUN_ID ? RUN_TITLE : `tab bar ${id}`, workflow: 'default', task: `tab bar ${id}`, status,
  createdAt: ago(60 * 60_000), finishedAt: ago(30 * 60_000), tokensUsed: 0, archived: false, steps: [], ...extra,
} satisfies Partial<RunRecord>)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-tab-bar-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-m', 'fixture')
  git('remote', 'add', 'origin', 'https://github.com/example/tab-bar-fixture.git')
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  // A run in review (the Needs you tab's amber badge), one already-seen finished run for the
  // task-screen tests (so opening it under --sequence.shuffle never clears the unread badge),
  // and one unopened finished run that keeps the Finished tab's green unread count at 1.
  seedRuns(root, [
    record('tab-bar-review', RUN_STATUS.review),
    record(RUN_ID, RUN_STATUS.done, { seenAt: ago(15 * 60_000), diffStat: { adds: 12, dels: 3, files: 3 } }),
    record('tab-bar-done-unread', RUN_STATUS.done),
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root, { HSQ_AUTOMATIONS: '1' }), stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  // Which views this server actually offers decides which rows the bar and the sheet must show:
  // Automations needs its flag (a schedule needs no forge); GitHub needs the forge.
  const health = (await fetch(`${base}/api/v1/health`).then((response) => response.json())) as {
    capabilities: { automations: boolean }
  }
  forge = (await bootProjectForge(base))?.kind === 'github'
  automations = health.capabilities.automations
  browser = AgentBrowser.open(`mobile-tab-bar-${process.pid}`)
}, 60_000)

afterAll(async () => {
  if (browser) {
    restoreContrastQaDefaults(browser)
    browser.close()
  }
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

/** Open the project Finished list (which has task cards and the inline New task button). */
function openList(): void {
  browser.goto(`${base}${scoped('/finished')}`)
  browser.waitForFunction(`document.querySelector('[data-route="finished"] [data-slot="hangar-read-row"]') !== null && document.querySelector('${NEW_TASK}') !== null && document.querySelector('${TAB_BAR} a[data-tab="/finished"][aria-current="page"]') !== null && document.querySelector('${TAB_BAR} a[data-tab="/working"]') !== null`)
  // The unread result above the cards grows when its details load: a click before that misses its card.
  browser.waitForFunction(`document.querySelector('[data-slot="hangar-result-frame"]:not(:has([role="status"]))') !== null`)
}

/** Every listed control's rect must clear the 44px touch floor. */
function undersized(selector: string): unknown {
  return waitForSettledSample(browser, `(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})]
    if (nodes.length === 0) return null
    return nodes.map((node) => { const r = node.getBoundingClientRect(); return { label: node.textContent.trim().slice(0, 24) || node.getAttribute('aria-label'), w: Math.round(r.width), h: Math.round(r.height) } })
      .filter((box) => box.w < 44 || box.h < 44)
  })()`)
}

const mobileVariants = contrastQaVariants.filter((variant) => variant.viewport.width === 360 && variant.density === 'comfortable')

describe('mobile tab bar, Ground sheet and pushed task screen', () => {
  it('opens Intake over a read result and returns to Hangar by history and by swipe', async () => {
    expect(forge).toBe(true)
    browser.setViewport(390, 844)
    await browser.enableTouch()
    openList()
    const intake = scoped('/github')
    const hangar = scoped('/finished')
    const row = `[data-slot="hangar-read-row"][data-run-id="${RUN_ID}"]`
    const hint = `document.querySelector('[data-slot="station-swipe"]')`
    for (const control of ['title', 'menu']) {
      const selector = `${row} [data-task-control="${control}"]`
      browser.waitForFunction(`document.querySelector('${selector}') !== null`)
      browser.evaluate(`document.querySelector('${selector}').scrollIntoView({ block: 'center' })`)
      const { x, y } = waitForSettledSample<{ x: number; y: number }>(browser, `(() => {
        const el = document.querySelector('${selector}')
        if (!el) return null
        const r = el.getBoundingClientRect(), x = Math.min(355, r.left + r.width / 2), y = r.top + r.height / 2
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
      })()`, value => value !== null, selector)
      const held = await browser.touchDrag([{ x, y }, { x: x - 45, y }, { x: x - 110, y }], {
        whileDown: `${hint}?.hasAttribute('data-past') && { name: ${hint}.textContent, path: location.pathname }`,
      })
      expect(held).toEqual({ name: 'Intake', path: hangar })
      pathShown(browser, intake)
      expect(browser.count('[role="menu"]')).toBe(0)
      if (control === 'title') browser.evaluate('history.back()')
      else await browser.touchDrag([{ x: 180, y: 460 }, { x: 220, y: 460 }, { x: 320, y: 460 }])
      pathShown(browser, hangar)
      browser.waitForFunction(`document.querySelector('${row}') !== null`)
    }
  })

  it('scrolls the Intake filters both ways without swiping back to Hangar', async () => {
    browser.setViewport(390, 844)
    await browser.enableTouch()
    browser.goto(`${base}${scoped('/github')}`)
    const strip = `document.querySelector('[data-slot="gh-filter-pills"]')`
    const y = browser.waitForStable<number>(`(() => {
      const filters = ${strip}
      if (!filters || filters.scrollWidth <= filters.clientWidth) return null
      const r = filters.getBoundingClientRect(), y = r.top + r.height / 2
      return filters.contains(document.elementFromPoint(195, y)) ? y : null
    })()`, { holdMs: 150, failure: 'No visible scrolling strip of issue filters' })
    const points = [280, 220, 160, 100].map(x => ({ x, y }))
    await browser.touchDrag(points)
    const offset = waitForSettledSample<number>(browser, `${strip}.scrollLeft`)
    expect(offset).toBeGreaterThan(0)
    await browser.touchDrag(points.reverse())
    expect(waitForSettledSample<number>(browser, `${strip}.scrollLeft`)).toBeLessThan(offset)
    expect(browser.url()).toBe(base + scoped('/github'))
  })

  it('walks every view from the tab bar and the Ground sheet', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    openList()

    const tabs = [
      { to: '/needs-you', route: 'needs-you' },
      { to: '/working', route: 'working' },
      { to: '/finished', route: 'finished' },
      ...(forge ? [{ to: '/github', route: 'github' }] : []),
    ]
    // The tab bar carries exactly the views it promises (GitHub only with a forge) plus Ground.
    expect(browser.waitForValue(`[...document.querySelectorAll('${TAB_BAR} [data-tab]')].map((tab) => tab.getAttribute('data-tab'))`))
      .toEqual([...tabs.map((tab) => tab.to), 'ground'])
    expect(browser.waitForValue(`document.querySelector('${TAB_BAR} a[data-tab="/needs-you"]')?.getAttribute('href')`)).toBe(scoped('/needs-you'))
    for (const { to, route } of tabs) {
      browser.click(`${TAB_BAR} a[data-tab="${to}"]`)
      browser.waitForFunction(`location.pathname === ${JSON.stringify(scoped(to))} && document.querySelector('[data-route="${route}"]') !== null`)
      expect(browser.waitForValue(`document.querySelector('${TAB_BAR} a[data-tab="${to}"]')?.getAttribute('aria-current')`)).toBe('page')
    }

    // Ground: every other page once, in its two groups. Automations only with its flag.
    const rows = [
      { to: scoped('/git'), route: 'repo-git' },
      ...(automations ? [{ to: scoped('/automations'), route: 'automations' }] : []),
      { to: scoped('/skills'), route: 'skills' },
      { to: scoped('/workflows'), route: 'workflows' },
      { to: scoped('/reports'), route: 'reports' },
      { to: scoped('/settings'), route: 'settings' },
      { to: '/tools', route: 'workspace-tools' },
      { to: '/settings/global/appearance', route: 'settings-global-appearance' },
    ]
    for (const [index, { to, route }] of rows.entries()) {
      // A workspace page has the workspace scope, whose Ground has no pages of a project.
      if (!to.startsWith('/p/')) openList()
      openGroundSheet(browser)
      if (index === 0) {
        expect(browser.waitForValue(`[...document.querySelectorAll('${GROUND_SHEET} [data-slot="ground-group"] a')].map((row) => row.getAttribute('href'))`))
          .toEqual(rows.map((row) => row.to))
      }
      browser.click(`${GROUND_SHEET} a[href="${to}"]`)
      waitForSheetGone(browser, GROUND_SHEET)
      // The row routed, the sheet is not still covering the view, and Ground is the lit tab.
      browser.waitForFunction(`location.pathname === ${JSON.stringify(to)} && document.querySelector('[data-route="${route}"]') !== null`)
      expect(browser.waitForValue(`[...document.querySelectorAll('${TAB_BAR} [aria-current="page"]')].map((tab) => tab.getAttribute('data-tab'))`)).toEqual(['ground'])
    }
  }, 120_000)

  it('has one count on Tower and Hangar each, and a header New task button that opens the form over the page', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    openList()
    // One run waits on the user, and one finished result is unread.
    const counts = `[...document.querySelectorAll('${TAB_BAR} [data-slot="station-count"]')].map((el) => el.closest('[data-tab]').getAttribute('data-tab') + ' ' + el.getAttribute('data-tone') + ':' + el.innerText.trim())`
    expect(browser.waitForValue(counts, (parts: string[] | null) => Array.isArray(parts) && parts.length > 0)).toEqual(['/needs-you amber:1', '/finished green:1'])
    // A global route has no project of its own, so the counts are of the whole workspace
    // (hearsay-tools/squawk#4882): this fixture's one project, so the same needs-you count.
    browser.goto(`${base}/finished`)
    browser.waitForFunction(`location.pathname === '/finished' && document.querySelector('${TAB_BAR}') !== null`)
    expect(browser.waitForValue(counts, (parts: string[] | null) => Array.isArray(parts) && parts.length > 0)).toEqual(['/needs-you amber:1', '/finished green:1'])
    openList()
    // No button floats over the list: New task is the page header's own action.
    expect(browser.waitForValue(`document.querySelector('${NEW_TASK}') !== null && document.querySelector('${FLOATING_NEW_TASK}') === null`)).toBe(true)
    browser.click(NEW_TASK)
    browser.waitForFunction(`document.querySelector('[data-slot="new-task-panel"][role="dialog"] [data-slot="composer"]') !== null`)
    browser.goto(`${base}${scoped('/new')}`)
    browser.waitForFunction(`document.querySelector('[data-route="new"]') !== null`)
    // /new has no New task button pointing at itself, and the bar stays.
    expect(browser.waitForValue(`document.querySelector('${NEW_TASK}') === null && document.querySelector('${FLOATING_NEW_TASK}') === null && document.querySelector('${TAB_BAR}') !== null`)).toBe(true)
  })

  it('fits every tab at 320px, with three-digit counts', () => {
    browser.setViewport(320, PHONE.height)
    openList()
    const cut = waitForSettledSample(browser, `(() => {
      const bar = document.querySelector('${TAB_BAR}')
      if (!bar || bar.querySelectorAll('[data-slot="station-count"]').length < 2) return null
      for (const count of bar.querySelectorAll('[data-slot="station-count"]')) [...count.childNodes].find((node) => node.nodeType === Node.TEXT_NODE).data = '128'
      return [bar, ...bar.querySelectorAll('[data-tab], [data-tab] > span')].filter((el) => el.scrollWidth > el.clientWidth && el.clientWidth > 0).map((el) => el.textContent)
    })()`)
    expect(cut).toEqual([])
  })

  it('keeps every bar, sheet and button target at 44px', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    openList()
    expect(undersized(`${TAB_BAR} a, ${TAB_BAR} button`)).toEqual([])
    // The header New task button: a 44px target that fits the phone, on a page that never scrolls sideways.
    const newTask = waitForSettledSample(browser, `(() => { const r = document.querySelector('${NEW_TASK}')?.getBoundingClientRect(); return r ? { w: Math.round(r.width), h: Math.round(r.height), inside: r.left >= 0 && r.right <= innerWidth, overflow: document.documentElement.scrollWidth - innerWidth } : null })()`, (value) => value !== null) as { w: number; h: number; inside: boolean; overflow: number }
    expect(newTask.h).toBeGreaterThanOrEqual(44)
    expect(newTask.w).toBeGreaterThanOrEqual(44)
    expect(newTask.inside).toBe(true)
    expect(newTask.overflow).toBeLessThanOrEqual(0)
    openGroundSheet(browser)
    expect(undersized(`${GROUND_SHEET} a, ${GROUND_SHEET} button`)).toEqual([])
    closeSheet(browser, GROUND_SHEET)
    openSwitchSheet(browser)
    expect(undersized(`${SWITCH_SHEET} [data-slot="switch-link"], ${SWITCH_SHEET} [data-slot="project-menu-trigger"], ${SWITCH_SHEET} [data-slot="manage-hosts"]`)).toEqual([])
    closeSheet(browser, SWITCH_SHEET)

    // The pushed screen's back and run-actions kebab.
    browser.goto(`${base}${scoped(`/tasks/${RUN_ID}`)}`)
    browser.waitForFunction(`document.querySelector('${TOP_BAR} [aria-label="Run actions"]') !== null`)
    expect(undersized(`${BACK}, ${TOP_BAR} [data-slot="others-waiting"], ${TOP_BAR} [aria-label="Run actions"], [data-slot="run-tabs"] a`)).toEqual([])
  })

  it('shows a pushed task screen: no tab bar, back / title up top, facet tabs, and Back returns to the list', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    openList()
    browser.click(`[data-slot="hangar-read-row"][data-run-id="${RUN_ID}"] a[href]`)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(scoped(`/tasks/${RUN_ID}`))} && document.querySelector('${TOP_BAR} [data-slot="mobile-run-title"]') !== null`)

    const screen = waitForSettledSample(browser, `(() => {
      const top = document.querySelector('${TOP_BAR}')
      return {
        tabBar: document.querySelector('${TAB_BAR}') !== null, fab: document.querySelector('${FLOATING_NEW_TASK}, ${NEW_TASK}') !== null,
        menu: top.querySelector('[data-slot="project-switch-button"]') !== null,
        back: top.querySelector('[data-slot="mobile-back"]')?.getAttribute('aria-label'),
        title: top.querySelector('[data-slot="mobile-run-title"]')?.textContent,
        kebab: top.querySelector('[aria-label="Run actions"]') !== null,
        facets: [...document.querySelectorAll('[data-slot="run-tabs"] a')].map((a) => a.textContent.trim()),
        ownTitle: document.querySelector('[data-slot="run-header"] h1') !== null,
        composer: document.querySelector('[data-route="task-thread"] [data-slot="composer"], [data-slot="thread-dock"]') !== null,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }
    })()`) as { tabBar: boolean; fab: boolean; menu: boolean; back: string; title: string; kebab: boolean; facets: string[]; ownTitle: boolean; composer: boolean; overflow: number }
    expect(screen).toMatchObject({ tabBar: false, fab: false, menu: false, back: 'Back', title: expect.stringContaining(RUN_TITLE), kebab: true, ownTitle: false, composer: true })
    // Session, Overview, Changes (3 changed files), Commits, Files.
    expect(screen.facets).toEqual(['Session', 'Overview', 'Changes3', 'Commits', 'Files'])
    expect(screen.overflow).toBeLessThanOrEqual(0)

    // Facet tabs replace their history entry below md, so hopping them never lengthens the way back.
    browser.click('[data-slot="run-tabs"] a[href$="/files"]')
    pathShown(browser, path => path.endsWith(`/files`))

    // In-app history: Back pops to the list the user came from, tab bar and all.
    browser.click(BACK)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(scoped('/finished'))} && document.querySelector('${TAB_BAR}') !== null`)
    expect(browser.waitForValue(`document.querySelector('[data-route="finished"]') !== null`)).toBe(true)

    // Cold open (a deep link or reload): nothing to pop, so Back lands on Needs you instead of leaving.
    browser.goto(`${base}${scoped(`/tasks/${RUN_ID}/changes`)}`)
    browser.waitForFunction(`document.querySelector('${BACK}') !== null && document.querySelector('${TAB_BAR}') === null`)
    browser.click(BACK)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(scoped('/needs-you'))} && document.querySelector('${TAB_BAR}') !== null`)
  })

  it('gives the projects, the menu of the open one, and Tools their homes in the sheets', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    openList()
    openSwitchSheet(browser)
    const current = `${SWITCH_SHEET} [data-slot="switch-project"][data-project-id="${project}"]`
    const sheet = browser.waitForValue(`(() => {
      const root = document.querySelector('${SWITCH_SHEET}')
      const trigger = root.querySelector('[data-slot="project-menu-trigger"]')
      if (!trigger) return null
      return { nav: root.querySelectorAll('nav').length, quickList: root.querySelectorAll('[data-slot="quick-list"]').length,
        projects: root.querySelectorAll('[data-slot="switch-project"]').length, current: root.querySelectorAll('[aria-current="page"]').length,
        menuInLink: !!trigger.closest('a') }
    })()`) as { nav: number; quickList: number; projects: number; current: number; menuInLink: boolean }
    expect(sheet).toEqual({ nav: 0, quickList: 0, projects: 1, current: 1, menuInLink: false })

    // The current project's `…` is the same menu the desktop header opens.
    browser.click(`${current} [data-slot="project-menu-trigger"]`)
    const menu = browser.waitForValue(`document.querySelector('[role="menu"]')?.textContent`, (text: string | null) => typeof text === 'string' && text.includes('Mark all read')) as string
    expect(menu).toContain('Copy path')
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector('[role="menu"]') === null`)
    // Escape closed the menu only.
    expect(browser.count(SWITCH_SHEET)).toBe(1)
    closeSheet(browser, SWITCH_SHEET)

    // Tools opens the page directly and closes the sheet behind it.
    openGroundSheet(browser)
    browser.click(groundRow('/tools'))
    waitForSheetGone(browser, GROUND_SHEET)
    browser.waitForFunction(`document.querySelector('[data-route="workspace-tools"]') !== null`)
  })

  for (const variant of mobileVariants) {
    // Rule: Accessibility rules (contrast; styles/accessibility.css).
    it(`passes text contrast on the tab bar, the Ground sheet and the New task button, ${variant.theme}`, () => {
      // Open the list at the variant's viewport, not at the size the previous test left.
      browser.setViewport(variant.viewport.width, variant.viewport.height)
      openList()
      applyContrastQaVariant(browser, variant)
      const check = (selector: string, label: string, min = 4.5) => {
        const sample = browser.evaluate(contrastSampleExpression(selector)) as ContrastSample
        expect(sample.ratio, `${variant.id} ${label} ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(min)
      }
      check(`${TAB_BAR} a[data-tab="/finished"]`, 'active tab label')
      check(`${TAB_BAR} a[data-tab="/working"]`, 'inactive tab label')
      check(GROUND_TAB, 'Ground tab label')
      check(NEW_TASK, 'New task button')
      // The bar's icons are graphics: 3:1.
      check(`${GROUND_TAB} svg`, 'inactive tab icon', 3)
      openGroundSheet(browser)
      for (const to of ['/skills', '/workflows', '/tools']) {
        check(`${groundRow(to)} > span:last-child`, `Ground row ${to}`)
      }
      check(`${GROUND_SHEET} [data-slot="ground-group"] > div span`, 'Ground group name')
      check(`${groundRow('/skills')} svg`, 'Ground row icon', 3)
    })
  }
})

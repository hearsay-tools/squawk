import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { clickInView, waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectForge, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { focusWithKeyboard } from './contrast'
import { withFiniteLive } from './finite-live'
import { artifactsDir } from './github-fixture'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { SHOWN_URL, searchShown } from './route-shown'
import { station, TASK_LIST } from './desktop-bar.testkit'
// fixture-server starts: 1

/**
 * The chips above each list in a real browser, with an isolated fixture server.
 *
 * The fixture server is a dry-run Squawk whose project has a `github.com/example/sidebar-fixture`
 * remote and a hand-written `runs.json`; the GitHub payloads are served through Chrome's network
 * layer (`routeJson`), because dry-run search only understands text and the qualifier searches
 * (`review-requested:@me`, `status:failure`) need deterministic hits. No server or contract change.
 *
 * The counts are the point, so the fixture is built around one negative for every rule:
 *   - Issue #101 is joined by a same-project run's numeric `issueNumber`, #103 by its issue URL.
 *   - #105 is named only by a run of ANOTHER repository (`other/repo`), #106 only by an ARCHIVED
 *     run, and #201's PR run is not an issue reference at all: none of them may count as tasked.
 *   - Review hits include #210, which the open list does not carry, and failing hits fill the
 *     forge search cap, so that count must say "50+", never "50".
 */

const PHONE = { width: 360, height: 640 }
const DESKTOP = { width: 1440, height: 900 }

const SECTION_LIST = '[data-slot="section-page-list"]'
const SET_UP = '[data-slot="gh-list-links"] a[href$="/automations/new"]'
const PREVIEW = '[data-slot="gh-preview"]'
const PILLS = '[data-slot="gh-filter-pills"]'
const TAB_BAR = '[data-slot="mobile-tab-bar"]'
const COUNT = '[data-slot="gh-filter-count"]'
const ROWS = '[data-slot="gh-rows"] [data-slot="gh-row"]'

const SEARCH_MAX = 50
const ISSUE_PILLS = ['all', 'assigned', 'no-task', 'has-task']
const PR_PILLS = ['all-prs', 'review', 'mine', 'failing']
const ISSUE_COUNTS = { all: '6', assigned: '2', 'no-task': '4', 'has-task': '2' }
const PR_COUNTS = { 'all-prs': '5', review: '2', mine: '2', failing: `${SEARCH_MAX}+` }
const pillIdsJs = `[...document.querySelectorAll('${PILLS} [data-gh-filter]')].map((pill) => pill.getAttribute('data-gh-filter'))`
const REPO = 'example/sidebar-fixture'
const VIEWER = 'octocat'

const REVIEW_QUERY = '**/github/search?*review-requested*'
const FAILING_QUERY = '**/github/search?*status*'
// The list request is the only one carrying `limit=`; a bare `**/github?*` would also match the
// page's own document URL (`/p/x/github?filter=all`), and the boot project is served unscoped.
const LIST_ROUTE = '**/github?limit=*'

let root: string
let base: string
let project: string
let server: ChildProcess
let browser: AgentBrowser

const scoped = (path: string) => `/p/${project}${path}`
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  kind: 'issue', number, title: `Fixture issue ${number}`, author: 'reporter', createdAt: ago(3_600_000),
  labels: [], body: `Body of issue ${number}`, url: `https://github.com/${REPO}/issues/${number}`, comments: 0, ...extra,
})
const pr = (number: number, extra: Record<string, unknown> = {}) => ({
  kind: githubItemSchema.shape.kind.enum.pr, number, title: `Fixture pull request ${number}`, author: 'alice', createdAt: ago(3_600_000),
  labels: [], body: `Body of pull request ${number}`, url: `https://github.com/${REPO}/pull/${number}`, comments: 0,
  isDraft: false, additions: 3, deletions: 1, checks: null, ...extra,
})

const ISSUES = [
  issue(101, { assignees: [VIEWER] }),
  issue(102, { assignees: ['Octocat'] }), // logins compare case-insensitively
  issue(103),
  issue(104, { assignees: ['someone-else'] }),
  issue(105),
  issue(106),
]
const PRS = [
  pr(201, { author: VIEWER }),
  pr(202, { author: VIEWER }),
  pr(203, { author: 'alice' }),
  pr(204, { author: 'bob', checks: 'failing' }),
  pr(205, { author: 'carol' }),
]
const REVIEW_HITS = [PRS[2]!, pr(210, { author: 'dave' })] // #210 is beyond the open list
const FAILING_HITS = Array.from({ length: SEARCH_MAX }, (_, index) => pr(300 + index, { checks: 'failing' }))

const listPayload = (over: Record<string, unknown> = {}) => ({
  available: true, repo: REPO, syncedAt: ago(1_000), issues: ISSUES, prs: PRS, labelColors: {}, viewerLogin: VIEWER, ...over,
})
const searchPayload = (items: unknown[], over: Record<string, unknown> = {}) => ({ available: true, items, ...over })

const run = (id: string, extra: Partial<RunRecord> = {}) => ({
  id, title: id, workflow: 'default', task: id, status: RUN_STATUS.done, createdAt: ago(7_200_000), finishedAt: ago(3_600_000),
  tokensUsed: 0, archived: false, steps: [], ...extra,
} satisfies Partial<RunRecord>)

/** Install the deterministic GitHub answers on one browser session. */
function route(target: AgentBrowser, over: { list?: unknown; review?: unknown; failing?: unknown } = {}): void {
  target.routeJson(LIST_ROUTE, over.list ?? listPayload())
  target.routeJson(REVIEW_QUERY, over.review ?? searchPayload(REVIEW_HITS))
  target.routeJson(FAILING_QUERY, over.failing ?? searchPayload(FAILING_HITS, { truncated: true }))
}

/** Run one case in its own browser. A plain `expect` failure is captured here, before the close
 *  hands `onTestFailed` back to the main browser, which shows another page. */
function withSession(name: string, viewport: { width: number; height: number }, run: (target: AgentBrowser) => void): void {
  const target = AgentBrowser.open(`gh-sidebar-${name}-${process.pid}`)
  try {
    target.setViewport(viewport.width, viewport.height)
    run(target)
  } catch (error) {
    const bundle = target.captureTestFailure([error])
    if (bundle) console.error(`cezar e2e: the ${name} session (failure bundle: ${bundle})`)
    throw error
  } finally {
    target.close()
  }
}

/** Deep equality that ignores object key order (the page builds records in DOM order). */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    : item)
const sameJson = (expected: unknown) => (value: unknown) => canonical(value) === canonical(expected)

/** Every filter row's count text inside `container`, keyed by filter (null = no count rendered). */
const countsJs = (container: string) => `(() => {
  const box = document.querySelector(${JSON.stringify(container)});
  if (!box) return null;
  const out = {};
  for (const row of box.querySelectorAll('[data-gh-filter]')) {
    out[row.getAttribute('data-gh-filter')] = row.querySelector(${JSON.stringify(COUNT)})?.textContent.trim() ?? null;
  }
  return out;
})()`

/** The numbers of the rows in the main list, sorted (the order is the list's own, not the subject). */
const rowNumbersJs = `[...document.querySelectorAll(${JSON.stringify(ROWS)})].map((row) => Number(row.dataset.number)).sort((a, b) => a - b)`
/** Every row's number, not only the mounted ones: the list is virtualized (hearsay-tools/cezarion#1183),
 *  so the expression walks the page's scrollport (`main`, which scrolls the one-column list) from
 *  top to bottom, collecting each window after a frame has rendered it, then returns to the top.
 *  The scroll and the read are one sample (README rule 3). */
const allRowNumbersJs = `(async () => {
  const pane = document.querySelector('[data-slot="main"]');
  if (!pane) return null;
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const seen = new Set();
  pane.scrollTop = 0;
  for (let step = 0; step < 200; step += 1) {
    await frame();
    for (const row of document.querySelectorAll(${JSON.stringify(ROWS)})) seen.add(Number(row.dataset.number));
    if (pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1) break;
    pane.scrollTop += Math.max(1, Math.floor(pane.clientHeight / 2));
  }
  pane.scrollTop = 0;
  return [...seen].sort((a, b) => a - b);
})()`
/** The URL of the route on screen (`pathname + search`), never one the router has not committed. */
const locationJs = SHOWN_URL
const currentJs = (container: string) => `(() => {
  const box = document.querySelector(${JSON.stringify(container)});
  if (!box) return null;
  return [...box.querySelectorAll('[data-gh-filter][aria-current="page"]')].map((row) => row.getAttribute('data-gh-filter'));
})()`

/** Wait for the virtual row to settle in view before opening the item. */
function openRow(browser: AgentBrowser, number: number): void {
  clickInView(browser, `[data-slot="gh-row"][data-number="${number}"]`)
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-gh-sidebar-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-m', 'fixture')
  git('remote', 'add', 'origin', `https://github.com/${REPO}.git`)
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  seedRuns(root, [
    run('task-numeric', { issueNumber: 101 }),
    run('task-url', { referencedIssueUrl: `https://github.com/${REPO}/issues/103` }),
    run('task-foreign', { referencedIssueUrl: 'https://github.com/other/repo/issues/105', task: 'Look at https://github.com/other/repo/issues/105' }),
    run('task-archived', { issueNumber: 106, archived: true, archivedAt: ago(1_000) }),
    run('task-pr-only', { pullRequestUrl: `https://github.com/${REPO}/pull/201` }),
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    // The enabled plugin contributes its link below the pull requests.
    env: { ...fixtureServeEnv(root), HSQ_AUTOMATIONS: '1' }, stdio: 'ignore',
  })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  const forge = await bootProjectForge(base)
  if (forge?.kind !== 'github' || !forge.available) throw new Error('cezar e2e: the dry-run fixture server must report an available forge')
  mkdirSync(artifactsDir, { recursive: true })
  browser = AgentBrowser.open(`gh-sidebar-${process.pid}`)
  browser.setViewport(DESKTOP.width, DESKTOP.height)
  route(browser)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

function checkChips(target: AgentBrowser, ids: string[], counts: Record<string, string>) {
  expect(target.waitForValue(pillIdsJs, sameJson(ids))).toEqual(ids)
  expect(target.waitForValue(countsJs(PILLS), sameJson(counts))).toEqual(counts)
}

describe('GitHub filter chips', () => {
  it('lists all eight filters with honest counts, joined to same-project, non-archived, same-repo tasks', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github?filter=all')}`)
    checkChips(browser, ISSUE_PILLS, ISSUE_COUNTS)
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['all']))).toEqual(['all'])
    expect(browser.text(`${PREVIEW} ${SET_UP}`)).toBe('Set up automations')
    browser.screenshot(`${artifactsDir}/github-sidebar-counts.png`, { viewport: true })
    clickInView(browser, `${PREVIEW} a[href="${scoped('/github/prs')}"]`)
    checkChips(browser, PR_PILLS, PR_COUNTS)
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['all-prs']))).toEqual(['all-prs'])
  }, 90_000)

  it('each issue filter narrows the main list and keeps the choice in the URL', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github?filter=all')}`)
    browser.waitForFunction(`document.querySelectorAll(${JSON.stringify(ROWS)}).length === 6`)
    const expected = {
      assigned: [101, 102],
      'no-task': [102, 104, 105, 106].sort((a, b) => a - b),
      'has-task': [101, 103],
      all: [101, 102, 103, 104, 105, 106],
    }
    for (const [filter, numbers] of Object.entries(expected)) {
      browser.click(`${PILLS} [data-gh-filter="${filter}"]`)
      expect(browser.waitForValue(rowNumbersJs, sameJson(numbers))).toEqual(numbers)
      expect(browser.waitForValue(locationJs, (value) => value === `${scoped('/github')}?filter=${filter}`)).toBe(`${scoped('/github')}?filter=${filter}`)
      expect(browser.waitForValue(currentJs(PILLS), sameJson([filter]))).toEqual([filter])
    }
  }, 90_000)

  it('each PR filter renders its rows from the search hits, not from the open list', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github/prs?filter=all')}`)
    browser.waitForFunction(`document.querySelectorAll(${JSON.stringify(ROWS)}).length === ${PRS.length}`)
    const expected = {
      review: [203, 210], // #210 is not in the open list: the row must come from the hit
      mine: [201, 202],
      failing: range(300, 300 + SEARCH_MAX - 1),
    }
    for (const [filter, numbers] of Object.entries(expected)) {
      browser.click(`${PILLS} [data-gh-filter="${filter}"]`)
      expect(browser.waitForValue(locationJs, (value) => value === `${scoped('/github/prs')}?filter=${filter}`)).toBe(`${scoped('/github/prs')}?filter=${filter}`)
      expect(browser.waitForValue(currentJs(PILLS), sameJson([filter]))).toEqual([filter])
      browser.waitForFunction(`document.querySelector('${ROWS}[data-number="${numbers[0]}"]') !== null`)
      expect(browser.evaluate(allRowNumbersJs)).toEqual(numbers)
    }
    // The extra escape hatch: every PR, whatever the filter.
    browser.click(`${PILLS} [data-gh-filter="all-prs"]`)
    expect(browser.waitForValue(locationJs, (value) => String(value).startsWith(`${scoped('/github/prs')}`))).toContain('/github/prs')
    expect(browser.waitForValue(rowNumbersJs, sameJson([201, 202, 203, 204, 205]))).toEqual([201, 202, 203, 204, 205])
  }, 90_000)

  it('reloading reapplies the filter, bare PR and issue links still work', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github?filter=no-task')}`)
    expect(browser.waitForValue(rowNumbersJs, sameJson([102, 104, 105, 106]))).toEqual([102, 104, 105, 106])
    expect(browser.waitForValue(locationJs, (value) => value === `${scoped('/github')}?filter=no-task`)).toBe(`${scoped('/github')}?filter=no-task`)
    browser.goto(`${base}${scoped('/github?filter=no-task')}`)
    expect(browser.waitForValue(rowNumbersJs, sameJson([102, 104, 105, 106]))).toEqual([102, 104, 105, 106])
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['no-task']))).toEqual(['no-task'])

    browser.goto(`${base}${scoped('/github/prs')}`)
    expect(browser.waitForValue(rowNumbersJs, sameJson([201, 202, 203, 204, 205]))).toEqual([201, 202, 203, 204, 205])
    expect(browser.waitForValue(locationJs, (value) => value === scoped('/github/prs'))).toBe(scoped('/github/prs'))
    browser.goto(`${base}${scoped('/github')}`)
    expect(browser.waitForValue(rowNumbersJs, sameJson(range(101, 106)))).toEqual(range(101, 106))
  }, 90_000)

  it('keeps the filter through an issue detail, its Back link and a reload', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github?filter=no-task')}`)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-row"][data-number="104"]') !== null`)
    openRow(browser, 104)
    const detailUrl = `${scoped('/github/issues/104')}?filter=no-task`
    expect(browser.waitForValue(locationJs, (value) => value === detailUrl)).toBe(detailUrl)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-detail-inner"]') !== null`)
    expect(browser.evaluate(`document.querySelector('[data-slot="gh-back"]').search`)).toBe('?filter=no-task')

    browser.goto(`${base}${scoped('/github/issues/104?filter=no-task')}`)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-detail-inner"]') !== null`)
    expect(browser.evaluate(`document.querySelector('[data-slot="gh-back"]').search`)).toBe('?filter=no-task')

    // The detail is a page of its own (hearsay-tools/squawk#4417): Back returns to the same list.
    const listUrl = `${scoped('/github')}?filter=no-task`
    browser.click('[data-slot="gh-back"]')
    expect(browser.waitForValue(locationJs, (value) => value === listUrl)).toBe(listUrl)
    expect(browser.waitForValue(rowNumbersJs, sameJson([102, 104, 105, 106]))).toEqual([102, 104, 105, 106])
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['no-task']))).toEqual(['no-task'])
  }, 90_000)

  it('keeps a search hit that is not in the open list selected across a reload', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github/prs/210?filter=review')}`)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-detail-inner"] [data-slot="gh-meta"]')?.textContent.includes('#210') === true`)
    expect(browser.evaluate(`document.querySelector('[data-slot="gh-back"]').search`)).toBe('?filter=review')
    browser.click('[data-slot="gh-back"]')
    expect(browser.waitForValue(rowNumbersJs, sameJson([203, 210]))).toEqual([203, 210])
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['review']))).toEqual(['review'])
  }, 90_000)

  it('sets the active filter apart in light and dark without horizontal overflow', () => {
    for (const theme of ['light', 'dark'] as const) {
      browser.setViewport(DESKTOP.width, DESKTOP.height)
      browser.goto(`${base}${scoped('/github?filter=all')}`)
      browser.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)}) !== null`)
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      // The shot must show the loaded list, not the route's "Loading GitHub…" placeholder.
      browser.waitForFunction(`document.querySelectorAll(${JSON.stringify(ROWS)}).length === ${ISSUES.length} && !document.querySelector('[data-route="github"]').textContent.includes('Loading GitHub')`)
      const facts = waitForSettledSample<Record<string, unknown>>(browser, `(() => {
        const sidebar = document.querySelector(${JSON.stringify(PILLS)});
        const row = sidebar?.querySelector('[data-gh-filter="assigned"]');
        const active = sidebar?.querySelector('[data-gh-filter="all"]');
        const count = row?.querySelector(${JSON.stringify(COUNT)});
        if (!row || !active || !count || count.textContent.trim() === '') return null;
        const style = getComputedStyle(row);
        const alpha = (color) => color === 'transparent' ? 0 : Number((color.match(/[\\d.]+/g) ?? [])[3] ?? 1);
        return {
          light: document.documentElement.classList.contains('light'),
          activeDiffers: getComputedStyle(active).backgroundColor !== style.backgroundColor && alpha(getComputedStyle(active).backgroundColor) > 0,
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      })()`)
      expect(facts).toEqual({ light: theme === 'light', activeDiffers: true, overflow: false })
      browser.screenshot(`${artifactsDir}/github-sidebar-desktop-${theme}.png`, { viewport: true })
    }
  }, 90_000)

  it('names the active filter in the browser title in light and dark without overflow', () => {
    for (const theme of ['light', 'dark'] as const) {
      browser.setViewport(DESKTOP.width, DESKTOP.height)
      browser.goto(`${base}${scoped('/github?filter=no-task')}`)
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      const facts = waitForSettledSample<Record<string, unknown>>(browser, `(() => {
        const title = document.querySelector('[data-slot="gh-masthead"] h1');
        const preview = document.querySelector('${PREVIEW}');
        const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]');
        const route = document.querySelector('[data-route="github"]');
        if (!title || !preview || !toolbar || !route) return null;
        return {
          light: document.documentElement.classList.contains('light'),
          title: title.textContent.trim(), filter: document.title.includes('GitHub / No task yet'),
          controls: [...toolbar.querySelectorAll('input, button')].map((control) => control.getAttribute('data-slot')),
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      })()`)
      expect(facts).toEqual({
        light: theme === 'light', title: 'Issues and pull requests', filter: true,
        controls: ['gh-search', 'gh-label-filter', 'gh-clear-filters'], overflow: false,
      })
      browser.screenshot(`${artifactsDir}/github-main-header-${theme}.png`, { viewport: true })
    }
  }, 90_000)

  it('shows the chips at every width, with either a preview or tabs, and never a section list', () => {
    browser.goto(`${base}${scoped('/github?filter=all')}`)
    for (const width of [1440, 1100, 1099, 768, 390]) {
      browser.setViewport(width, 900)
      const split = width >= 1100
      browser.waitForFunction(`Boolean(document.querySelector('${PREVIEW}')) === ${split} && document.querySelector('${ROWS}') !== null`)
      expect(browser.count(SECTION_LIST)).toBe(0)
      expect(browser.count('[data-slot="gh-tabs"] a')).toBe(split ? 0 : 2)
      expect(waitForSettledSample(browser, `(() => {
        const page = document.querySelector('[data-slot="gh-page"]');
        const frame = page.querySelector('[data-slot="page-shell-frame"]');
        return {
          page: page.clientWidth,
          full: innerWidth !== 768 || Math.round(frame.getBoundingClientRect().width) === 768 - 72,
          chips: [...document.querySelectorAll('${PILLS} a')].filter(a => a.checkVisibility()).length,
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      })()`)).toEqual({ page: width, full: true, chips: 4, overflow: false })
    }
  }, 90_000)

  it('draws no task list outside a thread, and the GitHub filters on the GitHub page only', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/')}`)
    browser.waitForFunction(`document.querySelector('[data-route="needs-you"]') !== null`)
    expect(browser.count(TASK_LIST)).toBe(0)
    expect(browser.count(PILLS)).toBe(0)

    browser.goto(`${base}${scoped('/github?filter=all')}`)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)}) !== null`)
    expect(browser.count(PILLS)).toBe(1)
    expect(browser.count(SECTION_LIST)).toBe(0)
    expect(browser.count(TASK_LIST)).toBe(0)

    browser.click(station('needs-you'))
    browser.waitForFunction(`document.querySelector('[data-route="needs-you"]') !== null && document.querySelector(${JSON.stringify(PILLS)}) === null`)

    browser.goto(`${base}/p/default/settings/agent-defaults`)
    browser.waitForFunction(`document.querySelector('[data-slot="settings-sidebar"] [data-section="agent-defaults"][aria-current="page"]') !== null`)
    expect(browser.count(PILLS)).toBe(0)
  }, 90_000)
})

describe('GitHub counts that cannot be known (#622)', () => {
  it('says N+ for a preset while pages remain, and the exact total for all (#1183)', () => {
    withSession('capped', DESKTOP, (capped) => {
      // One loaded page of a longer list: the route answers a cursor and the repository's total.
      const items = Array.from({ length: 50 }, (_, index) => issue(1001 + index, { assignees: index % 4 === 0 ? [VIEWER] : [] }))
      route(capped, {
        list: listPayload({ issues: items, prs: [], issuesTotal: 1234, prsTotal: 0, issuesNextCursor: 'c1', prsNextCursor: null }),
        review: searchPayload([]),
        failing: searchPayload([]),
      })
      capped.goto(`${base}${scoped('/github?filter=all')}`)
      capped.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)} + ' [data-gh-filter="all"]') !== null`)
      const counts = capped.waitForValue<Record<string, string | null>>(countsJs(PILLS), (value) => Boolean(value && value.all && /\d/.test(value.all)))
      // `all` is the total GitHub reports; a preset counts the loaded pages only, so it says so.
      expect(counts.all).toBe('1234')
      expect(counts.assigned).toBe('13+')
      // Search-backed counts with zero hits are a real, complete zero; the open PR list is empty.
      capped.goto(`${base}${scoped('/github/prs')}`)
      checkChips(capped, PR_PILLS, { 'all-prs': '0', review: '0', mine: '0', failing: '0' })
      capped.screenshot(`${artifactsDir}/github-sidebar-capped.png`, { viewport: true })
    })
  }, 90_000)

  it('shows no number for an unavailable search or an unknown viewer, and explains why', () => {
    withSession('unknown', DESKTOP, (unknown) => {
      route(unknown, {
        list: listPayload({ viewerLogin: undefined }),
        review: { available: false, reason: 'GitHub search is rate limited', items: [] },
      })
      unknown.goto(`${base}${scoped('/github/prs?filter=review')}`)
      unknown.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)} + ' [data-gh-filter="failing"] ${COUNT}') !== null`)
      const counts = unknown.waitForValue<Record<string, string | null>>(countsJs(PILLS), (value) => Boolean(value && value.failing))
      // Not 0, not blank-as-zero: unknown counts render nothing numeric at all.
      for (const filter of ['review', 'mine']) expect(counts[filter] ?? '', `${filter} must not show a number`).not.toMatch(/\d/)
      // The neighbours that ARE known keep their numbers.
      expect(counts.failing).toBe(`${SEARCH_MAX}+`)
      // The unavailable search says why, where the rows would be.
      expect(unknown.waitForValue(`document.querySelector('[data-route="github"]')?.textContent.includes('rate limited') ? true : null`)).toBe(true)
      unknown.goto(`${base}${scoped('/github')}`)
      const issueCounts = unknown.waitForValue<Record<string, string | null>>(countsJs(PILLS), value => value?.all === '6')
      expect(issueCounts.assigned).toBeNull()
      expect(unknown.evaluate(`document.querySelector('[data-gh-filter="assigned"]').title`)).toMatch(/login unavailable/)
      unknown.screenshot(`${artifactsDir}/github-sidebar-unknown.png`, { viewport: true })
    })
  }, 90_000)

  it('shows no counts when GitHub itself is unavailable, and shows real zeros when it is simply empty', () => {
    withSession('offline', DESKTOP, (offline) => {
      route(offline, {
        list: { available: false, reason: 'gh is not installed', issues: [], prs: [] },
        review: { available: false, reason: 'gh is not installed', items: [] },
        failing: { available: false, reason: 'gh is not installed', items: [] },
      })
      offline.goto(`${base}${scoped('/github?filter=all')}`)
      offline.waitForFunction(`document.body.textContent.includes('gh is not installed')`)
      expect(offline.count(COUNT)).toBe(0)
      expect(offline.count('[data-action="gh-retry"]')).toBe(1)
    })

    withSession('empty', DESKTOP, (empty) => {
      route(empty, { list: listPayload({ issues: [], prs: [] }), review: searchPayload([]), failing: searchPayload([]) })
      empty.goto(`${base}${scoped('/github?filter=all')}`)
      checkChips(empty, ISSUE_PILLS, { all: '0', assigned: '0', 'no-task': '0', 'has-task': '0' })
      empty.goto(`${base}${scoped('/github/prs')}`)
      checkChips(empty, PR_PILLS, { 'all-prs': '0', review: '0', mine: '0', failing: '0' })
    })
  }, 90_000)
})

describe('GitHub phone list with filter pills at 360x640 (hearsay-tools/squawk#5169)', () => {
  const openList = (path = '/github') => {
    browser.setViewport(PHONE.width, PHONE.height)
    browser.goto(`${base}${scoped(path)}`)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)}) !== null`)
  }

  it('opens on the All open issues from the GitHub tab', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    browser.goto(`${base}${scoped('/')}`)
    browser.waitForFunction(`document.querySelector('${TAB_BAR} a[data-tab="/github"]') !== null`)
    browser.click(`${TAB_BAR} a[data-tab="/github"]`)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(scoped('/github'))} && document.querySelector(${JSON.stringify(PILLS)}) !== null`)
    searchShown(browser, '')
    expect(browser.waitForValue(`document.querySelector(${JSON.stringify(SECTION_LIST)})?.checkVisibility() ?? false`, (value) => value === false)).toBe(false)
    expect(browser.waitForValue(rowNumbersJs, sameJson(range(101, 106)))).toEqual(range(101, 106))
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['all']))).toEqual(['all'])
  }, 90_000)

  it('draws the repo header, both tabs and the view\'s pills as touch targets with honest counts, the list on the first screen', () => {
    for (const theme of ['light', 'dark'] as const) {
      openList()
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      expect(browser.waitForValue(pillIdsJs, sameJson(ISSUE_PILLS))).toEqual(ISSUE_PILLS)
      expect(browser.waitForValue(countsJs(PILLS), sameJson(ISSUE_COUNTS))).toEqual(ISSUE_COUNTS)
      const facts = waitForSettledSample<Record<string, unknown>>(browser, `(() => {
        const pills = [...document.querySelectorAll('${PILLS} [data-gh-filter]')];
        const tabs = [...document.querySelectorAll('[data-slot="gh-tabs"] a')];
        const row = document.querySelector(${JSON.stringify(ROWS)});
        const bar = document.querySelector('${TAB_BAR}');
        if (pills.length === 0 || tabs.length !== 2 || !row || !bar) return null;
        const strip = document.querySelector('${PILLS}');
        return {
          light: document.documentElement.classList.contains('light'),
          repo: document.querySelector('[data-slot="gh-repo"]')?.textContent ?? null,
          minHeight: Math.min(...[...pills, ...tabs].map((el) => el.getBoundingClientRect().height)),
          oneRow: new Set(pills.map((pill) => Math.round(pill.getBoundingClientRect().top))).size === 1,
          stripScrolls: getComputedStyle(strip).overflowX === 'auto',
          rowAboveTabBar: row.getBoundingClientRect().bottom <= bar.getBoundingClientRect().top + 1,
          overflow: document.documentElement.scrollWidth > innerWidth,
          sidebarHidden: !(document.querySelector('${SECTION_LIST}')?.checkVisibility() ?? false),
        };
      })()`)
      expect(facts).toMatchObject({ light: theme === 'light', repo: REPO, oneRow: true, stripScrolls: true, rowAboveTabBar: true, overflow: false, sidebarHidden: true })
      expect(facts.minHeight).toBeGreaterThanOrEqual(44)
      browser.screenshot(`${artifactsDir}/github-filter-pills-${theme}.png`, { viewport: true })
    }
  }, 90_000)

  it('a pill swaps the list in place; the choice survives a resize, and All open returns', () => {
    openList()
    browser.click(`${PILLS} [data-gh-filter="no-task"]`)
    const listUrl = `${scoped('/github')}?filter=no-task`
    expect(browser.waitForValue(locationJs, (value) => value === listUrl)).toBe(listUrl)
    expect(browser.waitForValue(rowNumbersJs, sameJson([102, 104, 105, 106]))).toEqual([102, 104, 105, 106])
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['no-task']))).toEqual(['no-task'])
    // The header names the list, and the toolbar is one line that fits the screen: search and
    // Labels, with no Clear button while nothing narrows the list.
    const header = waitForSettledSample<Record<string, unknown>>(browser, `(() => {
      const title = document.querySelector('[data-slot="gh-masthead"] h1');
      const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]');
      const search = toolbar?.querySelector('[data-slot="gh-search"]');
      const labels = toolbar?.querySelector('[data-slot="gh-label-filter"]');
      const clear = toolbar?.querySelector('[data-slot="gh-clear-filters"]');
      const list = document.querySelector('[data-slot="gh-list"]');
      if (!title || !toolbar || !search || !labels || !clear || !list) return null;
      const s = search.getBoundingClientRect(), l = labels.getBoundingClientRect();
      return {
        title: title.textContent.trim(), filter: document.title.includes('GitHub / No task yet'),
        tabs: document.querySelectorAll('[data-slot="gh-tabs"]').length,
        oneLine: toolbar.getBoundingClientRect().height <= 60 && s.right <= l.left && s.top < l.bottom && l.top < s.bottom,
        toolbarFits: toolbar.scrollWidth <= toolbar.clientWidth,
        clearShown: clear.checkVisibility(),
        listInTopHalf: list.getBoundingClientRect().top < innerHeight * 0.6,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    })()`)
    expect(header).toEqual({
      title: 'Issues and pull requests', filter: true, tabs: 1, oneLine: true, toolbarFits: true, clearShown: false, listInTopHalf: true, overflow: false,
    })

    // A resize to desktop and back keeps the filter.
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)})?.checkVisibility() === true`)
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['no-task']))).toEqual(['no-task'])
    browser.setViewport(PHONE.width, PHONE.height)
    expect(browser.waitForValue(rowNumbersJs, sameJson([102, 104, 105, 106]))).toEqual([102, 104, 105, 106])
    expect(browser.waitForValue(locationJs, (value) => value === listUrl)).toBe(listUrl)

    browser.click(`${PILLS} [data-gh-filter="all"]`)
    const allUrl = `${scoped('/github')}?filter=all`
    expect(browser.waitForValue(locationJs, (value) => value === allUrl)).toBe(allUrl)
    expect(browser.waitForValue(rowNumbersJs, sameJson(range(101, 106)))).toEqual(range(101, 106))
  }, 90_000)

  it('the Pull requests tab swaps the pills; a PR filter keeps through detail and Back', () => {
    openList()
    expect(browser.count(SET_UP)).toBe(0)
    browser.click(`[data-slot="gh-tabs"] a[href="${scoped('/github/prs')}"]`)
    expect(browser.waitForValue(locationJs, (value) => value === scoped('/github/prs'))).toBe(scoped('/github/prs'))
    expect(browser.waitForValue(pillIdsJs, sameJson(PR_PILLS))).toEqual(PR_PILLS)
    expect(browser.waitForValue(countsJs(PILLS), sameJson(PR_COUNTS))).toEqual(PR_COUNTS)
    expect(browser.text(SET_UP)).toBe('Set up automations')
    browser.click(`${PILLS} [data-gh-filter="review"]`)
    const listUrl = `${scoped('/github/prs')}?filter=review`
    expect(browser.waitForValue(locationJs, (value) => value === listUrl)).toBe(listUrl)
    expect(browser.waitForValue(rowNumbersJs, sameJson([203, 210]))).toEqual([203, 210])

    openRow(browser, 210)
    const detailUrl = `${scoped('/github/prs/210')}?filter=review`
    expect(browser.waitForValue(locationJs, (value) => value === detailUrl)).toBe(detailUrl)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-detail-inner"]') !== null`)
    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= innerWidth`)).toBe(true)
    // A phone's detail is a pushed screen: Back is the shell's top-bar button, and the app has
    // history, so it steps back to the list entry the row was opened from.
    browser.waitForFunction(`document.querySelector('[data-slot="mobile-back"]') !== null`)
    browser.click('[data-slot="mobile-back"]')
    expect(browser.waitForValue(locationJs, (value) => value === listUrl)).toBe(listUrl)
    expect(browser.waitForValue(rowNumbersJs, sameJson([203, 210]))).toEqual([203, 210])
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['review']))).toEqual(['review'])

    // A new visit starts on issues, even after the Pull requests tab.
    browser.goto(`${base}${scoped('/github')}`)
    expect(browser.waitForValue(rowNumbersJs, sameJson(range(101, 106)))).toEqual(range(101, 106))
  }, 90_000)

  it('scrolls the last pill into its row, clear of the page edge, and it stays clickable', () => {
    openList('/github/prs')
    expect(browser.waitForValue(countsJs(PILLS), sameJson(PR_COUNTS))).toEqual(PR_COUNTS)
    browser.evaluate(`document.querySelector('${PILLS}').scrollLeft = document.querySelector('${PILLS}').scrollWidth`)
    const facts = waitForSettledSample<Record<string, boolean>>(browser, `(() => {
      const strip = document.querySelector('${PILLS}');
      const pill = strip?.querySelector('[data-gh-filter="failing"]');
      if (!strip || !pill) return null;
      const rect = pill.getBoundingClientRect();
      const hits = [0.1, 0.5, 0.9].map((x) => document.elementFromPoint(rect.left + rect.width * x, rect.top + rect.height / 2));
      return {
        inViewport: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
        hitsPill: hits.every((hit) => hit !== null && pill.contains(hit)),
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    })()`)
    browser.screenshot(`${artifactsDir}/github-filter-pills-scrolled.png`, { viewport: true })
    expect(facts).toEqual({ inViewport: true, hitsPill: true, overflow: false })
    browser.click(`${PILLS} [data-gh-filter="failing"]`)
    const url = `${scoped('/github/prs')}?filter=failing`
    expect(browser.waitForValue(locationJs, (value) => value === url)).toBe(url)
  }, 90_000)

  // Rule: Accessibility rules (focus; styles/accessibility.css).
  it('is keyboard operable: Tab reaches a pill with a visible focus ring and Enter opens its filter', () => {
    openList('/github/prs')
    expect(browser.waitForValue(countsJs(PILLS), sameJson(PR_COUNTS))).toEqual(PR_COUNTS)
    focusWithKeyboard(browser, `${PILLS} [data-gh-filter="mine"]`)
    const ring = browser.waitForValue<Record<string, unknown>>(`(() => {
      const el = document.activeElement;
      if (!el || el.getAttribute('data-gh-filter') !== 'mine') return null;
      const style = getComputedStyle(el);
      return { focusVisible: el.matches(':focus-visible'), ring: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 || style.boxShadow !== 'none' };
    })()`)
    expect(ring).toEqual({ focusVisible: true, ring: true })
    browser.press('Enter')
    const url = `${scoped('/github/prs')}?filter=mine`
    expect(browser.waitForValue(locationJs, (value) => value === url)).toBe(url)
    expect(browser.waitForValue(rowNumbersJs, sameJson([201, 202]))).toEqual([201, 202])
  }, 90_000)

  it('is keyboard operable on a wide page too', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.goto(`${base}${scoped('/github?filter=all')}`)
    browser.waitForFunction(`document.querySelectorAll(${JSON.stringify(ROWS)}).length === ${ISSUES.length}`)
    expect(browser.evaluate(`document.querySelector(${JSON.stringify(PILLS)}).checkVisibility()`)).toBe(true)
    focusWithKeyboard(browser, `${PILLS} [data-gh-filter="has-task"]`)
    expect(waitForSettledSample(browser, `Boolean(document.activeElement?.matches(':focus-visible') && document.activeElement.getAttribute('data-gh-filter') === 'has-task')`)).toBe(true)
    browser.press('Enter')
    const url = `${scoped('/github')}?filter=has-task`
    expect(browser.waitForValue(locationJs, (value) => value === url)).toBe(url)
    expect(browser.waitForValue(currentJs(PILLS), sameJson(['has-task']))).toEqual(['has-task'])
  }, 90_000)

  // Rule: Accessibility rules (reduced motion; styles/accessibility.css).
  it('runs no animation or transition on the filter pills under reduced motion', () => {
    withSession('reduced', PHONE, (calm) => {
      route(calm)
      calm.setReducedMotion()
      calm.goto(`${base}${scoped('/github')}`)
      calm.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)}) !== null`)
      expect(calm.waitForValue(countsJs(PILLS), sameJson(ISSUE_COUNTS))).toEqual(ISSUE_COUNTS)
      const facts = calm.waitForValue<Record<string, unknown>>(`(() => {
        const box = document.querySelector('${PILLS}');
        if (!box) return null;
        const nodes = [box, ...box.querySelectorAll('*')];
        return {
          reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
          animations: nodes.flatMap((node) => node.getAnimations()).length,
          transitions: [...new Set(nodes.map((node) => getComputedStyle(node).transitionDuration))].filter((d) => d.split(',').some((part) => parseFloat(part) > 0.001)),
        };
      })()`)
      expect(facts).toEqual({ reduced: true, animations: 0, transitions: [] })
    })
  }, 90_000)

  it('lays the issues out under the chips beside the preview after the phone list is resized to desktop', () => {
    openList()
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(PILLS)})?.checkVisibility() === true && document.querySelector(${JSON.stringify(PREVIEW)})?.checkVisibility() === true`)
    const facts = waitForSettledSample<Record<string, boolean>>(browser, `(() => {
      const list = document.querySelector('[data-slot="gh-list"]');
      const header = document.querySelector('[data-slot="gh-header"]');
      if (!list || !header) return null;
      const rect = list.getBoundingClientRect();
      return { listVisible: rect.height > 0 && list.offsetParent !== null, fullWidth: Math.abs(rect.width - header.getBoundingClientRect().width) <= 1, overflow: document.documentElement.scrollWidth > innerWidth };
    })()`)
    expect(facts).toEqual({ listVisible: true, fullWidth: true, overflow: false })
  }, 90_000)

  it('restores Intake and the filters with one Retry after the project list failed, without a reload', () => {
    withSession('project-list', DESKTOP, (target) => {
      const retry = '[data-slot="project-list-banner"] button'
      const listRoute = '**/api/v1/projects'
      const readsJs = `performance.getEntriesByType('resource').filter((entry) => new URL(entry.name).pathname === '/api/v1/projects').length`
      const reads = () => target.waitForStable<number>(`window.__cezIdle ? ${readsJs} : null`, { holdMs: 1_000 })
      route(target)
      target.abortRoute(listRoute)
      target.goto(`${base}${scoped('/github?filter=has-task')}`)
      target.waitForFunction(`document.querySelector('${retry}')?.disabled === false`)
      expect(target.count(station('github'))).toBe(0)
      const failed = reads()
      target.evaluate(`window.__sameDocument = true`)

      target.click(retry)
      expect(target.waitForStable<number>(`document.querySelector('${retry}')?.disabled === false ? ${readsJs} : null`, { holdMs: 1_000, matcher: (count) => count > failed })).toBe(failed + 1)
      target.unroute(listRoute)
      target.click(retry)
      target.waitForFunction(`document.querySelector('${retry}') === null && document.querySelector('${station('github')}') !== null`)
      expect(target.waitForValue(countsJs(PILLS), sameJson(ISSUE_COUNTS))).toEqual(ISSUE_COUNTS)
      expect(target.waitForValue(rowNumbersJs, sameJson([101, 103]))).toEqual([101, 103])
      expect(reads()).toBe(failed + 2)
      expect(target.evaluate(`window.__sameDocument`)).toBe(true)
    })
  }, 90_000)

  it('leaves the other phone views on their own screens', () => {
    browser.setViewport(PHONE.width, PHONE.height)
    browser.goto(`${base}${scoped('/finished')}`)
    browser.waitForFunction(`document.querySelector('[data-route="finished"]') !== null`)
    expect(browser.count(PILLS)).toBe(0)
    expect(browser.count(SECTION_LIST)).toBe(0)
    browser.goto(`${base}/settings/global/appearance`)
    browser.waitForFunction(`document.querySelector('[data-route="settings-global-appearance"]') !== null`)
    expect(browser.count(PILLS)).toBe(0)
  }, 90_000)
})

describe('New task page while the project list is unavailable (hearsay-tools/squawk#6115)', () => {
  it('locks the default draft while the project list is read, and keeps its text', async () => {
    const prompt = 'textarea[aria-label="Describe a task for the agent"]'
    const retry = '[data-slot="project-list-banner"] button'
    const draftJs = `(() => {
      const field = document.querySelector('${prompt}')
      return { same: field === window.__field, text: field.value, readOnly: field.readOnly,
        reason: document.body.innerText.includes('Reading the project list. You can edit again if it fails.') }
    })()`
    const locked = { same: true, text: 'Typed before', readOnly: true, reason: true }
    // Nobody names the start project: health does not answer, and the test answers for the list.
    const setup = `const send = globalThis.fetch;
      const fail = () => Promise.reject(new TypeError('Failed to fetch'));
      globalThis.__hold = false;
      globalThis.fetch = (input, init) => {
        const path = new URL(input.url ?? input, location.href).pathname;
        if (path !== '/api/v1/health' && path !== '/api/v1/projects') return send(input, init);
        if (path === '/api/v1/health' || !globalThis.__hold) return fail();
        return new Promise((resolve) => { globalThis.__answer = resolve }).then((ok) => ok ? send(input, init) : fail());
      };`
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    await withFiniteLive(browser, () => {
      browser.goto(`${base}/p/default/new`)
      browser.waitForFunction(`document.querySelector('${retry}')?.disabled === false && document.querySelector('${prompt}')?.disabled === false`)
      browser.fill(prompt, 'Typed before')
      browser.evaluate(`window.__field = document.querySelector('${prompt}'); window.__hold = true`)
      browser.click(retry)
      expect(browser.waitForValue(draftJs, sameJson(locked))).toEqual(locked)
      browser.screenshot(`${artifactsDir}/default-draft-locked.png`, { viewport: true })

      browser.evaluate(`window.__answer(false)`)
      const open = { ...locked, readOnly: false, reason: false }
      expect(browser.waitForValue(draftJs, sameJson(open))).toEqual(open)

      browser.click(retry)
      expect(browser.waitForValue(draftJs, sameJson(locked))).toEqual(locked)
      browser.evaluate(`window.__answer(true)`)
      browser.waitForFunction(`location.pathname === '${scoped('/new')}' && document.querySelector('${retry}') === null`)
      expect(browser.evaluate(`JSON.parse(localStorage.getItem('cez-new-task-draft:default')).text`)).toBe('Typed before')
      browser.evaluate(`localStorage.removeItem('cez-new-task-draft:default')`)
    }, setup)
  }, 90_000)
})

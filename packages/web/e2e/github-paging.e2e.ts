import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createGitHubFixture, DESKTOP } from './github-fixture'
import type { GitHubFixture } from './github-fixture'
import { settleVisual } from './visual-ready'

/**
 * The GitHub list pages as the user scrolls (hearsay-tools/cezarion#1183, port of
 * open-mercato/cezar#1374): the virtualizer and the load-more sentinel both follow the element
 * that really scrolls: the shell's `main`, since the list is one column in the page
 * (hearsay-tools/squawk#4417). jsdom has no layout, so only a real browser proves the binding.
 *
 * Both pages are served through Chrome's network layer, which also answers the live head read the
 * shared worker makes. The first page's pattern ends at `limit=50`, so it never matches the second
 * page's request, which carries a cursor after it.
 */

const sessionId = `e2e-ghp-${process.pid}`
const PHONE = { width: 360, height: 640 }
const REPO = 'example/paging-fixture'
const FIRST = 5001
const PAGE_ONE = 50
const TOTAL = 100
const LAST = FIRST + TOTAL - 1

const PAGE_ONE_ROUTE = '**/github?limit=50'
const PAGE_TWO_ROUTE = '**/github?limit=50&*'
const COUNTS_ROUTE = '**/github/comment-counts?*'

const issue = (number: number) => ({
  kind: 'issue', number, title: `Paged issue ${number}`, author: 'reporter', createdAt: '2026-10-01T00:00:00Z',
  labels: ['seed'], url: `https://github.com/${REPO}/issues/${number}`, comments: 0,
})
const issues = (from: number, count: number) => Array.from({ length: count }, (_, index) => issue(from + index))
const page = (rows: unknown[], issuesNextCursor: string | null) => ({
  available: true, repo: REPO, syncedAt: '2026-10-01T00:00:00Z', issues: rows, prs: [], labelColors: {},
  issuesTotal: TOTAL, prsTotal: 0, issuesNextCursor, prsNextCursor: null,
})

let browser: GitHubFixture['browser']
let openGitHub: GitHubFixture['openGitHub']

beforeAll(async () => {
  ({ browser, openGitHub } = await createGitHubFixture(sessionId))
  browser.routeJson(PAGE_ONE_ROUTE, page(issues(FIRST, PAGE_ONE), 'c1'))
  browser.routeJson(PAGE_TWO_ROUTE, page(issues(FIRST + PAGE_ONE, TOTAL - PAGE_ONE), null))
  browser.routeJson(COUNTS_ROUTE, { available: true, counts: {} })
})

beforeEach(() => {
  browser.goto('about:blank')
})

afterAll(() => {
  for (const pattern of [PAGE_ONE_ROUTE, PAGE_TWO_ROUTE, COUNTS_ROUTE]) {
    try {
      browser?.unroute(pattern)
    } catch {
      /* the session may already be gone */
    }
  }
  browser?.close()
})

const main = '[data-slot="main"]'
const row = (n: number) => `[data-slot="gh-list"] [data-slot="gh-row"][data-number="${n}"]`
const scroll = (edge: 'top' | 'end') => browser.evaluate(`(() => {
  const owner = document.querySelector('${main}');
  owner.scrollTop = ${edge === 'top' ? '0' : 'owner.scrollHeight'};
})()`)

function waitForRow(n: number, focused = false) {
  browser.waitForFunction(`(() => {
    const row = document.querySelector('${row(n)}');
    const owner = document.querySelector('${main}').getBoundingClientRect();
    if (!row || !row.checkVisibility({ visibilityProperty: true })) return false;
    const r = row.getBoundingClientRect();
    return (!${focused} || document.activeElement === row) && r.top >= owner.top - 1 && r.bottom <= owner.bottom + 1;
  })()`)
}

describe('GitHub list paging (#1183)', () => {
  it.each([DESKTOP, PHONE])('loads the next page by scrolling the main pane at $width', async ({ width, height }) => {
    browser.setViewport(width, height)
    await openGitHub('/github')
    waitForRow(FIRST)
    scroll('end')
    browser.waitForFunction(`!document.querySelector('[data-slot="gh-load-more"]')`)
    scroll('end')
    waitForRow(LAST)
    // The All open chip and, where drawn, the tab name the exact total, not the loaded rows.
    expect(browser.text('[data-gh-filter="all"] [data-slot="gh-filter-count"]')).toBe(String(TOTAL))
    if (width === PHONE.width) expect(browser.text('[data-slot="gh-tabs"] a:first-child')).toBe(`Issues · ${TOTAL}`)
    expect(browser.count('[data-slot="gh-list"] [data-slot="gh-row"]')).toBeLessThan(TOTAL)
  }, 60_000)

  it('reveals unmounted rows in both directions and returns to a second-page match with its filters', async () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    const search = '?filter=all&q=Paged&label=seed'
    await openGitHub(`/github${search}`)
    waitForRow(FIRST)
    browser.click('[data-slot="gh-load-more-manual"]')
    browser.waitForFunction(`!document.querySelector('[data-slot="gh-load-more"]')`)
    scroll('top')
    waitForRow(FIRST)
    expect(browser.count(row(LAST))).toBe(0)
    // Give focus to a control outside the rows. K starts at the end of the entire loaded list.
    browser.evaluate(`document.querySelector('[data-slot="gh-label-filter"]').focus()`)
    browser.press('k')
    waitForRow(LAST, true)
    browser.press('k')
    waitForRow(LAST - 1, true)
    browser.press('j')
    waitForRow(LAST, true)
    browser.press('Enter')
    browser.waitForFunction(`location.pathname.endsWith('/github/issues/${LAST}') && document.querySelector('[data-slot="gh-back"]') !== null`)
    browser.click('[data-slot="gh-back"]')
    waitForRow(LAST)
    expect(browser.evaluate('location.search')).toBe(search)
    expect(browser.evaluate(`document.querySelector('[data-slot="gh-search"]').value`)).toBe('Paged')
    expect(browser.count(row(FIRST))).toBe(0)
    browser.press('j')
    waitForRow(LAST, true)
    browser.press('k')
    waitForRow(LAST - 1, true)
    // Back keeps adjusting the offset while the virtualizer measures the returned window.
    settleVisual(browser, row(LAST - 1))
    scroll('top')
    waitForRow(FIRST)
    browser.waitForFunction(`!document.querySelector('${row(LAST - 1)}')`)
    browser.press('j')
    waitForRow(LAST, true)
    browser.evaluate(`document.querySelector('[data-slot="gh-label-filter"]').focus()`)
    browser.press('j')
    waitForRow(FIRST, true)
  }, 60_000)
})

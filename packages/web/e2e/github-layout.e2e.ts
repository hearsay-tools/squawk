import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { clickInView, settleVisual, waitForSettledSample } from './visual-ready'
import { dismissWithEscape } from './contrast'
import { clearWithKeyboard } from './clear-field'
import { artifactsDir, createGitHubFixture, DESKTOP, openWorkflowMenu, waitForThread } from './github-fixture'
import type { GitHubFixture, GithubPayload } from './github-fixture'

const sessionId = `e2e-ghl-${process.pid}`
const REVIEW_PHONE = { width: 360, height: 640 }
// Below md the narrows are one row that scrolls sideways (`gh-filter-narrows`). Focus or a click
// may scroll that row, so the picker's place is measured in the row's content, not on the screen.
const NARROWS_SCROLL = `(document.querySelector('[data-slot="gh-filter-narrows"]')?.scrollLeft ?? 0)`

/** Click a narrow as a user does on a phone: swipe the row sideways until the control shows, then
 *  tap. A click on a control outside the viewport would make the browser centre it and scroll the
 *  page too, which the geometry samples would read as a layout move. */
function clickInNarrows(selector: string): void {
  waitForSettledSample<boolean>(browser, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth;
  })()`, inView => inView)
  browser.click(selector)
}

let browser: GitHubFixture['browser']
let baseUrl: GitHubFixture['baseUrl']
let forgeAvailable: GitHubFixture['forgeAvailable']
let api: GitHubFixture['api']
let scoped: GitHubFixture['scoped']
let rememberGithubView: GitHubFixture['rememberGithubView']
let waitForGitHubSurface: GitHubFixture['waitForGitHubSurface']
let openGitHub: GitHubFixture['openGitHub']
let clickGitHubTab: GitHubFixture['clickGitHubTab']

beforeAll(async () => {
  ({ browser, baseUrl, forgeAvailable, api, scoped, rememberGithubView, waitForGitHubSurface, openGitHub, clickGitHubTab } = await createGitHubFixture(sessionId))
})

beforeEach(async () => {
  await rememberGithubView('issues')
  browser.setViewport(DESKTOP.width, DESKTOP.height)
  browser.goto('about:blank')
})

afterAll(() => {
  browser?.close()
})

// hearsay-tools/squawk#4417: one full-width column inside TablePage, like Skills. A row opens a
// summary in place; the detail is a page of its own with Back to the same list.
const SINGLE_COLUMN = `(() => {
  const list = document.querySelector('[data-slot="gh-list"]');
  const header = document.querySelector('[data-slot="gh-header"]');
  const main = document.querySelector('[data-slot="main"]');
  if (!list || !header || !main || !document.querySelector('[data-slot="gh-row"]')) return null;
  const l = list.getBoundingClientRect(), h = header.getBoundingClientRect();
  return {
    listFillsBody: Math.abs(l.width - h.width) <= 1,
    listBelowHeader: l.top >= h.bottom - 1,
    noDetail: document.querySelector('[data-slot="gh-detail"]') === null,
    noHandle: document.querySelector('[data-slot="gh-list-resize-handle"]') === null,
    listScrollsWithPage: getComputedStyle(list).overflowY === 'visible',
    overflow: document.documentElement.scrollWidth > innerWidth || main.scrollWidth > main.clientWidth + 1,
  };
})()`
const SINGLE_COLUMN_OK = {
  listFillsBody: true, listBelowHeader: true, noDetail: true, noHandle: true, listScrollsWithPage: true, overflow: false,
}

const ROW_SUMMARY = (number: number) => `(() => {
  const row = document.querySelector('[data-slot="gh-row"][data-number="${number}"]');
  const summary = row?.nextElementSibling;
  const list = document.querySelector('[data-slot="gh-list"]');
  if (!row || !summary || summary.getAttribute('data-slot') !== 'gh-row-summary' || !list) return null;
  const open = summary.querySelector('[data-action="gh-row-open"]');
  const handoff = summary.querySelector('[data-action="gh-row-handoff"], [data-action="gh-row-view-task"]');
  if (!open || !handoff) return null;
  const s = summary.getBoundingClientRect(), l = list.getBoundingClientRect();
  const main = document.querySelector('[data-slot="main"]');
  return {
    expanded: row.getAttribute('aria-expanded') === 'true',
    insideList: s.left >= l.left - 1 && s.right <= l.right + 1,
    actionsTall: [open, handoff].every(el => el.getBoundingClientRect().height >= (innerWidth < 768 ? 44 : 28)),
    overflow: document.documentElement.scrollWidth > innerWidth || main.scrollWidth > main.clientWidth + 1,
  };
})()`

const DETAIL_PAGE = `(() => {
  const detail = document.querySelector('[data-slot="gh-detail"]');
  const back = document.querySelector('[data-slot="gh-back"]');
  const body = document.querySelector('[data-route="github"] [data-slot="page-shell-body"]');
  const main = document.querySelector('[data-slot="main"]');
  if (!detail || !back || !body || !document.querySelector('[data-slot="gh-detail-inner"]')) return null;
  return {
    fullWidth: Math.abs(detail.getBoundingClientRect().width - body.getBoundingClientRect().width) <= 1,
    noList: document.querySelector('[data-slot="gh-list"]') === null,
    backVisible: back.checkVisibility() && back.getBoundingClientRect().height >= 44,
    overflow: document.documentElement.scrollWidth > innerWidth || main.scrollWidth > main.clientWidth + 1,
  };
})()`

it.each([{ width: 1440, height: 900 }, REVIEW_PHONE].flatMap(viewport =>
  (['light', 'dark'] as const).flatMap(theme => (['issues', 'prs'] as const).map(view => ({ ...viewport, theme, view })))))(
  'lists $view in one column, opens a row in place and the detail as a page at $width / $theme (hearsay-tools/squawk#4417)',
  async ({ width, height, theme, view }) => {
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    const first = gh[view][0]
    if (!first) throw new Error(`the dry-run catalog serves no ${view}`)
    browser.setViewport(width, height)
    await openGitHub(view === 'issues' ? '/github?filter=all' : '/github/prs')
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    expect(waitForSettledSample(browser, SINGLE_COLUMN)).toEqual(SINGLE_COLUMN_OK)

    // On a phone the issue filters push the first row below the fold: scroll, settle, then click.
    clickInView(browser, `[data-slot="gh-row"][data-number="${first.number}"]`)
    expect(waitForSettledSample(browser, ROW_SUMMARY(first.number))).toEqual({
      expanded: true, insideList: true, actionsTall: true, overflow: false,
    })
    settleVisual(browser, '[data-route="github"]', { theme, idle: true })
    browser.screenshot(`${artifactsDir}/github-single-column-${view}-${width}-${theme}.png`, { viewport: true })

    clickInView(browser, `[data-slot="gh-row"][data-number="${first.number}"] + [data-slot="gh-row-summary"] [data-action="gh-row-open"]`)
    const detailPath = scoped(`/github/${view}/${first.number}`)
    browser.waitForFunction(`location.pathname === ${JSON.stringify(detailPath)}`)
    expect(waitForSettledSample(browser, DETAIL_PAGE)).toEqual({ fullWidth: true, noList: true, backVisible: true, overflow: false })
    browser.screenshot(`${artifactsDir}/github-detail-page-${view}-${width}-${theme}.png`, { viewport: true })

    browser.click('[data-slot="gh-back"]')
    browser.waitForFunction(`location.pathname === ${JSON.stringify(scoped(view === 'issues' ? '/github' : '/github/prs'))}`)
    expect(waitForSettledSample(browser, SINGLE_COLUMN)).toEqual(SINGLE_COLUMN_OK)
    // Back lands on the row the detail was opened from, still open, not on the top of the page.
    // On a phone the issue filters push that row below the fold of a list read from the top.
    expect(waitForSettledSample(browser, `(() => {
      const row = document.querySelector('[data-slot="gh-row"][data-number="${first.number}"]');
      if (!row) return null;
      const r = row.getBoundingClientRect();
      return { expanded: row.getAttribute('aria-expanded'), inView: r.top >= 0 && r.bottom <= innerHeight };
    })()`)).toEqual({ expanded: 'true', inView: true })
  },
  60_000,
)

describe('the GitHub tab against the live dry-run server', () => {
  it.each([REVIEW_PHONE, DESKTOP].flatMap(viewport =>
    (['light', 'dark'] as const).flatMap(theme =>
      (['comfortable', 'ultra'] as const).map(density => ({ viewport, theme, density })),
    ),
  ))('lays out long titles at $viewport.width px in $theme / $density', async ({ viewport, theme, density }) => {
    expect(forgeAvailable).toBe(true)

    const longTitle =
      'Keep the shared GitHub synchronization workflow readable when several records begin with exactly the same words but end differently'
    const longAuthor = 'a-contributor-with-a-deliberately-long-github-login'
    const observations: Array<Record<string, unknown>> = []
    // The long title and login arrive as DATA, through the route's own `/api/v1/github` query,
    // rather than being written into the rendered row (#416): the mock catalog's first issue and
    // first PR come back renamed, and the component lays them out itself. Writing the strings
    // into React-owned nodes meant a re-render could restore the short ones mid-measurement —
    // or, committing against a replaced text node, take the whole root down.
    const relabelled = await api<GithubPayload>('/api/v1/github')
    const stub = JSON.stringify({
      ...relabelled,
      issues: relabelled.issues.map((issue, index) =>
        index === 0 ? { ...issue, title: longTitle, author: longAuthor } : issue,
      ),
      prs: relabelled.prs.map((pr, index) => (index === 0 ? { ...pr, title: longTitle, author: longAuthor } : pr)),
    })

    const previous = await api<{ appearance?: unknown }>('/api/v1/workspace/ui-state')
    const writeAppearance = async (appearance: unknown) => {
      const response = await fetch(`${baseUrl}/api/v1/workspace/ui-state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appearance }),
      })
      expect(response.ok).toBe(true)
    }
    try {
      await writeAppearance({ accent: 'cezarion', density, width: 'narrow' })
      browser.setViewport(viewport.width, viewport.height)
      // Land somewhere else first, install the stub, then reach GitHub by a CLIENT
      // navigation — the same order the loading/empty/error cases below use, because a
      // `goto` would reload the page and take the stub with it.
      await rememberGithubView('issues')
      browser.goto(`${baseUrl}${scoped('/')}`)
      browser.waitForFunction(`document.querySelector('a[href="${scoped('/github')}"]') !== null`)
      browser.evaluate(`(() => {
        document.documentElement.classList.toggle('light', ${theme === 'light'})
        const nativeFetch = window.fetch;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
          if (new URL(url, location.href).pathname.endsWith('/github')) {
            return Promise.resolve(new Response(${JSON.stringify(stub)}, { status: 200, headers: { 'content-type': 'application/json' } }));
          }
          return nativeFetch(input, init);
        };
        document.querySelector('a[href="${scoped('/github')}"]').click();
      })()`)
      if (viewport === REVIEW_PHONE) {
        // A phone lands on the filter index (#622); All issues pushes the list under test.
        browser.waitForFunction(`document.querySelector('[data-slot="github-filter-screen"] [data-gh-filter="all"]') !== null`)
        browser.click('[data-slot="github-filter-screen"] [data-gh-filter="all"]')
      }
      waitForGitHubSurface(scoped('/github'))

      for (const view of ['issues', 'prs'] as const) {
        const path: '/github' | '/github/prs' = view === 'issues' ? '/github' : '/github/prs'
        clickGitHubTab(path)
        browser.waitForFunction(
          `document.querySelector('[data-slot="gh-row"]')?.getAttribute('data-kind') === ${JSON.stringify(view === 'issues' ? 'issue' : 'pr')}
             && document.querySelector('[data-slot="gh-row"]').textContent.includes(${JSON.stringify(longTitle)})`,
        )
        const facts = waitForSettledSample(browser, `(() => {
          const row = document.querySelector('[data-slot="gh-row"]')
          const ref = row.querySelector('[data-slot="gh-row-ref"]')
          const title = row.querySelector('[data-slot="gh-row-title"]')
          const meta = row.querySelector('[data-slot="gh-row-meta"]')
          const labels = row.querySelector('[data-slot="gh-row-labels"]')
          const titleStyle = getComputedStyle(title)
          const titleRect = title.getBoundingClientRect()
          const refRect = ref.getBoundingClientRect()
          const metaRect = meta.getBoundingClientRect()
          const labelsRect = labels?.getBoundingClientRect()
          const lineHeight = Number.parseFloat(titleStyle.lineHeight)
          const shown = [...meta.children].filter((child) => child.checkVisibility() && child.getBoundingClientRect().width > 0)
          return {
            titleLines: Math.round(titleRect.height / lineHeight),
            titleClamped: title.scrollHeight > title.clientHeight,
            titleOverflowing: title.scrollWidth > title.clientWidth,
            refOffset: Math.abs(refRect.top - titleRect.top),
            refBeforeTitle: refRect.right <= titleRect.left,
            labelsBelowTitle: !labelsRect || (labelsRect.top >= titleRect.bottom && labelsRect.left === titleRect.left),
            metaBesideTitle: metaRect.left >= titleRect.right && Math.abs(metaRect.top - titleRect.top) <= 1,
            metaBelowLabels: metaRect.top >= (labelsRect?.bottom ?? titleRect.bottom) && metaRect.left === titleRect.left,
            metaLines: new Set(shown.map((child) => Math.round(child.getBoundingClientRect().top + child.getBoundingClientRect().height / 2))).size,
            authorInRow: row.textContent.includes(${JSON.stringify(longAuthor)}),
            pageOverflow: document.documentElement.scrollWidth > innerWidth,
            listWidth: document.querySelector('[data-slot="gh-list"]').getBoundingClientRect().width,
            light: document.documentElement.classList.contains('light'),
            appliedDensity: document.documentElement.dataset.density ?? 'comfortable',
            titleText: title.textContent,
          }
        })()`) as {
          titleLines: number
          titleClamped: boolean
          titleOverflowing: boolean
          refOffset: number
          refBeforeTitle: boolean
          labelsBelowTitle: boolean
          metaBesideTitle: boolean
          metaBelowLabels: boolean
          metaLines: number
          authorInRow: boolean
          pageOverflow: boolean
          listWidth: number
          light: boolean
          appliedDensity: string
          titleText: string
        }

        observations.push({ viewport, theme, density, view, ...facts })
        // The row really is laying out the long title, and it came from the payload.
        expect(facts.titleText).toBe(longTitle)
        // The author is named in the opened summary, never in the folded row.
        expect(facts.authorInRow).toBe(false)
        expect(facts.light).toBe(theme === 'light')
        expect(facts.appliedDensity).toBe(density)
        // The number chip leads the row on the title's first line; labels sit under the title.
        expect(facts.refBeforeTitle).toBe(true)
        expect(facts.refOffset).toBeLessThanOrEqual(3)
        expect(facts.labelsBelowTitle).toBe(true)
        expect(facts.pageOverflow).toBe(false)
        if (viewport.width === REVIEW_PHONE.width) {
          // A narrow list clamps the title and wraps the facts under the labels.
          expect(facts.titleLines).toBe(2)
          expect(facts.titleClamped).toBe(true)
          expect(facts.metaBelowLabels).toBe(true)
        } else {
          // A wide list shows the whole title and keeps the facts in one line beside it.
          expect(facts.titleLines).toBeGreaterThanOrEqual(1)
          expect(facts.titleOverflowing).toBe(false)
          expect(facts.metaBesideTitle).toBe(true)
          expect(facts.metaLines).toBe(1)
          expect(facts.listWidth).toBeGreaterThan(0)
        }
      }

      browser.screenshot(
        `${artifactsDir}/github-titles-${viewport.width}-${theme}-${density}.png`,
        { viewport: true },
      )
      expect(observations).toHaveLength(2)
    } finally {
      await writeAppearance(previous.appearance ?? {})
      browser.setViewport(DESKTOP.width, DESKTOP.height)
    }
  }, 60_000)
})

// #724: GitHub hand-off pills follow the Runner · Model · Effort layout New Task and Continue share.
const ENGINE_ROW_FACTS = `(() => {
  const box = document.querySelector('[data-slot="engine-row-box"]');
  const hand = document.querySelector('[data-slot="gh-hand"]');
  const slots = ['runner-pill', 'model-pill', 'effort-pill'];
  const rects = Object.fromEntries(slots.map(slot => [slot, document.querySelector('[data-slot="' + slot + '"]')?.getBoundingClientRect()]));
  if (!box || !hand || slots.some(slot => !rects[slot])) return null;
  const { 'runner-pill': runner, 'model-pill': model, 'effort-pill': effort } = rects;
  const near = (a, b) => Math.abs(a - b) <= 2;
  return {
    innerWidth,
    boxWidth: Math.round(box.getBoundingClientRect().width),
    domOrder: [...box.querySelectorAll('[data-slot$="pill"]')].map(el => el.getAttribute('data-slot')),
    oneRow: near(runner.top, model.top) && near(model.top, effort.top),
    leftToRight: runner.right <= model.left + 2 && model.right <= effort.left + 2,
    modelWidest: model.width > runner.width && model.width > effort.width,
    topPairShareRow: near(runner.top, effort.top),
    modelBelow: model.top >= Math.max(runner.bottom, effort.bottom) - 2,
    modelSpansRow: near(model.left, runner.left) && near(model.right, effort.right),
    minHeight: Math.min(runner.height, model.height, effort.height),
    panelOverflow: hand.scrollWidth > hand.clientWidth,
    pageOverflow: document.documentElement.scrollWidth > innerWidth,
  };
})()`

interface EngineRowFacts {
  innerWidth: number
  boxWidth: number
  domOrder: string[]
  oneRow: boolean
  leftToRight: boolean
  modelWidest: boolean
  topPairShareRow: boolean
  modelBelow: boolean
  modelSpansRow: boolean
  minHeight: number
  panelOverflow: boolean
  pageOverflow: boolean
}

const WIDE_ORDER = ['runner-pill', 'model-pill', 'effort-pill']
const COMPACT_ORDER = ['runner-pill', 'effort-pill', 'model-pill']

// Engine pills share the default Button height: 36px from 48rem up, 44px below (web-ui.md § Button sizes).
const pillFloor = (f: EngineRowFacts) => f.innerWidth < 768 ? 44 : 36
const isWideRow = (f: EngineRowFacts | null): f is EngineRowFacts =>
  f !== null && f.boxWidth >= 550 && f.domOrder.join() === WIDE_ORDER.join() && f.oneRow && f.leftToRight && f.modelWidest
  && !f.panelOverflow && !f.pageOverflow && f.minHeight >= pillFloor(f)
const isCompactRow = (f: EngineRowFacts | null): f is EngineRowFacts =>
  f !== null && f.boxWidth < 550 && f.domOrder.join() === COMPACT_ORDER.join() && f.topPairShareRow && f.modelBelow && f.modelSpansRow
  && !f.panelOverflow && !f.pageOverflow && f.minHeight >= pillFloor(f)

async function openHandoffAt(viewport: { width: number; height: number }, theme: 'light' | 'dark') {
  const gh = await api<GithubPayload>('/api/v1/github')
  const first = gh.issues[0]!
  browser.setViewport(viewport.width, viewport.height)
  await openGitHub(`/github/issues/${first.number}`)
  browser.waitForFunction(`document.querySelector('[data-slot="gh-hand"]') !== null`)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.querySelector('[data-slot="gh-hand"]').scrollIntoView({block:'start'})`)
}

// #795: observe settled layout independently of the expected row arrangement.
// Keep every #724 expectation, asserting it on the accepted sample.
const settledEngineRow = (expected: (f: EngineRowFacts | null) => f is EngineRowFacts): EngineRowFacts => {
  const facts = waitForSettledSample<EngineRowFacts>(browser, ENGINE_ROW_FACTS)
  expect(expected(facts)).toBe(true)
  return facts
}

it.each(['light', 'dark'] as const)('puts Runner, Model and Effort on one row on a wide handoff panel, %s (#724)', async (theme) => {
  await openHandoffAt(DESKTOP, theme)
  const facts = settledEngineRow(isWideRow)
  expect(facts.domOrder).toEqual(WIDE_ORDER)
  browser.screenshot(`${artifactsDir}/github-engine-row-wide-${theme}.png`, { viewport: true })
}, 60_000)

it.each(['light', 'dark'] as const)('puts Runner and Effort over a full-width Model on a phone handoff panel, %s (#724)', async (theme) => {
  await openHandoffAt(REVIEW_PHONE, theme)
  // DOM order follows the visual order, so Tab goes Runner, Effort, Model (#492).
  const facts = settledEngineRow(isCompactRow)
  expect(facts.domOrder).toEqual(COMPACT_ORDER)
  browser.screenshot(`${artifactsDir}/github-engine-row-phone-${theme}.png`, { viewport: true })
}, 60_000)

// The phone case cannot tell the container query from the phone media query: both give the same
// geometry. A desktop viewport whose handoff box is under 550px can: only the container query
// (and the JS measure behind the DOM order) applies there. The detail is a full-width page
// (hearsay-tools/squawk#4417), so only a narrow desktop viewport beside the sidebar gets there.
it.each(['light', 'dark'] as const)('compacts the row when the handoff box is under 550px on a desktop-sized viewport, %s (#724)', async (theme) => {
  await openHandoffAt({ width: 800, height: 900 }, theme)
  const facts = settledEngineRow((f): f is EngineRowFacts => isCompactRow(f) && f.innerWidth > 767)
  expect(facts.boxWidth).toBeLessThan(550)
  expect(facts.innerWidth).toBeGreaterThan(767)
  browser.screenshot(`${artifactsDir}/github-engine-row-narrow-box-${theme}.png`, { viewport: true })
}, 60_000)

it.each([1440, 402, 360].flatMap(width => ['light', 'dark'].map(theme => ({ width, theme }))))('keeps handoff fields usable at $width / $theme', async ({ width, theme }) => {
  const gh = await api<GithubPayload>('/api/v1/github')
  const first = gh.issues[0]!
  browser.setViewport(width, 1000)
  await openGitHub(`/github/issues/${first.number}`)
  browser.waitForFunction(`document.querySelector('[data-slot="gh-hand"]') !== null`)
  // The thread mounts after its own request and pushes the hand-off box down; its image grows it
  // again when it loads. Scroll, measure and click only the final layout
  // (hearsay-tools/squawk#3762, hearsay-tools/squawk#4561).
  waitForThread(browser)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.dataset.width = 'wide'; delete document.documentElement.dataset.density; document.querySelector('[data-slot="gh-hand"]').scrollIntoView({block:'start'})`)
  // #724: the engine pills share New Task's row, so the geometry depends on the row's own width
  // (>= 550px: one row; narrower, or a phone viewport: Runner + Effort over a full-width Model).
  const facts = browser.waitForStable<Record<string, boolean> | null>(`(() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
    const prompt = rect('[data-slot="gh-custom-prompt"]'), workflow = rect('[data-slot="gh-workflow-trigger"]'), model = rect('[data-slot="model-pill"]'), effort = rect('[data-slot="effort-pill"]'), account = rect('[aria-label="Account"]');
    if (!prompt || !workflow || !model || !effort || !account) return null;
    const compact = innerWidth <= 767 || rect('[data-slot="engine-row-box"]').width < 550;
    // Judged from geometry: Model sits below Effort exactly when the rule says the row is compact.
    return {
      promptFirst: prompt.bottom < workflow.top,
      rowBeforeAccount: Math.max(model.bottom, effort.bottom) < account.top,
      // Model takes the row's flexible track, so it is wider than every sibling pill. A fixed ratio
      // to Effort would hang on the length of Effort's label, not on the layout.
      modelFillsRow: compact ? model.width > effort.width : model.width > Math.max(effort.width, rect('[data-slot="runner-pill"]')?.width ?? 0),
      layoutMatchesWidth: compact === (model.top >= effort.bottom - 2),
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  })()`, {
    holdMs: 200,
    matcher: (f) => f !== null,
  })
  expect(facts).toEqual({ promptFirst: true, rowBeforeAccount: true, modelFillsRow: true, layoutMatchesWidth: true, overflow: false })
  expect(browser.evaluate(`(() => {
    const page = document.querySelector('[data-route="github"]');
    document.documentElement.dataset.width = 'narrow';
    const narrow = page.getBoundingClientRect().width;
    document.documentElement.dataset.width = 'wide';
    return Math.abs(page.getBoundingClientRect().width - narrow);
  })()`)).toBeLessThan(1)

  // The page restores the previous case's draft. Clear it with trusted keys so React state
  // observes the clear, then type the draft.
  clearWithKeyboard(browser, '[data-slot="gh-custom-prompt"]')
  browser.fill('[data-slot="gh-custom-prompt"]', 'Review this issue and keep this draft')
  browser.waitForFunction(`document.querySelector('[data-slot="gh-custom-prompt"]').value === 'Review this issue and keep this draft'`)
  settleVisual(browser, '[data-route="github"]', { theme, width: 'wide', idle: true })
  browser.screenshot(`${artifactsDir}/revised-github-handoff-${width}-${theme}.png`, { viewport: true })
  openWorkflowMenu(browser)
  browser.waitForFunction(`document.querySelector('[data-slot="gh-workflow-menu"]') !== null`)
  dismissWithEscape(browser, { content: '[data-slot="gh-workflow-menu"]', focus: '[data-slot="gh-workflow-trigger"]' })
  expect(browser.waitForValue(
    `document.querySelector('[data-slot="gh-custom-prompt"]').value`,
    (value: string) => value === 'Review this issue and keep this draft',
  )).toBe('Review this issue and keep this draft')
}, 90_000)

/** The issue board filter: a combobox trigger whose listbox mounts only while open. */
const BOARD_PICKER = '[role="combobox"][aria-label="Project board"]'

// #721: a metadata refresh used to insert a full-width status paragraph into the wrapping filter
// controls, pushing the board picker and the list down and then back up. A DOM assertion cannot see
// that, so a frame-by-frame sampler records the geometry across the whole delayed refresh.
it.each([{ width: 1440, height: 900 }, { width: 360, height: 640 }].flatMap(viewport => ['light', 'dark'].flatMap(theme => ['ready', 'unavailable'].map(outcome => ({ ...viewport, theme, outcome })))))('keeps filter geometry still while project boards refresh then settle as $outcome at $width / $theme (#721)', async ({ width, height, theme, outcome }) => {
  expect(forgeAvailable).toBe(true)
  const gh = await api<GithubPayload>('/api/v1/github')
  const generation = '00000000-0000-4000-8000-000000000721'
  const projects = [{ id: 'P1', title: 'Delivery', url: 'https://github.com/orgs/mock/projects/1' }]
  const base = { ...gh, projectsState: 'ready', projects, issues: gh.issues.map(issue => ({ ...issue, projectIds: ['P1'] })) }
  const refreshing = { ...base, projectsState: 'refreshing', projectsGeneration: generation }
  const settled = outcome === 'ready'
    ? { generation, state: 'ready', projects, membership: {} }
    : { generation, state: 'unavailable', reason: 'Project lookup failed because GitHub rate limited the metadata request.' }
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}${scoped('/')}`)
  browser.waitForFunction(`document.querySelector('a[href="${scoped('/github')}"]') !== null`)
  browser.evaluate(`(() => {
    const nativeFetch = window.fetch;
    window.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : String(input), location.href);
      const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.pathname.endsWith('/github/projects')) return new Promise(resolve => { window.__finishProjects = () => resolve(json(${JSON.stringify(settled)})); });
      if (url.pathname.endsWith('/github')) return Promise.resolve(json(url.searchParams.get('refresh') === '1' ? ${JSON.stringify(refreshing)} : ${JSON.stringify(base)}));
      return nativeFetch(input, init);
    };
    history.pushState(null, '', '${scoped('/github?filter=all')}'); dispatchEvent(new PopStateEvent('popstate'));
  })()`)
  browser.waitForFunction(`document.querySelector('${BOARD_PICKER}') !== null`)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.dataset.width = 'wide'`)
  // One sample per animation frame of everything the refresh must not move.
  browser.evaluate(`(() => {
    const seen = new Set();
    window.__geometry = seen;
    window.__geometrySamples = 0;
    const box = (el, dx = 0) => { const r = el.getBoundingClientRect(); return [r.top, r.left + dx, r.width, r.height].map(n => Math.round(n * 10) / 10).join(','); };
    const tick = () => {
      const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]');
      const picker = document.querySelector('${BOARD_PICKER}');
      const list = document.querySelector('[data-slot="gh-list"]');
      const search = document.querySelector('[data-slot="gh-search"]');
      if (toolbar && picker && list && search) seen.add(JSON.stringify({ toolbar: box(toolbar), picker: box(picker, ${NARROWS_SCROLL}), list: box(list), search: box(search) }));
      window.__geometrySamples++;
      window.__geometryFrame = requestAnimationFrame(tick);
    };
    tick();
  })()`)
  const status = `document.querySelector('[data-slot="gh-filter-toolbar"] [role="status"]')?.textContent ?? ''`
  browser.click('[data-slot="gh-refresh"]')
  browser.waitForFunction(`(${status}).includes('Refreshing project boards')`)
  // The full text is one tap away and wraps instead of truncating; opening it must not move anything either.
  clickInNarrows('[aria-label="Project board status"]')
  const readPopover = `(() => {
    const el = document.querySelector('[data-slot="gh-issue-status"]');
    if (!el) return null;
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    return { text: el.textContent, lines: Math.round(el.clientHeight / parseFloat(style.lineHeight)), clipped: el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight };
  })()`
  const refreshingPopover = browser.waitForValue<{ text: string; lines: number; clipped: boolean; inside: boolean }>(readPopover, value => Boolean(value?.text.includes('Refreshing project boards')))
  browser.waitForFunction('window.__geometrySamples >= 3')
  settleVisual(browser, '[data-slot="gh-filter-toolbar"]', { theme, width: 'wide' })
  // The delayed /github/projects request must have reached the interceptor before it can be released.
  browser.waitForFunction("typeof window.__finishProjects === 'function'")
  browser.evaluate('window.__finishProjects()')
  browser.waitForFunction(outcome === 'ready'
    ? `!(${status}).includes('Refreshing project boards')`
    : `(${status}).includes('rate limited')`)
  if (outcome === 'ready') browser.waitForFunction(`document.activeElement?.matches('${BOARD_PICKER}')`)
  settleVisual(browser, '[data-route="github"]', { theme, width: 'wide' })
  const facts = browser.evaluate(`(() => {
    cancelAnimationFrame(window.__geometryFrame);
    const samples = [...window.__geometry].map(sample => JSON.parse(sample));
    return {
      distinct: samples.length,
      toolbar: new Set(samples.map(s => s.toolbar)).size,
      picker: new Set(samples.map(s => s.picker)).size,
      list: new Set(samples.map(s => s.list)).size,
      search: new Set(samples.map(s => s.search)).size,
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
      pickerValue: document.querySelector('${BOARD_PICKER}').textContent.trim(),
      rows: document.querySelectorAll('[data-slot="gh-row"]').length,
      focusOnPicker: document.activeElement?.matches('${BOARD_PICKER}') === true,
    };
  })()`) as { distinct: number; toolbar: number; picker: number; list: number; search: number; pageOverflow: boolean; pickerValue: string; rows: number; focusOnPicker: boolean }
  browser.screenshot(`${artifactsDir}/github-refresh-geometry-${width}-${theme}-${outcome}.png`, { viewport: true })
  expect(facts).toMatchObject({ distinct: 1, toolbar: 1, picker: 1, list: 1, search: 1, pageOverflow: false })
  expect(facts.rows).toBeGreaterThan(0)
  // Success dismisses the open status popover; focus must land on a visible control, not <body>.
  if (outcome === 'ready') expect(facts.focusOnPicker).toBe(true)
  expect(refreshingPopover).toMatchObject({ clipped: false, inside: true })
  if (width === 360) expect(refreshingPopover.lines).toBeGreaterThan(2)
  if (outcome === 'unavailable') {
    const unavailablePopover = browser.waitForValue<{ text: string; lines: number; clipped: boolean; inside: boolean }>(readPopover, value => Boolean(value?.text.includes('rate limited')))
    expect(unavailablePopover).toMatchObject({ clipped: false, inside: true })
    if (width === 360) expect(unavailablePopover.lines).toBeGreaterThan(2)
  }
  browser.setViewport(DESKTOP.width, DESKTOP.height)
}, 90_000)

// Review of #721: with NO cached boards the picker used to be sized by its option text, so
// "Loading boards…" -> "Boards unavailable" (or long board names) moved the picker and search.
it.each([{ width: 1440, height: 900 }, { width: 360, height: 640 }].flatMap(viewport => ['light', 'dark'].flatMap(theme => ['unavailable', 'long names'].map(outcome => ({ ...viewport, theme, outcome })))))('keeps filter geometry still without cached boards, settling as $outcome at $width / $theme (#721)', async ({ width, height, theme, outcome }) => {
  expect(forgeAvailable).toBe(true)
  const gh = await api<GithubPayload>('/api/v1/github')
  const generation = '00000000-0000-4000-8000-000000000722'
  const projects = [
    { id: 'P1', title: 'Delivery roadmap for the entire platform engineering organisation', url: 'https://github.com/orgs/mock/projects/1' },
    { id: 'P2', title: 'Q4', url: 'https://github.com/orgs/mock/projects/2' },
  ]
  const loading = { ...gh, projects: undefined, projectsState: 'refreshing', projectsGeneration: generation }
  const settled = outcome === 'long names'
    ? { generation, state: 'ready', projects, membership: {} }
    : { generation, state: 'unavailable', reason: 'Project lookup failed.' }
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}${scoped('/')}`)
  browser.waitForFunction(`document.querySelector('a[href="${scoped('/github')}"]') !== null`)
  browser.evaluate(`(() => {
    const nativeFetch = window.fetch;
    window.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : String(input), location.href);
      const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.pathname.endsWith('/github/projects')) return new Promise(resolve => { window.__finishProjects = () => resolve(json(${JSON.stringify(settled)})); });
      if (url.pathname.endsWith('/github')) return Promise.resolve(json(${JSON.stringify(loading)}));
      return nativeFetch(input, init);
    };
    history.pushState(null, '', '${scoped('/github?filter=all')}'); dispatchEvent(new PopStateEvent('popstate'));
  })()`)
  browser.waitForFunction(`document.querySelector('${BOARD_PICKER}') !== null`)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.dataset.width = 'wide'`)
  browser.evaluate(`(() => {
    const seen = new Set();
    window.__geometry = seen;
    window.__geometrySamples = 0;
    const box = (el, dx = 0) => { const r = el.getBoundingClientRect(); return [r.top, r.left + dx, r.width, r.height].map(n => Math.round(n * 10) / 10).join(','); };
    const tick = () => {
      const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]');
      const picker = document.querySelector('${BOARD_PICKER}');
      const list = document.querySelector('[data-slot="gh-list"]');
      const search = document.querySelector('[data-slot="gh-search"]');
      if (toolbar && picker && list && search) seen.add(JSON.stringify({ toolbar: box(toolbar), picker: box(picker, ${NARROWS_SCROLL}), list: box(list), search: box(search) }));
      window.__geometrySamples++;
      window.__geometryFrame = requestAnimationFrame(tick);
    };
    tick();
  })()`)
  browser.waitForFunction(`document.querySelector('${BOARD_PICKER}')?.textContent.includes('Loading boards') && window.__geometrySamples >= 3`)
  settleVisual(browser, '[data-slot="gh-filter-toolbar"]', { theme, width: 'wide' })
  // The delayed /github/projects request must have reached the interceptor before it can be released.
  browser.waitForFunction("typeof window.__finishProjects === 'function'")
  browser.evaluate('window.__finishProjects()')
  // The board picker lists its boards only while open, so the closed trigger says which state
  // settled: enabled on "All boards" once boards arrived, disabled on "Boards unavailable".
  browser.waitForFunction(outcome === 'long names'
    ? `(() => { const picker = document.querySelector('${BOARD_PICKER}'); return picker && !picker.disabled && picker.textContent.trim() === 'All boards'; })()`
    : `(() => { const picker = document.querySelector('${BOARD_PICKER}'); return picker && picker.disabled && picker.textContent.trim() === 'Boards unavailable'; })()`)
  settleVisual(browser, '[data-route="github"]', { theme, width: 'wide' })
  const facts = browser.evaluate(`(() => {
    cancelAnimationFrame(window.__geometryFrame);
    const samples = [...window.__geometry].map(sample => JSON.parse(sample));
    return {
      distinct: samples.length,
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
    };
  })()`) as { distinct: number; pageOverflow: boolean }
  browser.screenshot(`${artifactsDir}/github-no-boards-geometry-${width}-${theme}-${outcome.replace(' ', '-')}.png`, { viewport: true })
  expect(facts).toEqual({ distinct: 1, pageOverflow: false })
  if (outcome === 'long names') {
    // The boards list only while the picker is open: the long name is offered there, and opening
    // the list moves neither the picker nor the toolbar and search around it.
    const boxes = `(() => {
      const box = (selector, dx = 0) => { const r = document.querySelector(selector).getBoundingClientRect(); return [r.top, r.left + dx, r.width, r.height].map(n => Math.round(n * 10) / 10).join(','); };
      return { toolbar: box('[data-slot="gh-filter-toolbar"]'), picker: box('${BOARD_PICKER}', ${NARROWS_SCROLL}), search: box('[data-slot="gh-search"]') };
    })()`
    const before = browser.evaluate(boxes) as { toolbar: string; picker: string; search: string }
    clickInNarrows(BOARD_PICKER)
    const open = browser.waitForStable<Record<string, unknown> | null>(`(() => {
      if (!document.querySelector('[data-slot="select-item"][data-board="P1"]')?.textContent.includes('Delivery roadmap')) return null;
      return { ...${boxes}, pageOverflow: document.documentElement.scrollWidth > innerWidth };
    })()`, { holdMs: 200, matcher: (value) => value !== null })
    expect(open).toEqual({ ...before, pageOverflow: false })
    dismissWithEscape(browser, { content: '[data-slot="select-content"]', focus: BOARD_PICKER })
  }
  browser.setViewport(DESKTOP.width, DESKTOP.height)
}, 90_000)

// Review of #721: a CLOSED status button holding keyboard focus is hidden by success; focus must be
// handed to a visible control before that, and focus that was elsewhere must stay where it was.
it.each([1440, 360].flatMap(width => ['status button', 'search'].map(focus => ({ width, focus }))))('hands focus on from the closed status button but leaves other focus alone at $width ($focus) (#721)', async ({ width, focus }) => {
  expect(forgeAvailable).toBe(true)
  const gh = await api<GithubPayload>('/api/v1/github')
  const generation = '00000000-0000-4000-8000-000000000723'
  const projects = [{ id: 'P1', title: 'Delivery', url: 'https://github.com/orgs/mock/projects/1' }]
  const base = { ...gh, projectsState: 'ready', projects, issues: gh.issues.map(issue => ({ ...issue, projectIds: ['P1'] })) }
  const refreshing = { ...base, projectsState: 'refreshing', projectsGeneration: generation }
  browser.setViewport(width, width === 360 ? 640 : 900)
  browser.goto(`${baseUrl}${scoped('/')}`)
  browser.waitForFunction(`document.querySelector('a[href="${scoped('/github')}"]') !== null`)
  browser.evaluate(`(() => {
    const nativeFetch = window.fetch;
    window.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : String(input), location.href);
      const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.pathname.endsWith('/github/projects')) return new Promise(resolve => { window.__finishProjects = () => resolve(json(${JSON.stringify({ generation, state: 'ready', projects, membership: {} })})); });
      if (url.pathname.endsWith('/github')) return Promise.resolve(json(url.searchParams.get('refresh') === '1' ? ${JSON.stringify(refreshing)} : ${JSON.stringify(base)}));
      return nativeFetch(input, init);
    };
    history.pushState(null, '', '${scoped('/github?filter=all')}'); dispatchEvent(new PopStateEvent('popstate'));
  })()`)
  browser.waitForFunction(`document.querySelector('${BOARD_PICKER}') !== null`)
  browser.click('[data-slot="gh-refresh"]')
  browser.waitForFunction(`document.querySelector('[data-slot="gh-filter-toolbar"] [role="status"]')?.textContent.includes('Refreshing project boards')`)
  const target = focus === 'search' ? '[data-slot="gh-search"]' : '[aria-label="Project board status"]'
  browser.evaluate(`document.querySelector('${target}').focus()`)
  browser.waitForFunction(`document.activeElement?.matches('${target}')`)
  // The delayed /github/projects request must have reached the interceptor before it can be released.
  browser.waitForFunction("typeof window.__finishProjects === 'function'")
  browser.evaluate('window.__finishProjects()')
  browser.waitForFunction(`document.querySelector('${BOARD_PICKER}') && !document.querySelector('[data-slot="gh-filter-toolbar"] [role="status"]').textContent.includes('Refreshing')`)
  const active = browser.waitForValue(`(() => { const a = document.activeElement; return { body: a === document.body, picker: a?.matches('${BOARD_PICKER}') === true, search: a?.matches('[data-slot="gh-search"]') === true }; })()`, (value: { body: boolean; picker: boolean; search: boolean }) => !value.body && (focus === 'search' ? value.search : value.picker))
  expect(active).toEqual(focus === 'search' ? { body: false, picker: false, search: true } : { body: false, picker: true, search: false })
  browser.setViewport(DESKTOP.width, DESKTOP.height)
}, 90_000)

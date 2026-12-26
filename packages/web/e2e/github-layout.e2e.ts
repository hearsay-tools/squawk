import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { clickInView, settleVisual, waitForSettledSample } from './visual-ready'
import { dismissWithEscape } from './contrast'
import { clearWithKeyboard } from './clear-field'
import { artifactsDir, createGitHubFixture, DESKTOP, openWorkflowMenu, waitForThread } from './github-fixture'
import type { GitHubFixture, GithubPayload } from './github-fixture'
import { pathShown } from './route-shown'
import { station } from './desktop-bar.testkit'

const sessionId = `e2e-ghl-${process.pid}`
const REVIEW_PHONE = { width: 360, height: 640 }
/** Beside the filter list, too narrow for the rows' one-line form (`@4xl`, 896px). */
const STACKED = { width: 1100, height: 900 }
const WIDE = { width: 1720, height: 900 }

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

afterAll(async () => {
  try {
    browser?.close()
  } finally {
    // Tests in this file click the Pull requests tab, which persists githubView: 'prs' on the
    // shared server; reset it so later specs in a shuffled shard do not inherit it.
    await rememberGithubView?.('issues')
  }
})

/** The link to GitHub that the shell has at this width: the bar's station, else the phone's tab. */
const githubLink = (width: number) => width < 768
  ? `[data-slot="mobile-tab-bar"] a[href="${scoped('/github')}"]`
  : `${station('github')}[href="${scoped('/github')}"]`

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
  const back = document.querySelector(innerWidth < 768 ? '[data-slot="mobile-back"]' : '[data-slot="gh-back"]');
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

    // Scroll the row into view, settle, then click.
    clickInView(browser, `[data-slot="gh-row"][data-number="${first.number}"]`)
    expect(waitForSettledSample(browser, ROW_SUMMARY(first.number))).toEqual({
      expanded: true, insideList: true, actionsTall: true, overflow: false,
    })
    settleVisual(browser, '[data-route="github"]', { theme, idle: true })
    browser.screenshot(`${artifactsDir}/github-single-column-${view}-${width}-${theme}.png`, { viewport: true })

    clickInView(browser, `[data-slot="gh-row"][data-number="${first.number}"] + [data-slot="gh-row-summary"] [data-action="gh-row-open"]`)
    const detailPath = scoped(`/github/${view}/${first.number}`)
    pathShown(browser, detailPath)
    expect(waitForSettledSample(browser, DETAIL_PAGE)).toEqual({ fullWidth: true, noList: true, backVisible: true, overflow: false })
    browser.screenshot(`${artifactsDir}/github-detail-page-${view}-${width}-${theme}.png`, { viewport: true })

    browser.click(width < 768 ? '[data-slot="mobile-back"]' : '[data-slot="gh-back"]')
    pathShown(browser, scoped(view === 'issues' ? '/github' : '/github/prs'))
    expect(waitForSettledSample(browser, SINGLE_COLUMN)).toEqual(SINGLE_COLUMN_OK)
    // Back lands on the row the detail was opened from, still open and in view.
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
  it.each([REVIEW_PHONE, STACKED, DESKTOP, WIDE].flatMap(viewport =>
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
      browser.waitForFunction(`document.querySelector('${githubLink(viewport.width)}') !== null`)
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
        document.querySelector('${githubLink(viewport.width)}').click();
      })()`)
      // A phone lands on the list too, with the same tabs (hearsay-tools/squawk#5169).
      waitForGitHubSurface(scoped('/github'))

      for (const view of ['issues', 'prs'] as const) {
        clickGitHubTab(view === 'issues' ? '/github' : '/github/prs')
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
        } else if (viewport.width === STACKED.width) {
          // Beside the filter list the row keeps its stacked form, and the whole title fits.
          expect(facts.titleClamped).toBe(false)
          expect(facts.titleOverflowing).toBe(false)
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
    onePerLine: runner.bottom <= model.top + 2 && model.bottom <= effort.top + 2,
    fullWidth: near(model.left, runner.left) && near(model.right, runner.right) && near(effort.left, runner.left) && near(effort.right, runner.right),
    labelsShown: slots.every(slot => /^(Runner|Model|Effort) · /.test(document.querySelector('[data-slot="' + slot + '"] [data-slot="picker-label"]')?.textContent ?? '')),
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
  onePerLine: boolean
  fullWidth: boolean
  labelsShown: boolean
  minHeight: number
  panelOverflow: boolean
  pageOverflow: boolean
}

const WIDE_ORDER = ['runner-pill', 'model-pill', 'effort-pill']

// Engine pills share the default Button height: 36px from 48rem up, 44px below (Button sizes, components/ui/button.tsx).
const pillFloor = (f: EngineRowFacts) => f.innerWidth < 768 ? 44 : 36
const isWideRow = (f: EngineRowFacts | null): f is EngineRowFacts =>
  f !== null && f.boxWidth >= 550 && f.domOrder.join() === WIDE_ORDER.join() && f.oneRow && f.leftToRight && f.modelWidest
  && !f.panelOverflow && !f.pageOverflow && f.minHeight >= pillFloor(f)
const isStackedRow = (f: EngineRowFacts | null): f is EngineRowFacts =>
  f !== null && f.boxWidth < 550 && f.domOrder.join() === WIDE_ORDER.join() && f.onePerLine && f.fullWidth
  && !f.panelOverflow && !f.pageOverflow && f.minHeight >= pillFloor(f)
const isCompactRow = (f: EngineRowFacts | null): f is EngineRowFacts => isStackedRow(f) && f.labelsShown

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
  browser.recordLayout('engine-row', {
    hand: '[data-slot="gh-hand"]',
    box: '[data-slot="engine-row-box"]',
    runner: '[data-slot="runner-pill"]',
    model: '[data-slot="model-pill"]',
    effort: '[data-slot="effort-pill"]',
  })
  expect(expected(facts)).toBe(true)
  return facts
}

it.each(['light', 'dark'] as const)('puts Runner, Model and Effort on one row on a wide handoff panel, %s (#724)', async (theme) => {
  await openHandoffAt(DESKTOP, theme)
  const facts = settledEngineRow(isWideRow)
  expect(facts.domOrder).toEqual(WIDE_ORDER)
  browser.screenshot(`${artifactsDir}/github-engine-row-wide-${theme}.png`, { viewport: true })
}, 60_000)

it.each(['light', 'dark'] as const)('puts Runner, Model and Effort on one labelled full-width line each on a phone handoff panel, %s (#724)', async (theme) => {
  await openHandoffAt(REVIEW_PHONE, theme)
  // DOM order is the visual order at every width, so Tab goes Runner, Model, Effort (#492).
  const facts = settledEngineRow(isCompactRow)
  expect(facts.domOrder).toEqual(WIDE_ORDER)
  browser.screenshot(`${artifactsDir}/github-engine-row-phone-${theme}.png`, { viewport: true })
}, 60_000)

// A long runner · account label (one agent with a named login) must truncate inside its own line:
// the row stays in its box and Effort keeps its value. The fixture's labels are short, so the
// runner label is lengthened in place; both FieldLabel spans carry the width the grid reads.
const LONG_RUNNER_LABEL = `(() => {
  const label = 'Claude Code · claude-apptension-with-a-long-account-name';
  const spans = document.querySelectorAll('[data-slot="runner-pill"] [aria-hidden="true"] > span');
  spans.forEach((span) => { span.textContent = label; });
  return spans.length;
})()`
const EFFORT_FACTS = `(() => {
  const box = document.querySelector('[data-slot="engine-row-box"]')?.getBoundingClientRect();
  const effort = document.querySelector('[data-slot="effort-pill"]');
  const value = effort?.querySelector('[data-slot="picker-label"]');
  if (!box || !effort || !value) return null;
  const rect = effort.getBoundingClientRect();
  return {
    insideBox: rect.left >= box.left - 1 && rect.right <= box.right + 1,
    valueShown: value.clientWidth > 0 && value.scrollWidth <= value.clientWidth + 1,
  };
})()`

it.each(['light', 'dark'] as const)('keeps the row in its box and the Effort value whole with a long runner label on a phone, %s', async (theme) => {
  await openHandoffAt(REVIEW_PHONE, theme)
  settledEngineRow(isCompactRow)
  expect(browser.evaluate(LONG_RUNNER_LABEL)).toBe(2)
  const facts = waitForSettledSample<{ insideBox: boolean; valueShown: boolean } | null>(browser, EFFORT_FACTS)
  expect(facts).toEqual({ insideBox: true, valueShown: true })
  // The label text is the test's own from here on, so only the geometry is read.
  expect(settledEngineRow(isStackedRow).panelOverflow).toBe(false)
  browser.screenshot(`${artifactsDir}/github-engine-row-long-runner-${theme}.png`, { viewport: true })
}, 60_000)

// The phone case cannot tell the container query from the phone media query: both give the same
// geometry. A desktop viewport whose handoff box is under 550px can: only the container query
// applies there. No desktop window makes the panel that narrow, so the test narrows it.
it.each(['light', 'dark'] as const)('compacts the row when the handoff box is under 550px on a desktop-sized viewport, %s (#724)', async (theme) => {
  await openHandoffAt(DESKTOP, theme)
  browser.evaluate(`document.querySelector('[data-slot="gh-hand"]').style.maxWidth = '520px'`)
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
  // (>= 550px: one row; narrower, or a phone viewport: one labelled full-width pill per line).
  const facts = browser.waitForStable<Record<string, boolean> | null>(`(() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
    const prompt = rect('[data-slot="gh-custom-prompt"]'), workflow = rect('[data-slot="gh-workflow-trigger"]'), runner = rect('[data-slot="runner-pill"]'), model = rect('[data-slot="model-pill"]'), effort = rect('[data-slot="effort-pill"]'), account = rect('[aria-label="Account"]');
    if (!prompt || !workflow || !runner || !model || !effort || !account) return null;
    const compact = innerWidth <= 767 || rect('[data-slot="engine-row-box"]').width < 550;
    // Judged from geometry: Model sits below Runner exactly when the rule says the row is compact.
    return {
      promptFirst: prompt.bottom < workflow.top,
      rowBeforeAccount: Math.max(model.bottom, effort.bottom) < account.top,
      // Model takes the row's flexible track, so it is wider than every sibling pill. A fixed ratio
      // to Effort would hang on the length of Effort's label, not on the layout.
      modelFillsRow: compact ? model.width >= Math.max(effort.width, runner.width) - 1 : model.width > Math.max(effort.width, runner.width),
      layoutMatchesWidth: compact === (model.top >= runner.bottom - 2),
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

  // The page restores the previous case's draft, or the untouched pre-fill, which stores none.
  // Type a key first so this item holds a stored draft in every case: the box drops it only when
  // its state is empty (or the pre-fill), so the clear's wait cannot pass before the clear.
  // Then clear with trusted keys so React state observes the clear, and type the draft.
  const storedDraft = `Object.keys(localStorage).some(key => key.includes('cez-followup-prompt:') && localStorage.getItem(key) === 'Review this issue and keep this draft')`
  const itemDraft = `Object.keys(localStorage).some(key => key.includes('cez-followup-prompt:') && key.endsWith('/issues/${first.number}'))`
  browser.evaluate(`document.querySelector('[data-slot="gh-custom-prompt"]').focus()`)
  browser.waitForFunction(`document.activeElement === document.querySelector('[data-slot="gh-custom-prompt"]')`)
  browser.press('x')
  browser.waitForFunction(itemDraft)
  clearWithKeyboard(browser, '[data-slot="gh-custom-prompt"]', `!${itemDraft}`)
  browser.fill('[data-slot="gh-custom-prompt"]', 'Review this issue and keep this draft')
  // The hand-off box stores what it holds as this item's draft: the stored draft shows that the
  // box's state, not only the DOM, took the text.
  browser.waitForFunction(storedDraft)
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

// A refresh changes only the header's Refresh button. One sample per animation frame, across the
// whole delayed refresh, proves the toolbar, its controls and the list stay where they are.
it.each([{ width: 1440, height: 900 }, REVIEW_PHONE].flatMap(viewport => (['issues', 'prs'] as const).map(view => ({ ...viewport, view }))))('keeps the $view filter toolbar and the list still while a refresh starts and ends at $width', async ({ width, height, view }) => {
  expect(forgeAvailable).toBe(true)
  const gh = await api<GithubPayload>('/api/v1/github')
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}${scoped('/')}`)
  browser.waitForFunction(`document.querySelector('${githubLink(width)}') !== null`)
  browser.evaluate(`(() => {
    const nativeFetch = window.fetch;
    window.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : String(input), location.href);
      const json = () => new Response(${JSON.stringify(JSON.stringify(gh))}, { status: 200, headers: { 'content-type': 'application/json' } });
      if (!url.pathname.endsWith('/github')) return nativeFetch(input, init);
      if (url.searchParams.get('refresh') !== '1') return Promise.resolve(json());
      return new Promise(resolve => { window.__finishRefresh = () => resolve(json()); });
    };
    history.pushState(null, '', '${scoped(view === 'issues' ? '/github?filter=all' : '/github/prs?filter=all-prs')}'); dispatchEvent(new PopStateEvent('popstate'));
  })()`)
  browser.waitForFunction(`document.querySelector('[data-slot="gh-filter-toolbar"]') !== null && document.querySelector('[data-slot="gh-row"]') !== null`)
  settleVisual(browser, '[data-route="github"]', { idle: true })
  browser.evaluate(`(() => {
    const seen = new Set();
    window.__geometry = seen;
    window.__geometrySamples = 0;
    const box = (el) => { const r = el.getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(n => Math.round(n * 10) / 10).join(','); };
    const tick = () => {
      const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]');
      const search = document.querySelector('[data-slot="gh-search"]');
      const labels = document.querySelector('[data-slot="gh-label-filter"]');
      const list = document.querySelector('[data-slot="gh-list"]');
      if (toolbar && search && labels && list) seen.add(JSON.stringify({ toolbar: box(toolbar), search: box(search), labels: box(labels), listTop: Math.round(list.getBoundingClientRect().top * 10) / 10 }));
      window.__geometrySamples++;
      window.__geometryFrame = requestAnimationFrame(tick);
    };
    tick();
  })()`)
  browser.waitForFunction('window.__geometrySamples >= 3')
  browser.click('[data-slot="gh-refresh"]')
  // The delayed refresh request must have reached the interceptor before it can be released.
  browser.waitForFunction(`typeof window.__finishRefresh === 'function' && document.querySelector('[data-slot="gh-refresh"]').disabled === true`)
  const during = browser.evaluate('window.__geometrySamples') as number
  browser.waitForFunction(`window.__geometrySamples >= ${during + 3}`)
  browser.evaluate('window.__finishRefresh()')
  browser.waitForFunction(`document.querySelector('[data-slot="gh-refresh"]').disabled === false`)
  const after = browser.evaluate('window.__geometrySamples') as number
  browser.waitForFunction(`window.__geometrySamples >= ${after + 3}`)
  const facts = browser.evaluate(`(() => {
    cancelAnimationFrame(window.__geometryFrame);
    const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]');
    return {
      samples: [...window.__geometry],
      toolbarOverflow: toolbar.scrollWidth > toolbar.clientWidth,
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
      rows: document.querySelectorAll('[data-slot="gh-row"]').length,
    };
  })()`) as { samples: string[]; toolbarOverflow: boolean; pageOverflow: boolean; rows: number }
  browser.screenshot(`${artifactsDir}/github-refresh-geometry-${view}-${width}.png`, { viewport: true })
  expect(facts.samples).toHaveLength(1)
  expect(facts).toMatchObject({ toolbarOverflow: false, pageOverflow: false })
  expect(facts.rows).toBeGreaterThan(0)
  browser.setViewport(DESKTOP.width, DESKTOP.height)
}, 90_000)

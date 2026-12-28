import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { clickInView, waitForSettledSample } from './visual-ready'
import { artifactsDir, createGitHubFixture, DESKTOP, waitForThread } from './github-fixture'
import type { GitHubFixture, GithubPayload } from './github-fixture'
import { pathShown } from './route-shown'
import { NEW_TASK_PANEL, station, waitForBar } from './desktop-bar.testkit'
import { openItemPanel, openSourceMenu, PANEL_PROMPT } from './new-task-panel.testkit'

/**
 * The GitHub tab (R6 Step 1.1) end-to-end against the shared dry-run environment.
 *
 * Reachability: under `HSQ_DRY_RUN=1` the forge driver reports AVAILABLE and `/api/v1/github`
 * serves the bundled mock issues/PRs — so the lists, the detail pane and the cmdk dropdowns
 * are honestly reachable here and are covered below. Every test asserts that precondition, so
 * a forge that stops reporting available fails here instead of passing with no assertions.
 * The forge-OFF branch (nav item hidden, unavailable explainer) is NOT reachable in this env;
 * it is asserted structurally in the unit suites (nav-items/app-shell/command-palette tests,
 * github.test.tsx). Strictly read-only: no run is started (`POST /api/v1/runs` is unit-pinned) —
 * the shared env's run list must not grow side effects.
 */

const sessionId = `e2e-ghc-${process.pid}`
const IPHONE = { width: 390, height: 844 }

let browser: GitHubFixture['browser']
let baseUrl: GitHubFixture['baseUrl']
let forgeAvailable: GitHubFixture['forgeAvailable']
let api: GitHubFixture['api']
let scoped: GitHubFixture['scoped']
let rememberGithubView: GitHubFixture['rememberGithubView']
let openGitHub: GitHubFixture['openGitHub']
let clickGitHubTab: GitHubFixture['clickGitHubTab']

beforeAll(async () => {
  ({ browser, baseUrl, forgeAvailable, api, scoped, rememberGithubView, openGitHub, clickGitHubTab } = await createGitHubFixture(sessionId))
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

describe('the GitHub tab against the live dry-run server', () => {
  it('the nav shows the GitHub item when the live forge payload reports the driver available', () => {
    expect(forgeAvailable).toBe(true)
    browser.goto(`${baseUrl}${scoped('/')}`)
    waitForBar(browser)
    // The item waits on the health answer — poll rather than sample.
    browser.waitForFunction(`document.querySelector('${station('github')}[href="${scoped('/github')}"]') !== null`)
  })

  it('/github lists the real issues and PRs with honest counts', async () => {
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    expect(gh.available).toBe(true)

    await openGitHub('/github')
    clickGitHubTab('/github')
    browser.waitForFunction(
      `document.querySelectorAll('[data-slot="gh-row"]').length === ${gh.issues.length}`,
    )

    expect(browser.text('[data-slot="gh-tabs"]')).toContain(`Issues · ${gh.issues.length}`)
    expect(browser.text('[data-slot="gh-tabs"]')).toContain(`Pull requests · ${gh.prs.length}`)
    expect(browser.text('[data-slot="gh-repo"]')).toBe(gh.repo)

    clickGitHubTab('/github/prs')
    browser.waitForFunction(
      `document.querySelectorAll('[data-slot="gh-row"]').length === ${gh.prs.length}`,
    )
    expect(browser.url()).toBe(`${baseUrl}${scoped('/github/prs')}`)

    // Health answers after the github payload on this box — settle the forge-gated nav item
    // (an assertion of the gate on the tab's own page, and an honest screenshot).
    browser.waitForFunction(`document.querySelector('${station('github')}[href="${scoped('/github')}"]') !== null`)
    browser.screenshot(`${artifactsDir}/github-desktop.png`)
  })

  it('opens an issue’s detail: meta, labels, markdown body, Start task', async () => {
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    const first = gh.issues[0]
    if (!first) throw new Error('the dry-run catalog serves no issue')

    await openGitHub('/github')
    clickGitHubTab('/github')
    browser.waitForFunction(
      `document.querySelector('[data-slot="gh-row"][data-number="${first.number}"]') !== null`,
    )
    // A row opens its summary in place; the summary's Open link goes to the detail page.
    clickInView(browser, `[data-slot="gh-row"][data-number="${first.number}"]`)
    const open = `[data-slot="gh-row"][data-number="${first.number}"] + [data-slot="gh-row-summary"] [data-action="gh-row-open"]`
    browser.waitForFunction(`document.querySelector(${JSON.stringify(open)}) !== null`)
    clickInView(browser, open)

    browser.waitForFunction(`document.querySelector('[data-slot="gh-detail-inner"]') !== null`)
    expect(browser.url()).toBe(`${baseUrl}${scoped(`/github/issues/${first.number}`)}`)
    expect(browser.count('[data-slot="gh-list"]')).toBe(0)
    expect(browser.text('[data-slot="gh-meta"]')).toContain(`#${first.number}`)
    expect(browser.text('[data-slot="gh-detail-inner"] h1')).toBe(first.title)
    expect(browser.count('[data-slot="gh-detail-inner"] [data-slot="gh-label"]')).toBe(
      first.labels.length,
    )
    // The body rendered through the markdown pipeline — non-empty prose, not raw JSON.
    browser.waitForFunction(
      `(document.querySelector('[data-slot="gh-body"]')?.textContent ?? '').length > 0`,
    )

    // Start task opens the New task panel with the reference to the issue. Its menu of skills and
    // workflows opens and filters (read-only: nothing run).
    waitForThread(browser)
    openItemPanel(browser)
    expect(browser.text(`${NEW_TASK_PANEL} header`)).toContain(`For issue #${first.number}`)
    expect(browser.evaluate(`document.querySelector('${PANEL_PROMPT}').value`)).toContain(`/issues/${first.number}`)
    openSourceMenu(browser)
    // Besides what the menu has, it offers a skill by the typed text. quick-task is the row No skill.
    const option = `[...document.querySelectorAll('[data-slot="source-menu"] [cmdk-item]')].filter(item => !item.textContent.includes('Use skill id'))`
    browser.waitForFunction(`${option}.length > 1`)
    browser.fill('[data-slot="command-input"]', 'quick-task')
    browser.waitForFunction(`${option}.length === 1 && ${option}[0].textContent.includes('No skill')`)

    // Same settle rule as above: the screenshot must show the whole truth, nav item included.
    browser.waitForFunction(`document.querySelector('${station('github')}[href="${scoped('/github')}"]') !== null`)
    browser.screenshot(`${artifactsDir}/github-detail.png`)
    browser.press('Escape')
  })

  it('renders the activity thread: comments, a commit row with a CI glyph, and events', async () => {
    // The sibling spec (#499) called for thread e2e coverage and it never landed, so before #525
    // this file had NO thread assertions at all. Under HSQ_DRY_RUN=1 the mock thread serves both
    // comments and timeline events, so the whole interleave is honestly reachable here.
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    const pr = gh.prs[0]
    if (!pr) throw new Error('the dry-run catalog serves no pull request')

    await openGitHub(`/github/prs/${pr.number}`)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-thread"]') !== null`)

    // Conversation comments still render, through the markdown pipeline.
    browser.waitForFunction(
      `document.querySelectorAll('[data-slot="gh-thread-entry"]').length > 0`,
    )

    // Consecutive same-author commits collapse; expanding reveals the individual rows.
    browser.waitForFunction(`document.querySelector('[data-slot="gh-commit-group"]') !== null`)
    expect(
      browser.evaluate(
        `document.querySelector('[data-slot="gh-commit-group"] button').getAttribute('aria-expanded')`,
      ),
    ).toBe('false')
    // Wait for the final thread layout, then centre the button in a settled sample before the
    // click (hearsay-tools/squawk#4561).
    waitForThread(browser)
    clickInView(browser, '[data-slot="gh-commit-group"] button')

    // Expanded: commit rows, each keeping its own message and CI glyph.
    browser.waitForFunction(
      `document.querySelectorAll('[data-slot="gh-event-row"][data-kind="committed"]').length > 1`,
    )
    browser.waitForFunction(`document.querySelector('[data-slot="gh-commit-checks"]') !== null`)
    // Mixed states in the fixtures, so more than one distinct glyph tone is on screen.
    expect(
      browser.evaluate(
        `new Set([...document.querySelectorAll('[data-slot="gh-commit-checks"]')].map((el) => el.dataset.checks)).size > 1`,
      ),
    ).toBe(true)

    // Non-commit events render too.
    browser.waitForFunction(
      `document.querySelector('[data-slot="gh-event-row"][data-kind="labeled"]') !== null`,
    )

    browser.waitForFunction(`document.querySelector('${station('github')}[href="${scoped('/github')}"]') !== null`)
    browser.screenshot(`${artifactsDir}/github-thread-timeline.png`)
  })

  it('shows the guarded merge box and confirms before merging', async () => {
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    const pr = gh.prs[0]
    if (!pr) throw new Error('the dry-run catalog serves no pull request')

    // Another spec can leave a saved merge state on the shared server, so the box may open on it.
    // Hold that state here: merging stays locked until the page's own poll reads a fresh one.
    const saved = await api<{ available: boolean }>(`/api/v1/github/prs/${pr.number}/merge-state`)
    expect(saved.available).toBe(true)
    browser.routeJson('*/merge-state', { ...saved, sync: { status: 'refreshing', pollAfterMs: 1_500 } })
    try {
      await openGitHub(`/github/prs/${pr.number}`)
      const held = browser.waitForValue<{ text: string; locked: boolean }>(`(() => {
        const box = document.querySelector('[data-slot="gh-merge-box"]');
        return box && { text: box.textContent, locked: box.querySelector('[aria-label="Merge method"] + button').disabled };
      })()`)
      expect(held.text).toContain('Last known requirements')
      expect(held.text).not.toContain('Ready to merge')
      expect(held.locked).toBe(true)
    } finally {
      browser.unroute('*/merge-state')
    }

    const ready = browser.waitForValue<string>(
      `document.querySelector('[data-slot="gh-merge-box"]')?.textContent ?? ''`,
      (text) => text.includes('Ready to merge'),
      { failure: 'the merge box never left its saved state' },
    )
    expect(ready).toContain('→ main')
    browser.screenshot(`${artifactsDir}/github-merge-ready.png`)

    browser.click('[data-slot="gh-merge-box"] [aria-label="Merge method"] + button')
    browser.waitForFunction(`document.querySelector('[data-slot="gh-merge-confirm"]') !== null`)
    expect(browser.text('[data-slot="gh-merge-confirm"]')).toContain(`pull request #${pr.number}`)
    expect(browser.text('[data-slot="gh-merge-confirm"]')).toContain('into main')
    browser.screenshot(`${artifactsDir}/github-merge-confirm.png`)
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector('[data-slot="gh-merge-confirm"]') === null`)
  })

  it('reviews a pull request file-by-file in the Changes view', async () => {
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    const pr = gh.prs[0]
    if (!pr) throw new Error('the dry-run catalog serves no pull request')

    await openGitHub(`/github/prs/${pr.number}/changes`)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-pr-changes"]') !== null`)
    expect(browser.evaluate(`document.querySelector('[data-slot="gh-pr-changes"]').textContent`)).toContain('changed files')
    expect(browser.count('[aria-label="Select changed file"]')).toBe(1)
    expect(browser.count('[aria-label="Next file"]')).toBe(1)
    browser.click('[aria-label="Next file"]')
    browser.fill('[aria-label="Filter changed files"]', 'logo')
    browser.waitForFunction(`document.querySelector('[data-slot="gh-pr-changes"]').textContent.includes('Patch unavailable: binary')`)
    browser.screenshot(`${artifactsDir}/github-pr-changes.png`)
  })

  it('below md the list and the detail are separate pages with a way back', async () => {
    expect(forgeAvailable).toBe(true)
    const gh = await api<GithubPayload>('/api/v1/github')
    const first = gh.issues[0]
    if (!first) throw new Error('the dry-run catalog serves no issue')

    browser.setViewport(IPHONE.width, IPHONE.height)
    try {
      await openGitHub('/github?filter=all')
      browser.waitForFunction(`document.querySelector('[data-slot="gh-row"]') !== null`)
      expect(browser.count('[data-slot="gh-detail"]')).toBe(0)
      expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true)

      await openGitHub(`/github/issues/${first.number}`)
      browser.waitForFunction(`document.querySelector('[data-slot="gh-detail-inner"]') !== null`)
      expect(browser.count('[data-slot="gh-list"]')).toBe(0)
      expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true)
      // A phone's detail is a pushed screen: the shell's top bar holds Back and the page draws no
      // Back line. Opened cold, Back goes to the bare list: a phone's /github is the list too
      // (hearsay-tools/squawk#5169).
      expect(browser.count('[data-slot="gh-back"]')).toBe(0)
      expect(browser.count('[data-slot="mobile-tab-bar"]')).toBe(0)
      browser.screenshot(`${artifactsDir}/github-iphone.png`)
      browser.click('[data-slot="mobile-back"]')
      pathShown(browser, scoped('/github'))
      browser.waitForFunction(`document.querySelector('[data-slot="gh-row"][data-number="${first.number}"]') !== null`)
    } finally {
      browser.setViewport(DESKTOP.width, DESKTOP.height)
    }
  })

})

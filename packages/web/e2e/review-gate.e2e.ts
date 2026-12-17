import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { revealControl } from './control-ready'
import { AgentBrowser, squawkCli, fixtureServeEnv } from './agent-browser'
import { waitForStatus } from './poll'
// fixture-server starts: 1

/**
 * The review gate (R3 Step 2.2) end-to-end, against a LIVE dry run — Squawk's core promise
 * that nothing auto-merges, walked in full: the mock claude's first turn touches `notes.md`
 * in the run's REAL worktree, so finishing the waiting session parks the run at `review`
 * (the settleSuccess rule). This spec then does what a reviewer does: reads the review strip and
 * the real worktree diff, sends notes back (which must land in the same session — the
 * transcript grows with the `Review feedback:` bubble), lets the run gate again, and accepts
 * — run done, celebration fired, strip gone.
 *
 * Draft PR success/409 stays in the component tests: even under HSQ_DRY_RUN the endpoint's
 * failure modes are gh-dependent, and the semantics are fully pinned there.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-review-${process.pid}`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let runId: string

beforeAll(async () => {
  // A REAL git repo — the engine creates a worktree, and the mock's notes.md write in it is
  // what gives this spec a genuine non-empty diff (and therefore the review parking).
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-review-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# review-gate e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  // A github.com remote gives the project a forge, so Draft PR is a live exit: a project
  // without one shows it disabled with the reason (hearsay-tools/squawk#4684). Under
  // HSQ_DRY_RUN the forge answers available without the network; nothing pushes to it.
  git('remote', 'add', 'origin', 'git@github.com:acme/review-e2e.git')

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    // HSQ_REVIEW_GATE=1 because this spec is ABOUT the gate: it is opt-in (#489, default OFF),
    // so pinning it here is what makes the parked-at-review fixture reproducible instead of
    // depending on whatever the operator happens to export.
    { env: fixtureServeEnv(dataRoot, { HSQ_REVIEW_GATE: '1' }), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  const created = (await (
    await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Improve the project notes.', workflow: 'quick-task' }),
    })
  ).json()) as { id: string }
  runId = created.id

  // Park the run at review: the mock's turn leaves the session open (`waiting`), and the
  // finish settles it as `review` because the worktree diff is non-empty (notes.md).
  await waitForStatus(baseUrl, runId, ['waiting'])
  await fetch(`${baseUrl}/api/v1/runs/${runId}/finish`, { method: 'POST' })
  const parked = await waitForStatus(baseUrl, runId, ['review', 'done'])
  if (parked !== 'review') throw new Error('cezar e2e: the dry run settled as done — no diff to review?')

  browser.goto(`${baseUrl}/p/default/tasks/${runId}`)
  browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') !== null`)
}, 180_000)

function revealReviewAction(slot: string): void {
  const selector = `[data-slot="${slot}"]`
  browser.waitForFunction(`document.querySelector('[data-slot="diff-file"]') !== null`)
  revealControl(browser, selector)
}

/** The notes box is folded until Send back's first click unfolds it. */
function openReviewNotes(): void {
  if (browser.count('[data-slot="review-notes"]') === 0) {
    revealReviewAction('review-send-back')
    browser.click('[data-slot="review-send-back"]')
  }
  revealControl(browser, '[data-slot="review-notes"]')
}

describe('the review gate against a live parked run', () => {
  it('keeps the notes and every exit reachable on an iPhone viewport, without sideways scroll', () => {
    browser.setViewport(390, 844)
    try {
      browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') !== null`)
      openReviewNotes()
      for (const slot of ['review-send-back', 'review-draft-pr', 'review-accept']) revealReviewAction(slot)
      browser.waitForFunction(`document.documentElement.scrollWidth <= innerWidth`)
      browser.evaluate(`document.querySelector('[data-slot="review-strip"]').scrollIntoView() ?? true`)
      browser.screenshot(`${artifactsDir}/review-gate-iphone.png`)
    } finally {
      browser.setViewport(1440, 900)
    }
  })

  it('reviews the diff, returns feedback, gates again and accepts the run', async () => {
    expect(browser.isVisible('[data-slot="review-strip"]')).toBe(true)
    // The diff is REAL — the mock touched notes.md in the worktree, and it renders as an
    // added-file section with added lines.
    browser.waitForFunction(`document.querySelector('[data-slot="diff-file"]') !== null`)
    expect(browser.text('[data-slot="diff-file-path"]')).toContain('notes.md')
    expect(browser.text('[data-slot="diff-file"]')).toContain('added')
    expect(
      browser.count('[data-slot="diff-file-body"] [data-line="add"]'),
    ).toBeGreaterThanOrEqual(1)
    // All three exits are offered; nothing has merged anything. The dry-run mock prints a PR
    // This fixture deliberately has no PR URL, so the third exit is the deterministic Draft PR
    // action. The post-creation PR-link state and duplicate guard are component-tested.
    expect(browser.isVisible('[data-slot="review-send-back"]')).toBe(true)
    expect(browser.count('[data-slot="review-strip"] [data-slot="pr-link"]')).toBe(0)
    expect(browser.isVisible('[data-slot="review-draft-pr"]')).toBe(true)
    expect(browser.isVisible('[data-slot="review-accept"]')).toBe(true)
    // The strip is pinned below the tab (hearsay-tools/squawk#4375); scrolling it into view is a
    // no-op kept so the capture never depends on the transcript's scroll position.
    browser.evaluate(`document.querySelector('[data-slot="review-strip"]').scrollIntoView() ?? true`)
    browser.screenshot(`${artifactsDir}/review-gate-desktop.png`)

    openReviewNotes()
    browser.fill('[data-slot="review-notes"]', 'Please also mention the port in the notes.')
    revealReviewAction('review-send-back')
    browser.click('[data-slot="review-send-back"]')

    // The run leaves review and works again (legacy continue semantics)…
    await waitForStatus(baseUrl, runId, ['running', 'waiting'])
    // …and the feedback itself shows up in the thread as the continuation's user message.
    browser.waitForFunction(
      `[...document.querySelectorAll('[data-slot="user-bubble"]')].some((el) =>
         el.textContent.includes('Review feedback:') &&
         el.textContent.includes('Please also mention the port'))`,
    )
    // The strip is gone while the agent works — the gate exists only at `review`.
    browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') === null`)

    const deadline = Date.now() + 110_000
    await waitForStatus(baseUrl, runId, ['waiting'], { deadline })
    await fetch(`${baseUrl}/api/v1/runs/${runId}/finish`, { method: 'POST' })
    await waitForStatus(baseUrl, runId, ['review'], { deadline })
    // Re-entry re-renders the strip AND refetches the diff (legacy reload-on-entry parity).
    browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') !== null`)
    browser.waitForFunction(`document.querySelector('[data-slot="diff-file"]') !== null`)
    expect(browser.text('[data-slot="diff-file-path"]')).toContain('notes.md')

    // The overlay lives ~1.5s — watch for it with an observer armed BEFORE the click, so the
    // assertion cannot lose a race against its own polling.
    browser.evaluate(`(() => {
      window.__cezCelebrated = false
      new MutationObserver(() => {
        if (document.querySelector('[data-slot="accept-celebration"]')) window.__cezCelebrated = true
      }).observe(document.body, { childList: true, subtree: true })
      return true
    })()`)
    revealReviewAction('review-accept')
    browser.click('[data-slot="review-accept"]')

    await waitForStatus(baseUrl, runId, ['done'])
    browser.waitForFunction(`window.__cezCelebrated === true`)
    browser.screenshot(`${artifactsDir}/review-accepted.png`)

    // The gate is closed: strip gone, the dock is back to the composer.
    browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') === null`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="thread-dock"]')?.dataset.decisionMode === 'composer'`,
    )
  }, 180_000)
})

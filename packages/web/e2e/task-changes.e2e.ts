import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { waitForStatus } from './poll'
// fixture-server starts: 1

/**
 * The Changes tab (R5 Step 1.5) end-to-end against a LIVE dry run, same doctrine as
 * review-gate.e2e.ts: the mock claude's first turn appends `notes.md` in the run's REAL
 * worktree, so `/api/v1/runs/:id/changes` answers a genuine one-file diff (the diff is anchored
 * at the merge-base, so it survives the engine's settle-time autosave commit). The fixture
 * repo carries a github.com `origin`, so the forge resolves (dry-run `detect()` answers
 * available without the network) and the git surface is fully lit.
 *
 * What the dry-run backend honestly provides — verified, not assumed:
 *  - the fixture has no PR URL, so the toolbar deterministically offers Draft PR. The
 *    create → View PR transition is pinned in task-changes.test.tsx.
 *  - the settle autosave leaves the worktree clean; the Commit test dirties it again from
 *    the outside (as a user editing in the worktree would) so the commit is REAL.
 *
 * Also not covered here, on purpose: the "No changes yet" empty state (every dry run touches
 * notes.md — unreachable live; unit-tested), and Push (the fake remote would stall on ssh
 * auth; the policy rules are pinned in git-actions.test.ts).
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-changes-${process.pid}`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let bootProject: string

/** A flat route target under this server's own project prefix (multi-project spec, step 3.2):
 *  every cockpit link is scoped, and every legacy flat URL redirects onto its scoped twin. */
const scoped = (path: string) => `/p/${bootProject}${path}`

/** The slots of every visible 'Draft PR' button or link, sampled only once the lazy review
 *  strip shows its own Draft PR; null until then. */
const VISIBLE_DRAFT_PR_SLOTS = `(() => {
  if (!document.querySelector('[data-slot="review-draft-pr"]')?.checkVisibility()) return null
  return [...document.querySelectorAll('button, a')]
    .filter((el) => el.checkVisibility() && el.textContent.trim() === 'Draft PR')
    .map((el) => el.dataset.slot)
})()`

let runId: string
let worktreePath: string

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-changes-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# changes-tab e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  // A github.com remote matches the GitHub forge in the forge registry; under CEZ_DRY_RUN its
  // detect() answers available without touching the network. Nothing ever pushes to it.
  git('remote', 'add', 'origin', 'git@github.com:acme/changes-e2e.git')

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    // CEZ_REVIEW_GATE=1 because this spec is ABOUT the gate: it is opt-in (#489, default OFF),
    // so pinning it here is what makes the parked-at-review fixture reproducible instead of
    // depending on whatever the operator happens to export.
    { env: fixtureServeEnv(dataRoot, { CEZ_REVIEW_GATE: '1' }), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  bootProject = await bootProjectId(baseUrl)

  const created = (await (
    await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Improve the project notes.', workflow: 'quick-task' }),
    })
  ).json()) as { id: string }
  runId = created.id

  // Park the run at review (the same settle rule review-gate.e2e.ts rides): the worktree
  // diff is non-empty because the mock touched notes.md.
  await waitForStatus(baseUrl, runId, ['waiting'])
  await fetch(`${baseUrl}/api/v1/runs/${runId}/finish`, { method: 'POST' })
  const parked = await waitForStatus(baseUrl, runId, ['review', 'done'])
  if (parked !== 'review') throw new Error('cezar e2e: the dry run settled as done — no diff to review?')

  const record = (await (await fetch(`${baseUrl}/api/v1/runs/${runId}`)).json()) as { worktreePath: string }
  worktreePath = record.worktreePath

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

describe('the Changes tab against a live dry run', () => {
  it('the Session header tab navigates to /changes: tree, toolbar and the real diff', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') !== null && document.querySelector('[data-slot="diff-file"]') !== null`)
    browser.evaluate(`document.fonts.ready.then(() => true)`)
    // Thread arrival intentionally follows the tail. A real upward navigation key releases it;
    // click's programmatic scrollIntoView alone is not reader intent and can be re-pinned.
    browser.evaluate(`document.querySelector('[data-slot="run-tabs"] a').focus()`)
    browser.press('Control+Home')
    browser.click(`[data-slot="run-tabs"] a[href="${scoped(`/tasks/${runId}/changes`)}"]`)

    // Client-side navigation into the lazy chunk — wait for the toolbar to exist.
    try {
      browser.waitForFunction(`document.querySelector('[data-slot="git-toolbar"]') !== null`)
    } catch (error) {
      writeFileSync(`${artifactsDir}/changes-navigation-failure.json`, JSON.stringify(browser.evaluate(`({url:location.href, text:document.body.innerText})`), null, 2))
      browser.screenshot(`${artifactsDir}/changes-navigation-failure.png`, { viewport: true })
      throw error
    }
    expect(browser.url()).toBe(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)

    // The review strip stays on the Changes tab, and Accept is its only gold button: the
    // toolbar's Commit is an outline button while the run is at review (hearsay-tools/squawk#4375).
    expect(browser.isVisible('[data-slot="review-strip"] [data-slot="review-accept"]')).toBe(true)
    expect(browser.evaluate(`document.querySelector('[data-slot="git-toolbar"] [data-action="commit"]')?.dataset.variant`)).toBe('outline')

    // The Changes tab is the active one now, with its changed-file count at every width
    // (hearsay-tools/cezarion#1333): the mock changes one file.
    expect(
      browser.evaluate(
        `document.querySelector('[data-slot="run-tabs"] a[aria-current="page"]').textContent`,
      ),
    ).toBe('Changes1')

    // The tree shows the mock's real change: notes.md, one added line.
    browser.waitForFunction(`document.querySelector('[data-slot="changes-tree"]') !== null`)
    const fileRow = browser.evaluate(
      `document.querySelector('[data-slot="tree-file"][data-path="notes.md"]').textContent`,
    ) as string
    expect(fileRow).toContain('notes.md')
    expect(fileRow).toContain('+1')

    // The diff facade renders the same file (engine chunk is lazy — wait).
    browser.waitForFunction(`document.querySelector('[data-slot="diff-file"][data-path="notes.md"]') !== null`)
    // The aggregate stat agrees.
    expect(browser.text('[data-slot="changes-stat"]')).toContain('+1')
  })

  it('the toolbar comes from the policy: Push and Commit, with Draft PR in the review strip only', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="git-toolbar"]') !== null`)
    // Commit reads /changes, Push reads /repo, and Draft PR reads /health.
    // Wait for their inputs, then assert the policy on the same sample.
    const actions = browser.waitForValue(`(() => {
      const toolbar = document.querySelector('[data-slot="git-toolbar"]')
      if (!toolbar?.querySelector('[data-slot="changes-stat"]') || toolbar.dataset.healthReady !== 'true'
        || toolbar.querySelector('[data-action="push"]')?.disabled !== false) return null
      return [...toolbar.querySelectorAll('[data-action]')]
        .map((el) => ({ id: el.dataset.action, disabled: el.disabled === true }))
    })()`) as Array<{
      id: string
      disabled: boolean
    }>
    // At review the review strip holds Draft PR, so the page shows it once (hearsay-tools/squawk#4665).
    expect(actions).toEqual([
      { id: 'push', disabled: false },
      { id: 'commit', disabled: false },
    ])
    // The review strip is a lazy chunk: wait for its visible Draft PR, then count every visible
    // Draft PR control on the same sample.
    expect(browser.waitForValue(VISIBLE_DRAFT_PR_SLOTS)).toEqual(['review-draft-pr'])
    // Terminal handoff is capability-gated and covered against both states in component tests;
    // this fixture pins only the primary policy actions.
    // The branch chip names the run's real branch.
    expect(browser.text('[data-slot="git-toolbar"] [data-slot="branch-chip"]')).toContain('cez/')

    browser.screenshot(`${artifactsDir}/changes-desktop.png`)
  })

  it('deep-linking /tasks/:id/changes cold-loads the same surface', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="diff-file"][data-path="notes.md"]') !== null`)
    expect(browser.count('[data-route="task-changes"]')).toBe(1)
    expect(browser.count('[data-slot="changes-tree"]')).toBe(1)
  })

  it('Commit: the dialog prefills the auto-summary, commits for real in the worktree', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="git-toolbar"]') !== null`)
    const originalHead = execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    try {
      // The settle autosave left the tree clean — dirty it the way a user editing in the
      // worktree would, so the commit below has something real to commit.
      writeFileSync(join(worktreePath, 'edited-by-e2e.md'), 'a change made outside the agent\n', 'utf8')
      browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
      browser.waitForFunction(`document.querySelector('[data-slot="git-toolbar"] [data-action="commit"]')?.disabled === false`)

      browser.click('[data-slot="git-toolbar"] [data-action="commit"]')
      // Radix dialog animates in — wait for the textarea, then check the prefill.
      browser.waitForFunction(`document.querySelector('[data-slot="commit-message"]') !== null`)
      const prefill = browser.evaluate(
        `document.querySelector('[data-slot="commit-message"]').value`,
      ) as string
      expect(prefill.length).toBeGreaterThan(0)

      browser.fill('[data-slot="commit-message"]', 'docs: notes touched by the changes e2e')
      browser.click('[data-slot="commit-confirm"]')
      // Success closes the dialog (a 409 would keep it open — that path is unit-tested).
      browser.waitForFunction(`document.querySelector('[data-slot="commit-message"]') === null`)

      // The commit is REAL — read it back from the run's worktree.
      const subject = execFileSync('git', ['-C', worktreePath, 'log', '-1', '--format=%s'], {
        encoding: 'utf8',
      }).trim()
      expect(subject).toBe('docs: notes touched by the changes e2e')

      // The diff stays anchored at the merge-base, so the committed changes still show —
      // now including the file this test added.
      browser.waitForFunction(`document.querySelector('[data-slot="diff-file"][data-path="notes.md"]') !== null`)
      browser.waitForFunction(`document.querySelector('[data-slot="tree-file"][data-path="edited-by-e2e.md"]') !== null`)
    } finally {
      execFileSync('git', ['-C', worktreePath, 'reset', '--hard', originalHead])
      rmSync(join(worktreePath, 'edited-by-e2e.md'), { force: true })
    }
  })

  it('the Files tab opens the worktree browser under the same header (deep coverage: task-files.e2e.ts)', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="git-toolbar"]') !== null`)
    browser.click(`[data-slot="run-tabs"] a[href="${scoped(`/tasks/${runId}/files`)}"]`)
    browser.waitForFunction(`document.querySelector('[data-route="task-files"] [data-slot="files-tree"]') !== null`)
    expect(browser.url()).toBe(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
    expect(
      browser.evaluate(
        `document.querySelector('[data-slot="run-tabs"] a[aria-current="page"]').textContent`,
      ),
    ).toBe('Files')
  })

  it('below md the segments stay tappable, the diff forces unified and wraps by default, and the tree folds above it', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="diff"]') !== null`)

    // Forced unified, no matter what the desktop toggle said; the unified/split group is hidden.
    expect(browser.evaluate(`document.querySelector('[data-slot="diff"]').dataset.mode`)).toBe('unified')
    expect(
      browser.evaluate(`document.querySelector('[data-slot="diff-mode-toggle"]').checkVisibility()`),
    ).toBe(false)
    // Lines wrap by default, and the phone groups its view controls in one View menu: a 44px
    // target on screen, with no loose wrap switch beside it, whose wrap item is checked.
    expect(
      browser.waitForValue(`(() => {
        const menus = [...document.querySelectorAll('[data-slot="diff-view-menu"]')].filter((el) => el.checkVisibility())
        const loose = [...document.querySelectorAll('[data-slot="wrap-toggle"]')].filter((el) => el.checkVisibility())
        const bodies = [...document.querySelectorAll('[data-slot="diff-file-body"]')]
        if (menus.length !== 1 || bodies.length === 0) return null
        const box = menus[0].getBoundingClientRect()
        return loose.length === 0 && box.width >= 44 && box.height >= 44
          && box.left >= 0 && box.right <= innerWidth && bodies.every((body) => body.dataset.wrap === 'true')
      })()`, (value) => value !== null),
    ).toBe(true)
    browser.click('[data-slot="diff-view-menu"]')
    browser.waitForFunction(`document.querySelector('[data-slot="diff-view-wrap"]')?.getAttribute('aria-checked') === 'true'`)
    browser.press('Escape')
    // The file tree folds into a 44px disclosure bar above the diff, closed until tapped.
    browser.waitForFunction(`document.querySelector('[data-slot="changes-tree-toggle"]') !== null`)
    expect(
      waitForSettledSample(browser,
        `(() => { const bar = document.querySelector('[data-slot="changes-tree-toggle"]'); const tree = document.querySelector('[data-slot="changes-tree"]'); const diff = document.querySelector('[data-slot="diff"]'); const box = bar.getBoundingClientRect(); return bar.checkVisibility() && box.height >= 44 && box.right <= innerWidth && box.bottom <= diff.getBoundingClientRect().top && bar.getAttribute('aria-expanded') === 'false' && tree !== null && !tree.checkVisibility() })()`,
      ),
    ).toBe(true)
    browser.click('[data-slot="changes-tree-toggle"]')
    browser.waitForFunction(`document.querySelector('[data-slot="changes-tree-toggle"]').getAttribute('aria-expanded') === 'true'`)
    expect(
      waitForSettledSample(browser,
        `(() => { const el = document.querySelector('[data-slot="changes-tree"]'); return el !== null && el.checkVisibility() && el.getBoundingClientRect().width <= innerWidth })()`,
      ),
    ).toBe(true)
    // Every tab stays reachable inside the viewport, and the page does not overflow sideways. With
    // Preview on by default the phone row holds six tabs and scrolls sideways (run-header.tsx
    // `ROW_SCROLL`): the active tab shows without scrolling, and each other tab, scrolled into view,
    // lies inside the row and the viewport and takes a tap at its center.
    expect(
      waitForSettledSample(browser,
        `(() => { const row = document.querySelector('[data-slot="run-tabs"]'); const active = row.querySelector('[aria-current="page"]'); const box = active.getBoundingClientRect(); const rowBox = row.getBoundingClientRect(); return active.textContent.startsWith('Changes') && active.checkVisibility() && box.left >= Math.max(0, rowBox.left) && box.right <= Math.min(innerWidth, rowBox.right) })()`,
      ),
    ).toBe(true)
    const startScroll = browser.evaluate(`document.querySelector('[data-slot="run-tabs"]').scrollLeft`) as number
    const reach = browser.evaluate(`(() => {
      const row = document.querySelector('[data-slot="run-tabs"]')
      const overflowX = getComputedStyle(row).overflowX
      const overflows = row.scrollWidth > row.clientWidth + 1
      const tabs = [...row.querySelectorAll('a')].map((a) => {
        a.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' })
        const box = a.getBoundingClientRect()
        const rowBox = row.getBoundingClientRect()
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        const inside = box.left >= Math.max(0, rowBox.left) - 0.5 && box.right <= Math.min(innerWidth, rowBox.right) + 0.5
        return { text: a.textContent, reachable: a.checkVisibility() && inside && hit !== null && a.contains(hit) }
      })
      return { scrollable: !overflows || overflowX === 'auto' || overflowX === 'scroll', tabs }
    })()`) as { scrollable: boolean; tabs: Array<{ text: string; reachable: boolean }> }
    expect(reach.scrollable).toBe(true)
    expect(reach.tabs.some((tab) => tab.text.startsWith('Preview'))).toBe(true)
    expect(reach.tabs.filter((tab) => !tab.reachable)).toEqual([])
    browser.evaluate(`document.querySelector('[data-slot="run-tabs"]').scrollTo({ left: ${startScroll}, behavior: 'instant' })`)
    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true)

    // One Draft PR on a phone too: the review strip's (hearsay-tools/squawk#4665).
    expect(browser.waitForValue(VISIBLE_DRAFT_PR_SLOTS)).toEqual(['review-draft-pr'])

    browser.screenshot(`${artifactsDir}/changes-mobile.png`)
    browser.setViewport(1440, 900)
  })

  // hearsay-tools/squawk#4666: on a touch phone a code line is a compact 24px row, not a 44px
  // one. Its line-number note button is 44px wide and as tall as the row, and a tap still opens
  // the note; the hunk header's note button keeps its 44px height.
  it('on a touch phone code rows stay compact and a tap on a line number still opens a note', async () => {
    browser.setViewport(390, 844)
    try {
      browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/changes`)}`)
      browser.waitForFunction(`document.querySelector('[data-slot="diff-line"] button[data-slot="diff-gutter"]') !== null`)
      // Below 48rem the touch floor (styles/accessibility.css) applies, as on a coarse pointer.
      const sizes = waitForSettledSample<{ row: number; button: { width: number; height: number }; hunk: number }>(browser, `(() => {
        const row = document.querySelector('[data-slot="diff-line"]')
        const button = [...row.querySelectorAll('button[data-slot="diff-gutter"]')].find((el) => el.checkVisibility())
        const hunk = document.querySelector('button[data-slot="diff-hunk"]')
        if (!button || !hunk) return null
        const box = button.getBoundingClientRect()
        return { row: row.getBoundingClientRect().height, button: { width: box.width, height: box.height }, hunk: hunk.getBoundingClientRect().height }
      })()`)
      expect(sizes.row).toBeGreaterThanOrEqual(24)
      expect(sizes.row).toBeLessThan(44)
      expect(sizes.button.width).toBeGreaterThanOrEqual(44)
      expect(sizes.button.height).toBeGreaterThanOrEqual(24)
      expect(sizes.hunk).toBeGreaterThanOrEqual(44)

      const visibleGutter = `[...document.querySelectorAll('[data-slot="diff-line"] button[data-slot="diff-gutter"]')].find((el) => el.checkVisibility())`
      browser.evaluate(`${visibleGutter}.scrollIntoView({ block: 'center' })`)
      const point = waitForSettledSample<{ x: number; y: number }>(browser, `(() => {
        const r = ${visibleGutter}?.getBoundingClientRect()
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
      })()`)
      await browser.enableTouch()
      await browser.touchTapAt(point.x, point.y)
      browser.waitForFunction(`document.querySelector('[data-slot="diff-note-editor"]') !== null`)
      browser.screenshot(`${artifactsDir}/changes-mobile-touch.png`)
      browser.click('[data-slot="diff-note-cancel"]')
    } finally {
      // Touch stays on for this page: keep this test last, the browser closes after it.
      browser.setViewport(1440, 900)
    }
  })
})

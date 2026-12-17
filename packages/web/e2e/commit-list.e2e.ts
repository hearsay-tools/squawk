import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedRuns, recordedRun } from './seed-runs'

import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, squawkCli, fixtureServeEnv } from './agent-browser'
import recordJson from './fixtures/thread-run.record.json'
// fixture-server starts: 1

const record = recordedRun(recordJson)

/**
 * The task Commits tab's virtualization (`routes/task-git/commit-list.tsx`), in a real browser,
 * over a run whose branch carries more commits than the threshold.
 *
 * WHY THIS ROUTE AND NOT THE REPO ONE. The repo Commits segment cannot reach the threshold —
 * `getLog` (src/server/git.ts) defaults to 20 and the server calls it without a count, so that
 * list is 20 rows by construction. The task tab's source, `collectRunCommits`, runs
 * `git log <merge-base>..HEAD` with NO cap, and Squawk autosaves a commit per turn, so THIS is
 * the list that actually grows. Testing the capped one would prove nothing.
 *
 * HONESTY NOTE: as with the diff spec, "bounded DOM" is the proxy for smoothness; frame timing
 * is not measured. The fixture is generated so the row count is controlled rather than ambient.
 */

const sessionId = `e2e-commit-list-${process.pid}`

/** Past COMMIT_VIRTUALIZE_THRESHOLD (150) with room to spare. */
const COMMITS = 200

const RUN_ID = 'cccccccc-2222-4333-8444-ddddddddeeee'

const MAIN = `document.querySelector('[data-slot="main"]')`

/** Fractional-layout slack for the fold measurement below. Deliberately tiny: the regression
 *  it must still catch is tens of pixels, so this cannot launder a real gap into a pass. */
const SUB_PIXEL = 2

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
/** The newest commit's sha — the only one the fixture gives a real diff (the rest are
 *  `--allow-empty` for speed), so the routing test must click THAT row specifically. */
let newestSha = ''
/** The oldest commit's sha: its row sits at the end of the list. */
let oldestSha = ''


/**
 * A worktree on `cez/…` carrying COMMITS commits past `main` — the shape the tab reads.
 *
 * Built through ONE `git fast-import` rather than a `git commit` per commit. That is not
 * premature cleverness: spawning git 200 times from Node measured **79 seconds**, 85% of this
 * spec's entire runtime (the same loop in a shell is ~10s, so most of it is process-spawn
 * overhead, not git). fast-import streams the whole history to a single process in well under
 * a second.
 */
function buildWorktree(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, { cwd: dir, stdio: input === undefined ? 'ignore' : ['pipe', 'ignore', 'ignore'], input })
  git(['init', '-q', '-b', 'main'])

  const branch = `cez/${RUN_ID.slice(0, 8)}`
  const who = 'cezar e2e <e2e@example.com> 1700000000 +0000'
  // `data <n>` is a BYTE count, so every payload goes through Buffer.byteLength.
  const blob = (body: string) => `M 100644 inline README.md\ndata ${Buffer.byteLength(body)}\n${body}\n`
  const commit = (message: string, tree = '') =>
    `commit refs/heads/${branch}\ncommitter ${who}\ndata ${Buffer.byteLength(message)}\n${message}\n${tree}\n`

  const stream: string[] = [
    // The base commit, then branch off it — `collectRunCommits` diffs `merge-base main..HEAD`.
    `commit refs/heads/main\ncommitter ${who}\ndata 4\nbase\n${blob('base\n')}\n`,
    `reset refs/heads/${branch}\nfrom refs/heads/main\n\n`,
  ]
  // Commits with no `M` line reuse the parent's tree — fast-import's `--allow-empty`, and the
  // reason this spec can afford 200 of them: the list only ever reads the log.
  for (let index = 0; index < COMMITS - 1; index += 1) stream.push(commit(`autosave: change ${index}`))
  // …except the NEWEST one, which the routing test clicks: an empty commit renders the honest
  // "No file changes" state, and asserting a diff appears would then be asserting a bug.
  stream.push(commit('autosave: a commit with an actual diff', blob('base\nedited by the newest commit\n')))

  git(['fast-import', '--quiet'], stream.join(''))
  git(['checkout', '-q', branch])
}

/** Open the tab and wait for virtua to have MOUNTED rows — not merely for the container to
 *  exist. Asserting in the tick the container appears reads a window virtua hasn't filled yet,
 *  which looks exactly like "zero rows mounted" and is purely a settling artifact. */
function openCommits() {
  browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}/commits`)
  browser.waitForFunction(`document.querySelector('[data-slot="task-commits"]') !== null`)
  browser.waitForFunction(`document.querySelectorAll('[data-slot="commit-row"]').length > 0`)
}

/**
 * Scroll `scroller` to 1500px and return the fold gap of the FIRST window virtua mounts there:
 * the topmost mounted row's top minus the scroller's top. That window renders while virtua still
 * counts the scroll as moving down, so it mounts no buffer above the fold, and a `startMargin`
 * shorter than the real distance to the rows shows as a positive gap. When the scroll ends
 * (virtua's 150ms debounce), the buffer above covers the same error, so a settled measurement
 * alone catches it only when it samples before that debounce.
 */
function firstWindowGap(scroller: string): number {
  browser.evaluate(`(() => {
    const scroller = ${scroller}
    const before = new Set([...scroller.querySelectorAll('[data-slot="commit-row"]')].map((row) => row.dataset.sha))
    let frames = 0
    const report = (json) => { document.documentElement.dataset.e2eFirstWindow = json }
    const sample = () => {
      frames += 1
      const rows = [...scroller.querySelectorAll('[data-slot="commit-row"]')]
      if ((rows.length === 0 || rows.some((row) => before.has(row.dataset.sha))) && frames < 600) {
        requestAnimationFrame(sample)
        return
      }
      const fold = scroller.getBoundingClientRect().top
      const gap = rows.length === 0 ? NaN : Math.round(Math.min(...rows.map((row) => row.getBoundingClientRect().top - fold)))
      report(JSON.stringify({ gap, moved: !rows.some((row) => before.has(row.dataset.sha)) }))
    }
    delete document.documentElement.dataset.e2eFirstWindow
    scroller.scrollTop = 1500
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    requestAnimationFrame(sample)
  })()`)
  const first = JSON.parse(browser.waitForValue(
    `document.documentElement.dataset.e2eFirstWindow || null`,
    (value): value is string => typeof value === 'string',
  )) as { gap: number | null; moved: boolean }
  expect(first.moved, 'virtua never re-windowed after the scroll').toBe(true)
  return first.gap ?? Number.NaN
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-commit-list-'))
  const worktree = join(dataRoot, '.ai/squawk/worktrees', RUN_ID)
  mkdirSync(join(dataRoot, '.ai/squawk/runs'), { recursive: true })
  buildWorktree(worktree)

  const run = ({
    ...record,
    id: RUN_ID,
    title: 'A task that committed a great many times',
    titleSummary: 'Many commits',
    task: 'Commit repeatedly.',
    worktreePath: worktree,
    branch: `cez/${RUN_ID.slice(0, 8)}`,
    baseBranch: 'main',
    steps: [record.steps[0]!],
    pullRequestUrl: undefined,
  } satisfies Partial<RunRecord>)
  seedRuns(dataRoot, [run])

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  const commits = (await (await fetch(`${baseUrl}/api/v1/runs/${RUN_ID}/commits`)).json()) as {
    commits: Array<{ sha: string }>
  }
  newestSha = commits.commits[0]?.sha ?? ''
  oldestSha = commits.commits.at(-1)?.sha ?? ''

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

beforeEach(() => { openCommits() })

describe(`the task Commits tab on a ${COMMITS}-commit branch`, () => {
  it('serves every commit and virtualizes the list with a bounded DOM', async () => {
    const payload = (await (await fetch(`${baseUrl}/api/v1/runs/${RUN_ID}/commits`)).json()) as {
      commits: unknown[]
    }
    // No server-side cap on this route, which is the whole reason the tab needs windowing.
    expect(payload.commits).toHaveLength(COMMITS)

    const view = browser.evaluate(`(() => {
      const list = document.querySelector('[data-slot="task-commits"]')
      return JSON.stringify({
        virtualized: list.dataset.virtualized,
        rows: document.querySelectorAll('[data-slot="commit-row"]').length,
      })
    })()`) as string
    const { virtualized, rows } = JSON.parse(view) as { virtualized: string; rows: number }

    expect(virtualized).toBe('true')
    expect(rows).toBeGreaterThan(0)
    // A viewport window plus overscan, not 200 rows.
    expect(rows).toBeLessThan(COMMITS / 3)
  }, 60_000)

  it('mounts rows that cover the viewport after scrolling (startMargin is real)', () => {
    // The first window after the scroll mounts no buffer above the fold: it shows a short
    // `startMargin` as an uncovered band at the top.
    expect(firstWindowGap(MAIN)).toBeLessThanOrEqual(SUB_PIXEL)

    // The same trap the diff hit: measure `startMargin` before the scroller ref is attached and
    // virtua windows around the wrong offset, leaving an uncovered band at the top. After the
    // scroll ends the window must still reach the fold.
    const gap = browser.waitForStable<number>(
      `(() => {
        const scroller = ${MAIN}
        const fold = scroller.getBoundingClientRect().top
        const tops = [...document.querySelectorAll('[data-slot="commit-row"]')]
          .map((row) => row.getBoundingClientRect().top - fold)
        return tops.length === 0 ? null : Math.round(Math.min(...tops))
      })()`,
      { holdMs: 200, matcher: (value) => Number.isFinite(value) },
    )

    expect(Number.isNaN(gap), 'no commit rows mounted at all').toBe(false)
    // The topmost mounted row reaches the fold — no uncovered band. `SUB_PIXEL` absorbs
    // fractional layout rounding only; the failure this guards against is an order of
    // magnitude larger (the diff's equivalent regression measured a 30px band).
    expect(gap).toBeLessThanOrEqual(SUB_PIXEL)
  }, 60_000)

  it('still routes a row through to its commit diff', () => {
    // Back to the top, then wait for the NEWEST row to be mounted before clicking it. Picking
    // "the first row in the DOM" would race virtua's re-window after the scroll above and can
    // land on one of the fixture's empty commits, which honestly renders "No file changes".
    expect(newestSha).not.toBe('')
    browser.waitForFunction(`(() => {
      const m = ${MAIN}
      if (m.scrollTop !== 0) { m.scrollTop = 0; m.dispatchEvent(new Event('scroll', { bubbles: true })); return false }
      return document.querySelector('[data-sha="${newestSha}"]') !== null
    })()`)
    // The virtualized row is a real link, not a positioned decoration. Navigate to its
    // observed href explicitly: clicking a node while virtua re-parents its window can lose
    // the browser event even though the product link itself is correct.
    const href = browser.evaluate(
      `document.querySelector('[data-slot="commit-row"][data-sha="${newestSha}"]').getAttribute('href')`,
    ) as string
    expect(href).toContain(`/commits/${newestSha}`)
    browser.goto(`${baseUrl}${href}`)
    // On desktop the commit opens beside the list.
    browser.waitForFunction(
      `document.querySelector('[data-slot="task-commit-preview"][data-sha="${newestSha}"]') !== null`,
    )
    browser.waitForFunction(
      `document.querySelector('[data-slot="diff-file"]') !== null`,
    )
  }, 60_000)
})

/** hearsay-tools/squawk#4729: with the side pane on, Commits shows beside Session in a pane that
 *  scrolls on its own. The list virtualizes on that pane, and the shell's main does not scroll. */
describe('the task Commits tab in the side pane', () => {
  const PANE = `document.querySelector('aside[data-slot="preview-pane"] [data-slot="side-pane"][data-tab="commits"]')`

  it('virtualizes on the pane, which scrolls while the main does not, and a row click opens its commit in place', () => {
    browser.evaluate(`localStorage.setItem('cez-side-pane', 'on')`)
    try {
      browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}/commits`)
      browser.waitForFunction(`(${PANE})?.querySelectorAll('[data-slot="commit-row"]').length > 0`)
      expect(browser.evaluate(`(${PANE}).querySelector('[data-slot="task-commits"]').dataset.virtualized`)).toBe('true')
      expect(browser.evaluate(`(${PANE}).hasAttribute('data-scroll-root')`)).toBe(true)

      expect(firstWindowGap(PANE)).toBeLessThanOrEqual(SUB_PIXEL)
      // The rows re-window around the pane's offset: the topmost mounted row reaches its fold.
      const gap = browser.waitForStable<number>(
        `(() => {
          const pane = ${PANE}
          const fold = pane.getBoundingClientRect().top
          const tops = [...pane.querySelectorAll('[data-slot="commit-row"]')].map((row) => row.getBoundingClientRect().top - fold)
          return tops.length === 0 ? null : Math.round(Math.min(...tops))
        })()`,
        { holdMs: 200, matcher: (value) => Number.isFinite(value) },
      )
      expect(gap).toBeLessThanOrEqual(SUB_PIXEL)
      expect(browser.evaluate(`({ top: ${MAIN}.scrollTop, overflowY: getComputedStyle(${MAIN}).overflowY })`)).toEqual({ top: 0, overflowY: 'hidden' })

      // A row in view: the click opens its commit in the same pane. At 1440px the pane is narrower
      // than 900px, so the list stacks above the commit, and the commit scrolls into view.
      const sha = browser.evaluate(`(() => {
        const pane = window.__commitsPane = ${PANE}
        const top = pane.getBoundingClientRect().top
        return [...pane.querySelectorAll('[data-slot="commit-row"]')].find((row) => row.getBoundingClientRect().top >= top + 40)?.dataset.sha ?? null
      })()`) as string
      expect(sha).toMatch(/^[0-9a-f]{40}$/)
      browser.evaluate(`document.querySelector('[data-slot="commit-row"][data-sha="${sha}"]').click()`)
      browser.waitForFunction(`(${PANE})?.querySelector('[data-slot="task-commit-preview"][data-sha="${sha}"]') != null`)
      const opened = browser.waitForStable<{ path: boolean; samePane: boolean; inView: boolean; main: number }>(`(() => {
        const pane = ${PANE}, box = pane.getBoundingClientRect()
        const top = pane.querySelector('[data-slot="task-commit-preview"][data-sha="${sha}"]').getBoundingClientRect().top
        return { path: location.pathname.endsWith('/commits/${sha}'), samePane: pane === window.__commitsPane, inView: top >= box.top - 1 && top < box.bottom, main: ${MAIN}.scrollTop }
      })()`, { holdMs: 300 })
      expect(opened).toEqual({ path: true, samePane: true, inView: true, main: 0 })
    } finally {
      browser.evaluate(`localStorage.removeItem('cez-side-pane')`)
    }
  }, 60_000)

  it('opens a deep link to a commit with the commit in view, below the stacked list', () => {
    expect(oldestSha).toMatch(/^[0-9a-f]{40}$/)
    browser.evaluate(`localStorage.setItem('cez-side-pane', 'on')`)
    try {
      browser.goto(`${baseUrl}/p/default/tasks/${RUN_ID}/commits/${oldestSha}`)
      browser.waitForFunction(`(${PANE})?.querySelector('[data-slot="task-commit-preview"][data-sha="${oldestSha}"]') != null && (${PANE}).querySelectorAll('[data-slot="commit-row"]').length > 0`)
      const arrived = browser.waitForStable<{ inView: boolean; main: number }>(`(() => {
        const pane = ${PANE}, box = pane.getBoundingClientRect()
        const top = pane.querySelector('[data-slot="task-commit-preview"][data-sha="${oldestSha}"]').getBoundingClientRect().top
        return { inView: top >= box.top - 1 && top < box.bottom, main: ${MAIN}.scrollTop }
      })()`, { holdMs: 300 })
      expect(arrived).toEqual({ inView: true, main: 0 })
    } finally {
      browser.evaluate(`localStorage.removeItem('cez-side-pane')`)
    }
  }, 60_000)
})

import { Home } from '../../cezar/src/home/home.ts'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { BAR_NEW_TASK, NEW_TASK_PANEL } from './desktop-bar.testkit'
import { PANEL_PROMPT, waitForPanelPrompt } from './new-task-panel.testkit'
import { dismissWithEscape } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample, waitForVisibleTransitions } from './visual-ready'
import { searchShown } from './route-shown'
// fixture-server starts: 1

/**
 * The task page's tabs and the side-pane switch (hearsay-tools/squawk#4695): Session, Activity
 * (hearsay-tools/squawk#4726), Changes and Preview on the whole page with the switch off, Session
 * beside the side tab with it on, the two
 * saved values (`cez-side-pane`, `cez-side-tab`) across tasks and widths. A linked PR or issue
 * (hearsay-tools/squawk#4727) and each report the task published (hearsay-tools/squawk#4744) show
 * beside Session too, and never become the saved side tab.
 * Commits and Files are side tabs, and Changes shows its git toolbar in the pane
 * (hearsay-tools/squawk#4729).
 * jsdom has no layout, no media queries and no mount identity across routes, so they are checked
 * here.
 *
 * Preview is on by default (the boot pins `HSQ_PREVIEW=1`) and needs a worktree; no server runs, so Preview shows its chooser or
 * its approval and nothing starts. The fixture repo carries a github.com `origin` and the boot sets
 * `HSQ_DRY_RUN=1`, so the built-in forge mock answers PR 128 and issue 142.
 */
let browser: AgentBrowser
let server: ChildProcess
let root: string
let base: string
let publication: { id: string; markdown: string }
/** A report of the task with five linked items: it folds into the `+N` menu with them. */
let itemsReport: { id: string }
let project: string
let serveEnv: NodeJS.ProcessEnv
const projectId = 'side-pane'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/task-side-pane')
// real-clock: the seeded records need a fixed createdAt; no check reads a date or an age.
const CREATED = '2026-12-02T10:00:00.000Z'
const SWITCH = '[data-slot="run-tabs"] > [data-slot="run-tab-actions"] > [data-slot="side-pane-switch"]'
const SESSION = '[data-slot="task-main"] [data-slot="thread-transcript"]'
const READER = '[data-route="task-report"][data-variant="tab"]'
const FRAME = '[data-slot="html-report-frame"]'
const STRIP = '[data-slot="review-strip"]'

/** Run ids are UUIDs: `artifact publish` names its task by one. */
const WALK = randomUUID()
const FRESH = randomUUID()
const PLAIN = randomUUID()
/** A finished run with two subagents: the Activity tab lists them (`fixtures/subagents-run.ndjson`). */
const AGENTS = randomUUID()
/** A worktree on its own branch with three commits and an uncommitted file: Commits, Files and
 *  Changes have content, and Commit is offered (hearsay-tools/squawk#4729). */
const GIT = randomUUID()
function decision() {
  const cardId = randomUUID()
  const item = `[data-card-id="${cardId}"]`
  return { id: randomUUID(), cardId, item, changed: `${item} a[href*="step-2.ts"]` }
}
const evidence = decision()
const toAnswer = decision()
const MERGE = randomUUID()
const APPROVE = randomUUID()
/** Five linked items: PRs 128, 124 and 7 inline, PR 9 and issue 142 in the `+N` menu. */
const ITEMS = randomUUID()
const PR = 128
const ISSUE = 142
const PR_TITLE = 'Fix flaky auth test in CI'
const ISSUE_BODY = 'Repro: log in, hit reload'
const COMPOSER = '[data-slot="task-main"] [data-slot="thread-composer-slot"]:not([hidden]) textarea'
const MORE = '[data-slot="run-tabs"] [data-slot="run-tabs-more"]'
const TRIGGER = '[data-slot="run-status-slot"] [data-slot="run-activity-trigger"]'
const FACTS = '[data-slot="run-activity-dock"][data-presentation="column"]'
const POPOVER = '[data-slot="run-activity-popover"] [data-slot="run-activity-dock"]'
const SUBAGENTS = '[data-slot="run-activity-subagents"]'
const AGENT_ROW = '[data-slot="agent-item"] a'
/** The second subagent of the AGENTS fixture, `Review the store layer`. */
const SECOND_AGENT = 'toolu_task_b_1'
const AGENT_VIEW = '[data-slot="activity-agent"]'
const DIVIDER = '[data-slot="preview-divider"]'

/** The path of the entry Back reaches, read without leaving the page. Not `history.length`: Chrome
 *  caps it at 50, and the specs of this file share one tab. */
const PREVIOUS_PATH = 'new URL(navigation.entries()[navigation.currentEntry.index - 1].url).pathname'

const path = (id: string, tab = '') => `/p/${projectId}/tasks/${id}${tab ? `/${tab}` : ''}`
const tab = (id: string, name = '') => `[data-slot="run-tabs"] > a[href="${path(id, name)}"]`

const served = { previewServers: [{ port: 5173, command: 'npm run dev', label: 'web', registeredAt: CREATED, answeredAtRegistration: false }] }
const run = (id: string, extra: Partial<RunRecord> = {}): Partial<RunRecord> & { id: string } => ({
  id, title: `Side pane ${id}`, task: `Side pane ${id}`, workflow: 'quick-task', status: RUN_STATUS.review,
  archived: false, createdAt: CREATED, tokensUsed: 0, steps: [], ...extra,
})

beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-side-pane-')))
  project = join(root, 'project')
  // No ambient GIT_* (a hook or `rebase --exec` sets GIT_DIR): setup must write only to the fixture.
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { env: gitEnv })
  mkdirSync(project, { recursive: true })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(project, 'README.md'), '# side pane e2e\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  git('remote', 'add', 'origin', 'git@github.com:mock/repo.git')
  const gitWorktree = join(root, 'git-walk')
  git('worktree', 'add', '-q', '-b', `cez/${GIT.slice(0, 8)}`, gitWorktree)
  const walkGit = (...args: string[]) => execFileSync('git', ['-C', gitWorktree, ...args], { env: gitEnv })
  mkdirSync(join(gitWorktree, 'src'))
  for (const step of [1, 2, 3]) {
    writeFileSync(join(gitWorktree, 'src', `step-${step}.ts`), Array.from({ length: 40 }, (_, n) => `export const step${step}Line${n} = ${n} // step ${step}`).join('\n') + '\n', 'utf8')
    walkGit('add', '.')
    walkGit('commit', '-qm', `Add step ${step} of the walk`)
  }
  writeFileSync(join(gitWorktree, 'notes.md'), '# Notes\n\nNot committed yet.\n', 'utf8')
  writeFileSync(join(project, 'README.md'), '# side pane e2e\n\nA change for the Changes tab.\n', 'utf8')
  mkdirSync(join(project, '.ai/squawk/runs'), { recursive: true })

  const env = serveEnv = fixtureServeEnv(project, { HSQ_PREVIEW: '1' })
  mkdirSync(env.HSQ_HOME!, { recursive: true })
  const home = Home.sandbox(env.HSQ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: projectId, root: project }] })))
  const source = join(root, 'side-pane-report.html')
  writeFileSync(source, '<!doctype html><title>Side pane report</title><main><h1>Side pane report</h1><p>Report body</p></main>')
  publication = publish(source, WALK)
  const decisions = [evidence, toAnswer].map(({ id, cardId }) => run(id, {
    worktreePath: gitWorktree, branch: `cez/${GIT.slice(0, 8)}`, baseBranch: 'main',
    runner: 'claude', status: RUN_STATUS.done, steps: [
      { id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: randomUUID() },
    ],
    cards: [{
      id: cardId, createdByRunId: id, title: 'Verify the walk', kind: 'manual', authority: 'supervisor', blocking: false,
      notify: 'while-open', phase: cardPhaseSchema.enum.open, createdAt: CREATED, updatedAt: CREATED, payload: {},
      context: `Compare [Step two](src/step-2.ts) with [the readme](README.md) and ${publish(source, id).markdown}`,
    }],
  }))
  writeFileSync(source, '<!doctype html><title>Linked items report</title><main><h1>Linked items report</h1></main>')
  itemsReport = publish(source, ITEMS)
  rmSync(source)

  const worktree = { ...served, worktreePath: project }
  seedRuns(project, [
    ...decisions,
    run(MERGE, { ...worktree, status: RUN_STATUS.done, prNumber: PR, cards: [{
      id: APPROVE, createdByRunId: MERGE, title: 'Merge the walk', kind: 'merge_pr', authority: 'operator', blocking: false,
      notify: 'while-open', phase: cardPhaseSchema.enum.open, createdAt: CREATED, updatedAt: CREATED,
      pr: { owner: 'mock', repo: 'repo', number: PR }, payload: { prNumber: PR, prUrl: `https://github.com/mock/repo/pull/${PR}` },
    }] }),
    run(WALK, worktree),
    // A second task: it opens with the saved switch and side tab.
    run(FRESH, worktree),
    // No worktree: Preview cannot show.
    run(PLAIN),
    run(AGENTS, { status: RUN_STATUS.done }),
    run(GIT, { worktreePath: gitWorktree, branch: `cez/${GIT.slice(0, 8)}`, baseBranch: 'main', status: RUN_STATUS.done }),
    // Done with a session to continue, not at review: the review gate hides the composer, and
    // without a session the composer is disabled. The walk keeps its draft.
    run(ITEMS, {
      ...worktree, status: RUN_STATUS.done, runner: 'claude',
      steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: randomUUID() }],
      markerRefs: { pr: PR }, pullRequestUrl: 'https://github.com/mock/repo/pull/124',
      referencedPullRequestUrl: 'https://github.com/mock/repo/pull/7', prNumber: 9, issueNumber: ISSUE,
    }),
  ])
  seedTranscript(join(project, '.ai/squawk/runs', `${AGENTS}.ndjson`), readFileSync(resolve(import.meta.dirname, 'fixtures/subagents-run.ndjson'), 'utf8'))
  const decisionIds = decisions.map(task => task.id)
  for (const id of [WALK, FRESH, PLAIN, ITEMS, GIT, ...decisionIds, MERGE]) {
    const lines = [`Session of ${id}.`, ...(id === WALK ? [`The report: ${publication.markdown}`] : [])]
    // A transcript taller than the pane, so Session has a scroll position to keep.
    if (decisionIds.includes(id)) lines.push(...Array.from({ length: 800 }, (_, n) => `Entry ${n} of the paged session.`))
    if (id === ITEMS) lines.push(...Array.from({ length: 60 }, (_, n) => `Line ${n + 1} of a long session.`))
    seedTranscript(join(project, '.ai/squawk/runs', `${id}.ndjson`), lines.map((text, n) => JSON.stringify({
      seq: n + 1, ts: CREATED, type: 'item.completed', item: { kind: 'message', id: `${id}-message-${n}`, role: 'assistant', text },
    })).join('\n') + '\n')
  }

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', project, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  base = await waitForFixtureServer(server)
  expect(await bootProjectId(base)).toBe(projectId)
  browser = AgentBrowser.open(`side-pane-${process.pid}`)
}, 120_000)

/** `hsq artifact publish` for one task, as the agent runs it. */
function publish(source: string, task: string): { id: string; markdown: string } {
  return JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
    cwd: project, env: { ...serveEnv, HSQ_PROJECT_ID: projectId, HSQ_TASK_ID: task, HSQ_ARTIFACTS_DIR: join(project, '.ai/squawk/runs', `${task}-artifacts`) }, encoding: 'utf8',
  }))
}

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

/** What the page shows: the URL, the marked tabs, the view in the left pane (or the whole page),
 *  the side tab, the switch and the two saved values. */
type Page = {
  path: string
  current: string[]
  main: 'session' | 'overview' | 'changes' | 'commits' | 'files' | 'preview' | 'item' | 'report' | null
  side: string | null
  switch: string | null
  saved: { pane: string | null; tab: string | null }
}

const PAGE = `(() => {
  const q = s => document.querySelector(s);
  const main = q('[data-slot="task-main"] [data-route="task-thread"]') ? 'session'
    : q('[data-slot="task-main"] [data-route="task-overview"]') ? 'overview'
    : q('[data-slot="task-main"] [data-route="task-changes"]') ? 'changes'
    : q('[data-slot="task-main"] [data-route="task-commits"]') ? 'commits'
    : q('[data-slot="task-main"] [data-route="task-files"]') ? 'files'
    : q('[data-slot="task-main"] [data-slot="preview-page"] > *') ? 'preview'
    : q('[data-slot="task-main"] [data-route="task-github-item"]') ? 'item'
    : q('[data-slot="task-main"] [data-route="task-report"]') ? 'report' : null;
  const side = q('aside[data-slot="preview-pane"] > [data-slot="side-pane"]');
  return {
    path: location.pathname,
    current: [...document.querySelectorAll('[data-slot="run-tabs"] > a[aria-current="page"]')].map(a => a.getAttribute('href').split('/').slice(5).join('/') || 'session'),
    main,
    side: side ? side.dataset.tab : null,
    switch: q('${SWITCH}')?.getAttribute('aria-pressed') ?? null,
    saved: { pane: localStorage.getItem('cez-side-pane'), tab: localStorage.getItem('cez-side-tab') },
  };
})()`

/** Wait for the page to show `expected`; a timeout leaves the last sample in the failure bundle. */
const expectPage = (expected: Page) => {
  expect(browser.waitForValue<Page>(PAGE, value => isDeepStrictEqual(value, expected))).toEqual(expected)
}

/** Open a task with the two saved values set first. */
const open = (id: string, width: number, saved: { pane?: string; tab?: string } = {}, tabName = '') => {
  browser.setViewport(width, width < 768 ? 844 : 900)
  browser.goto(`${base}${path(id)}`)
  browser.evaluate(`(() => {
    localStorage.removeItem('cez-side-pane'); localStorage.removeItem('cez-side-tab'); localStorage.removeItem('cez.preview.pane-width.overview');
    ${saved.pane ? `localStorage.setItem('cez-side-pane', ${JSON.stringify(saved.pane)});` : ''}
    ${saved.tab ? `localStorage.setItem('cez-side-tab', ${JSON.stringify(saved.tab)});` : ''}
  })()`)
  browser.goto(`${base}${path(id, tabName)}`)
}

/** Session's transcript is the same node it was when `markSession` ran: Session never remounted. */
const markSession = () => {
  browser.waitForFunction(`document.querySelector('${SESSION}') !== null`)
  // An evaluate returns by value, never a node: keep the node on window and return a boolean.
  expect(browser.evaluate(`(window.__sessionMount = document.querySelector('${SESSION}')) !== null`)).toBe(true)
}
const sameSession = () => browser.waitForValue<boolean>(`(() => {
  const now = document.querySelector('${SESSION}');
  return now ? now === window.__sessionMount && now.isConnected : null;
})()`)

describe('the switch off at 1440px', () => {
  it('shows Session, Changes and Preview each on the whole page, at its own URL', () => {
    open(WALK, 1440)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'changes', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.click(tab(WALK, 'preview'))
    expectPage({ path: path(WALK, 'preview'), current: ['preview'], main: 'preview', side: null, switch: 'false', saved: { pane: null, tab: null } })
    // The Preview tab names the registered server's port in its count slot.
    expect(browser.waitForValue(`document.querySelector('${tab(WALK, 'preview')}')?.getAttribute('aria-label') ?? null`)).toBe('Preview :5173')
    shoot('preview-page-1440')
    // Commits has a side-pane layout (hearsay-tools/squawk#4729): the switch shows there.
    browser.click(tab(WALK, 'commits'))
    expectPage({ path: path(WALK, 'commits'), current: ['commits'], main: 'commits', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.click(tab(WALK))
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
  })
})

describe('the switch on at 1440px', () => {
  it('keeps Session mounted on the left while the side tab and the URL change', () => {
    open(WALK, 1440)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    markSession()
    // On: the URL stays, the saved side tab (Changes by default) comes in on the right.
    browser.click(SWITCH)
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: null } })
    expect(sameSession()).toBe(true)
    // The side pane scrolls on its own.
    expect(browser.waitForValue(`document.querySelector('[data-slot="side-pane"][data-tab="changes"]')?.hasAttribute('data-scroll-root') ?? null`)).toBe(true)
    browser.click(tab(WALK, 'preview'))
    expectPage({ path: path(WALK, 'preview'), current: ['preview'], main: 'session', side: 'preview', switch: 'true', saved: { pane: 'on', tab: 'preview' } })
    expect(sameSession()).toBe(true)
    shoot('session-and-preview-1440')
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(sameSession()).toBe(true)
    // Session's tab shows the saved side tab beside Session.
    browser.click(tab(WALK))
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(sameSession()).toBe(true)
    shoot('session-and-changes-1440')
    // Off from a side tab's route: Session alone at /tasks/:id.
    browser.click(tab(WALK, 'preview'))
    expectPage({ path: path(WALK, 'preview'), current: ['preview'], main: 'session', side: 'preview', switch: 'true', saved: { pane: 'on', tab: 'preview' } })
    browser.click(SWITCH)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: 'preview' } })
  })

  it('opens a new task with the saved switch and side tab', () => {
    open(WALK, 1440, { pane: 'on', tab: 'preview' })
    expectPage({ path: path(WALK), current: ['preview'], main: 'session', side: 'preview', switch: 'true', saved: { pane: 'on', tab: 'preview' } })
    browser.goto(`${base}${path(FRESH)}`)
    expectPage({ path: path(FRESH), current: ['preview'], main: 'session', side: 'preview', switch: 'true', saved: { pane: 'on', tab: 'preview' } })
    // A task that cannot preview shows Changes; the saved tab stays Preview.
    browser.goto(`${base}${path(PLAIN)}`)
    expectPage({ path: path(PLAIN), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'preview' } })
    expect(browser.waitForValue(`document.querySelector('${tab(PLAIN, 'preview')}') === null`)).toBe(true)
  })

  it('sends /tasks/:id/preview where Preview cannot show to /tasks/:id, replacing the entry', () => {
    open(PLAIN, 1440)
    expectPage({ path: path(PLAIN), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.goto(`${base}${path(PLAIN, 'preview')}`)
    expectPage({ path: path(PLAIN), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    // Back reaches the page before /preview: the redirect replaced the /preview entry.
    expect(browser.evaluate(PREVIOUS_PATH)).toBe(path(PLAIN))
  })
})

describe('below the side pane', () => {
  it('shows the route on the whole page at 1024px with no switch, then Session beside Changes from 1280px', () => {
    open(WALK, 1024, { pane: 'on' }, 'changes')
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'changes', side: null, switch: null, saved: { pane: 'on', tab: null } })
    browser.click(tab(WALK, 'preview'))
    expectPage({ path: path(WALK, 'preview'), current: ['preview'], main: 'preview', side: null, switch: null, saved: { pane: 'on', tab: null } })
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'changes', side: null, switch: null, saved: { pane: 'on', tab: null } })
    // Growing to 1280px: Session comes in on the left, with no navigation.
    browser.setViewport(1280, 900)
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    // No entry was added: Back still reaches Preview, the entry before Changes.
    expect(browser.evaluate(PREVIOUS_PATH)).toBe(path(WALK, 'preview'))
  })

  it('has no switch at 390px; Preview is a tab and takes the page under the header', () => {
    open(WALK, 390, { pane: 'on', tab: 'preview' })
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: null, saved: { pane: 'on', tab: 'preview' } })
    browser.click(tab(WALK, 'preview'))
    expectPage({ path: path(WALK, 'preview'), current: ['preview'], main: 'preview', side: null, switch: null, saved: { pane: 'on', tab: 'preview' } })
    const layout = waitForSettledSample<{ bar: number; tabs: number; tabsTop: number; preview: number } | null>(browser, `(() => {
      const bar = document.querySelector('[data-slot="mobile-top-bar"] > div'), tabs = document.querySelector('[data-slot="run-tabs"]'), page = document.querySelector('[data-slot="preview-page"]');
      if (!bar || !tabs || !page) return null;
      return { bar: bar.getBoundingClientRect().bottom, tabs: tabs.getBoundingClientRect().bottom, tabsTop: tabs.getBoundingClientRect().top, preview: page.getBoundingClientRect().top };
    })()`, value => value !== null)!
    expect(layout.tabsTop).toBeGreaterThanOrEqual(layout.bar - 0.5)
    expect(layout.preview).toBeGreaterThanOrEqual(layout.tabs - 0.5)
    shoot('preview-page-390')
  })
})

/** Wait for the status to be `expected`: the Activity trigger (controls the column or popover) or the inert
 *  Activity chip (same status and facts while Activity is open). A timeout names the last one seen. */
const pill = (expected: 'trigger' | 'chip') => browser.waitForValue<'trigger' | 'chip' | null>(`(() => {
  const slot = document.querySelector('[data-slot="run-title-row"] [data-slot="run-status-slot"]');
  if (!slot) return null;
  return slot.querySelector('[data-slot="run-activity-trigger"]') ? 'trigger' : slot.querySelector('[data-slot="run-activity-chip"]') ? 'chip' : null;
})()`, value => value === expected)

/** The pill opens the Activity popover, and Escape closes it again. */
const popoverOpens = () => {
  browser.click(TRIGGER)
  browser.waitForFunction(`document.querySelector('${POPOVER}') !== null`)
  dismissWithEscape(browser, { content: '[data-slot="run-activity-popover"]', focus: TRIGGER })
}

/** Screenshots in the dark theme, then in the light one, each once the theme's colour
 *  transitions have ended. */
const shoot = (name: string) => {
  browser.evaluate(`document.documentElement.classList.remove('light')`)
  waitForVisibleTransitions(browser)
  browser.screenshot(join(artifacts, `${name}-dark.png`))
  browser.evaluate(`document.documentElement.classList.add('light')`)
  waitForVisibleTransitions(browser)
  browser.screenshot(join(artifacts, `${name}-light.png`))
  browser.evaluate(`document.documentElement.classList.remove('light')`)
  waitForVisibleTransitions(browser)
}

/** A subagent row of the Activity tab: open the Subagents section, then click the second row.
 *  Returns the rows' heights before the click. */
const clickSubagentRow = (): number[] => {
  browser.waitForFunction(`document.querySelector('${SUBAGENTS} > button') !== null`)
  if (browser.evaluate(`document.querySelector('${SUBAGENTS} > button').getAttribute('aria-expanded')`) === 'false') browser.click(`${SUBAGENTS} > button`)
  browser.waitForFunction(`document.querySelectorAll('${AGENT_ROW}').length === 2`)
  browser.evaluate(`document.querySelectorAll('${AGENT_ROW}')[1].scrollIntoView({ block: 'center', behavior: 'instant' })`)
  const heights = browser.evaluate(`Array.from(document.querySelectorAll('${AGENT_ROW}'), row => row.getBoundingClientRect().height)`) as number[]
  browser.click(`[data-slot="agent-item"]:nth-of-type(2) a`)
  return heights
}

/** Where the agent view shows (the whole page or the side pane) and the agent it names. */
const AGENT_PLACE = `(() => {
  const view = document.querySelector('${AGENT_VIEW}');
  if (!view) return null;
  return {
    place: view.closest('aside[data-slot="preview-pane"] [data-slot="side-pane"]') ? 'side' : view.closest('[data-slot="task-main"]') ? 'main' : 'elsewhere',
    agent: view.getAttribute('data-agent-id'),
    name: view.querySelector('[data-slot="activity-agent-name"]')?.textContent ?? null,
    sheet: document.querySelector('[role="dialog"]') !== null,
  };
})()`
const agentShown = (place: 'main' | 'side') => {
  const expected = { place, agent: SECOND_AGENT, name: 'Review the store layer', sheet: false }
  expect(browser.waitForValue(AGENT_PLACE, value => isDeepStrictEqual(value, expected))).toEqual(expected)
}
const agentGone = () => expect(browser.waitForValue(`document.querySelector('${AGENT_VIEW}') === null`, value => value === true)).toBe(true)

describe('the Activity tab (hearsay-tools/squawk#4726)', () => {
  it('lists Activity after Session at 1440px, and shows it on the whole page with the switch off', () => {
    open(WALK, 1440)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    const names = browser.waitForValue<string[] | null>(`(() => { const links = [...document.querySelectorAll('[data-slot="run-tabs"] > a')]; return links.length ? links.map(a => a.getAttribute('aria-label') ?? a.textContent.trim()) : null })()`,
      // The report's tab joins when the task's report list has loaded.
      value => value?.length === 7)
    expect(names).toEqual(['Session', 'Overview', expect.stringMatching(/^Changes/), 'Commits', 'Files', 'Preview :5173', expect.stringMatching(/^Report/)])
    // Session has the column; Changes uses the popover instead.
    expect(pill('trigger')).toBe('trigger')
    expect(browser.count(FACTS)).toBe(1)
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'changes', side: null, switch: 'false', saved: { pane: null, tab: null } })
    expect(pill('trigger')).toBe('trigger')
    browser.press(']')
    expect(waitForSettledSample(browser, `document.querySelector('${FACTS}') === null && localStorage.getItem('cez-thread-facts') === null`)).toBe(true)
    popoverOpens()
    browser.click(tab(WALK, 'overview'))
    expectPage({ path: path(WALK, 'overview'), current: ['overview'], main: 'overview', side: null, switch: 'false', saved: { pane: null, tab: null } })
    expect(pill('chip')).toBe('chip')
    expect(browser.waitForValue(`document.querySelector('[data-slot="activity-page"] [data-slot="run-activity-dock"][data-presentation="board"]') !== null`)).toBe(true)
    shoot('activity-page-1440')
    // A sub-path is the Activity tab with its list.
    browser.goto(`${base}${path(WALK, 'overview/agent/x')}`)
    expectPage({ path: path(WALK, 'overview/agent/x'), current: ['overview'], main: 'overview', side: null, switch: 'false', saved: { pane: null, tab: null } })
  })

  it('replaces facts with the side pane and restores them on close at 1192px of thread width', () => {
    open(WALK, 1440)
    browser.waitForFunction(`document.querySelector('${FACTS}') !== null`)
    expect(browser.evaluate(`document.querySelector('[data-slot="task-layout"]').clientWidth`)).toBe(1192)
    markSession()
    browser.click(SWITCH)
    browser.waitForFunction(`document.querySelector('${SWITCH}')?.getAttribute('aria-pressed') === 'true'`)
    browser.press(']')
    expect(waitForSettledSample(browser, `document.querySelector('${FACTS}') === null && localStorage.getItem('cez-thread-facts') === null`)).toBe(true)
    popoverOpens()
    browser.click(SWITCH)
    browser.waitForFunction(`document.querySelector('${FACTS}') !== null`)
    expect(browser.count('[data-slot="preview-pane"]')).toBe(0)
    expect(sameSession()).toBe(true)
  })

  it('shows Activity beside Session with the switch on, keeps Session mounted, and the pill is the static chip only while Activity shows', () => {
    open(WALK, 1440, { pane: 'on' })
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: null } })
    markSession()
    expect(pill('trigger')).toBe('trigger')
    popoverOpens()
    browser.click(tab(WALK, 'overview'))
    expectPage({ path: path(WALK, 'overview'), current: ['overview'], main: 'session', side: 'overview', switch: 'true', saved: { pane: 'on', tab: 'overview' } })
    expect(sameSession()).toBe(true)
    expect(pill('chip')).toBe('chip')
    expect(browser.waitForValue(`document.querySelector('[data-slot="side-pane"][data-tab="overview"]')?.hasAttribute('data-scroll-root') ?? null`)).toBe(true)
    // Activity first opens at the pane's minimum width.
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-label') ?? null`)).toBe('Resize overview')
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-valuenow') ?? null`)).toBe('30')
    shoot('session-and-activity-1440')
    // Session's tab shows the saved side tab, Activity.
    browser.click(tab(WALK))
    expectPage({ path: path(WALK), current: ['overview'], main: 'session', side: 'overview', switch: 'true', saved: { pane: 'on', tab: 'overview' } })
    expect(sameSession()).toBe(true)
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(sameSession()).toBe(true)
    expect(pill('trigger')).toBe('trigger')
    popoverOpens()
  })

  it('keeps the width of Activity apart from Changes and Preview, and across a reload', () => {
    open(WALK, 1440, { pane: 'on', tab: 'overview' })
    expectPage({ path: path(WALK), current: ['overview'], main: 'session', side: 'overview', switch: 'true', saved: { pane: 'on', tab: 'overview' } })
    const width = () => browser.waitForValue<string | null>(`document.querySelector('${DIVIDER}')?.getAttribute('aria-valuenow') ?? null`, value => value !== null)
    const start = Number(width())
    browser.evaluate(`document.querySelector('${DIVIDER}').focus()`)
    browser.press('ArrowLeft')
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-valuenow')`, value => value === String(start + 2))).toBe(String(start + 2))
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    const changes = width()
    expect(changes).not.toBe(String(start + 2))
    browser.click(tab(WALK, 'preview'))
    expectPage({ path: path(WALK, 'preview'), current: ['preview'], main: 'session', side: 'preview', switch: 'true', saved: { pane: 'on', tab: 'preview' } })
    expect(width()).toBe(changes)
    browser.goto(`${base}${path(WALK, 'overview')}`)
    expectPage({ path: path(WALK, 'overview'), current: ['overview'], main: 'session', side: 'overview', switch: 'true', saved: { pane: 'on', tab: 'overview' } })
    expect(width()).toBe(String(start + 2))
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(width()).toBe(changes)
  })

  it.each(['off', 'on'] as const)('a subagent row opens the agent inside Activity with the switch %s; the back row and Back return to the list (hearsay-tools/squawk#4712)', mode => {
    const on = mode === 'on'
    open(AGENTS, 1440, on ? { pane: 'on' } : {}, 'overview')
    const list: Page = {
      path: path(AGENTS, 'overview'), current: ['overview'], main: on ? 'session' : 'overview', side: on ? 'overview' : null,
      switch: on ? 'true' : 'false', saved: { pane: on ? 'on' : null, tab: on ? 'overview' : null },
    }
    const agent: Page = { ...list, path: path(AGENTS, `overview/agent/${SECOND_AGENT}`) }
    expectPage(list)
    if (on) markSession()
    clickSubagentRow()
    // The Activity tab stays marked, and no tab joins the row for the agent.
    expectPage(agent)
    agentShown(on ? 'side' : 'main')
    settleVisual(browser, AGENT_VIEW, { idle: true })
    shoot(on ? 'agent-beside-session-1440' : 'agent-page-1440')

    browser.click('[data-slot="activity-back"]')
    expectPage(list)
    agentGone()

    clickSubagentRow()
    expectPage(agent)
    browser.evaluate('history.back()')
    expectPage(list)
    agentGone()
    if (on) expect(sameSession()).toBe(true)

    // A refresh of the agent's route shows the same agent: the URL is its one source.
    browser.goto(`${base}${path(AGENTS, `overview/agent/${SECOND_AGENT}`)}`)
    expectPage(agent)
    agentShown(on ? 'side' : 'main')
  })

  it('shows /tasks/:id/overview on the whole page at 1024px with the saved choice on, and no switch', () => {
    open(WALK, 1024, { pane: 'on', tab: 'overview' }, 'overview')
    expectPage({ path: path(WALK, 'overview'), current: ['overview'], main: 'overview', side: null, switch: null, saved: { pane: 'on', tab: 'overview' } })
    expect(pill('chip')).toBe('chip')
    // The lazy review strip and the Activity content, before the shot.
    browser.waitForFunction(`document.querySelector('[data-slot="review-strip"]') !== null && document.querySelector('[data-slot="activity-page"] [data-slot="run-activity-dock"]') !== null`)
    settleVisual(browser, '[data-slot="activity-page"]', { idle: true })
    shoot('activity-page-1024')
  })

  it('at 390px lists Activity, shows it as a page under the header, and the Session status line opens the popover', () => {
    open(WALK, 390)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: null, saved: { pane: null, tab: null } })
    browser.click('[data-slot="run-activity-trigger-mobile"]')
    browser.waitForFunction(`document.querySelector('${POPOVER}') !== null`)
    dismissWithEscape(browser, { content: '[data-slot="run-activity-popover"]', focus: '[data-slot="run-activity-trigger-mobile"]' })
    browser.click(tab(WALK, 'overview'))
    expectPage({ path: path(WALK, 'overview'), current: ['overview'], main: 'overview', side: null, switch: null, saved: { pane: null, tab: null } })
    const layout = waitForSettledSample<{ tabs: number; page: number } | null>(browser, `(() => {
      const tabs = document.querySelector('[data-slot="run-tabs"]'), page = document.querySelector('[data-slot="activity-page"]');
      if (!tabs || !page || !page.querySelector('[data-slot="run-activity-dock"]')) return null;
      return { tabs: tabs.getBoundingClientRect().bottom, page: page.getBoundingClientRect().top };
    })()`, value => value !== null)!
    expect(layout.page).toBeGreaterThanOrEqual(layout.tabs - 0.5)
    expect(browser.waitForValue(`document.querySelector('[data-slot="run-activity-trigger-mobile"]') === null && document.querySelector('[data-slot="run-activity-chip-mobile"]') !== null`)).toBe(true)
    shoot('activity-page-390')
  })

  it('at 390px a subagent row opens the agent as a page under the header, with the back row (hearsay-tools/squawk#4712)', () => {
    open(AGENTS, 390, {}, 'overview')
    const agent: Page = { path: path(AGENTS, `overview/agent/${SECOND_AGENT}`), current: ['overview'], main: 'overview', side: null, switch: null, saved: { pane: null, tab: null } }
    // A row is a tap target: at least 44 px tall on a phone (`touch:min-h-tap`).
    for (const height of clickSubagentRow()) expect(height).toBeGreaterThanOrEqual(44)
    expectPage(agent)
    agentShown('main')
    const layout = waitForSettledSample<{ tabs: number; back: number; transcript: number; viewport: number } | null>(browser, `(() => {
      const tabs = document.querySelector('[data-slot="run-tabs"]'), back = document.querySelector('${AGENT_VIEW} [data-slot="activity-back-row"]');
      const transcript = document.querySelector('${AGENT_VIEW} [data-slot="transcript-viewport"]');
      if (!tabs || !back || !transcript) return null;
      return { tabs: tabs.getBoundingClientRect().bottom, back: back.getBoundingClientRect().top, transcript: transcript.getBoundingClientRect().bottom, viewport: innerHeight };
    })()`, value => value !== null)!
    // Under the two header rows, and the transcript ends inside the screen: it scrolls, not the page.
    expect(layout.back).toBeGreaterThanOrEqual(layout.tabs - 0.5)
    expect(layout.transcript).toBeLessThanOrEqual(layout.viewport + 0.5)
    settleVisual(browser, AGENT_VIEW, { idle: true })
    shoot('agent-page-390')
    browser.click('[data-slot="activity-back"]')
    expectPage({ ...agent, path: path(AGENTS, 'overview') })
  })
})

/** Where the report's tab view is, with its frame loaded, and what is around it. */
type ReportView = { place: 'main' | 'side'; reader: DOMRect; area: DOMRect; header: DOMRect | null; main: DOMRect | null; strip: boolean; back: boolean } | null
const REPORT_VIEW = `(() => {
  const reader = document.querySelector('${READER}');
  if (!reader || !reader.querySelector('${FRAME}')) return null;
  const header = document.querySelector('[data-slot="task-layout"] [data-slot="run-header"]');
  const main = document.querySelector('[data-slot="task-main"] [data-route="task-thread"]');
  return { place: reader.closest('aside[data-slot="preview-pane"]') ? 'side' : 'main', reader: reader.getBoundingClientRect().toJSON(),
    area: document.querySelector('[data-slot="task-layout"]').getBoundingClientRect().toJSON(),
    header: header && header.checkVisibility({ visibilityProperty: true }) ? header.getBoundingClientRect().toJSON() : null,
    main: main ? main.getBoundingClientRect().toJSON() : null, strip: !!document.querySelector('${STRIP}'),
    back: [...document.querySelectorAll('[data-slot="report-bar"] button')].some(b => /^(Back|Conversation)$/.test(b.getAttribute('aria-label') ?? '')) };
})()`
/** The strip loads lazily: beside Session, wait for it to show under both panes. */
const reportView = (place: 'main' | 'side') =>
  waitForSettledSample<ReportView>(browser, REPORT_VIEW, value => value?.place === place && value.strip === (place === 'side'), READER)!
const reportTab = (id: string) => tab(id, `report/${publication.id}`)

describe('a report tab (hearsay-tools/squawk#4744)', () => {
  it('Read report opens the report tab on the whole page at 1440px with the switch off; the switch brings Session in beside it with no URL change', () => {
    open(WALK, 1440)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.waitForFunction(`document.querySelector('${reportTab(WALK)}') !== null`)
    expect(browser.evaluate(`document.querySelector('${reportTab(WALK)}').getAttribute('aria-current')`)).toBeNull()
    const read = '[data-slot="report-card"] a'
    browser.waitForFunction(`document.querySelector('${read}') !== null`)
    browser.evaluate(`document.querySelector('${read}').scrollIntoView({ block: 'center', behavior: 'instant' })`)
    browser.click(read)
    const tabPath = path(WALK, `report/${publication.id}`)
    expectPage({ path: tabPath, current: [`report/${publication.id}`], main: 'report', side: null, switch: 'false', saved: { pane: null, tab: null } })
    const page = reportView('main')!
    // The whole page under the header; the review strip does not show; no back control.
    expect(page).toMatchObject({ strip: false, back: false, main: null })
    expect(page.reader.y).toBeGreaterThanOrEqual(page.header!.bottom - 1)
    expect(Math.abs(page.reader.width - page.area.width)).toBeLessThanOrEqual(1)
    shoot('report-tab-page-1440')
    browser.click(SWITCH)
    expectPage({ path: tabPath, current: [`report/${publication.id}`], main: 'session', side: 'report', switch: 'true', saved: { pane: 'on', tab: null } })
    const beside = reportView('side')!
    // Beside Session, and the review strip under both panes.
    expect(beside.reader.x).toBeGreaterThanOrEqual(beside.main!.right - 1)
    expect(beside.strip).toBe(true)
    expect(browser.evaluate(`document.querySelector('${DIVIDER}').getAttribute('aria-label')`)).toBe('Resize report')
    shoot('report-tab-beside-1440')
    browser.click(SWITCH)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
  })

  it('shows beside Session at 1440px with the switch on and saved tab Changes; Session stays mounted and the saved tab stays Changes', () => {
    open(WALK, 1440, { pane: 'on', tab: 'changes' })
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    markSession()
    browser.waitForFunction(`document.querySelector('${reportTab(WALK)}') !== null`)
    browser.click(reportTab(WALK))
    expectPage({ path: path(WALK, `report/${publication.id}`), current: [`report/${publication.id}`], main: 'session', side: 'report', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(reportView('side')?.strip).toBe(true)
    expect(sameSession()).toBe(true)
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(sameSession()).toBe(true)
  })

  it('sends a report the task does not have to /tasks/:id once the list has loaded, replacing the entry', () => {
    open(WALK, 1440)
    browser.goto(`${base}${path(WALK, `report/${randomUUID()}`)}`)
    browser.waitForFunction(`document.body.innerText.includes('Report missing or deleted')`)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
  })

  it.each([1024, 390] as const)('takes the whole page under the header at %ipx with the saved choice on, and no switch', width => {
    open(WALK, width, { pane: 'on', tab: 'changes' }, `report/${publication.id}`)
    expectPage({ path: path(WALK, `report/${publication.id}`), current: [`report/${publication.id}`], main: 'report', side: null, switch: null, saved: { pane: 'on', tab: 'changes' } })
    const view = reportView('main')!
    expect(view).toMatchObject({ strip: false, back: false })
    // Under the header (on a phone, under the tab row), the full width, down to the bottom.
    if (width >= 768) expect(view.reader.y).toBeGreaterThanOrEqual(view.header!.bottom - 1)
    const row = browser.evaluate(`document.querySelector('[data-slot="run-tabs"]').getBoundingClientRect().toJSON()`) as DOMRect
    expect(view.reader.y).toBeGreaterThanOrEqual(row.bottom - 1)
    expect(Math.abs(view.reader.width - view.area.width)).toBeLessThanOrEqual(1)
    if (width < 768) expect(Math.round(view.reader.width)).toBe(width)
    expect(view.reader.bottom).toBeLessThanOrEqual((browser.evaluate('innerHeight') as number) + 0.5)
    shoot(`report-tab-${width}`)
  })

  it('folds a report into the +N menu with the linked items, and opens it from there beside Session', () => {
    open(ITEMS, 1440, { pane: 'on', tab: 'changes' })
    // The report list loads after the linked items: wait for the report to join the menu.
    expect(browser.waitForValue<string | null>(`document.querySelector('${MORE}')?.textContent.trim() ?? null`, value => value === '+3')).toBe('+3')
    browser.click(MORE)
    const item = `[role="menuitem"][href="${path(ITEMS, `report/${itemsReport.id}`)}"]`
    browser.waitForFunction(`document.querySelector('${item}') !== null`)
    shoot('report-tab-more-menu-1440')
    browser.click(item)
    expectPage({ path: path(ITEMS, `report/${itemsReport.id}`), current: [`report/${itemsReport.id}`], main: 'session', side: 'report', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
  })
})

/** What the linked item's view shows, wherever it is: its place, its text and its scroll owner. */
type ItemView = { place: 'main' | 'side'; text: boolean; scrollRoot: boolean; overflowY: string; bounded: boolean } | null
const itemView = (text: string) => `(() => {
  const view = document.querySelector('[data-route="task-github-item"]');
  if (!view || !view.textContent.includes(${JSON.stringify(text)})) return null;
  const side = view.closest('aside[data-slot="preview-pane"] [data-slot="side-pane"]');
  const owner = side ?? document.querySelector('[data-slot="main"]');
  return { place: side ? 'side' : 'main', text: true, scrollRoot: side ? side.hasAttribute('data-scroll-root') : false,
    overflowY: getComputedStyle(owner).overflowY, bounded: owner.getBoundingClientRect().bottom <= innerHeight + 0.5 };
})()`
/** The named boxes a failure bundle records before a layout assertion on the item. */
const ITEM_LAYOUT = { item: '[data-route="task-github-item"]', pane: 'aside[data-slot="preview-pane"] [data-slot="side-pane"]', session: SESSION }
const waitItem = (text: string, place: 'main' | 'side') =>
  browser.waitForValue<ItemView>(itemView(text), value => value?.place === place)

/** Session's scroll position and composer draft, read from the mounted Session. */
const sessionState = () => browser.waitForValue<{ scrollTop: number; draft: string } | null>(`(() => {
  const transcript = document.querySelector('${SESSION}'), composer = document.querySelector('${COMPOSER}');
  return transcript && composer ? { scrollTop: Math.round(transcript.scrollTop), draft: composer.value } : null;
})()`)

/** Issue 142 sits in the `+N` menu until it is the current tab. */
const openIssueFromMore = () => {
  browser.click(MORE)
  const item = `[role="menuitem"][href="${path(ITEMS, `issue/${ISSUE}`)}"]`
  browser.waitForFunction(`document.querySelector('${item}') !== null`)
  browser.click(item)
}

describe('a linked PR or issue (hearsay-tools/squawk#4727)', () => {
  it('takes the whole page with the switch off at 1440px; the switch brings Session in with no URL change, and turns off to /tasks/:id', () => {
    open(ITEMS, 1440, {}, `pr/${PR}`)
    expectPage({ path: path(ITEMS, `pr/${PR}`), current: [`pr/${PR}`], main: 'item', side: null, switch: 'false', saved: { pane: null, tab: null } })
    expect(waitItem(PR_TITLE, 'main')).toMatchObject({ place: 'main', text: true })
    shoot('pr-page-1440')
    browser.click(SWITCH)
    expectPage({ path: path(ITEMS, `pr/${PR}`), current: [`pr/${PR}`], main: 'session', side: 'pr', switch: 'true', saved: { pane: 'on', tab: null } })
    browser.click(SWITCH)
    expectPage({ path: path(ITEMS), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    openIssueFromMore()
    expectPage({ path: path(ITEMS, `issue/${ISSUE}`), current: [`issue/${ISSUE}`], main: 'item', side: null, switch: 'false', saved: { pane: null, tab: null } })
    expect(waitItem(ISSUE_BODY, 'main')).toMatchObject({ place: 'main', text: true })
  })

  it('shows the PR and the issue beside Session at 1440px; it scrolls on its own, Session keeps its scroll and draft, and the saved tab stays Changes', async () => {
    open(ITEMS, 1440, { pane: 'on', tab: 'changes' }, `pr/${PR}`)
    expectPage({ path: path(ITEMS, `pr/${PR}`), current: [`pr/${PR}`], main: 'session', side: 'pr', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    const prView = waitItem(PR_TITLE, 'side')
    browser.recordLayout('pr beside Session', ITEM_LAYOUT)
    expect(prView).toEqual({ place: 'side', text: true, scrollRoot: true, overflowY: 'auto', bounded: true })
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-label') ?? null`)).toBe('Resize pull request')
    // Session's neutral underline: marked, not current.
    expect(browser.waitForValue(`document.querySelector('${tab(ITEMS)}')?.getAttribute('aria-current') ?? 'none'`)).toBe('none')
    markSession()
    browser.fill(COMPOSER, 'A draft typed beside the PR')
    // The reader's own gesture, so Session leaves the live tail and keeps the place it scrolled to.
    const box = browser.evaluate(`(() => { const r = document.querySelector('${SESSION}').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`) as { x: number; y: number }
    await browser.wheelAt(box.x, box.y, -1500)
    const before = waitForSettledSample<{ scrollTop: number; draft: string } | null>(browser, `(() => {
      const transcript = document.querySelector('${SESSION}'), composer = document.querySelector('${COMPOSER}');
      if (!transcript || !composer || transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 2) return null;
      return { scrollTop: Math.round(transcript.scrollTop), draft: composer.value };
    })()`, value => value !== null)!
    expect(before.scrollTop).toBeGreaterThan(0)
    shoot('session-and-pr-1440')
    browser.click(tab(ITEMS, 'changes'))
    expectPage({ path: path(ITEMS, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    browser.click(tab(ITEMS, `pr/${PR}`))
    expectPage({ path: path(ITEMS, `pr/${PR}`), current: [`pr/${PR}`], main: 'session', side: 'pr', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    openIssueFromMore()
    expectPage({ path: path(ITEMS, `issue/${ISSUE}`), current: [`issue/${ISSUE}`], main: 'session', side: 'issue', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    const issueView = waitItem(ISSUE_BODY, 'side')
    browser.recordLayout('issue beside Session', ITEM_LAYOUT)
    expect(issueView).toEqual({ place: 'side', text: true, scrollRoot: true, overflowY: 'auto', bounded: true })
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-label') ?? null`)).toBe('Resize issue')
    expect(sameSession()).toBe(true)
    expect(sessionState()).toEqual(before)
    // Session's tab shows the saved side tab, Changes.
    browser.click(tab(ITEMS))
    expectPage({ path: path(ITEMS), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    browser.fill(COMPOSER, '')
  })

  it('opens another item at its top, not at the last item\'s scroll offset', async () => {
    // PR 124 first, so its answer is cached and it renders at once on the way back.
    open(ITEMS, 1440, { pane: 'on' }, 'pr/124')
    expect(waitItem('Rate limit /api/runs', 'side')).toMatchObject({ place: 'side', scrollRoot: true })
    browser.click(tab(ITEMS, `pr/${PR}`))
    expect(waitItem(PR_TITLE, 'side')).toMatchObject({ place: 'side', scrollRoot: true })
    const pane = `[data-slot="side-pane"][data-tab="pr"]`
    const box = browser.evaluate(`(() => { const r = document.querySelector('${pane}').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`) as { x: number; y: number }
    await browser.wheelAt(box.x, box.y, 300)
    const offset = waitForSettledSample<number | null>(browser, `(() => { const p = document.querySelector('${pane}'); return p && p.scrollTop > 0 ? Math.round(p.scrollTop) : null })()`, value => value !== null)!
    browser.click(tab(ITEMS, 'pr/124'))
    const next = waitForSettledSample<{ scrollTop: number; room: number } | null>(browser, `(() => {
      const p = document.querySelector('${pane}');
      if (!p || location.pathname !== '${path(ITEMS, 'pr/124')}' || !p.querySelector('[data-route="task-github-item"] h1, [data-route="task-github-item"] h2')) return null;
      return { scrollTop: Math.round(p.scrollTop), room: p.scrollHeight - p.clientHeight };
    })()`, value => value !== null)!
    // The next item is tall enough to have kept the offset: a scrollTop of 0 is its own top.
    browser.recordLayout('next item at its top', ITEM_LAYOUT)
    expect(next.room).toBeGreaterThanOrEqual(offset)
    expect(next.scrollTop).toBe(0)
  })

  it('shows an item opened from the +N menu beside Session', () => {
    open(ITEMS, 1440, { pane: 'on' })
    expectPage({ path: path(ITEMS), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: null } })
    openIssueFromMore()
    expectPage({ path: path(ITEMS, `issue/${ISSUE}`), current: [`issue/${ISSUE}`], main: 'session', side: 'issue', switch: 'true', saved: { pane: 'on', tab: null } })
    expect(waitItem(ISSUE_BODY, 'side')).toMatchObject({ place: 'side', scrollRoot: true })
  })

  it('shows the "not linked" state in the pane for a number the task does not link', () => {
    open(ITEMS, 1440, { pane: 'on' }, 'pr/99')
    expectPage({ path: path(ITEMS, 'pr/99'), current: [], main: 'session', side: 'pr', switch: 'true', saved: { pane: 'on', tab: null } })
    expect(waitItem('#99 is not linked to this task', 'side')).toMatchObject({ place: 'side', scrollRoot: true })
  })

  it.each([1024, 390] as const)('takes the whole page at %ipx with no switch, and the saved values stay', width => {
    open(ITEMS, width, { pane: 'on', tab: 'overview' }, `pr/${PR}`)
    expectPage({ path: path(ITEMS, `pr/${PR}`), current: [`pr/${PR}`], main: 'item', side: null, switch: null, saved: { pane: 'on', tab: 'overview' } })
    expect(waitItem(PR_TITLE, 'main')).toMatchObject({ place: 'main', text: true })
    if (width === 1024) {
      settleVisual(browser, '[data-route="task-github-item"]', { idle: true })
      shoot('pr-page-1024')
    }
  })

  it.each([1024, 390] as const)('takes the whole page for the issue at %ipx with no switch, and the saved values stay', width => {
    open(ITEMS, width, { pane: 'on', tab: 'overview' }, `issue/${ISSUE}`)
    expectPage({ path: path(ITEMS, `issue/${ISSUE}`), current: [`issue/${ISSUE}`], main: 'item', side: null, switch: null, saved: { pane: 'on', tab: 'overview' } })
    expect(waitItem(ISSUE_BODY, 'main')).toMatchObject({ place: 'main', text: true })
  })
})

/** The side pane's view and its scroll owner: the pane scrolls on its own, the shell's main does not. */
const paneOwner = (name: string) => browser.waitForValue<{ scrollRoot: boolean; overflowY: string; mainOverflowY: string } | null>(`(() => {
  const pane = document.querySelector('aside[data-slot="preview-pane"] [data-slot="side-pane"][data-tab="${name}"]'), main = document.querySelector('[data-slot="main"]');
  if (!pane || !main) return null;
  return { scrollRoot: pane.hasAttribute('data-scroll-root'), overflowY: getComputedStyle(pane).overflowY, mainOverflowY: getComputedStyle(main).overflowY };
})()`)
const IN_PANE = (name: string) => `aside[data-slot="preview-pane"] [data-slot="side-pane"][data-tab="${name}"]`
const GIT_LAYOUT = { pane: 'aside[data-slot="preview-pane"] [data-slot="side-pane"]', session: SESSION }

describe('Commits and Files (hearsay-tools/squawk#4729)', () => {
  it('take the whole page with the switch off at 1440px; the switch brings Session in beside them, and Session stays mounted while the side tab and the URL change', () => {
    open(GIT, 1440)
    expectPage({ path: path(GIT), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.click(tab(GIT, 'commits'))
    expectPage({ path: path(GIT, 'commits'), current: ['commits'], main: 'commits', side: null, switch: 'false', saved: { pane: null, tab: null } })
    browser.click(tab(GIT, 'files'))
    expectPage({ path: path(GIT, 'files'), current: ['files'], main: 'files', side: null, switch: 'false', saved: { pane: null, tab: null } })
    // On from Files: the URL stays, Session comes in on the left and Files moves to the right.
    browser.click(SWITCH)
    expectPage({ path: path(GIT, 'files'), current: ['files'], main: 'session', side: 'files', switch: 'true', saved: { pane: 'on', tab: 'files' } })
    markSession()
    browser.click(tab(GIT, 'commits'))
    expectPage({ path: path(GIT, 'commits'), current: ['commits'], main: 'session', side: 'commits', switch: 'true', saved: { pane: 'on', tab: 'commits' } })
    expect(sameSession()).toBe(true)
    // A row click opens that commit in place: the same pane, the same list.
    const row = `${IN_PANE('commits')} [data-slot="commit-row"]:not([data-selected])`
    browser.waitForFunction(`document.querySelector('${row}') !== null`)
    const sha = browser.evaluate(`(window.__commitsPane = document.querySelector('${IN_PANE('commits')}')) && document.querySelector('${row}').dataset.sha`) as string
    browser.click(`${IN_PANE('commits')} [data-slot="commit-row"][data-sha="${sha}"]`)
    expectPage({ path: path(GIT, `commits/${sha}`), current: ['commits'], main: 'session', side: 'commits', switch: 'true', saved: { pane: 'on', tab: 'commits' } })
    expect(browser.waitForValue(`document.querySelector('${IN_PANE('commits')} [data-slot="task-commit-preview"][data-sha="${sha}"]') !== null && document.querySelector('${IN_PANE('commits')}') === window.__commitsPane`)).toBe(true)
    expect(sameSession()).toBe(true)
    // Session's tab shows the saved side tab, Commits.
    browser.click(tab(GIT))
    expectPage({ path: path(GIT), current: ['commits'], main: 'session', side: 'commits', switch: 'true', saved: { pane: 'on', tab: 'commits' } })
    expect(sameSession()).toBe(true)
    browser.click(SWITCH)
    expectPage({ path: path(GIT), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: 'commits' } })
  })

  it('shows Commits, Files and Changes with its git toolbar beside Session at 1440px, each scrolling on its own', () => {
    open(GIT, 1440, { pane: 'on', tab: 'commits' })
    expectPage({ path: path(GIT), current: ['commits'], main: 'session', side: 'commits', switch: 'true', saved: { pane: 'on', tab: 'commits' } })
    browser.waitForFunction(`document.querySelectorAll('${IN_PANE('commits')} [data-slot="commit-row"]').length === 3 && document.querySelector('${IN_PANE('commits')} [data-slot="diff-file"]') !== null`)
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-label') ?? null`)).toBe('Resize commits')
    browser.recordLayout('commits beside Session', GIT_LAYOUT)
    expect(paneOwner('commits')).toEqual({ scrollRoot: true, overflowY: 'auto', mainOverflowY: 'hidden' })
    settleVisual(browser, IN_PANE('commits'), { idle: true })
    shoot('session-and-commits-1440')

    browser.click(tab(GIT, 'files'))
    expectPage({ path: path(GIT, 'files'), current: ['files'], main: 'session', side: 'files', switch: 'true', saved: { pane: 'on', tab: 'files' } })
    browser.click(`${IN_PANE('files')} [data-slot="files-dir"][data-path="src"]`)
    browser.waitForFunction(`document.querySelector('${IN_PANE('files')} [data-slot="files-file"][data-path="src/step-2.ts"]') !== null`)
    browser.click(`${IN_PANE('files')} [data-slot="files-file"][data-path="src/step-2.ts"]`)
    browser.waitForFunction(`document.querySelector('${IN_PANE('files')} [data-slot="file-preview-code"]')?.textContent.includes('step2Line39') ?? false`)
    searchShown(browser, '?path=src%2Fstep-2.ts')
    expect(browser.waitForValue(`document.querySelector('${DIVIDER}')?.getAttribute('aria-label') ?? null`)).toBe('Resize files')
    expect(paneOwner('files')).toEqual({ scrollRoot: true, overflowY: 'auto', mainOverflowY: 'hidden' })
    settleVisual(browser, IN_PANE('files'), { idle: true })
    shoot('session-and-files-1440')

    browser.click(tab(GIT, 'changes'))
    expectPage({ path: path(GIT, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    const toolbar = `${IN_PANE('changes')} [data-slot="git-toolbar"]`
    browser.waitForFunction(`document.querySelector('${toolbar} [data-action="commit"]:not([disabled])') !== null && document.querySelector('${IN_PANE('changes')} [data-slot="diff-file"]') !== null`)
    expect(paneOwner('changes')).toEqual({ scrollRoot: true, overflowY: 'auto', mainOverflowY: 'hidden' })
    // Changes opens at the task's selected file, the one Files picked; back to the toolbar at its top.
    browser.waitForFunction(`(() => {
      const pane = document.querySelector('${IN_PANE('changes')}')
      if (pane.scrollTop > 0) { pane.scrollTop = 0; return false }
      return document.querySelector('${toolbar}').getBoundingClientRect().top >= pane.getBoundingClientRect().top
    })()`)
    settleVisual(browser, IN_PANE('changes'), { idle: true })
    expect(browser.evaluate(`Math.round(document.querySelector('${toolbar} [aria-label="More git actions"]').getBoundingClientRect().top - document.querySelector('${toolbar} [data-action="commit"]').getBoundingClientRect().top)`)).toBe(0)
    shoot('session-and-changes-toolbar-1440')
    // The toolbar works as on the whole page: the wrap switch applies, Commit opens its dialog.
    const wrap = `${toolbar} [data-slot="wrap-toggle"]`
    const pressed = browser.waitForValue<string | null>(`[...document.querySelectorAll('${wrap}')].find(button => button.checkVisibility())?.getAttribute('aria-pressed') ?? null`)
    browser.evaluate(`[...document.querySelectorAll('${wrap}')].find(button => button.checkVisibility()).click()`)
    expect(browser.waitForValue(`[...document.querySelectorAll('${wrap}')].find(button => button.checkVisibility())?.getAttribute('aria-pressed') ?? null`, value => value !== pressed)).toBe(pressed === 'true' ? 'false' : 'true')
    // At the pane's narrowest the toolbar wraps: every control stays inside the pane.
    browser.evaluate(`document.querySelector('${DIVIDER}').focus()`)
    for (let step = 0; step < 15; step += 1) browser.press('ArrowRight')
    const clipped = waitForSettledSample<string[] | null>(browser, `(() => {
      const pane = document.querySelector('${IN_PANE('changes')}')
      if (!pane || pane.getBoundingClientRect().width > 460) return null
      const right = pane.getBoundingClientRect().right
      return [...document.querySelectorAll('${toolbar} button, ${toolbar} a')].filter(control => control.checkVisibility() && control.getBoundingClientRect().right > right + 0.5).map(control => control.textContent.trim() || control.getAttribute('aria-label'))
    })()`, value => value !== null)
    expect(clipped).toEqual([])
    // The overflow menu stays on the actions' line.
    expect(browser.evaluate(`Math.round(document.querySelector('${toolbar} [aria-label="More git actions"]').getBoundingClientRect().top - document.querySelector('${toolbar} [data-action="commit"]').getBoundingClientRect().top)`)).toBe(0)
    shoot('session-and-changes-toolbar-narrow-1440')
    browser.click(`${toolbar} [data-action="commit"]`)
    browser.waitForFunction(`document.querySelector('[data-slot="commit-dialog"]') !== null`)
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector('[data-slot="commit-dialog"]') === null`)
  })

  it.each([1024, 390] as const)('take the whole page at %ipx with no switch, and the saved values stay', width => {
    open(GIT, width, { pane: 'on', tab: 'files' }, 'files')
    expectPage({ path: path(GIT, 'files'), current: ['files'], main: 'files', side: null, switch: null, saved: { pane: 'on', tab: 'files' } })
    browser.waitForFunction(`document.querySelector('[data-slot="task-main"] [data-slot="files-tree"]') !== null`)
    if (width === 1024) {
      browser.click('[data-slot="files-dir"][data-path="src"]')
      browser.click('[data-slot="files-file"][data-path="src/step-1.ts"]')
      browser.waitForFunction(`document.querySelector('[data-slot="file-preview-code"]')?.textContent.includes('step1Line39') ?? false`)
      settleVisual(browser, '[data-route="task-files"]', { idle: true })
      shoot('files-page-1024')
    }
    browser.click(tab(GIT, 'commits'))
    expectPage({ path: path(GIT, 'commits'), current: ['commits'], main: 'commits', side: null, switch: null, saved: { pane: 'on', tab: 'files' } })
    browser.waitForFunction(`document.querySelectorAll('[data-slot="commit-row"]').length === 3`)
  })
})

const { id: EVIDENCE, changed } = evidence
const readme = `${evidence.item} a[href*="README.md"]`
const published = `${evidence.item} a[href*="artifact="]`
const fileHeader = '[data-slot="diff-file"][data-path="src/step-2.ts"] [data-slot="diff-file-header"]'
const untouched = { pane: null, tab: 'overview' }
function focused(selector: string) {
  expect(browser.waitForValue(`document.activeElement?.matches('${selector}')`)).toBe(true)
}
function visit(task = evidence) {
  open(task.id, 1440, { tab: 'overview' })
  browser.click(task.changed)
  expectPage({ path: path(task.id, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: untouched })
  focused(fileHeader)
}
function closed(task = evidence) {
  expectPage({ path: path(task.id), current: ['session'], main: 'session', side: null, switch: 'false', saved: untouched })
}

describe('links in a decision', () => {
  it('keeps the keyboard outline inside the pane and then the file header', () => {
    open(EVIDENCE, 1440)
    browser.waitForFunction(`document.querySelector('${changed}') !== null`)
    browser.evaluate(`(() => {
      const read = window.fetch
      window.fetch = async (...args) => {
        if (new URL(args[0].url ?? args[0], location.href).pathname.endsWith('/runs/${EVIDENCE}/changes')) {
          window.fetch = read
          await new Promise(resolve => { window.releaseChanges = resolve })
        }
        return read(...args)
      }
      document.querySelector('${changed}').focus()
    })()`)
    browser.press('Enter')
    browser.waitForFunction(`typeof window.releaseChanges === 'function'`)
    const outline = (selector: string) => {
      focused(selector)
      expect(waitForSettledSample(browser, `(() => {
        const target = document.activeElement
        const style = getComputedStyle(target)
        const width = parseFloat(style.outlineWidth)
        const reach = parseFloat(style.outlineOffset) + width
        const box = target.getBoundingClientRect()
        // Overflow clips at the padding edge. Keep fractional pixels at the split divider.
        let room = Math.min(box.left, box.top, innerWidth - box.right, innerHeight - box.bottom)
        for (let parent = target.parentElement; parent; parent = parent.parentElement) {
          const clip = getComputedStyle(parent)
          const bounds = parent.getBoundingClientRect()
          if (clip.overflowX !== 'visible') room = Math.min(room,
            box.left - bounds.left - parseFloat(clip.borderLeftWidth), bounds.right - box.right - parseFloat(clip.borderRightWidth))
          if (clip.overflowY !== 'visible') room = Math.min(room,
            box.top - bounds.top - parseFloat(clip.borderTopWidth), bounds.bottom - box.bottom - parseFloat(clip.borderBottomWidth))
        }
        return {
          focused: target.matches('${selector}'),
          visible: style.outlineStyle !== 'none' && width > 0 && style.outlineColor !== 'rgba(0, 0, 0, 0)',
          inside: reach <= room,
        }
      })()`)).toEqual({ focused: true, visible: true, inside: true })
    }
    outline('[data-slot="preview-pane"]')
    browser.evaluate('window.releaseChanges()')
    outline(fileHeader)
    expect(waitForSettledSample(browser, `(() => {
      const file = document.querySelector('${fileHeader}').closest('[data-slot="diff-file"]')
      const pane = file.closest('[data-scroll-root]')
      return Math.abs(file.getBoundingClientRect().top - pane.getBoundingClientRect().top) <= 1
    })()`, aligned => aligned === true)).toBe(true)
  })

  it('moves focus to the file, the next file and the report, and back to the last link on switch close', () => {
    visit()
    browser.press(']')
    browser.click(readme)
    focused('[data-slot="file-preview-head"] [title="README.md"]')
    browser.click(published)
    browser.waitForFunction(`document.querySelector('${IN_PANE('report')} ${FRAME}') !== null`)
    focused('[data-slot="report-bar"] h1')
    browser.click(SWITCH)
    closed()
    focused(published)
  })

  it('focuses the task pull request and returns to the merge chip with Back', () => {
    open(MERGE, 1440, { tab: 'overview' })
    const chip = '[data-tab-id] [data-slot="pr-chip"]'
    browser.click(chip)
    focused('[data-slot="gh-description-card"] :is(h1,h2)')
    browser.evaluate('history.back()')
    expectPage({ path: path(MERGE), current: ['session'], main: 'session', side: null, switch: 'false', saved: untouched })
    focused(chip)
  })

  it('keeps the visit through a commit row and Files query changes, then forgets it on reload', () => {
    visit()
    browser.click(tab(EVIDENCE, 'commits'))
    const sha = browser.waitForValue<string>(`document.querySelector('${IN_PANE('commits')} [data-slot="commit-row"]:not([data-selected])')?.dataset.sha ?? null`)
    browser.click(`${IN_PANE('commits')} [data-slot="commit-row"][data-sha="${sha}"]`)
    expectPage({ path: path(EVIDENCE, `commits/${sha}`), current: ['commits'], main: 'session', side: 'commits', switch: 'true', saved: untouched })
    browser.waitForFunction(`document.querySelector('${IN_PANE('commits')} [data-slot="task-commit-preview"][data-sha="${sha}"]') !== null`)
    browser.click(tab(EVIDENCE, 'files'))
    browser.click(`${IN_PANE('files')} [data-slot="files-file"][data-path="README.md"]`)
    searchShown(browser, '?path=README.md')
    expectPage({ path: path(EVIDENCE, 'files'), current: ['files'], main: 'session', side: 'files', switch: 'true', saved: untouched })
    browser.evaluate(`document.documentElement.dataset.beforeReload = 'yes'; location.reload()`)
    browser.waitForFunction(`!document.documentElement.dataset.beforeReload`)
    closed()
    browser.evaluate('history.back()')
    closed()
  })

  it('does not reopen the visit on a round trip with J and K', () => {
    visit()
    const list = '[data-slot="thread-task-list"]'
    const active = `${list} [data-slot="task-row"][data-active]`
    // Finished follows Needs you, so the seeded decision has a destination for J.
    browser.waitForFunction(`document.querySelector('${active}')?.dataset.runId === '${EVIDENCE}'
      && document.querySelector('${list} [data-bucket="Finished"] [data-slot="task-row"]') !== null`)
    browser.press('j')
    // The address changes before the list binds J/K to the new row. The old Session can still be mounted.
    browser.waitForFunction(`(() => {
      const id = document.querySelector('${active}')?.dataset.runId
      return !!id && id !== '${EVIDENCE}' && location.pathname === '${path('')}' + id
        && document.querySelector('${SESSION}')?.closest('[data-route="task-thread"]')?.dataset.runId === id
    })()`)
    browser.press('k')
    closed()
  })

  it('drops the visit when the New task panel takes its space', () => {
    visit()
    browser.click(BAR_NEW_TASK)
    browser.waitForFunction(`document.querySelector('${NEW_TASK_PANEL}') !== null && document.querySelector('${DIVIDER}') === null`)
    waitForPanelPrompt(browser)
    expect(waitForSettledSample(browser, `document.activeElement === document.querySelector('${PANEL_PROMPT}')`)).toBe(true)
    browser.press('Escape')
    closed()
  })

  it('keeps a saved pane on, saves Files like a tab, and leaves focus on the switch', () => {
    open(EVIDENCE, 1440, { pane: 'on', tab: 'overview' })
    browser.click(readme)
    focused('[data-slot="file-preview-head"] [title="README.md"]')
    expectPage({ path: path(EVIDENCE, 'files'), current: ['files'], main: 'session', side: 'files', switch: 'true', saved: { pane: 'on', tab: 'files' } })
    browser.click(SWITCH)
    focused(SWITCH)
  })

  it('shows the card with the file, then the last answer closes the visit even in a paged session', () => {
    visit(toAnswer)
    const { item } = toAnswer
    const submit = `[data-slot="thread-dock"] ${item} [data-action="card-submit"]`
    browser.recordLayout('decision with changed file', { decision: submit, file: fileHeader })
    // Click can scroll its target. Check all three boxes together before it does.
    expect(waitForSettledSample(browser, `['${item}', '${submit}', '${fileHeader}'].every(selector => {
      const node = document.querySelector(selector)
      if (!node?.checkVisibility()) return false
      const { top, left, bottom, right, width, height } = node.getBoundingClientRect()
      return width > 0 && height > 0 && top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth
        && node.contains(document.elementFromPoint(left + width / 2, top + height / 2))
    })`)).toBe(true)
    browser.click(submit)
    closed(toAnswer)
    focused(COMPOSER)
    expect(browser.waitForValue(`document.querySelectorAll('${item}').length`, count => count === 0)).toBe(0)
  })
})

import { Home } from '../../cezar/src/home/home.ts'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * The task page's tabs and the side-pane switch (hearsay-tools/squawk#4695): Session, Changes and
 * Preview on the whole page with the switch off, Session beside the side tab with it on, the two
 * saved values (`cez-side-pane`, `cez-side-tab`) across tasks and widths, and the report, which
 * keeps its pane, its takeover and its full screen until slice 6. jsdom has no layout, no media
 * queries and no mount identity across routes, so they are checked here.
 *
 * Preview needs `CEZ_PREVIEW=1` and a worktree; no server runs, so Preview shows its chooser or
 * its approval and nothing starts.
 */
let browser: AgentBrowser
let server: ChildProcess
let root: string
let base: string
let publication: { id: string; markdown: string }
const projectId = 'side-pane'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/task-side-pane')
// real-clock: the seeded records need a fixed createdAt; no check reads a date or an age.
const CREATED = '2026-12-02T10:00:00.000Z'
const SWITCH = '[data-slot="run-tabs"] > [data-slot="run-tab-actions"] > [data-slot="side-pane-switch"]'
const SESSION = '[data-slot="task-main"] [data-slot="thread-transcript"]'
const READER = '[data-route="task-report"][data-variant="pane"]'
const FRAME = '[data-slot="html-report-frame"]'
const BACK = '[data-slot="report-bar"] button[aria-label="Back"]'
/** Below 1180 px the report's bar leads back with Conversation instead of Back. */
const CONVERSATION = '[data-slot="report-bar"] button[aria-label="Conversation"]'

/** Run ids are UUIDs: `artifact publish` names its task by one. */
const WALK = randomUUID()
const FRESH = randomUUID()
const PLAIN = randomUUID()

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
  const project = join(root, 'project')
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
  writeFileSync(join(project, 'README.md'), '# side pane e2e\n\nA change for the Changes tab.\n', 'utf8')
  mkdirSync(join(project, '.ai/cezar/runs'), { recursive: true })

  const env = fixtureServeEnv(project, { CEZ_PREVIEW: '1' })
  mkdirSync(env.CEZ_HOME!, { recursive: true })
  const home = Home.sandbox(env.CEZ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: projectId, root: project }] })))
  const source = join(root, 'side-pane-report.html')
  writeFileSync(source, '<!doctype html><title>Side pane report</title><main><h1>Side pane report</h1><p>Report body</p></main>')
  publication = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
    cwd: project, env: { ...env, CEZ_PROJECT_ID: projectId, CEZ_TASK_ID: WALK, CEZ_ARTIFACTS_DIR: join(project, '.ai/cezar/runs', `${WALK}-artifacts`) }, encoding: 'utf8',
  }))
  rmSync(source)

  const worktree = { ...served, worktreePath: project }
  seedRuns(project, [
    run(WALK, worktree),
    // A second task: it opens with the saved switch and side tab.
    run(FRESH, worktree),
    // No worktree: Preview cannot show.
    run(PLAIN),
  ])
  for (const id of [WALK, FRESH, PLAIN]) {
    const lines = [`Session of ${id}.`, ...(id === WALK ? [`The report: ${publication.markdown}`] : [])]
    seedTranscript(join(project, '.ai/cezar/runs', `${id}.ndjson`), lines.map((text, n) => JSON.stringify({
      seq: n + 1, ts: CREATED, type: 'item.completed', item: { kind: 'message', id: `${id}-message-${n}`, role: 'assistant', text },
    })).join('\n') + '\n')
  }

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', project, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  base = await waitForFixtureServer(server)
  expect(await bootProjectId(base)).toBe(projectId)
  browser = AgentBrowser.open(`side-pane-${process.pid}`)
}, 120_000)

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
  main: 'session' | 'changes' | 'commits' | 'preview' | null
  side: string | null
  switch: string | null
  saved: { pane: string | null; tab: string | null }
}

const PAGE = `(() => {
  const q = s => document.querySelector(s);
  const main = q('[data-slot="task-main"] [data-route="task-thread"]') ? 'session'
    : q('[data-slot="task-main"] [data-route="task-changes"]') ? 'changes'
    : q('[data-slot="task-main"] [data-route="task-commits"]') ? 'commits'
    : q('[data-slot="task-main"] [data-slot="preview-page"] > *') ? 'preview' : null;
  const side = q('aside[data-slot="preview-pane"] > [data-slot="side-pane-frame"] > [data-slot="side-pane"]');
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
    localStorage.removeItem('cez-side-pane'); localStorage.removeItem('cez-side-tab');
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
    browser.screenshot(join(artifacts, 'preview-page-1440.png'))
    // Commits has no side-pane layout yet: no switch there.
    browser.click(tab(WALK, 'commits'))
    expectPage({ path: path(WALK, 'commits'), current: ['commits'], main: 'commits', side: null, switch: null, saved: { pane: null, tab: null } })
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
    browser.screenshot(join(artifacts, 'session-and-preview-1440.png'))
    browser.click(tab(WALK, 'changes'))
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(sameSession()).toBe(true)
    // Session's tab shows the saved side tab beside Session.
    browser.click(tab(WALK))
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(sameSession()).toBe(true)
    browser.screenshot(join(artifacts, 'session-and-changes-1440.png'))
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
    const entries = browser.waitForValue<number>('history.length')
    browser.goto(`${base}${path(PLAIN, 'preview')}`)
    expectPage({ path: path(PLAIN), current: ['session'], main: 'session', side: null, switch: 'false', saved: { pane: null, tab: null } })
    expect(browser.waitForValue<number>('history.length')).toBe(entries + 1)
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
    const entries = browser.waitForValue<number>('history.length')
    browser.setViewport(1280, 900)
    expectPage({ path: path(WALK, 'changes'), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: 'changes' } })
    expect(browser.waitForValue<number>('history.length')).toBe(entries)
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
    browser.screenshot(join(artifacts, 'preview-page-390.png'))
  })
})

describe('the report until slice 6', () => {
  it('covers the side tab at 1440px and gives it back, mounted, when it closes', () => {
    open(WALK, 1440, { pane: 'on' })
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: null } })
    const read = '[data-slot="report-card"] a'
    browser.waitForFunction(`document.querySelector('${read}') !== null`)
    browser.evaluate(`document.querySelector('${read}').scrollIntoView({ block: 'center', behavior: 'instant' })`)
    settleVisual(browser, '[data-slot="report-card"]', { idle: true })
    expect(browser.evaluate(`(window.__sidePane = document.querySelector('[data-slot="side-pane"][data-tab="changes"]')) !== null && (window.__sessionMount = document.querySelector('${SESSION}')) !== null`)).toBe(true)
    browser.click(read)
    const covered = browser.waitForValue<{ reader: boolean; frameHidden: boolean; sideKept: boolean; session: boolean } | null>(`(() => {
      if (!document.querySelector('${READER} ${FRAME}')) return null;
      return { reader: !!document.querySelector('aside[data-slot="preview-pane"] ${READER}'), frameHidden: document.querySelector('[data-slot="side-pane-frame"]')?.hidden ?? false,
        sideKept: window.__sidePane.isConnected, session: document.querySelector('${SESSION}') === window.__sessionMount };
    })()`)
    expect(covered).toEqual({ reader: true, frameHidden: true, sideKept: true, session: true })
    browser.screenshot(join(artifacts, 'report-over-side-pane-1440.png'))
    browser.click(BACK)
    const back = browser.waitForValue<{ search: string; sameSide: boolean; frameHidden: boolean; session: boolean } | null>(`(() => {
      if (document.querySelector('${FRAME}')) return null;
      return { search: location.search, sameSide: document.querySelector('[data-slot="side-pane"][data-tab="changes"]') === window.__sidePane,
        frameHidden: document.querySelector('[data-slot="side-pane-frame"]')?.hidden ?? true, session: document.querySelector('${SESSION}') === window.__sessionMount };
    })()`)
    expect(back).toEqual({ search: '', sameSide: true, frameHidden: false, session: true })
    expectPage({ path: path(WALK), current: ['changes'], main: 'session', side: 'changes', switch: 'true', saved: { pane: 'on', tab: null } })
  })

  it.each([1440, 1024, 390] as const)('shows the report as before at %ipx with the switch off', width => {
    open(WALK, width)
    browser.goto(`${base}${path(WALK)}?report=${publication.id}`)
    const sample = waitForSettledSample<{ main: DOMRect | null; split: DOMRect; reader: DOMRect; takeover: boolean; header: boolean; conversation: boolean } | null>(browser, `(() => {
      const reader = document.querySelector('${READER}'), main = document.querySelector('[data-slot="task-main"]'), split = document.querySelector('[data-slot="task-split"]');
      if (!reader || !reader.querySelector('${FRAME}') || !main || !split) return null;
      const header = document.querySelector('[data-slot="task-layout"] [data-slot="run-header"]');
      return { main: main.hidden ? null : main.getBoundingClientRect().toJSON(), split: split.getBoundingClientRect().toJSON(), reader: reader.getBoundingClientRect().toJSON(),
        takeover: split.hasAttribute('data-takeover'), header: !!header && header.checkVisibility({ visibilityProperty: true }),
        conversation: !!document.querySelector('${CONVERSATION}') };
    })()`, value => value !== null, READER)!
    if (width === 1440) {
      // Beside Session.
      expect(sample.takeover).toBe(false)
      expect(sample.main?.width).toBeGreaterThan(0)
      expect(sample.reader.x).toBeGreaterThanOrEqual(sample.main!.right - 1)
    } else if (width === 1024) {
      // The split's area under the header; Conversation leads back.
      expect(sample).toMatchObject({ main: null, takeover: true, header: true, conversation: true })
      expect(Math.abs(sample.split.width - sample.reader.width)).toBeLessThanOrEqual(1)
    } else {
      // The whole screen.
      expect([sample.reader.x, sample.reader.y, sample.reader.width, sample.reader.height]).toEqual([0, 0, 390, 844])
    }
    browser.screenshot(join(artifacts, `report-${width}.png`))
    browser.click(width === 1024 ? CONVERSATION : BACK)
    browser.waitForFunction(`document.querySelector('${FRAME}') === null && !new URLSearchParams(location.search).has('report')`)
    expectPage({ path: path(WALK), current: ['session'], main: 'session', side: null, switch: width >= 1280 ? 'false' : null, saved: { pane: null, tab: null } })
  })
})

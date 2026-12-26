import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { storeTaskList } from './desktop-bar.testkit'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * The desktop task tab row stays on one line (hearsay-tools/squawk#4799): a task with the fixed
 * tabs, Preview, the Needs you tab and three linked items folds the linked items that do not fit
 * into "+N", keeps the active one inline, and shows them all where they fit. jsdom has no layout,
 * so the row's tops, ends and the fold are measured here. Preview is on by default (the boot pins `HSQ_PREVIEW=1`); the
 * seeded open question shows Needs you; the github.com `origin` makes the PRs and the issue own-repo
 * tabs, and `HSQ_DRY_RUN` (the fixture default) answers their reads from the mock.
 */

// real-clock: the seeded records need a fixed createdAt; no check reads a date or an age.
const now = '2026-12-03T10:00:00.000Z'
const evidence = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/task-tab-row-fold')
const THREE = 'abababab-4799-4222-8333-000000000001'
const FIVE = 'abababab-4799-4222-8333-000000000002'
const TABS = '[data-slot="run-tabs"]'
const MORE = `${TABS} [data-slot="run-tabs-more"]`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let project: string

const path = (id: string, rest = '') => `/p/${project}/tasks/${id}${rest}`

/** A waiting task whose open question shows the Needs you tab, linked to the PRs and the issue. */
function waitingRun(id: string, prs: number[], sessionId: string): Partial<RunRecord> & { id: string } {
  const lines = [
    { type: 'step-start', stepId: 'task', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId, backend: 'claude', stepId: 'task' },
    { type: 'turn.started', turnId: 'turn_1', stepId: 'task' },
    { type: 'item.completed', stepId: 'task', item: { kind: 'message', id: 'update_1', role: 'assistant', text: 'I compared the two designs.' } },
    { type: 'ask.requested', stepId: 'task', requestId: `ask-${id}`, context: 'Two designs.', questions: [{ header: 'Approach', question: 'Which approach?', options: [{ label: 'Minimal' }, { label: 'Expanded' }] }] },
  ]
  seedTranscript(join(dataRoot, '.ai/squawk/runs', `${id}.ndjson`),
    lines.map((line, index) => JSON.stringify({ ...line, seq: index + 1, ts: new Date(Date.parse(now) + index * 10).toISOString(), runId: id })).join('\n') + '\n')
  const [first, ...rest] = prs
  return {
    id, title: 'Fold the linked items', titleSummary: 'Fold the linked items', task: 'Fold the linked items', workflow: 'quick-task', runner: 'claude',
    status: RUN_STATUS.waiting, createdAt: now, tokensUsed: 0, archived: false, worktreePath: dataRoot,
    steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId }],
    waits: [{
      id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn_1',
      askSeq: lines.length, context: 'Two designs.', questions: [{ header: 'Approach', question: 'Which approach?', options: [{ label: 'Minimal' }, { label: 'Expanded' }] }],
    }],
    prNumber: first!,
    pullRequests: rest.map((number) => ({ number, url: `https://github.com/mock/repo/pull/${number}`, source: 'declared' as const })),
    issueNumber: 142,
  }
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-tab-row-fold-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# tab row fold e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  git('remote', 'add', 'origin', 'git@github.com:mock/repo.git')
  mkdirSync(join(dataRoot, '.ai/squawk/runs'), { recursive: true })
  seedRuns(dataRoot, [
    waitingRun(THREE, [128, 129], 'a0000000-0000-4000-8000-000000004799'),
    waitingRun(FIVE, [128, 129, 130, 131], 'a0000000-0000-4000-8000-000000004800'),
  ])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(dataRoot, { HSQ_PREVIEW: '1', HSQ_AUTONAME: '0' }),
    stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  project = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(`e2e-tab-row-fold-${process.pid}`)
  mkdirSync(evidence, { recursive: true })
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

/** The row as the reader sees it: one entry per tab and the "+N" trigger, in row order. */
interface RowSample {
  names: string[]
  /** The distinct top offsets of the tabs and the trigger: 1 is one line. */
  tops: number
  /** The row's content fits its width: nothing sits past its end. */
  fits: boolean
  more: string | null
  active: string | null
  /** The side-pane switch's right edge is inside the row, when it renders. */
  switchInside: boolean | null
  /** The row scrolls sideways: it does not fit even with every item but the active one folded. */
  scrolls: boolean
  /** The active tab lies wholly inside the row's box. */
  activeInside: boolean
}

const rowSample = `(() => {
  const row = document.querySelector(${JSON.stringify(TABS)});
  if (!row || document.fonts.status !== 'loaded' || window.__cezIdle !== true) return null;
  const parts = [...row.querySelectorAll(':scope > a, :scope > button')];
  const name = (el) => (el.getAttribute('aria-label') ?? el.textContent).replace(/\\s+/g, ' ').trim();
  const box = row.getBoundingClientRect();
  const actions = row.querySelector('[data-slot="run-tab-actions"]');
  return {
    names: parts.map(name),
    tops: new Set(parts.map((el) => Math.round(el.getBoundingClientRect().top))).size,
    fits: row.scrollWidth <= row.clientWidth + 1 && parts.every((el) => el.getBoundingClientRect().right <= box.right + 1),
    more: row.querySelector('[data-slot="run-tabs-more"]')?.textContent ?? null,
    active: (() => { const a = row.querySelector('a[aria-current="page"]'); return a ? name(a) : null })(),
    switchInside: actions ? actions.getBoundingClientRect().right <= box.right + 1 : null,
    scrolls: row.hasAttribute('data-scrolls'),
    activeInside: (() => { const a = row.querySelector('[aria-current="page"]')?.getBoundingClientRect(); return !!a && a.left >= box.left - 1 && a.right <= box.right + 1 })(),
  };
})()`

function open(id: string, rest: string, theme: 'light' | 'dark' = 'dark') {
  // The saved choices live in the cockpit's own storage: reach its origin first.
  if (!browser.url().startsWith(baseUrl)) browser.goto(`${baseUrl}/p/${project}/tasks`)
  browser.evaluate(`(() => {
    localStorage.removeItem('cez-side-pane'); localStorage.removeItem('cez-side-tab');
    localStorage.setItem('cez-theme', '${theme}');
  })()`)
  storeTaskList(browser, 'open')
  browser.goto(`${baseUrl}${path(id, rest)}`)
}

/** Waits for a row with the Needs you tab and `items` linked items between the tabs and the trigger. */
function sampleRow(items: number): RowSample {
  return browser.waitForValue<RowSample | null>(rowSample, (sample): sample is RowSample => {
    if (!sample || !sample.names.includes('Needs you, 1 item, blocking') || !sample.names.some((name) => name.startsWith('Preview'))) return false
    const inline = sample.names.filter((name) => /^(Pull request|Issue) #/.test(name)).length
    return inline + Number(sample.more?.slice(1) ?? 0) === items
  }, { failure: `the tab row never showed Preview, Needs you and ${items} linked items` }) as RowSample
}

const linked = (sample: RowSample) => sample.names.filter((name) => /^(Pull request|Issue) #/.test(name))

describe('the desktop task tab row folds linked items into +N (hearsay-tools/squawk#4799)', () => {
  it('stays on one line at 948 px beside the task list, with the folded items in the +N menu', () => {
    browser.setViewport(948, 800)
    open(THREE, '')
    const sample = sampleRow(3)
    expect(sample.tops).toBe(1)
    expect(sample.fits).toBe(true)
    expect(sample.names.slice(0, 7)).toEqual(['Session', 'Needs you, 1 item, blocking', 'Overview', 'Changes', 'Commits', 'Files', sample.names[6]])
    expect(sample.names[6]).toMatch(/^Preview/)
    const folded = 3 - linked(sample).length
    expect(folded).toBeGreaterThan(0)
    expect(sample.more).toBe(`+${folded}`)
    browser.click(MORE)
    const menu = browser.waitForValue<string[]>(`(() => {
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.textContent.replace(/\\s+/g, ' ').trim());
      return items.length ? items : null
    })()`)
    expect(menu).toHaveLength(folded)
    browser.press('Escape')
  })

  it('keeps the active linked item inline at 948 px beside the task list, scrolled into view when the row has no room for it', () => {
    browser.setViewport(948, 800)
    // The issue, number 142, is the last linked item: the first to fold. With the task list open, the fixed tabs,
    // Needs you, the issue and "+N" are wider than the row: the row scrolls instead of cutting off.
    open(THREE, '/issue/142')
    const sample = browser.waitForValue<RowSample | null>(rowSample, (value): value is RowSample => value?.active === 'Issue #142' && value.activeInside,
      { failure: 'the active issue tab never came into view' }) as RowSample
    expect(sample.tops).toBe(1)
    expect(linked(sample)).toEqual(['Issue #142'])
    expect(sample.more).toBe('+2')
    expect(sample.fits || sample.scrolls).toBe(true)
  })

  it('scrolls sideways at 768 px beside the task list, where the fixed tabs alone do not fit', () => {
    browser.setViewport(768, 800)
    open(THREE, '')
    const sample = sampleRow(3)
    expect(sample.tops).toBe(1)
    expect(sample.scrolls).toBe(true)
    expect(sample.more).toBe('+3')
    expect(sample.activeInside).toBe(true)
    // The last part is reachable: the row scrolls to it.
    browser.evaluate(`document.querySelector(${JSON.stringify(MORE)}).scrollIntoView({ inline: 'nearest' })`)
    expect(browser.waitForValue(`(() => { const row = document.querySelector(${JSON.stringify(TABS)}).getBoundingClientRect(), more = document.querySelector(${JSON.stringify(MORE)}).getBoundingClientRect(); return more.right <= row.right + 1 })()`)).toBe(true)
  })

  it('shows the three linked items inline at 1440 px, with the switch at the end of the row', () => {
    browser.setViewport(1440, 900)
    open(THREE, '')
    const sample = sampleRow(3)
    expect(sample.tops).toBe(1)
    expect(sample.fits).toBe(true)
    expect(linked(sample)).toEqual(['Pull request #128', 'Pull request #129', 'Issue #142'])
    expect(sample.more).toBeNull()
    expect(sample.switchInside).toBe(true)
  })

  it('folds again on a resize, and no frame shows the row on two lines', () => {
    browser.setViewport(1440, 900)
    open(THREE, '')
    expect(linked(sampleRow(3))).toHaveLength(3)
    // Every frame records the number of lines the row's tabs take.
    browser.evaluate(`(() => {
      window.__tabRowLines = [];
      const tick = () => {
        const row = document.querySelector(${JSON.stringify(TABS)});
        if (row) window.__tabRowLines.push(new Set([...row.querySelectorAll(':scope > a, :scope > button')].map((el) => Math.round(el.getBoundingClientRect().top))).size);
        window.__tabRowFrame = requestAnimationFrame(tick);
      };
      tick();
    })()`)
    browser.setViewport(948, 800)
    const narrow = sampleRow(3)
    expect(narrow.more).not.toBeNull()
    browser.setViewport(1440, 900)
    const wide = browser.waitForValue<RowSample | null>(rowSample, (sample): sample is RowSample => sample?.more === null && linked(sample).length === 3, { failure: 'the row did not unfold at 1440 px' }) as RowSample
    expect(wide.tops).toBe(1)
    const lines = browser.evaluate(`(() => { cancelAnimationFrame(window.__tabRowFrame); return window.__tabRowLines })()`) as number[]
    expect(lines.length).toBeGreaterThan(0)
    expect(Math.max(...lines)).toBe(1)
  })

  it('keeps the phone row at 390 px: one line that scrolls, the count rule, the active tab in view', () => {
    browser.setViewport(390, 844)
    open(THREE, '/issue/142')
    const sample = browser.waitForValue<RowSample | null>(rowSample, (value): value is RowSample => value?.active === 'Issue #142' && value.activeInside,
      { failure: 'the active issue tab never came into view on the phone row' }) as RowSample
    expect(sample.tops).toBe(1)
    expect(sample.scrolls).toBe(true)
    // The phone folds by count only: all three linked items stay in the row.
    expect(linked(sample)).toEqual(['Pull request #128', 'Pull request #129', 'Issue #142'])
    expect(sample.more).toBeNull()
    browser.screenshot(join(evidence, 'tab-row-390-dark.png'))
  })

  it.each([{ tab: 'Session', rest: '' }, { tab: 'Overview', rest: '/overview' }])('keeps the phone $tab page from panning sideways at 390 px', ({ rest }) => {
    browser.setViewport(390, 844)
    open(THREE, rest)
    sampleRow(3)
    // The linked tabs carry a hidden "Pull request" / "Issue" label (`sr-only`, absolute). Past the
    // viewport it used to widen <main> by ~38px, so the page panned sideways on a phone.
    const page = waitForSettledSample<{ main: number, hidden: string[] }>(browser, `(() => {
      const main = document.querySelector('main');
      const width = document.documentElement.clientWidth;
      return {
        main: main.scrollWidth - main.clientWidth,
        hidden: [...document.querySelectorAll('.sr-only')].filter((el) => el.getBoundingClientRect().right > width + 1).map((el) => el.textContent),
      };
    })()`, () => true, 'main')
    browser.recordLayout('phone page', { main: 'main', row: TABS, hidden: `${TABS} .sr-only` })
    expect(page.main).toBeLessThanOrEqual(1)
    expect(page.hidden).toEqual([])
  })

  it('keeps each linked tab\'s width and the +N count when a problem status arrives (hearsay-tools/squawk#5065)', () => {
    /** The row once every inline pull request tab shows `statuses`: each linked tab's width, and "+N". */
    type Widths = { statuses: Record<string, string | null>, widths: Record<string, number>, more: string | null, problems: number }
    const settledWidths = (statuses: Record<number, string>) => browser.waitForValue<Widths | null>(`(() => {
      const row = document.querySelector(${JSON.stringify(TABS)});
      if (!row || document.fonts.status !== 'loaded' || window.__cezIdle !== true) return null;
      const tabs = [...row.querySelectorAll(':scope > a')].filter((a) => a.querySelector('[data-slot="reference-inline"]'));
      const label = (a) => a.getAttribute('aria-label') ?? a.textContent.replace(/\\s+/g, ' ').trim();
      return {
        statuses: Object.fromEntries(tabs.map((a) => [label(a), a.querySelector('[data-slot="reference-inline"]').dataset.status ?? null])),
        widths: Object.fromEntries(tabs.map((a) => [label(a), a.getBoundingClientRect().width])),
        more: row.querySelector('[data-slot="run-tabs-more"]')?.textContent ?? null,
        problems: row.querySelectorAll('[data-slot="reference-problem"]').length,
      };
    })()`, (sample): sample is Widths => !!sample && Object.keys(sample.statuses).length > 0 && Object.entries(statuses).every(([n, status]) =>
      !(`Pull request #${n}` in sample.statuses) || sample.statuses[`Pull request #${n}`] === status),
    { failure: `the tab row never showed ${JSON.stringify(statuses)}` }) as Widths
    // A width where the row shows some linked items and folds the rest: there, a wider tab would
    // push one more item into "+N".
    open(THREE, '')
    const width = [1324, 1284, 1244, 1204, 1164, 1124, 1084, 1044].find((candidate) => {
      browser.setViewport(candidate, 900)
      const inline = linked(browser.waitForValue<RowSample | null>(rowSample, (sample): sample is RowSample =>
        !!sample && linked(sample).length + Number(sample.more?.slice(1) ?? 0) === 3) as RowSample).length
      return inline > 0 && inline < 3
    })
    expect(width).toBeDefined()
    const healthy = settledWidths({ 128: 'ready' })
    expect(healthy.problems).toBe(0)
    expect(healthy.statuses['Pull request #128']).toBe('ready')
    // The same row, with failing checks on one pull request and a conflict on the other.
    browser.routeJson('*/github/ref-status*', { available: true, prs: { 128: 'checks-failing', 129: 'ready' }, issues: { 142: 'open' }, conflicts: [129], recheckAfterMs: null })
    try {
      browser.goto(`${baseUrl}${path(THREE)}`)
      sampleRow(3)
      const problem = settledWidths({ 128: 'checks-failing', 129: 'ready' })
      expect(problem.statuses['Pull request #128']).toBe('checks-failing')
      expect(problem.problems).toBeGreaterThan(0)
      expect(problem.more).toBe(healthy.more)
      expect(Object.keys(problem.widths)).toEqual(Object.keys(healthy.widths))
      for (const [name, width] of Object.entries(healthy.widths)) expect(problem.widths[name]).toBeCloseTo(width, 1)
    } finally {
      browser.unroute('*/github/ref-status*')
      // The cockpit remembers statuses per tab: the later cases must not start from the routed ones.
      browser.evaluate('sessionStorage.clear()')
    }
  })

  it('keeps at most three linked items inline at 1440 px', () => {
    browser.setViewport(1440, 900)
    open(FIVE, '')
    const sample = sampleRow(5)
    expect(sample.tops).toBe(1)
    expect(linked(sample)).toEqual(['Pull request #128', 'Pull request #129', 'Pull request #130'])
    expect(sample.more).toBe('+2')
  })

  it.each([
    { id: THREE, width: 768, height: 800, theme: 'light' as const },
    { id: THREE, width: 768, height: 800, theme: 'dark' as const },
    { id: THREE, width: 948, height: 800, theme: 'light' as const },
    { id: THREE, width: 948, height: 800, theme: 'dark' as const },
    { id: FIVE, width: 1440, height: 900, theme: 'light' as const },
    { id: FIVE, width: 1440, height: 900, theme: 'dark' as const },
  ])('pictures the row with the +N menu open at $width px in $theme', ({ id, width, height, theme }) => {
    browser.setViewport(width, height)
    open(id, '', theme)
    sampleRow(id === THREE ? 3 : 5)
    // Dark is the default: only light sets a class.
    browser.waitForValue(`document.documentElement.classList.contains('light') === ${String(theme === 'light')}`)
    browser.click(MORE)
    browser.waitForValue(`document.querySelector('[role="menu"]')?.getAnimations().every((animation) => animation.playState === 'finished') ?? false`)
    browser.screenshot(join(evidence, `tab-row-${width}-${theme}.png`))
    browser.press('Escape')
  })
})

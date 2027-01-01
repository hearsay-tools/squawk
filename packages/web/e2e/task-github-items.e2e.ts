import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { seedRuns } from './seed-runs'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { openSessionActivityRow } from './session-activity'
import { BAR, NEW_TASK_PANEL, station } from './desktop-bar.testkit'
import { openItemPanel, PANEL_PROMPT, waitForPanel } from './new-task-panel.testkit'
// fixture-server starts: 1

/**
 * Task GitHub item tabs (#692) end-to-end: a task that references an own-repo PR and issue gets
 * one tab per item, and the Session activity chips open those tabs instead of GitHub.
 *
 * The fixture repo carries a github.com `origin`, so the project's repo resolves, and
 * `HSQ_DRY_RUN=1` answers every forge read from the built-in mock — whose PR #128 and issue #142
 * are the numbers the seeded run references. The run is seeded through `runs.json` (Squawk's
 * documented state contract): no agent has to run, and nothing here depends on a live GitHub.
 */

const PR = 128
const ISSUE = 142
const sessionId = `e2e-task-github-items-${process.pid}`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let renamedRoot: string
let renamedProject: string
let baseUrl: string
let bootProject: string

const runId = 'task-items-1'
const scoped = (path: string) => `/p/${bootProject}${path}`
const tabs = '[data-slot="run-tabs"]'
const activeTab = `${tabs} a[aria-current="page"]`
const prChip = '[data-slot="run-activity-dock"] [data-slot="pr-chip"]'
const issueChip = '[data-slot="run-activity-dock"] [data-slot="issue-chip"]'


beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-items-'))
  const repository = (dir: string, origin: string) => {
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args])
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'e2e@cezar.test')
    git('config', 'user.name', 'cezar e2e')
    writeFileSync(join(dir, 'README.md'), '# task item tabs e2e fixture repo\n', 'utf8')
    git('add', '.')
    git('commit', '-qm', 'init')
    git('remote', 'add', 'origin', origin)
  }
  repository(dataRoot, 'git@github.com:mock/repo.git')

  const seeded: RunRecord = ({
    id: runId,
    title: 'Fix the login refresh',
    task: 'Fix the login refresh.',
    workflow: 'quick-task',
    status: RUN_STATUS.review,
    worktree: false,
    archived: false,
    createdAt: '2026-09-30T10:00:00Z',
    tokensUsed: 0,
    steps: [],
    prNumber: PR,
    issueNumber: ISSUE,
  } satisfies Partial<RunRecord>)
  mkdirSync(join(dataRoot, '.ai/squawk'), { recursive: true })
  seedRuns(dataRoot, [seeded])

  // The mock answers as mock/repo, so this remote has the name from before a rename.
  renamedRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-items-renamed-'))
  repository(renamedRoot, 'git@github.com:mock/old-name.git')
  const linked = (id: string, address: string): RunRecord => ({
    ...seeded, id, prNumber: undefined, issueNumber: undefined,
    pullRequestUrl: `${address}/pull/${PR}`, referencedIssueUrl: `${address}/issues/${ISSUE}`,
  })
  seedRuns(renamedRoot, [
    linked('new-address', 'https://github.com/mock/repo'),
    linked('old-address', 'https://github.com/mock/old-name'),
    linked('other-host', 'https://git.example.com/mock/repo'),
  ])

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(dataRoot),
    stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  bootProject = await bootProjectId(baseUrl)
  const registered = await fetch(`${baseUrl}/api/v1/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: renamedRoot }),
  })
  if (!registered.ok) throw new Error(`register: ${registered.status} ${await registered.text()}`)
  renamedProject = ((await registered.json()) as { project: { id: string } }).project.id
  browser = AgentBrowser.open(sessionId)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  for (const dir of [dataRoot, renamedRoot]) if (dir) rmSync(dir, { recursive: true, force: true })
})

/** Opens the task, clicks the Session activity card's PR chip (hearsay-tools/cezarion#1333) and
 *  returns once the PR tab is the active one. */
function openPrFromChip(section: 'usage' | 'workspace') {
  browser.goto(`${baseUrl}${scoped(`/tasks/${runId}`)}`)
  // A declared reference with no worktree belongs to Agent in the column, Workspace in the popover.
  openSessionActivityRow(browser, section)
  browser.click(prChip)
  return browser.waitForValue<string | null>(
    `(() => {
      const active = document.querySelector('${activeTab}')?.textContent ?? ''
      return location.pathname.endsWith('/pr/${PR}') && active.includes('#${PR}') ? active : null
    })()`,
  )
}

describe('task GitHub item tabs against the dry-run mock', () => {
  it.each([
    { width: 360, height: 640, theme: 'light' },
    { width: 360, height: 640, theme: 'dark' },
    { width: 1280, height: 900, theme: 'light' },
    { width: 1280, height: 900, theme: 'dark' },
  ])('preserves issue and PR label colours at $width×$height in $theme', ({ width, height, theme }) => {
    browser.setViewport(width, height)
    for (const { kind, number, label, rgb } of [
      { kind: 'issue', number: ISSUE, label: 'bug', rgb: [215, 58, 74] },
      { kind: WAIT_KIND.pr, number: PR, label: 'tests', rgb: [197, 222, 245] },
    ]) {
      browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/${kind}/${number}`)}`)
      browser.waitForValue(`document.querySelector('[data-slot="gh-label"][data-label="${label}"]') !== null`)
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      const facts = browser.waitForValue<{ fill: string; inside: boolean; text: string }>(`(() => {
        const chip = document.querySelector('[data-slot="gh-label"][data-label="${label}"]')
        if (!chip || !document.documentElement.classList.contains('${theme}')) return null
        const rect = chip.getBoundingClientRect()
        return { fill: getComputedStyle(chip).backgroundColor,
          inside: rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth, text: chip.textContent }
      })()`)
      expect(facts.fill.match(/\d+/g)!.slice(0, 3).map(Number)).toEqual(rgb)
      expect(facts.inside).toBe(true)
      expect(facts.text).toBe(label)
      const evidence = resolve(import.meta.dirname, '../../../.ai/qa/issue-735')
      mkdirSync(evidence, { recursive: true })
      writeFileSync(join(evidence, `${kind}-${width}-${theme}.json`), JSON.stringify(facts, null, 2))
      browser.screenshot(join(evidence, `${kind}-${width}-${theme}.png`), { viewport: true })
    }
  })

  it.each([
    { view: 'pane', width: 1440, height: 900 },
    { view: 'page', width: 1440, height: 900 },
    { view: 'page after Intake', width: 1440, height: 900 },
    { view: 'phone', width: 360, height: 640 },
  ])('aligns both sync lines with the PR card in the $view', async ({ view, width, height }) => {
    const itemPath = `/github/items/pr/${PR}`
    const item = await (await fetch(`${baseUrl}/api/v1${scoped(itemPath)}`)).json() as Record<string, unknown>
    browser.setViewport(width, height)
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}`)}`)
    // Hold both lines on screen: fresh checks normally hide their own sync line.
    browser.routeJson(`*${itemPath}`, { ...item, sync: { status: 'fresh', syncedAt: new Date().toISOString() } })
    browser.routeJson('*/github/checks?*', { available: true, checks: {}, sync: { status: 'refreshing' } })
    try {
      if (view === 'pane') browser.evaluate(`localStorage.setItem('cez-side-pane', 'on')`)
      browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/pr/${PR}`)}`)
      if (view === 'page after Intake') {
        // Client navigation keeps Intake's detail stylesheet loaded on the task page.
        browser.waitForFunction(`document.querySelector('[data-slot="gh-description-card"]') !== null`)
        // The age and the chip mount after the stations, and each moves Intake to the right.
        browser.waitForFunction(`document.querySelector('${station('needs-you')} [data-slot="station-age"]') !== null
          && document.querySelector('${BAR} [data-slot="elsewhere-chip"]') !== null`)
        browser.click(station('github'))
        browser.waitForFunction(`document.querySelector('[data-route="github"]') !== null`)
        browser.evaluate('history.back()')
      }
      let previousInset = Infinity
      for (const [theme, density] of [['light', 'comfortable'], ['dark', 'comfortable'], ['dark', 'compact'], ['dark', 'ultra']]) {
        browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'});
          document.documentElement.dataset.density = ${JSON.stringify(density)}`)
        const edges = waitForSettledSample<{ card: number; lines: number[]; pane: boolean; inset: number }>(browser, `(() => {
          const page = document.querySelector('[data-route="task-github-item"]')
          const card = page?.querySelector('[data-slot="gh-description-card"]')
          if (!card || !card.checkVisibility()) return null
          const lines = [...page.querySelectorAll('[role="status"]')].filter(el =>
            el.checkVisibility() && /^(Synced |Checks)/.test(el.textContent))
          if (lines.length < 2) return null
          return { card: card.getBoundingClientRect().left, lines: lines.map(el => el.getBoundingClientRect().left),
            inset: card.getBoundingClientRect().left - card.closest('[data-slot="gh-detail-inner"]').getBoundingClientRect().left,
            pane: !!card.closest('[data-slot="side-pane"]') }
        })()`)
        expect(edges.pane).toBe(view === 'pane')
        expect(edges.lines).toEqual([edges.card, edges.card])
        if (density !== 'comfortable') expect(edges.inset).toBeLessThan(previousInset)
        previousInset = edges.inset
      }
    } finally {
      browser.unroute(`*${itemPath}`)
      browser.unroute('*/github/checks?*')
      browser.evaluate(`localStorage.removeItem('cez-side-pane')`)
    }
  })

  it('the Session activity PR chip opens the PR tab with its merge box, and the issue tab shows the issue body', () => {
    browser.setViewport(1440, 900)
    const active = openPrFromChip('usage')
    expect(active).toContain(`#${PR}`)
    expect(browser.url()).toBe(`${baseUrl}${scoped(`/tasks/${runId}/pr/${PR}`)}`)
    // Visible, not merely mounted: a nonzero box with a visible computed style, read as one sample.
    const mergeBox = waitForSettledSample<{ width: number; height: number }>(browser,
      `(() => {
        const box = document.querySelector('[data-slot="gh-merge-box"]')
        if (!box) return null
        const r = box.getBoundingClientRect()
        const style = getComputedStyle(box)
        const shown = r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility === 'visible'
        return shown ? { width: r.width, height: r.height } : null
      })()`,
    )
    expect(mergeBox.height).toBeGreaterThan(0)

    browser.click(`${tabs} a[href$="/issue/${ISSUE}"]`)
    const body = browser.waitForValue<string | null>(
      `(() => {
        const body = document.querySelector('[data-slot="gh-body"]')?.textContent ?? ''
        return location.pathname.endsWith('/issue/${ISSUE}') && body.includes('Repro: log in, hit reload') ? body : null
      })()`,
    )
    expect(body).toContain('Repro: log in, hit reload')
    expect(browser.text(activeTab)).toContain(`#${ISSUE}`)
  })

  // hearsay-tools/squawk#6127
  it.each([
    { id: 'new-address', width: 1440, height: 900, theme: 'light' },
    { id: 'new-address', width: 390, height: 844, theme: 'dark' },
    { id: 'old-address', width: 1440, height: 900, theme: 'dark' },
  ])('opens both items of a renamed repository from the $id at $width in $theme', ({ id, width, height, theme }) => {
    const task = `/p/${renamedProject}/tasks/${id}`
    const evidence = resolve(import.meta.dirname, '../../../.ai/qa/issue-6127')
    mkdirSync(evidence, { recursive: true })
    const setTheme = () => browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
    browser.setViewport(width, height)
    // A direct visit: no other page has asked GitHub for the name.
    browser.goto(`${baseUrl}${task}/issue/${ISSUE}`)
    browser.waitForFunction(`document.querySelector('[data-slot="gh-body"]')?.textContent.includes('Repro: log in, hit reload')`)
    setTheme()
    expect(browser.text(activeTab)).toContain(`#${ISSUE}`)
    settleVisual(browser, '[data-slot="gh-body"]', { theme, idle: true })
    browser.screenshot(join(evidence, `${id}-issue-${width}-${theme}.png`), { viewport: true })
    browser.click(`${tabs} a[href$="${task}/pr/${PR}"]`)
    browser.waitForFunction(`location.pathname === '${task}/pr/${PR}' && document.querySelector('[data-slot="gh-merge-box"]') !== null`)
    expect(browser.text(activeTab)).toContain(`#${PR}`)
    settleVisual(browser, '[data-slot="gh-merge-box"]', { theme, idle: true })
    browser.screenshot(join(evidence, `${id}-pr-${width}-${theme}.png`), { viewport: true })
    if (width < 1000) return
    browser.goto(`${baseUrl}${task}`)
    // The task's own pull request gives the column a Branch row, which holds both links.
    openSessionActivityRow(browser, 'workspace')
    browser.waitForFunction(`document.querySelector('${prChip}')?.getAttribute('href') === '${task}/pr/${PR}'
      && document.querySelector('${issueChip}')?.getAttribute('href') === '${task}/issue/${ISSUE}'`)
    setTheme()
    settleVisual(browser, issueChip, { theme, idle: true })
    browser.screenshot(join(evidence, `${id}-session-${width}-${theme}.png`), { viewport: true })
    browser.click(issueChip)
    browser.waitForFunction(`location.pathname === '${task}/issue/${ISSUE}' && document.querySelector('${activeTab}')?.textContent.includes('#${ISSUE}')`)
  })

  it('gives no tab to the same path on another host', () => {
    browser.setViewport(1440, 900)
    browser.goto(`${baseUrl}/p/${renamedProject}/tasks/other-host/pr/${PR}`)
    browser.waitForFunction(`document.body.textContent.includes('#${PR} is not linked to this task')`)
    expect(browser.evaluate(`document.querySelectorAll('${tabs} a[href*="/pr/"], ${tabs} a[href*="/issue/"]').length`)).toBe(0)
  })

  it('offers the same keyboard-accessible New task panel for the issue at 360×640 in light and dark themes', () => {
    browser.setViewport(360, 640)
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/issue/${ISSUE}`)}`)
    for (const theme of ['light', 'dark']) {
      openItemPanel(browser)
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      browser.fill(PANEL_PROMPT, `Draft in ${theme}`)
      browser.press('Tab')
      const facts = waitForSettledSample<{ inside: boolean; overflow: boolean; height: number }>(browser, `(() => {
        const panel = document.querySelector('${NEW_TASK_PANEL}')
        const input = panel?.querySelector('textarea')
        if (!panel || !input || !panel.contains(document.activeElement) || input === document.activeElement) return null
        const rect = panel.getBoundingClientRect()
        return { inside: rect.left >= 0 && rect.right <= innerWidth,
          overflow: panel.scrollWidth > panel.clientWidth, height: input.getBoundingClientRect().height }
      })()`)
      expect(facts.inside).toBe(true)
      expect(facts.overflow).toBe(false)
      expect(facts.height).toBeGreaterThanOrEqual(44)
      const evidence = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
      mkdirSync(evidence, { recursive: true })
      browser.screenshot(join(evidence, `item-panel-360-${theme}.png`), { viewport: true })
      browser.press('Escape')
      waitForPanel(browser, false)
    }
  })

  it('on a phone the chip lands on a PR tab that is inside the viewport', () => {
    browser.setViewport(390, 844)
    openPrFromChip('workspace')
    const rect = waitForSettledSample<{ left: number; right: number; width: number }>(browser,
      `(() => {
        const tab = document.querySelector('${activeTab}')
        if (!tab) return null
        const r = tab.getBoundingClientRect()
        return { left: r.left, right: r.right, width: innerWidth }
      })()`,
    )
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.right).toBeLessThanOrEqual(rect.width)
  })
})

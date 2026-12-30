import { Home } from '../../cezar/src/home/home.ts';
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS, STEP_STATUS, STEP_KIND } from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { clickAppearanceControl } from './appearance-control'
import { waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { seedTranscript } from './seed-transcript'
import { largeThreadEvents } from './fixtures/make-large-thread'
import { writeMockSkills } from './runner-skills-fixture'
import { pathShown } from './route-shown'
import { focusWithKeyboard } from './contrast'
import { listRow, openSwitchPanel, station, switchRow, waitForBar } from './desktop-bar.testkit'
// fixture-server starts: 1

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const parentId = randomUUID(), orphanId = randomUUID(), absentId = randomUUID()
const waitingId = randomUUID(), waitingWorkerId = randomUUID(), askId = randomUUID(), emptyId = randomUUID()
const loadingId = randomUUID(), errorId = randomUUID()
const requestParentId = randomUUID(), requestWorkerId = randomUUID()
const longWorkerId = randomUUID()
const finishedId = randomUUID(), openWorkerId = randomUUID(), reviewedId = randomUUID(), reviewWorkerId = randomUUID()
const ids = Array.from({ length: 32 }, () => randomUUID())
const now = new Date().toISOString()
const region = '[aria-label="Task relationships"]'
let root: string, base: string, project: string, server: ChildProcess, browser: AgentBrowser
const observations: unknown[] = []
let diagnostic = ''
const route = (id: string) => `/p/${project}/tasks/${id}`
const record = (id: string, title: string, extra: Partial<RunRecord> = {}) => ({ id, title, task: title, workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.done, createdAt: now, tokensUsed: 0, steps: [], ...extra } satisfies Partial<RunRecord>)
type RootDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'root' }>
type WorkerDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>
const receipts = (workers: string[]) => workers.map(workerId => ({ workerId, requestId: randomUUID(), requestHash: 'a'.repeat(64) }))
const rootMetadata = (workers: string[]): RootDelegation => ({ role: 'root', permissions: [], receipts: receipts(workers) })
const futureDeadline = new Date(Date.now() + 3_600_000).toISOString()
const wait = (workerId = absentId): NonNullable<RootDelegation['wait']> => ({ id: randomUUID(), workerIds: [workerId], deadline: futureDeadline, phase: 'parked', outcomes: [] })
const worker = (id: string, parentRunId: string, extra: Partial<WorkerDelegation> = {}): WorkerDelegation => ({ role: 'worker', parentRunId, permissions: [], workspace: { ownerRunId: id, resourceId: randomUUID(), kind: 'owned-isolated', path: join(root, '.ai/squawk/worktrees', id), branch: `cez/${id.slice(0, 8)}`, baselineSha: 'a'.repeat(40) }, ...extra })

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-relationships-'))
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  mkdirSync(join(root, '.ai/squawk/runs'), { recursive: true })
  writeMockSkills(root, [])
  const runs = [
    record(parentId, 'Relationship parent with 32 workers', { delegation: rootMetadata(ids), issueNumber: 751, steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }] }),
    ...ids.map((id, i) => record(id, `Owned worker ${i + 1}`, { archived: i === 31, delegation: worker(id, parentId, i === 0 ? { destroy: { requestedAt: now, phase: 'incomplete', remaining: ['branch'], error: 'Branch is checked out elsewhere' } } : {}) })),
    record(orphanId, 'Worker with unavailable parent', { delegation: worker(orphanId, absentId) }),
    record(longWorkerId, 'Worker with a long task title that must fit beside Parent and the title controls', { delegation: worker(longWorkerId, parentId), steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }] }),
    record(waitingId, 'Waiting root fixture', { status: RUN_STATUS.waiting, delegation: { ...rootMetadata([waitingWorkerId]), wait: wait(waitingWorkerId) } }),
    record(waitingWorkerId, 'Awaited live child', {
      status: RUN_STATUS.waiting,
      delegation: worker(waitingWorkerId, waitingId),
      waits: [{ id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 3600, deadline: futureDeadline }],
    }),
    // Every ask opens a human wait; attention reads it (hearsay-tools/cezarion#1236, phase 4b).
    record(askId, 'Question root fixture', { status: RUN_STATUS.waiting, delegation: { ...rootMetadata([absentId]), wait: wait() },
      waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA["ask-line"], registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq: 1 }] }),
    record(requestParentId, 'Parent awaiting worker reply', { status: RUN_STATUS.waiting, delegation: { ...rootMetadata([requestWorkerId]), wait: { ...wait(), workerIds: [], requestIds: [randomUUID()] } } }),
    record(requestWorkerId, 'Worker awaiting parent reply', { status: RUN_STATUS.waiting, delegation: worker(requestWorkerId, requestParentId, { wait: { ...wait(), workerIds: [], requestIds: [randomUUID()] } }) }),
    record(emptyId, 'Empty root fixture', { delegation: rootMetadata([]) }),
    ...[loadingId, errorId].map(id => record(id, 'Relationship fault fixture', { delegation: rootMetadata([absentId]) })),
  ]
  seedRuns(root, runs)
  const events = [
    { seq: 1, ts: now, runId: askId, stepId: 'task', type: 'ask.requested', requestId: 'real-human-question', questions: [{ header: 'Choice', question: 'Which implementation should I use?', options: [{ label: 'Minimal', description: 'Small change' }, { label: 'Expanded', description: 'Wider change' }] }] },
    { seq: 2, ts: now, runId: askId, stepId: 'task', type: 'agent-input', input: { id: randomUUID(), source: WAIT_SOURCE.agent, parentRunId: parentId, text: 'Preserve the human question', createdAt: now } },
  ]
  seedTranscript(join(root, '.ai/squawk/runs', `${askId}.ndjson`), events.map(event => JSON.stringify(event)).join('\n') + '\n')
  seedTranscript(join(root, '.ai/squawk/runs', `${longWorkerId}.ndjson`), largeThreadEvents(40).map(event => JSON.stringify({ ...event, runId: longWorkerId })).join('\n') + '\n')
  // A second real registered project exercises the slim workspace index in Tasks/palette.
  const other = join(root, 'other-project')
  execFileSync('git', ['init', '-q', '-b', 'main', other])
  mkdirSync(join(root, '.cez-home'), { recursive: true })
  const home = Home.sandbox(join(root, '.cez-home'))
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: 'other-project', name: 'Other project', root: other, source: 'local', addedAt: now, lastOpenedAt: now }] })))
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env: fixtureServeEnv(root, { HSQ_AUTONAME: '0' }), stdio: ['ignore', 'pipe', 'pipe'] })
  server.stdout?.on('data', chunk => { diagnostic += String(chunk) }); server.stderr?.on('data', chunk => { diagnostic += String(chunk) })
  try { base = await waitForFixtureServer(server) }
  catch (error) { throw new Error(`${String(error)}\n${diagnostic}`, { cause: error }) }
  project = await bootProjectId(base)
  expect(await (await fetch(`${base}/api/v1/runner-skills?runner=claude`)).json()).toMatchObject({ source: 'live', skills: [] })
  browser = AgentBrowser.open(`e2e-workers-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  mkdirSync(artifacts, { recursive: true })
  writeFileSync(join(artifacts, 'worker-relationships-server.log'), diagnostic)
  writeFileSync(join(artifacts, 'worker-relationships-observations.json'), JSON.stringify(observations, null, 2))
  if (root) rmSync(root, { recursive: true, force: true })
})

// Roots list workers in Session activity. Workers link to their parent in the header.
function reveal(expectedHeading?: string) {
  // After in-app navigation, wait for the destination heading before using its dock.
  // Keep checking the disclosure state until the relationship region appears.
  const headingReady = expectedHeading === undefined
    ? 'true'
    : `document.querySelector('h1')?.textContent?.trim() === ${JSON.stringify(expectedHeading)}`
  browser.waitForValue(`(() => {
    if (!(${headingReady})) return null
    if (document.querySelector('[data-slot="parent-task-link"]')) return true
    if (document.querySelector(${JSON.stringify(region)})) return true
    document.querySelector('[data-slot="run-activity-trigger"][aria-expanded="false"], [data-slot="run-activity-trigger-mobile"][aria-expanded="false"]')?.click()
    document.querySelector('[data-slot="run-activity-workers"] > button[aria-expanded="false"]')?.click()
    return null
  })()`, undefined, { failure: 'task relationships did not open' })
  browser.evaluate(`(() => {
    const disclosure = document.querySelector(${JSON.stringify(`${region} > button[aria-expanded="false"]`)})
    disclosure?.click()
  })()`)
}

function open(id = parentId, suffix = '') {
  browser.goto(`${base}${route(id)}${suffix}`)
  reveal()
}

// Saved receipts render the worker links before GET /runs/:id/relationships answers; each row's
// status, cleanup state and Clean up control come only with that answer. Wait for it before
// reading any of them: every row carries its status and the loading note is gone.
function waitForRelationships(count: number) {
  browser.waitForFunction(`(() => {
    const section = document.querySelector(${JSON.stringify(region)})
    return section !== null && !section.textContent.includes('Loading relationships')
      && section.querySelectorAll('[data-slot="worker-item"][data-status]').length === ${count}
  })()`)
}

it('retains all 32 scoped worker links only on Session, including archived workers', () => {
  open()
  waitForRelationships(32)
  expect(browser.count(`${region} a`)).toBe(32)
  expect(browser.evaluate(`[...document.querySelectorAll('${region} a')].every(a => a.getAttribute('href').startsWith('/p/${project}/tasks/'))`)).toBe(true)
  expect(browser.text(region)).toContain('Cleanup incomplete')
  // One step, no plugin lines: the rail lives in Agent instead of a separate Workflow row.
  expect(browser.count('[data-slot="run-activity-workflow"]')).toBe(0)
  browser.click('[data-slot="run-activity-usage"] > button')
  expect(browser.waitForValue(`document.querySelector('[data-slot="run-activity-usage"] [data-slot="step-rail"]')?.textContent`)).toContain('Do the task')
  observations.push({ tab: 'Session', links: 32, scope: project })

  for (const suffix of ['/changes', '/commits', '/files', '/issue/751']) {
    browser.goto(`${base}${route(parentId)}${suffix}`)
    browser.waitForFunction(`document.querySelector('[data-slot="run-header"]') !== null`)
    expect(browser.count(region)).toBe(0)
    observations.push({ tab: suffix, links: 0, scope: project })
  }
})

for (const [width, height] of [[1440, 900], [360, 640]]) for (const theme of ['light', 'dark']) {
  it(`${width}x${height} ${theme}: keyboard reaches last worker under sticky header with 44px targets`, () => {
    browser.setViewport(width!, height!)
    browser.goto(`${base}/settings/global/appearance`)
    browser.waitForFunction(`document.querySelector('[data-slot="appearance-theme"]') !== null`)
    // Completed registry chrome can move theme radios; the helper settles before clicking.
    clickAppearanceControl(browser, 'theme', theme)
    // A hard navigation must follow the committed browser-local preference, not just the click.
    browser.waitForFunction(`localStorage.getItem('cez-theme') === '${theme}' &&
      document.querySelector('[data-slot="appearance-theme"] [data-value="${theme}"]')?.getAttribute('aria-checked') === 'true' &&
      document.documentElement.classList.contains('light') === ${theme === 'light'}`)
    open()
    waitForRelationships(32)
    browser.setReducedMotion()
    // #816: a settled worker row also carries a Clean up button after its link, so the tab
    // stops between the first and last worker link are counted from the rendered controls
    // instead of assumed to be links only. The buttons arrive with the worker inspection, after
    // the links: wait for all 32 before counting, or the count comes up short and focus stops
    // mid-list (hearsay-tools/cezarion#913). The target is named
    // (the oldest worker, now last, which Enter opens below), never a positional row.
    browser.waitForFunction(`document.querySelectorAll('${region} button[aria-label^="Clean up worker"], ${region} button[aria-label^="Retry clean up of worker"]').length === 32`)
    // The helper holds focus on the control before the last link, then sends a real Tab: the
    // list must scroll that link clear of the sticky header itself.
    focusWithKeyboard(browser, `${region} a[aria-label="Worker task ${ids[0]}"]`)
    const facts = waitForSettledSample(browser, `(() => {
      const section = document.querySelector('${region}'); const list = section.querySelector('ul'); const links = [...section.querySelectorAll('a')];
      const last = links.at(-1), r = last.getBoundingClientRect(), container = list.getBoundingClientRect();
      return { focused: document.activeElement === last, visible: r.top >= Math.max(0, container.top) && r.bottom <= Math.min(innerHeight, container.bottom),
        scroll: list.scrollTop, minimumTarget: Math.min(...links.map(a => a.getBoundingClientRect().height)),
        overflow: document.documentElement.scrollWidth > innerWidth, theme: document.documentElement.classList.contains('light') === ${theme === 'light'},
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, focusRing: getComputedStyle(last).boxShadow,
        lastName: last.getAttribute('aria-label'), rect: { top: r.top, bottom: r.bottom, width: r.width } };
    })()`) as { focused: boolean; visible: boolean; scroll: number; minimumTarget: number; overflow: boolean; theme: boolean; reducedMotion: boolean; focusRing: string }
    observations.push({ width, height, selectedTheme: theme, ...facts })
    expect(facts.focused).toBe(true); expect(facts.visible).toBe(true); expect(facts.scroll).toBeGreaterThan(0)
    expect(facts.minimumTarget).toBeGreaterThanOrEqual(44); expect(facts.overflow).toBe(false)
    expect(facts.theme).toBe(true); expect(facts.reducedMotion).toBe(true); expect(facts.focusRing).not.toBe('none')
    browser.screenshot(join(artifacts, `workers-${width}-${theme}.png`), { viewport: true })
    browser.press('Enter')
    // A supervised task opens directly on its own page (hearsay-tools/squawk#5641).
    pathShown(browser, `${route(ids[0]!)}`)
    reveal(`Owned worker 1`)
    const parentLink = '[data-slot="parent-task-link"]'
    browser.waitForFunction(`document.querySelector('${parentLink}')?.textContent.includes('Relationship parent')`)
    expect(browser.evaluate(`document.querySelector('${parentLink}').getAttribute('href')`)).toBe(`${route(parentId)}/overview`)
    expect(browser.count('[data-slot="run-activity-workers"]')).toBe(0)
    const parentFacts = waitForSettledSample(browser, `(() => {
      const link = document.querySelector('${parentLink}'), rect = link.getBoundingClientRect();
      return { height: rect.height, overflow: document.documentElement.scrollWidth > innerWidth,
        visible: rect.top >= 0 && rect.bottom <= innerHeight };
    })()`) as { height: number; overflow: boolean; visible: boolean }
    expect(parentFacts.height).toBeGreaterThanOrEqual(44)
    expect(parentFacts.overflow).toBe(false)
    expect(parentFacts.visible).toBe(true)
    browser.screenshot(join(artifacts, `worker-parent-${width}-${theme}.png`), { viewport: true })
    browser.click(parentLink)
    pathShown(browser, `${route(parentId)}/overview`)
    reveal('Relationship parent with 32 workers')
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-workers"]') !== null`)
  }, 120_000)
}

for (const width of [320, 360]) for (const theme of ['light', 'dark']) {
  it(`${width}px ${theme}: fixed Parent remains usable at the bottom of a long worker transcript`, () => {
    browser.setViewport(width, 800)
    browser.goto(`${base}/settings/global/appearance`)
    browser.waitForFunction(`document.querySelector('[data-slot="appearance-theme"]') !== null`)
    clickAppearanceControl(browser, 'theme', theme)
    browser.waitForFunction(`localStorage.getItem('cez-theme') === '${theme}'`)
    browser.goto(`${base}${route(longWorkerId)}`)
    browser.waitForFunction(`document.body.textContent.includes('Pass 40:')`)
    const link = '[data-slot="mobile-parent-task-link"]'
    browser.waitForFunction(`document.querySelector('${link}') !== null`)
    // The chip's count comes from the workspace run index, after the bar itself.
    browser.waitForFunction(`document.querySelector('[data-slot="mobile-top-bar"] [data-slot="others-waiting"]') !== null`)
    browser.evaluate(`(() => { const transcript = document.querySelector('[data-slot="thread-transcript"]'); transcript.scrollTop = transcript.scrollHeight; })()`)
    const facts = waitForSettledSample(browser, `(() => {
      const main = document.querySelector('[data-slot="main"]'), transcript = document.querySelector('[data-slot="thread-transcript"]'), link = document.querySelector('${link}');
      const r = link.getBoundingClientRect(), title = document.querySelector('[data-slot="mobile-run-title"] h1');
      const controls = [...document.querySelectorAll('[data-slot="mobile-top-bar"] a, [data-slot="mobile-top-bar"] button')];
      return { scroll: transcript.scrollTop, bottomGap: transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight,
        tabsVisible: (() => {
          const tabs = document.querySelector('[data-slot="run-tabs"]').getBoundingClientRect();
          const m = main.getBoundingClientRect();
          return tabs.top >= m.top - 0.5 && tabs.bottom <= m.bottom + 0.5;
        })(),
        visible: r.top >= 0 && r.bottom <= innerHeight, height: r.height, width: r.width,
        hit: link.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        controls: controls.map(el => { const b = el.getBoundingClientRect(); return { name: el.getAttribute('aria-label'), x: b.x, right: b.right, height: b.height }; }),
        titleWidth: title.getBoundingClientRect().width, titleLineClamp: getComputedStyle(title).webkitLineClamp,
        overflow: document.documentElement.scrollWidth > innerWidth, theme: document.documentElement.classList.contains('light') === ${theme === 'light'},
        href: link.getAttribute('href') };
    })()`) as { scroll: number; bottomGap: number; tabsVisible: boolean; visible: boolean; height: number; width: number; hit: boolean; controls: { name: string; x: number; right: number; height: number }[]; titleWidth: number; titleLineClamp: string; overflow: boolean; theme: boolean; href: string }
    observations.push({ case: 'mobile parent at transcript bottom', viewportWidth: width, selectedTheme: theme, ...facts })
    expect(facts.scroll).toBeGreaterThan(1000)
    expect(facts.bottomGap).toBeLessThanOrEqual(1)
    expect(facts.tabsVisible).toBe(true)
    expect(facts.visible).toBe(true); expect(facts.hit).toBe(true)
    expect(facts.height).toBeGreaterThanOrEqual(44); expect(facts.width).toBeGreaterThanOrEqual(44)
    expect(facts.overflow).toBe(false); expect(facts.theme).toBe(true)
    expect(facts.titleWidth).toBeGreaterThan(0); expect(facts.titleLineClamp).toBe('2')
    expect(facts.href).toBe(`${route(parentId)}/overview`)
    // The status line under the title is the Session activity trigger; Rename is a menu item
    // (hearsay-tools/squawk#4581).
    expect(facts.controls.map(control => control.name)).toEqual([
      'Back', '1 other task needs you: open Tower', expect.stringMatching(/^Copy @\d{4,}(?:\.\d+)*$/), expect.stringMatching(/^Session activity: /), `Parent task ${parentId}`, 'Run actions',
    ])
    for (const [index, control] of facts.controls.entries()) {
      expect(control.height).toBeGreaterThanOrEqual(44)
      expect(control.x).toBeGreaterThanOrEqual(index ? facts.controls[index - 1]!.right : 0)
      expect(control.right).toBeLessThanOrEqual(width)
    }
    // The control order above puts Session activity right before Parent, so the helper's Tab
    // starts from it.
    focusWithKeyboard(browser, link)
    const focus = waitForSettledSample(browser, `({ focused: document.activeElement === document.querySelector('${link}'), outline: getComputedStyle(document.querySelector('${link}')).outlineStyle })`) as { focused: boolean; outline: string }
    expect(focus.focused).toBe(true)
    expect(focus.outline).not.toBe('none')
    browser.screenshot(join(artifacts, `worker-parent-bottom-${width}-${theme}.png`), { viewport: true })
    browser.press('Enter')
    browser.waitForFunction(`location.pathname === '${route(parentId)}/overview' && document.querySelector('h1')?.textContent.includes('Relationship parent')`)
    expect(browser.count(link)).toBe(0)
  }, 120_000)
}

it('keeps a long worker transcript at the bottom when its parent record adds a header row late', () => {
  browser.setViewport(320, 800)
  // A full load drops any cached parent record; the hold then covers the first read of it.
  browser.goto(`${base}${route(emptyId)}`)
  browser.waitForFunction(`document.querySelector('[data-route="task-thread"][data-run-id="${emptyId}"]') !== null`)
  browser.evaluate(`(() => { const original = window.fetch.bind(window)
    const hold = { held: 0, release: null }; const released = new Promise(resolve => { hold.release = resolve })
    window.__parentHold = hold
    window.fetch = async (input, options) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href)
      if (url.pathname.endsWith('/runs/${parentId}')) { hold.held++; await released }
      return original(input, options)
    }; return true })()`)
  browser.evaluate(`history.pushState({}, '', '${route(longWorkerId)}'); window.dispatchEvent(new PopStateEvent('popstate')); true`)
  browser.waitForFunction(`document.body.textContent.includes('Pass 40:') && window.__parentHold.held > 0`)
  const sample = `(() => {
    const transcript = document.querySelector('[data-slot="thread-transcript"]')
    return { bottomGap: transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight, viewport: transcript.clientHeight,
      switchers: document.querySelectorAll('[data-slot="sibling-worker-switcher"]').length }
  })()`
  type Sample = { bottomGap: number; viewport: number; switchers: number }
  browser.evaluate(`(() => { const transcript = document.querySelector('[data-slot="thread-transcript"]'); transcript.scrollTop = transcript.scrollHeight; })()`)
  const before = waitForSettledSample(browser, sample) as Sample
  expect(before.switchers).toBe(0)
  expect(before.bottomGap).toBeLessThanOrEqual(1)
  browser.screenshot(join(artifacts, 'worker-late-header-before.png'), { viewport: true })
  browser.evaluate(`window.__parentHold.release(); true`)
  browser.waitForFunction(`document.querySelector('[data-slot="sibling-worker-switcher"]') !== null`)
  const after = waitForSettledSample(browser, sample) as Sample
  browser.screenshot(join(artifacts, 'worker-late-header-after.png'), { viewport: true })
  observations.push({ case: 'late parent record', before, after })
  // The row must take room from the transcript, or this case proves nothing.
  expect(after.viewport).toBeLessThan(before.viewport)
  expect(after.bottomGap).toBeLessThanOrEqual(1)
}, 120_000)

/** No empty Workers row in the column. Its capacity note is still reachable in Agent. */
function openEmptyRoot() {
  browser.goto(`${base}${route(emptyId)}`)
  const agent = '[data-presentation="column"] [data-slot="run-activity-usage"]'
  browser.click(`${agent} > button`)
  expect(browser.waitForValue(`document.querySelector('${agent} [data-slot="worker-capacity"]')?.textContent`)).toContain('0 of 32 in use')
  expect(browser.count('[data-slot="run-activity-workers"]')).toBe(0)
}

it('shows unavailable parent with retry, successful empty state, worker wait and preserved human ask attribution', () => {
  browser.setViewport(1440, 900)
  open(orphanId)
  const parentRegion = '[data-slot="parent-task"]'
  browser.waitForFunction(`document.querySelector('${parentRegion}').textContent.includes('Parent record unavailable')`)
  expect(browser.evaluate(`[...document.querySelectorAll('${parentRegion} a')].some(a => a.getAttribute('aria-label')?.includes('${absentId}'))`)).toBe(true)
  expect(browser.snapshot()).toContain('Retry parent task')
  browser.evaluate(`(() => { const buttons = [...document.querySelectorAll('${parentRegion} button')]; buttons.find(button => button.textContent.includes('Retry')).click(); })()`)
  browser.waitForFunction(`document.querySelector('${parentRegion}').textContent.includes('Parent record unavailable')`)
  expect(browser.evaluate(`[...document.querySelectorAll('${parentRegion} a')].some(a => a.getAttribute('aria-label')?.includes('${absentId}'))`)).toBe(true)
  browser.setViewport(1155, 900)
  open(emptyId)
  browser.waitForFunction(`document.querySelector('${region}').textContent.includes('No workers')`)
  browser.setViewport(1440, 900)
  // A full record carries its worker ids, so the count is said (#617).
  open(waitingId)
  expect(browser.waitForValue(`document.querySelector('${region}')?.textContent`, text => String(text).includes('Waiting for 1 worker'))).toContain('Waiting for 1 worker')
  expect(browser.count('[data-slot="ask-card"]')).toBe(0)
  // The real server derives attention from the seeded human wait.
  // Visit both lists before the ask detail so its history cannot prime attention.
  openEmptyRoot()
  const projectAsk = listRow(askId)
  browser.waitForFunction(`document.querySelector('${projectAsk} [aria-label="Needs you"]') !== null`)
  expect(browser.count(`${projectAsk} [aria-label="Needs you"]`)).toBe(1)
  // Since #817 list rows carry the awaited worker ids, so a parked root reads "Waiting for N
  // worker(s)": match the whole family, not only the uncounted spelling.
  expect(browser.count(`${projectAsk} [aria-label^="Waiting for"]`)).toBe(0)
  browser.goto(`${base}/needs-you`)
  browser.waitForFunction(`document.querySelector('[data-route="needs-you"]')?.textContent?.includes('Which implementation should I use?') === true`)
  expect(browser.text('[data-route="needs-you"]')).not.toMatch(/Waiting for (\d+ )?workers?/i)
  observations.push({ pendingHumanAsk: 'project and global lists need you before detail history loads' })
  browser.goto(`${base}${route(askId)}`)
  const question = `document.querySelector('[data-slot="column-panel"]')?.textContent.includes('Which implementation should I use?')`
  browser.waitForFunction(question)
  // The Task row opens the workers behind the decision. Reopen the waiting question from its row.
  browser.click('[data-slot="decision-task-row"]')
  browser.waitForFunction(`document.querySelector(${JSON.stringify(region)}) !== null`)
  expect(waitForSettledSample(browser, `document.activeElement.matches('[data-slot="run-activity-workers"] > button')`)).toBe(true)
  browser.click('[data-card-row]')
  browser.waitForFunction(question)
  expect(browser.snapshot()).toContain('Minimal')
  expect(browser.text('[data-slot="paused-hint"]')).toContain('waiting for your reply')
  expect(browser.text('header [data-slot="pill"]')).toContain('Needs you')
  expect(browser.text('body')).toContain('Agent input')
  expect(browser.count('[data-slot="user-bubble"]')).toBe(1) // the original human task, never an agent-input bubble
  expect(browser.text('[data-slot="user-bubble"]')).not.toContain('Preserve the human question')
  browser.screenshot(join(artifacts, 'workers-preserved-ask.png'), { viewport: true })
})

it('retains known IDs during loading, request error and offline pause, then retries real relationships', () => {
  openEmptyRoot()
  // Fault only the browser's relationship fetch boundary; the app, cache, routing,
  // DOM and all successful responses still use the actual fixture server.
  browser.evaluate(`(() => { const original = window.fetch.bind(window); window.__relationshipMode = 'loading';
    window.__relationshipFetch = original; window.fetch = (input, options) => {
      if (String(input).includes('/relationships')) {
        if (window.__relationshipMode === 'loading') return new Promise(() => {});
        if (window.__relationshipMode === 'error') return Promise.resolve(new Response('{"error":"fixture unavailable"}', { status: 503 }));
      }
      return original(input, options);
    }; return true; })()`)
  // Each run's Activity card starts folded (hearsay-tools/cezarion#1601): open the destination's
  // own card once its route has mounted, never the departing run's.
  const navigate = (id: string) => {
    browser.evaluate(`history.pushState({}, '', '${route(id)}'); window.dispatchEvent(new PopStateEvent('popstate')); true`)
    browser.waitForFunction(`document.querySelector('[data-route="task-thread"][data-run-id="${id}"]') !== null`)
    reveal()
  }
  try {
    navigate(loadingId)
    browser.waitForFunction(`document.querySelector('${region}')?.textContent.includes('Loading relationships')`)
    expect(browser.evaluate(`[...document.querySelectorAll('${region} a')].some(a => a.getAttribute('aria-label')?.includes('${absentId}'))`)).toBe(true)
    expect(browser.text(region)).not.toContain('No workers')
    browser.evaluate(`window.__relationshipMode = 'error'`)
    navigate(errorId)
    browser.waitForFunction(`document.querySelector('${region}')?.textContent.includes('Could not load relationships')`)
    expect(browser.evaluate(`[...document.querySelectorAll('${region} a')].some(a => a.getAttribute('aria-label')?.includes('${absentId}'))`)).toBe(true)
    expect(browser.snapshot()).toContain('Retry relationships')
    browser.evaluate(`window.__relationshipMode = 'success'`)
    // Pause a retry on an already loaded run: a completely uncached run cannot
    // mount its relationships while its own detail request is offline.
    // Network emulation outlives the page reset before each case: restore it even on failure.
    browser.setOffline(true)
    browser.evaluate(`(() => { const buttons = [...document.querySelectorAll('${region} button')]; buttons.find(button => button.textContent.includes('Retry')).click(); })()`)
    browser.waitForFunction(`document.querySelector('${region}')?.textContent.includes('Offline')`)
    expect(browser.evaluate(`[...document.querySelectorAll('${region} a')].some(a => a.getAttribute('aria-label')?.includes('${absentId}'))`)).toBe(true)
    browser.screenshot(join(artifacts, 'workers-offline.png'), { viewport: true })
  } finally {
    browser.setOffline(false)
    browser.evaluate(`window.fetch = window.__relationshipFetch; true`)
  }
  browser.waitForFunction(`document.querySelector('${region}')?.textContent.includes('Record unavailable')`)
  observations.push({ loading: 'known ID retained', error: 'known ID retained; real retry succeeds', offline: 'paused; reconnect fetch succeeds' })
})

it('global Working and cross-project palette keep parked-root status without listing workers as top-level rows', () => {
  browser.goto(`${base}/working`)
  const waitingRow = `[data-slot="flight-row"][data-run-id="${waitingId}"]`
  const last = `${waitingRow} [data-slot="flight-last"]`
  browser.waitForFunction(`document.querySelector('${last}')?.textContent === '1 worker'`)
  expect(browser.evaluate(`document.querySelector('${last}').title`)).toBe('Waiting for 1 worker')
  expect(browser.evaluate(`document.querySelector('[data-slot="flight-row"][data-run-id="${ids[0]}"]')`)).toBeNull()
  browser.press('Control+k')
  browser.fill('[cmdk-input]', 'Waiting root fixture')
  browser.waitForFunction(`document.querySelector('[cmdk-list]')?.textContent.includes('Waiting root fixture')`)
  expect(browser.count('[cmdk-list] [aria-label="Waiting for 1 worker"]')).toBe(1)
  browser.fill('[cmdk-input]', 'Owned worker 1')
  // An empty result means "no worker rows" only once the server's run search answered this query.
  const workerSearch = browser.waitForValue(`(() => {
    const list = document.querySelector('[cmdk-list][data-answered-search="Owned worker 1"]')
    if (!list) return null
    return { text: list.textContent ?? '', tasks: [...list.querySelectorAll('[data-slot="palette-task"]')].map(el => el.getAttribute('data-run-id')) }
  })()`) as { text: string; tasks: (string | null)[] }
  // An unchecked skill action can repeat the search text. Only task results represent runs.
  expect(workerSearch.tasks).toEqual([])
  browser.press('Escape')
  observations.push({ globalTasks: 'waiting on 1 worker without worker rows', palette: 'cross-project index omits workers' })
})


it('keeps request waits consistent in threads, global tasks and the palette at phone and desktop widths', () => {
  for (const [width, height] of [[1440, 900], [360, 640]] as const) for (const theme of ['light', 'dark']) {
    browser.setViewport(width, height)
    browser.goto(`${base}/p/default/settings/appearance`)
    browser.waitForFunction(`document.querySelector('[data-slot="appearance-theme"]') !== null`)
    // Completed registry chrome can move theme radios; the helper settles before clicking.
    clickAppearanceControl(browser, 'theme', theme)
    for (const [id, label] of [[requestParentId, 'Waiting for worker replies'], [requestWorkerId, 'Waiting for parent reply']] as const) {
      open(id)
      browser.waitForFunction(`document.querySelector('[data-slot="paused-hint"]') !== null`)
      expect(browser.text('[data-slot="paused-hint"]')).toContain(label)
      if (id === requestWorkerId) {
        browser.waitForFunction(`document.querySelector('[data-slot="parent-task"]')?.textContent.includes('Parent awaiting worker reply')`)
        expect(browser.count('[data-slot="run-activity-workers"]')).toBe(0)
        expect(browser.text('[data-slot="parent-task"]')).toContain('Parent awaiting worker reply')
      } else expect(browser.text(region)).toContain(label)
      expect(browser.count('[data-slot="ask-card"]')).toBe(0)
      expect(waitForSettledSample(browser, 'document.documentElement.scrollWidth > innerWidth')).toBe(false)
      browser.screenshot(join(artifacts, `request-wait-${id === requestWorkerId ? 'worker' : 'parent'}-${width}-${theme}.png`), { viewport: true })
      observations.push({ requestWait: id === requestWorkerId ? 'worker' : 'parent', width, height, theme, label, overflow: false })
    }
  }
  browser.goto(`${base}/working`)
  const parentRow = `[data-slot="flight-row"][data-run-id="${requestParentId}"]`
  const workerRow = `[data-slot="flight-row"][data-run-id="${requestWorkerId}"]`
  const last = `${parentRow} [data-slot="flight-last"]`
  browser.waitForFunction(`document.querySelector('${last}')?.textContent === 'reply'`)
  expect(browser.evaluate(`document.querySelector('${last}').title`)).toBe('Waiting for reply')
  expect(browser.text(parentRow)).not.toContain('Needs you')
  expect(browser.evaluate(`document.querySelector('${workerRow}')`)).toBeNull()
  browser.press('Control+k')
  browser.fill('[cmdk-input]', 'Worker awaiting parent reply')
  // A missing worker row proves something only once the server's run search answered this query.
  const workerWait = browser.waitForValue(`(() => {
    const list = document.querySelector('[cmdk-list][data-answered-search="Worker awaiting parent reply"]')
    if (!list) return null
    return {
      workerPresent: list.querySelector('[data-slot="palette-task"][data-run-id="${requestWorkerId}"]') !== null,
      waitingOnParent: list.querySelectorAll('[aria-label="Waiting for parent reply"]').length,
    }
  })()`) as { workerPresent: boolean; waitingOnParent: number }
  expect(workerWait.workerPresent).toBe(false)
  expect(workerWait.waitingOnParent).toBe(0)
  browser.press('Escape')
}, 120_000)

it('counts finished parents with an open worker in the bar, In flight, Tower and the switch, until the worker settles', async () => {
  // Registered after the boot, so no store opens it: its counts come from its files.
  const finishedRoot = join(root, 'finished-parents')
  execFileSync('git', ['init', '-q', '-b', 'main', finishedRoot])
  const finished = { finishedAt: now, seenAt: now }
  seedRuns(finishedRoot, [
    record(finishedId, 'Finished parent of a waiting worker', { ...finished, delegation: rootMetadata([openWorkerId]) }),
    record(openWorkerId, 'Waiting worker of a finished parent', {
      status: RUN_STATUS.waiting,
      delegation: worker(openWorkerId, finishedId),
      waits: [{ id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 3600, deadline: futureDeadline }],
    }),
    record(reviewedId, 'Finished parent of a worker in review', { ...finished, delegation: rootMetadata([reviewWorkerId]) }),
    record(reviewWorkerId, 'Worker in review', { status: RUN_STATUS.review, delegation: worker(reviewWorkerId, reviewedId) }),
  ])
  const registered = await fetch(`${base}/api/v1/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: finishedRoot }) })
  expect(registered.ok).toBe(true)
  const { project: { id: finishedProject } } = await registered.json() as { project: { id: string } }
  const count = `${station('working')} [data-slot="station-count"]`
  const parents = [finishedId, reviewedId]
  const rows = () => browser.evaluate(`document.querySelectorAll('[data-slot="flight-row"]').length`)
  const row = (id: string) => `[data-slot="flight-row"][data-run-id="${id}"]`
  const shown = (total: number) => `document.querySelector('${count}')?.textContent === '${total}'`
  browser.setViewport(1440, 900)
  browser.goto(`${base}/working`)
  browser.waitForFunction(parents.map(id => `document.querySelector('${row(id)}') !== null`).join(' && '))
  const total = Number(browser.text(count))
  expect(rows()).toBe(total)
  expect(browser.text('h1')).toBe(`${total} tasks in flight`)
  browser.screenshot(join(artifacts, 'open-workers-in-flight.png'), { viewport: true })

  browser.goto(`${base}/needs-you`)
  waitForBar(browser)
  browser.waitForFunction(shown(total))
  const holding = (count: number) => `document.querySelector('[data-slot="tower-scope-legend"]')?.textContent.includes('Holding${count}')`
  const held = browser.waitForValue(`document.querySelector('[data-slot="tower-scope-legend"]')?.textContent.match(/Running(\\d+)Holding(\\d+)/)?.slice(1)`) as string[]
  expect(Number(held[0]) + Number(held[1])).toBe(total)
  browser.screenshot(join(artifacts, 'open-workers-tower.png'), { viewport: true })
  openSwitchPanel(browser)
  browser.waitForFunction(`document.querySelector('${switchRow(finishedProject)}')?.textContent.includes('2 working')`)
  browser.screenshot(join(artifacts, 'open-workers-switch.png'), { viewport: true })

  browser.evaluate('window.sameDocument = true')
  const run = `${base}/api/v1/p/${finishedProject}/runs/${openWorkerId}`
  expect((await fetch(`${run}/cancel`, { method: 'POST' })).ok).toBe(true)
  expect(await (await fetch(run)).json()).toMatchObject({ status: RUN_STATUS.cancelled })
  browser.waitForFunction(`${shown(total - 1)} && ${holding(Number(held[1]) - 1)}`)
  browser.waitForFunction(`document.querySelector('${switchRow(finishedProject)}')?.textContent.includes('1 working')`)
  expect(browser.evaluate('window.sameDocument')).toBe(true)
  browser.screenshot(join(artifacts, 'open-workers-settled.png'), { viewport: true })
  browser.goto(`${base}/working`)
  browser.waitForFunction(`${shown(total - 1)} && document.querySelector('${row(reviewedId)}') !== null`)
  expect(browser.count(row(finishedId))).toBe(0)
  expect(rows()).toBe(total - 1)
}, 120_000)

import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import recordJson from './fixtures/thread-run.record.json'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { pollFor, pollJson, waitForStatus } from './poll'
import { codePlace } from './code-place'
import { recordedRun, seedRuns } from './seed-runs'
import { settleVisual, waitForSettledSample } from './visual-ready'
// fixture-server starts: 2
// real-clock: the server reads the seeded records with its own clock

// Fresh servers per case, including retries. On Hangar, a failed task is retried with a note in one
// project and on All projects, and the results of another host stand under their own heading.
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/hangar')
const column = '[data-slot="hangar-unread"]'
const frame = `${column} [data-slot="hangar-result-frame"]`
const row = `${column} [data-slot="hangar-result-row"]`
const readRow = '[data-slot="hangar-read-row"]'
const VERIFY = 'aaaaaaaa-1111-4222-8333-000000000001'
const CHECKOUT = 'aaaaaaaa-1111-4222-8333-000000000002'
const EXPORT = 'aaaaaaaa-1111-4222-8333-000000000003'
const DOCS = 'aaaaaaaa-1111-4222-8333-000000000004'
const READ = 'aaaaaaaa-1111-4222-8333-000000000005'
const REMOTE = 'aaaaaaaa-1111-4222-8333-000000000006'
const STOPPED = 'aaaaaaaa-1111-4222-8333-000000000007'
const LONG = 'Split the invoice export into one file for each currency and keep the totals of the original document'
const ERROR = 'Verify failed: npm test exited with code 1\n  invoices/totals.test.ts > keeps the currency of each invoice'

const minutes = (count: number) => new Date(Date.now() - count * 60_000).toISOString()
const base = { ...recordedRun(recordJson), pullRequestUrl: undefined, titleSummary: undefined, branch: undefined }
function result(id: string, title: string, age: number, extra: Partial<RunRecord> = {}): Partial<RunRecord> & { id: string } {
  return { ...base, id, squawkCode: `08${id.slice(-2)}`, title, task: title, worktreePath: undefined, steps: [base.steps[0]!], createdAt: minutes(age + 40), finishedAt: minutes(age), ...extra }
}
const report = (headline: string, state: string): RunRecord['report'] =>
  ({ headline, state, updatedAt: minutes(20), fingerprint: { pullRequests: [], workers: [] } })
const seeds = () => [
  result(VERIFY, 'Keep the currency of each invoice in the export', 38, {
    status: RUN_STATUS.failed, error: ERROR, costUsd: 3.72, diffStat: { files: 9, adds: 412, dels: 96 }, branch: 'cez/invoice-currency',
    steps: [{ ...base.steps[0]!, name: 'Work' }, { ...base.steps[0]!, id: 'verify', name: 'Verify', status: STEP_STATUS.failed }],
  }),
  result(CHECKOUT, 'Show the delivery date in the checkout', 12, {
    pullRequestUrl: 'https://github.com/acme/shop/pull/412', costUsd: 1.18, diffStat: { files: 4, adds: 88, dels: 12 },
    report: report('The checkout shows the delivery date', 'The date is under the address on **every** step. The two old dates in the summary are gone.'),
  }),
  result(EXPORT, LONG, 95, { costUsd: 0.41 }),
  result(DOCS, 'Correct the setup guide', 130, { costUsd: 0.09, doneAccepted: undefined }),
  result(READ, 'Remove the unused feature flag', 400, { seenAt: minutes(300) }),
  result(STOPPED, 'Stop the weekly build', 500, { status: RUN_STATUS.cancelled }),
]

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let origin: string
let project: string
let downFile: string
let browser: AgentBrowser

beforeEach(async () => {
  mkdirSync(artifacts, { recursive: true })
  root = mkdtempSync(join(tmpdir(), 'cez-hangar-e2e-'))
  const mainRepo = join(root, 'main', 'shop')
  const remoteRepo = join(root, 'remote', 'billing')
  downFile = join(root, 'tunnel-down')
  for (const [repo, name] of [[mainRepo, 'Shop'], [remoteRepo, 'Billing']] as const) {
    mkdirSync(repo, { recursive: true })
    initFixtureGitRepo(repo, name)
  }
  execFileSync('git', ['-C', mainRepo, 'remote', 'add', 'origin', 'https://github.com/acme/shop.git'])
  seedRuns(mainRepo, seeds())
  seedRuns(remoteRepo, [result(REMOTE, 'Send the monthly statement twice a year', 50, { status: RUN_STATUS.failed, error: 'The mail server refused the login' })])

  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--repo', remoteRepo, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(remoteRepo, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' }), stdio: 'ignore' })
  const remoteOrigin = await waitForFixtureServer(remoteServer)
  const identity = await getJson<{ installId: string; version: string }>(`${remoteOrigin}/api/v1/workspace/identity`)
  const remotePort = Number(new URL(remoteOrigin).port)
  writeFileSync(join(root, 'fake-ssh.json'), JSON.stringify({
    remotePort, remotePid: remoteServer.pid ?? process.pid, remoteInstallId: identity.installId, remoteVersion: identity.version, remoteHome: join(root, 'remote-home'), downFile,
  }))
  writeFakeSshBinary(join(root, 'fake-bin'), join(root, 'fake-ssh.json'))

  const env = fixtureServeEnv(mainRepo, { HSQ_AUTONAME: '0' })
  env.PATH = `${join(root, 'fake-bin')}:${env.PATH ?? ''}`
  mainServer = spawnFixtureServer([squawkCli, 'serve', '--repo', mainRepo, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  origin = await waitForFixtureServer(mainServer)
  project = await bootProjectId(origin)
  browser = AgentBrowser.open(`e2e-hangar-${process.pid}`)
  browser.setViewport(1440, 900)
  browser.goto(origin)
  browser.routeJson('**/github/ref-status?*', { available: true, prs: { 412: 'ready' }, issues: {}, conflicts: [], recheckAfterMs: null })
}, 120_000)

afterEach(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

const openIs = (id: string) => browser.waitForFunction(`document.querySelector('${frame}')?.dataset.runId === '${id}'`)
const focusInFrame = () => browser.waitForFunction(`document.activeElement === document.querySelector('${column} [data-slot="hangar-focus"]')`)
const runUrl = (id: string) => `${origin}/api/v1/p/${project}/runs/${id}`
const seen = async (id: string) => (await getJson<RunRecord>(runUrl(id))).seenAt

const headingSelector = '[data-slot="page-shell-header-title"]'
const heading = () => browser.text(headingSelector)

function undo() {
  const action = '[data-slot="toast"] [data-slot="toast-action"]'
  browser.waitForFunction(`document.querySelector('${action}')?.textContent === 'Undo'`)
  browser.click(action)
}

/** Sends the open result with its note. */
const retry = () => browser.click(`${frame} [data-slot="continue-form"] button[data-variant="primary"]:enabled`)

/** No element is wider than the page, at each width that the layout changes at. */
function expectNoOverflow() {
  expect(waitForSettledSample(browser, `document.documentElement.scrollWidth - document.documentElement.clientWidth`)).toBe(0)
}

function pictures(name: string, rows = true) {
  for (const theme of ['light', 'dark'] as const) {
    browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]] as const) {
      browser.setViewport(width, height)
      browser.goto(browser.url())
      browser.waitForFunction(`document.querySelector('${column}') !== null && document.querySelector('${column} [role="status"]') === null`)
      settleVisual(browser, column)
      expectNoOverflow()
      if (rows) expect(codePlace(browser, row, '[data-slot="result-title"]')).toBe(width === 390 ? 'below' : 'before')
      browser.screenshot(join(artifacts, `${name}-${width}-${theme}.png`))
    }
  }
  browser.setViewport(1440, 900)
  browser.goto(browser.url())
}

it('shows one failed and three finished results, and a move between them marks nothing', async () => {
  browser.goto(`${origin}/p/${project}/finished`)
  openIs(VERIFY)
  browser.waitForFunction(`document.querySelector('${frame}').innerText.toLowerCase().includes('failed in verify')`)
  expect(heading()).toBe('1 failed result to read')
  expect(browser.count(row)).toBe(3)
  browser.waitForFunction(`document.querySelector('${row}[data-run-id="${CHECKOUT}"]').innerText.includes('PR #412 ready to merge')`)
  pictures('unread')
  openIs(VERIFY)
  browser.waitForFunction(`document.querySelector('${frame} textarea') !== null`)
  browser.press('j')
  openIs(CHECKOUT)
  focusInFrame()
  browser.press('j')
  openIs(EXPORT)
  browser.press('k')
  openIs(CHECKOUT)
  for (const id of [VERIFY, CHECKOUT, EXPORT]) expect(await seen(id)).toBeUndefined()
  expect(heading()).toBe('1 failed result to read')
}, 120_000)

it('leaves Tower calm while the only task that needs a look has failed', () => {
  browser.goto(`${origin}/p/${project}/needs-you`)
  browser.waitForFunction(`document.querySelector('[aria-label="No remaining decisions"]') !== null`)
  expect(browser.count(`[data-run-id="${VERIFY}"]`)).toBe(0)
  settleVisual(browser, 'main')
  browser.screenshot(join(artifacts, 'tower-calm-1440.png'))
})

it('retries a failed task with a note in its project, and a second failure is a new result', async () => {
  browser.goto(`${origin}/p/${project}/finished`)
  openIs(VERIFY)
  browser.fill(`${frame} textarea`, 'mock:crash-stderr')
  retry()
  openIs(CHECKOUT)
  focusInFrame()
  await waitForStatus(origin, VERIFY, ['failed'], { timeoutMs: 30_000 })
  browser.waitForFunction(`document.querySelector('${row}[data-run-id="${VERIFY}"]') !== null`)
  expect(browser.count(`[data-run-id="${VERIFY}"]:is(${row}, ${frame}, ${readRow})`)).toBe(1)
  browser.click(`${row}[data-run-id="${VERIFY}"]`)
  openIs(VERIFY)
  browser.waitForFunction(`document.querySelector('${frame} textarea')?.value === ''`)
}, 60_000)

it('retries a failed task with a note on All projects, and archives with E and Undo', async () => {
  browser.goto(`${origin}/finished`)
  openIs(VERIFY)
  browser.fill(`${frame} textarea`, 'mock:cezar-done')
  retry()
  openIs(CHECKOUT)
  await waitForStatus(origin, VERIFY, ['done', 'review'], { timeoutMs: 30_000 })
  browser.press('e')
  openIs(EXPORT)
  focusInFrame()
  browser.waitForFunction(`document.querySelector('[data-run-id="${CHECKOUT}"]') === null`)
  undo()
  browser.waitForFunction(`document.querySelector('${row}[data-run-id="${CHECKOUT}"]') !== null`)
}, 60_000)

it('puts the results of another host under their own heading, and turns their actions off while it is offline', async () => {
  const added = await fetch(`${origin}/api/v1/hosts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Build server', sshAlias: 'remote-b-ssh', port: 1 }),
  })
  expect(added.status).toBe(201)
  await waitForHostState(origin, 'remote-b', 'connected')
  browser.goto(`${origin}/finished`)
  browser.waitForFunction(`document.querySelector('${row}[data-run-id="${REMOTE}"]') !== null`)
  browser.click(`${row}[data-run-id="${REMOTE}"]`)
  openIs(REMOTE)
  browser.waitForFunction(`document.querySelector('${frame} textarea') !== null`)
  writeFileSync(downFile, '')
  browser.waitForFunction(`document.querySelector('${frame}').innerText.includes('Build server is offline.')`)
  const actions = browser.evaluate(`Array.from(document.querySelectorAll('${frame}[data-run-id="${REMOTE}"] [data-slot="result-actions"] button'),
    button => ({ label: button.textContent.trim(), disabled: button.disabled }))`) as { label: string; disabled: boolean }[]
  expect(actions.map(action => action.label)).toEqual(expect.arrayContaining(['Open task', 'Mark read', 'Archive']))
  expect(actions.every(action => action.disabled)).toBe(true)
  for (const theme of ['light', 'dark'] as const) {
    browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      browser.setViewport(width, height)
      browser.goto(`${origin}/finished`)
      browser.waitForFunction(`document.querySelector('${row}[data-run-id="${REMOTE}"]') !== null`)
      browser.click(`${row}[data-run-id="${REMOTE}"]`)
      openIs(REMOTE)
      settleVisual(browser, column)
      expectNoOverflow()
      browser.screenshot(join(artifacts, `offline-${width}-${theme}.png`))
    }
  }
}, 120_000)

it('opens the thread of a result from its project, which marks it read', async () => {
  browser.setViewport(1440, 900)
  browser.goto(`${origin}/p/${project}/finished`)
  browser.waitForFunction(`document.querySelector('${row}[data-run-id="${DOCS}"]') !== null`)
  browser.click(`${row}[data-run-id="${DOCS}"]`)
  openIs(DOCS)
  browser.click(`${frame} a[href="/p/${project}/tasks/${DOCS}"]`)
  browser.waitForFunction(`location.pathname === '/p/${project}/tasks/${DOCS}' && document.querySelector('[data-slot="main"]')?.innerText.includes('Correct the setup guide')`)
  await pollFor(async signal => (await pollJson<RunRecord>(runUrl(DOCS), signal)).seenAt, () => 'the opened result stayed unread')
}, 60_000)

it('says that nothing is unread after the last action', async () => {
  // An unread failure would ask first.
  expect((await fetch(`${origin}/api/v1/p/${project}/runs/${VERIFY}/read`, { method: 'POST' })).ok).toBe(true)
  browser.setViewport(1440, 900)
  browser.goto(`${origin}/p/${project}/finished`)
  // Every heading that a frame shows above the empty panel.
  const empty = `${column} [role="region"][aria-label="No unread results"]`
  browser.evaluate(`(() => {
    const titles = window.emptyPanelTitles = new Set()
    const sample = () => {
      if (document.querySelector('${empty}')) titles.add(document.querySelector('${headingSelector}')?.textContent)
      requestAnimationFrame(sample)
    }
    sample()
  })()`)
  browser.click('[data-slot="mark-all-read"]')
  browser.waitForFunction(`window.emptyPanelTitles.has('No unread results')`)
  expect(browser.evaluate(`[...window.emptyPanelTitles]`)).toEqual(['No unread results'])
  expect(await seen(EXPORT)).toBeDefined()
  pictures('none-unread', false)
}, 90_000)

it('archives only matching read results and restores them with Undo after leaving Hangar', async () => {
  browser.goto(`${origin}/p/${project}/finished`)
  openIs(VERIFY)
  expect(browser.waitForValue(`document.querySelectorAll('${readRow}').length`, n => n === 2)).toBe(2)
  browser.fill('[aria-label="Search tasks"]', 'unused feature flag')
  const bulk = '[data-slot="archive-read-results"]'
  browser.waitForFunction(`document.querySelectorAll('${readRow}').length === 1 && document.querySelector('${bulk}')?.textContent.trim().endsWith('1')`)
  expect(heading()).toBe('1 failed result to read')
  browser.click(bulk)
  browser.waitForFunction(`!document.querySelector('${bulk}') && !!document.querySelector('[data-slot="toast-action"]')`)
  const runsUrl = `${origin}/api/v1/runs`
  const archived = (runs: RunRecord[]) => runs.filter(run => run.archived).map(run => run.id)
  expect(archived(await getJson<RunRecord[]>(runsUrl))).toEqual([READ])
  browser.click('[data-slot="hangar-view-link"][data-view="archived"]')
  browser.waitForFunction(`document.querySelector('[data-slot="task-summary-row"][data-run-id="${READ}"]') !== null`)
  undo()
  await pollFor(async signal => !archived(await pollJson<RunRecord[]>(runsUrl, signal)).length || undefined, () => 'Undo left a task in the archive')
  browser.click('[data-slot="hangar-view-link"][data-view="active"]')
  browser.waitForFunction(`document.querySelector('${readRow}[data-run-id="${READ}"]') !== null`)
}, 60_000)

it('returns keyboard focus to the pinned row, then its neighbour after Mark unread, without replacing the open note', () => {
  browser.goto(`${origin}/finished`)
  openIs(VERIFY)
  browser.fill(`${frame} textarea`, 'Keep this draft')
  const menu = `${readRow}[data-run-id="${READ}"] [data-task-control="menu"]`
  const next = `${readRow}[data-run-id="${STOPPED}"] a`
  const choose = (item: string) => {
    browser.evaluate(`document.querySelector('${menu}').focus()`)
    browser.waitForFunction(`document.activeElement.matches('${menu}[aria-disabled="false"]')`)
    browser.press('Enter')
    browser.waitForFunction(`document.querySelector('[role="menu"]') !== null`)
    browser.press('Home')
    if (item === 'Mark unread') {
      browser.waitForFunction(`document.querySelector('[role="menuitem"][data-highlighted]:focus')?.innerText === 'Unpin'`)
      browser.press('ArrowDown')
    }
    browser.waitForFunction(`document.querySelector('[role="menuitem"][data-highlighted]:focus')?.innerText === '${item}'`)
    browser.press('Enter')
  }
  choose('Pin')
  browser.waitForFunction(`document.activeElement.matches('${menu}') && document.querySelector('${readRow}[data-run-id="${READ}"] [aria-label="Pinned"]') !== null`)
  browser.press('Tab')
  browser.waitForFunction(`document.querySelector('${next}:focus-visible') !== null`)
  choose('Mark unread')
  browser.waitForFunction(`document.activeElement.matches('${next}') && document.querySelector('${row}[data-run-id="${READ}"]') !== null`)
  openIs(VERIFY)
  expect(browser.evaluate(`document.querySelector('${frame} textarea').value`)).toBe('Keep this draft')
}, 60_000)

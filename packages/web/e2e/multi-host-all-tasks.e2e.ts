import { type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createDeliveryControl } from '../../cezar/scripts/mock-delivery-control.mjs'
import { dismissWithEscape, focusWithKeyboard } from './contrast'
import { BAR, closeSwitchPanel, openSwitchPanel, station, switchAllProjects } from './desktop-bar.testkit'
import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { pollFor, pollJson } from './poll'
// fixture-server starts: 3

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let sharedProjectId: string
let downFile: string
let browser: AgentBrowser
let firstRemote: Record<string, unknown>
let fakeSshConfigPath: string
const held = 'In flight remote fixture'
let control: ReturnType<typeof createDeliveryControl>

/** A finished task that the user has read, so its row is in the table. */
async function createReadRun(origin: string, projectId: string, task: string): Promise<string> {
  const res = await fetch(`${origin}/api/v1/p/${projectId}/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, workflow: 'quick-task' }),
  })
  const text = await res.text()
  expect(res.status, text).toBe(201)
  const { id } = JSON.parse(text) as { id: string }
  await pollFor(async (signal) => {
    const run = await pollJson<{ status: string }>(`${origin}/api/v1/p/${projectId}/runs/${id}`, signal)
    return ['done', 'review', 'failed', 'cancelled'].includes(run.status) ? true : undefined
  }, () => `run ${id} on ${origin} did not finish`, { timeoutMs: 30_000 })
  const read = await fetch(`${origin}/api/v1/p/${projectId}/runs/${id}/read`, { method: 'POST' })
  expect(read.status).toBe(200)
  return id
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-multi-host-all-tasks-e2e-'))
  const mainRepo = join(root, 'main', 'shared-application-with-long-project-name')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  fakeSshConfigPath = join(root, 'fake-ssh.json')
  downFile = join(root, 'tunnel-down')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Local Shared App')

  control = createDeliveryControl(root, { kind: 'hold-response', match: held })
  const remoteEnv = fixtureServeEnv(remoteData, { HSQ_MOCK_DELIVERY_CONTROL: control.path, HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
  const remoteRepo = join(remoteEnv.HOME!, 'projects', 'shared-application-with-long-project-name')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Remote Shared App')
  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], { env: remoteEnv, stdio: 'ignore' })
  remoteOrigin = await waitForFixtureServer(remoteServer)
  const remotePort = Number(new URL(remoteOrigin).port)
  const regRemote = await fetch(`${remoteOrigin}/api/v1/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: remoteRepo }),
  })
  expect(regRemote.status).toBe(200)
  const remoteProjectId = ((await regRemote.json()) as { project: { id: string } }).project.id
  const remoteIdentity = await getJson<{ installId: string; version: string }>(`${remoteOrigin}/api/v1/workspace/identity`)
  firstRemote = {
    remotePort, remotePid: remoteServer.pid ?? process.pid, remoteInstallId: remoteIdentity.installId,
    remoteVersion: remoteIdentity.version, remoteHome: join(remoteData, '.cez-home'), downFile,
  }
  writeFileSync(fakeSshConfigPath, JSON.stringify(firstRemote))
  writeFakeSshBinary(fakeBinDir, fakeSshConfigPath)

  const mainEnv = fixtureServeEnv(mainRepo, { HSQ_AUTONAME: '0' })
  mainEnv.PATH = `${fakeBinDir}:${mainEnv.PATH ?? ''}`
  mainServer = spawnFixtureServer([squawkCli, 'serve', '--repo', mainRepo, '--port', '0', '--no-open'], { env: mainEnv, stdio: 'ignore' })
  mainOrigin = await waitForFixtureServer(mainServer)
  expect((await getJson<{ bootProject: string }>(`${mainOrigin}/api/v1/projects`)).bootProject).toBe(remoteProjectId)
  sharedProjectId = remoteProjectId
  const addHost = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab with a long descriptive host label', sshAlias: 'remote-b-ssh', port: remotePort }),
  })
  expect(addHost.status).toBe(201)
  await waitForHostState(mainOrigin, 'remote-b', 'connected')
  browser = AgentBrowser.open(`e2e-multi-host-all-tasks-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('multi-host All tasks page (hearsay-tools/squawk#4541)', () => {
  it('opens a remote task on its own host from both radars and the In flight list', async () => {
    const created = await fetch(`${remoteOrigin}/api/v1/p/${sharedProjectId}/runs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: held, workflow: 'quick-task' }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const row = `[data-slot="flight-row"][data-run-id="${id}"]`
    const path = `/h/remote-b/p/${sharedProjectId}/tasks/${id}`
    try {
      await pollFor(() => control.held() || undefined, () => 'remote task did not reach its held turn')
      const mark = '[data-slot="flight-mark"][aria-label*="Remote Lab"]'
      browser.goto(`${mainOrigin}/needs-you`)
      browser.waitForFunction(`document.querySelector('${mark}') !== null && window.__cezIdle === true`)
      browser.hover(mark)
      browser.waitForFunction(`document.querySelector('.flight-hint')?.textContent.includes('Remote Lab')`)
      expect(browser.text('[data-slot="tower-scope-legend"] [data-state="running"] dd')).toBe('1')
      browser.click(mark)
      browser.waitForFunction(`location.pathname === '${path}' && document.querySelector('[data-slot="run-header"]') !== null`)
      for (const target of ['mark', 'keyboard', 'row']) {
        browser.goto(`${mainOrigin}/working?host=remote-b`)
        browser.waitForFunction(`document.querySelector('${row} [data-slot="flight-stage"]') && document.querySelector('h1')?.textContent === '1 task in flight'`)
        expect(browser.text('[data-slot="flight-list"] h2')).toMatch(/^Running · 1$/i)
        if (target === 'mark') browser.click(mark)
        else if (target === 'keyboard') {
          focusWithKeyboard(browser, `${row} a`)
          browser.press('Enter')
        } else browser.click(`${row} [data-slot="flight-last"]`)
        browser.waitForFunction(`location.pathname === '${path}' && document.querySelector('[data-slot="run-header"]') !== null`)
      }
    } finally {
      control.release()
    }
  })

  it('merges local and remote tasks sharing projectId, isolates bulk actions by host, and reflects stale/live transitions', async () => {
    const localRunId = await createReadRun(mainOrigin, sharedProjectId, 'mock:cezar-done Local shared task')
    const remoteRunId = await createReadRun(remoteOrigin, sharedProjectId, 'mock:cezar-done Remote shared task')

    browser.goto(`${mainOrigin}/finished`)
    browser.waitForFunction(`document.querySelector('[data-slot="hangar-read-row"][data-run-id="${localRunId}"]:not([data-host-id])') !== null`)
    browser.waitForFunction(`document.querySelector('[data-slot="hangar-read-row"][data-host-id="remote-b"][data-run-id="${remoteRunId}"]') !== null`)

    const remoteHref = browser.evaluate(
      `document.querySelector('[data-slot="hangar-read-row"][data-host-id="remote-b"][data-run-id="${remoteRunId}"] a[data-task-control="title"]')?.getAttribute('href')`,
    )
    expect(remoteHref).toBe(`/h/remote-b/p/${sharedProjectId}/tasks/${remoteRunId}`)

    // Filter to Remote Lab only and run bulk Archive read results -> remote run archives, local stays active!
    browser.goto(`${mainOrigin}/finished?host=remote-b`)
    browser.waitForFunction(`document.querySelectorAll('[data-slot="hangar-read-row"]').length === 1`)
    browser.waitForFunction(`document.querySelector('[data-slot="archive-read-results"]') !== null`)
    browser.click('[data-slot="archive-read-results"]')
    await pollFor(
      async (signal) => ((await pollJson<{ archived: boolean }>(`${remoteOrigin}/api/v1/p/${sharedProjectId}/runs/${remoteRunId}`, signal)).archived ? true : undefined),
      () => 'remote run was not archived by remote-scoped bulk action',
      { timeoutMs: 15_000 },
    )
    expect((await getJson<{ archived: boolean }>(`${mainOrigin}/api/v1/p/${sharedProjectId}/runs/${localRunId}`)).archived).toBe(false)

    // Filter to This server only and run bulk Archive read results -> local archives while remote is untouched.
    browser.goto(`${mainOrigin}/finished?host=local`)
    browser.waitForFunction(`document.querySelector('[data-slot="hangar-read-row"][data-run-id="${localRunId}"]') !== null`)
    browser.waitForFunction(`document.querySelector('[data-slot="archive-read-results"]') !== null`)
    browser.click('[data-slot="archive-read-results"]')
    await pollFor(
      async (signal) => ((await pollJson<{ archived: boolean }>(`${mainOrigin}/api/v1/p/${sharedProjectId}/runs/${localRunId}`, signal)).archived ? true : undefined),
      () => 'local run was not archived by local-scoped bulk action',
      { timeoutMs: 15_000 },
    )

    // Create a fresh live remote run, drop tunnel -> row becomes stale without reload, then recovers.
    const liveRemoteId = await createReadRun(remoteOrigin, sharedProjectId, 'mock:cezar-done Remote live recovery')
    browser.goto(`${mainOrigin}/finished`)
    browser.waitForFunction(`document.querySelector('[data-slot="hangar-read-row"][data-host-id="remote-b"][data-run-id="${liveRemoteId}"]') !== null`)
    writeFileSync(downFile, 'down', 'utf8')
    browser.waitForFunction(`document.querySelector('[data-slot="hangar-read-row"][data-host-id="remote-b"][data-run-id="${liveRemoteId}"]')?.getAttribute('data-host-stale') === 'true'`)
    const stale = `[data-slot="hangar-read-row"][data-host-stale="true"][data-run-id="${liveRemoteId}"]`
    expect(browser.count(`${stale} a`)).toBe(0)
    expect(browser.count(`${stale} button:disabled`)).toBe(1)
    // The archive keeps the narrowest desktop Task track and its remote project links.
    browser.click('[data-slot="hangar-view-link"][data-view="archived"]')
    const staleRow = `[data-slot="global-task-row"][data-host-stale="true"][data-run-id="${remoteRunId}"]`
    browser.waitForFunction(`document.querySelector('${staleRow}') !== null`)
    browser.setViewport(1024, 900)
    browser.click('[data-slot="task-columns-trigger"]')
    browser.waitForFunction(`document.querySelector('[data-slot="popover-content"]') !== null`)
    for (const column of ['runner', 'branch']) browser.click(`[data-column-toggle="${column}"]`)
    dismissWithEscape(browser, { content: '[data-slot="popover-content"]', focus: '[data-slot="task-columns-trigger"]' })
    browser.waitForFunction(`document.querySelector('${staleRow} [data-slot="task-meta-line"]').scrollWidth > document.querySelector('${staleRow} [data-slot="task-meta-line"]').clientWidth`)
    for (const control of ['[data-slot="task-project"]']) {
      browser.evaluate(`document.querySelector('${staleRow} ${control}').focus()`)
      expect(browser.waitForValue(`(() => { const control = document.querySelector('${staleRow} ${control}'); const line = control.closest('[data-slot="task-meta-line"]'); const r = control.getBoundingClientRect(); const bounds = line.getBoundingClientRect(); return document.activeElement === control && r.left >= bounds.left - 1 && r.right <= bounds.right + 1 })()`)).toBe(true)
    }
    browser.click('[data-slot="hangar-view-link"][data-view="active"]')
    browser.waitForFunction(`document.querySelector('${stale}') !== null`)
    rmSync(downFile, { force: true })
    browser.waitForFunction(`(() => { const el = document.querySelector('[data-slot="hangar-read-row"][data-host-id="remote-b"][data-run-id="${liveRemoteId}"]'); return el !== null && el.getAttribute('data-host-stale') === null; })()`)
  }, 120_000)
})

describe('Tower on All hosts with a second remote host (hearsay-tools/squawk#6323)', () => {
  const row = '[data-slot="needs-you-page"] [data-slot="needs-you-row"]'
  const open = `${row}[data-active]`
  let secondServer: ChildProcess
  let secondOrigin: string

  interface Waiting { status: string; hasPendingPermission?: boolean }
  const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const runs = (origin: string, id = '') => `${origin}/api/v1/p/${sharedProjectId}/runs${id && `/${id}`}`

  async function waitForRun(origin: string, id: string, ready: (run: Waiting) => boolean): Promise<void> {
    let last: string | undefined
    await pollFor(async (signal) => {
      const run = await pollJson<Waiting>(runs(origin, id), signal)
      last = run.status
      return ready(run) || undefined
    }, () => `run ${id} on ${origin} stayed ${last}`, { timeoutMs: 30_000 })
  }

  /** Starts a task that waits for the user, and gives it a title to read in the list. */
  async function ask(origin: string, title: string, over: { task: string; runner?: string } = { task: 'mock:cezar-ask mock:resume-cezar-done' }): Promise<string> {
    const created = await fetch(runs(origin), json({ workflow: 'quick-task', ...over }))
    const text = await created.text()
    expect(created.status, text).toBe(201)
    const { id } = JSON.parse(text) as { id: string }
    await waitForRun(origin, id, (run) => run.status === 'waiting' || run.hasPendingPermission === true)
    expect((await fetch(runs(origin, id), json({ title }, 'PATCH'))).status).toBe(200)
    return id
  }
  const askPermission = (origin: string, title: string) => ask(origin, title, { task: 'mock:approval', runner: 'opencode' })

  /** The tests above leave a task of the first remote that waits. Ends it, so Tower starts with no decision. */
  async function endWaitingTasks(): Promise<void> {
    for (const { id, status } of await getJson<(Waiting & { id: string })[]>(runs(remoteOrigin))) {
      if (status === 'waiting') expect((await fetch(`${runs(remoteOrigin, id)}/cancel`, { method: 'POST' })).status).toBe(200)
    }
    let last: unknown
    await pollFor(async (signal) => {
      const { hosts, runs: rows } = await pollJson<{ hosts: { id: string; loaded: boolean; stale: boolean }[]; runs: Waiting[] }>(`${mainOrigin}/api/v1/hosts/runs-index`, signal)
      last = { hosts, rows: rows.map(({ status }) => status) }
      return (hosts.length === 2 && hosts.every(({ loaded, stale }) => loaded && !stale) && rows.every(({ status }) => status !== 'waiting')) || undefined
    }, () => `a remote task still waits: ${JSON.stringify(last)}`, { timeoutMs: 15_000 })
  }

  const heading = (text: string) => browser.waitForFunction(`document.querySelector('h1')?.textContent === ${JSON.stringify(text)}`)
  const openTitle = (title: string) => browser.waitForFunction(`document.querySelector('${open} h2')?.textContent === ${JSON.stringify(title)}`)
  /** Waits for these rows, in this order: the title and the host of each. */
  const list = (rows: [title: string, host: string][]) => browser.waitForFunction(`JSON.stringify([...document.querySelectorAll('${row}')].map((el) => [
    (el.querySelector('[data-slot="needs-you-headline"]') ?? el.querySelector('h2'))?.textContent,
    el.querySelector('[data-slot="host-tag"]')?.dataset.hostId ?? 'this server'])) === ${JSON.stringify(JSON.stringify(rows))}`)
  const barCount = () => browser.text(`${station('needs-you')} [data-slot="station-count"]`)

  beforeAll(async () => {
    const data = join(root, 'second-data')
    mkdirSync(data, { recursive: true })
    const env = fixtureServeEnv(data, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
    const repo = join(env.HOME!, 'projects', sharedProjectId)
    mkdirSync(repo, { recursive: true })
    initFixtureGitRepo(repo, 'Second Shared App')
    secondServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], { env, stdio: 'ignore' })
    secondOrigin = await waitForFixtureServer(secondServer)
    const added = await fetch(`${secondOrigin}/api/v1/projects`, json({ root: repo }))
    expect(((await added.json()) as { project: { id: string } }).project.id).toBe(sharedProjectId)
    const { installId, version } = await getJson<{ installId: string; version: string }>(`${secondOrigin}/api/v1/workspace/identity`)
    const port = Number(new URL(secondOrigin).port)
    writeFileSync(fakeSshConfigPath, JSON.stringify({ ...firstRemote, aliases: { 'night-owl-ssh': {
      remotePort: port, remotePid: secondServer.pid ?? process.pid, remoteInstallId: installId,
      remoteVersion: version, remoteHome: join(data, '.cez-home'), downFile: join(root, 'second-tunnel-down'),
    } } }))
    expect((await fetch(`${mainOrigin}/api/v1/hosts`, json({ id: 'night-owl', label: 'night-owl', sshAlias: 'night-owl-ssh', port }))).status).toBe(201)
    await Promise.all(['remote-b', 'night-owl'].map((host) => waitForHostState(mainOrigin, host, 'connected')))
    await endWaitingTasks()
    browser.setViewport(1440, 900)
  }, 60_000)

  afterAll(() => stopFixtureServer(secondServer))

  it('answers a question and a permission on the host that asked, and shows the last decision of an offline host without an answer', async () => {
    const here = await ask(mainOrigin, 'Choose the library of the importer')
    const question = await ask(secondOrigin, 'Choose the library of the exporter')
    const permission = await askPermission(remoteOrigin, 'Print the release folder')

    browser.goto(`${mainOrigin}/needs-you`)
    heading('3 decisions need you')
    list([['Print the release folder', 'remote-b'], ['Choose the library of the importer', 'this server'], ['Choose the library of the exporter', 'night-owl']])
    openTitle('Print the release folder')
    expect(barCount()).toMatch(/^3/)
    browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-mark"][data-state="needs-you"]').length === 3`)
    expect(browser.count('[data-slot="flight-mark"][aria-label*="night-owl"]')).toBe(1)
    openSwitchPanel(browser)
    browser.waitForFunction(`document.querySelector('[data-slot="switch-all-hosts"]')?.textContent.includes('3 tasks need you') === true`)
    expect(browser.text(switchAllProjects())).toContain('1 task needs you')
    expect(browser.text(switchAllProjects('night-owl'))).toMatch(/^All projects on night-owl\s*1 task needs you/)
    closeSwitchPanel(browser)

    // The permission goes to the first remote host. Both questions wait on.
    browser.click(`${open} [data-slot="permission-card"][data-state="pending"] button:first-child`)
    heading('2 decisions need you')
    await waitForRun(remoteOrigin, permission, (run) => !run.hasPendingPermission)
    openTitle('Choose the library of the importer')

    // The question of night-owl has the project id and the words of the one on this server.
    browser.press('j')
    openTitle('Choose the library of the exporter')
    browser.click(`${open} [data-slot="ask-options"] button`)
    await waitForRun(secondOrigin, question, (run) => run.status !== 'waiting')
    heading('1 decision needs you')
    expect((await getJson<Waiting>(runs(mainOrigin, here))).status).toBe('waiting')
    list([['Choose the library of the importer', 'this server']])

    // The last known decision of a host that goes offline is last, not counted, and has no answer.
    await askPermission(remoteOrigin, 'Delete the old release folder')
    await ask(secondOrigin, 'Choose the region of the first rollout')
    heading('3 decisions need you')
    writeFileSync(downFile, 'down', 'utf8')
    heading('2 decisions need you')
    list([['Choose the library of the importer', 'this server'], ['Choose the region of the first rollout', 'night-owl'], ['Delete the old release folder', 'remote-b']])
    expect(barCount()).toMatch(/^2/)
    browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-mark"][data-state="needs-you"]').length === 2 && !document.querySelector('[data-slot="flight-mark"][aria-label*="Remote Lab"]')`)
    browser.click(`${row}:has([data-host-id="remote-b"]) [data-action="open-decision"]`)
    browser.waitForFunction(`document.querySelector('${open} [data-slot="away-decision"]') !== null`)
    expect(browser.evaluate(`document.querySelectorAll('${open} button, ${open} textarea').length`)).toBe(0)
    // The long name of the host stays inside the phone.
    browser.setViewport(390, 844)
    browser.waitForFunction(`document.querySelector('${open} [data-slot="host-tag"]').getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth`)
    browser.setViewport(1440, 900)

    rmSync(downFile, { force: true })
    heading('3 decisions need you')
    browser.waitForFunction(`document.querySelector('${open} [data-slot="permission-card"][data-state="pending"]') !== null`)
    expect(browser.count(`${BAR} [data-slot="host-chip"]`)).toBe(0)
  }, 120_000)
})

import { type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createDeliveryControl } from '../../cezar/scripts/mock-delivery-control.mjs'
import { dismissWithEscape, focusWithKeyboard } from './contrast'
import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { pollFor, pollJson } from './poll'
// fixture-server starts: 2

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let sharedProjectId: string
let downFile: string
let browser: AgentBrowser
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
  const read = await fetch(`${origin}/api/v1/p/${projectId}/runs/${id}/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ read: true }),
  })
  expect(read.status).toBe(200)
  return id
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-multi-host-all-tasks-e2e-'))
  const mainRepo = join(root, 'main', 'shared-application-with-long-project-name')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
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
  writeFileSync(fakeSshConfigPath, JSON.stringify({
    remotePort, remotePid: remoteServer.pid ?? process.pid, remoteInstallId: remoteIdentity.installId,
    remoteVersion: remoteIdentity.version, remoteHome: join(remoteData, '.cez-home'), downFile,
  }))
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
  it('opens a remote In flight row on its own host with the mouse or Tab and Enter', async () => {
    const created = await fetch(`${remoteOrigin}/api/v1/p/${sharedProjectId}/runs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: held, workflow: 'quick-task' }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const row = `[data-slot="flight-row"][data-run-id="${id}"]`
    const path = `/h/remote-b/p/${sharedProjectId}/tasks/${id}`
    try {
      await pollFor(() => control.held() || undefined, () => 'remote task did not reach its held turn')
      for (const keyboard of [false, true]) {
        browser.goto(`${mainOrigin}/working?host=remote-b`)
        browser.waitForFunction(`document.querySelector('${row} [data-slot="flight-last"]')?.textContent === 'Running'`)
        expect(browser.text('[data-slot="flight-list"] h2')).toMatch(/^On other hosts · 1$/i)
        expect(browser.count(`${row} [data-slot="flight-stage"]`)).toBe(0)
        if (keyboard) {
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

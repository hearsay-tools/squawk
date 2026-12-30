import { type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { pollFor, pollJson } from './poll'
import { waitForSettledSample } from './visual-ready'
import { pathShown } from './route-shown'
import { BAR, closeSwitchPanel, openSwitchPanel, SWITCH_PANEL, switchRow } from './desktop-bar.testkit'
// fixture-server starts: 2

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let mainProjectId: string
let remoteProjectId: string
let downFile: string
let browser: AgentBrowser

async function startRun(origin: string, projectId: string, task: string): Promise<string> {
  const res = await fetch(`${origin}/api/v1/p/${projectId}/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, workflow: 'quick-task' }),
  })
  const text = await res.text()
  expect(res.status, text).toBe(201)
  return (JSON.parse(text) as { id: string }).id
}

async function waitForRunStatus(origin: string, projectId: string, id: string, statuses: readonly string[]): Promise<void> {
  await pollFor(async (signal) => {
    const run = await pollJson<{ status: string }>(`${origin}/api/v1/p/${projectId}/runs/${id}`, signal)
    return statuses.includes(run.status) ? true : undefined
  }, () => `run ${id} on ${origin} did not reach ${statuses.join('|')}`, { timeoutMs: 30_000 })
}

async function answerRemoteAsk(projectId: string, runId: string): Promise<void> {
  const msg = await fetch(`${remoteOrigin}/api/v1/p/${projectId}/runs/${runId}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Library: Vitest', images: [] }),
  })
  if (msg.ok) return
  const cont = await fetch(`${remoteOrigin}/api/v1/p/${projectId}/runs/${runId}/continue`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Library: Vitest' }),
  })
  expect(cont.ok, await cont.text()).toBe(true)
}

function openPaletteAndType(query: string): void {
  browser.evaluate(`window.dispatchEvent(new Event('cezar:open-command-palette'))`)
  browser.waitForFunction(`document.querySelector('[data-slot="command-input"]') !== null`)
  browser.fill('[data-slot="command-input"]', query)
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-multi-host-search-e2e-'))
  const mainRepo = join(root, 'main', 'local-app')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
  downFile = join(root, 'tunnel-down')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Local App')

  const remoteEnv = fixtureServeEnv(remoteData, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
  const remoteRepo = join(remoteEnv.HOME!, 'projects', 'remote-api')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Remote API')
  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], { env: remoteEnv, stdio: 'ignore' })
  remoteOrigin = await waitForFixtureServer(remoteServer)
  const remotePort = Number(new URL(remoteOrigin).port)
  const regRemote = await fetch(`${remoteOrigin}/api/v1/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: remoteRepo }),
  })
  expect(regRemote.status).toBe(200)
  remoteProjectId = ((await regRemote.json()) as { project: { id: string } }).project.id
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
  mainProjectId = (await getJson<{ bootProject: string }>(`${mainOrigin}/api/v1/projects`)).bootProject
  const addHost = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab', sshAlias: 'remote-b-ssh', port: remotePort }),
  })
  expect(addHost.status).toBe(201)
  await waitForHostState(mainOrigin, 'remote-b', 'connected')
  browser = AgentBrowser.open(`e2e-multi-host-search-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('multi-host search, needs-you counts, and S4b fixes (hearsay-tools/squawk#4541)', () => {
  it('searches across hosts, updates needs-you live, names stopped hosts, and verifies S4b fixes', async () => {
    const localRunId = await startRun(mainOrigin, mainProjectId, 'mock:cezar-done Needle local signal')
    const remoteRunId = await startRun(remoteOrigin, remoteProjectId, 'mock:cezar-done Needle remote signal')
    await Promise.all([
      waitForRunStatus(mainOrigin, mainProjectId, localRunId, ['done', 'review']),
      waitForRunStatus(remoteOrigin, remoteProjectId, remoteRunId, ['done', 'review']),
    ])

    // 1. Palette search finds both local and remote tasks and opens the remote task under /h/remote-b/.
    browser.goto(`${mainOrigin}/p/${mainProjectId}/`)
    openSwitchPanel(browser)
    browser.waitForFunction(`document.querySelector('${SWITCH_PANEL} [data-slot="switch-host"][data-host-id="remote-b"]') !== null`)
    closeSwitchPanel(browser)

    openPaletteAndType('Needle')
    browser.waitForFunction(`document.querySelector('[data-slot="palette-task"][data-run-id="${localRunId}"]:not([data-host-id])') !== null`)
    browser.waitForFunction(`document.querySelector('[data-slot="palette-task"][data-host-id="remote-b"][data-run-id="${remoteRunId}"]') !== null`)
    const remoteHref = browser.evaluate(
      `document.querySelector('[data-slot="palette-task"][data-host-id="remote-b"][data-run-id="${remoteRunId}"] a')?.getAttribute('href')`,
    )
    expect(remoteHref).toBe(`/h/remote-b/p/${remoteProjectId}/tasks/${remoteRunId}`)
    browser.click(`[data-slot="palette-task"][data-host-id="remote-b"][data-run-id="${remoteRunId}"] a`)
    pathShown(browser, `/h/remote-b/p/${remoteProjectId}/tasks/${remoteRunId}`)

    // 1b. Under /h/remote-b/, "This server" still shows its project counts in the switch.
    openSwitchPanel(browser)
    browser.waitForFunction(
      `/1 task needs you|1 finished result unread/.test(document.querySelector('${switchRow(mainProjectId)}')?.textContent ?? '')`,
    )

    // 2. Needs-you count rises live in the desktop switch and the phone's elsewhere chip when a remote task asks a question, then falls on answer.
    browser.goto(`${mainOrigin}/p/${mainProjectId}/`)
    openSwitchPanel(browser)
    const remoteRow = switchRow(remoteProjectId, 'remote-b')
    browser.waitForFunction(`document.querySelector('${remoteRow}') !== null`)
    const askRunId = await startRun(remoteOrigin, remoteProjectId, 'mock:cezar-ask mock:resume-cezar-done Remote question')
    await waitForRunStatus(remoteOrigin, remoteProjectId, askRunId, ['waiting'])

    browser.waitForFunction(`document.querySelector('${remoteRow}')?.textContent?.includes('1 task needs you') === true`)
    closeSwitchPanel(browser)
    browser.setViewport(390, 844)
    browser.waitForFunction(`document.querySelector('[data-slot="mobile-top-bar"] [data-slot="elsewhere-chip"]')?.getAttribute('aria-label')?.startsWith('1 task in other projects needs you') === true`)
    browser.setViewport(1440, 900)
    openSwitchPanel(browser)

    await answerRemoteAsk(remoteProjectId, askRunId)
    await waitForRunStatus(remoteOrigin, remoteProjectId, askRunId, ['done', 'review'])
    browser.waitForFunction(`document.querySelector('${remoteRow}')?.textContent?.includes('needs you') === false`)

    // 3. Stopped host is named as not answering in both CommandPalette and /tasks search.
    writeFileSync(downFile, 'down', 'utf8')
    await waitForHostState(mainOrigin, 'remote-b', 'unreachable')
    openPaletteAndType('Needle')
    browser.waitForFunction(`document.querySelector('[data-slot="host-search-unanswered"]')?.textContent?.includes('Remote Lab (offline)') === true`)
    browser.goto(`${mainOrigin}/finished?q=Needle`)
    browser.waitForFunction(`document.querySelector('[data-slot="host-search-unanswered"]')?.textContent?.includes('Remote Lab (offline)') === true`)

    // 4a. Unknown host page is horizontally centered at 1440px.
    browser.goto(`${mainOrigin}/h/no-such-host/p/any/`)
    browser.waitForFunction(`document.querySelector('[data-route="unknown-host"]') !== null`)
    const centerDelta = waitForSettledSample<number>(
      browser,
      `(() => { const r = document.querySelector('[data-route="unknown-host"]').getBoundingClientRect(); return Math.abs((r.left + r.width / 2) - window.innerWidth / 2); })()`,
    )
    expect(centerDelta).toBeLessThan(24)

    // 4b & 4c. Open host pill in the switch matches offline banner and composer error clears on reconnect.
    rmSync(downFile, { force: true })
    await waitForHostState(mainOrigin, 'remote-b', 'connected')
    browser.goto(`${mainOrigin}/h/remote-b/p/${remoteProjectId}/tasks/${remoteRunId}`)
    browser.waitForFunction(`document.querySelector('[data-slot="composer"] textarea') !== null`)
    openSwitchPanel(browser)
    writeFileSync(downFile, 'down', 'utf8')
    // The supervisor retries a dropped tunnel and shows `connecting` during each attempt, so the
    // state, the label and the banner must be read in one snapshot (hearsay-tools/squawk#5051).
    browser.waitForFunction(`(() => {
      const header = document.querySelector('${SWITCH_PANEL} [data-slot="switch-host"][data-host-id="remote-b"] [data-slot="host-state-pill"]');
      const chip = document.querySelector('${BAR} [data-slot="host-chip"]');
      const banner = document.querySelector('[data-slot="host-offline-banner"]');
      return header?.getAttribute('data-host-state') === 'unreachable'
        && (header.textContent ?? '').includes('Offline')
        && chip?.getAttribute('data-health') === 'offline'
        && banner?.getAttribute('data-host-state') === 'unreachable';
    })()`)
    closeSwitchPanel(browser)

    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', 'Ping while offline')
    browser.click('[data-slot="composer-actions"] button[aria-label="Continue"], [data-slot="composer-actions"] button[aria-label="Send"]')
    browser.waitForFunction(`document.querySelector('[data-slot="composer"] [role="alert"]')?.textContent?.toLowerCase().includes('unreachable') === true`)

    rmSync(downFile, { force: true })
    browser.waitForFunction(`document.querySelector('[data-slot="host-offline-banner"]') === null`)
    browser.waitForFunction(`document.querySelector('[data-slot="composer"] [role="alert"]') === null`)
  }, 120_000)
})

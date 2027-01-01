import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { NpmRegistry } from '../../cezar/src/plugin-marketplace/manage/npm-registry.testkit.ts'
import { marketplace } from '../src/routes/settings/plugins/marketplace.testkit'
import { clickOperation, NAME, publishPackage } from './plugin-operations.testkit'
import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, withHostNetworkTrace, writeFakeSshBinary } from './multi-host.testkit'
import { pathShown, urlShown } from './route-shown'
import { BAR_NEW_TASK, BAR_SWITCH, openSwitchPanel, station, SWITCH_PANEL, switchAllProjects, switchRow, waitForBar } from './desktop-bar.testkit'
// fixture-server starts: 2

let registry: NpmRegistry
let remoteEnv: NodeJS.ProcessEnv
let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let mainProjectId: string
let remoteProjectId: string
let downFile: string
let browser: AgentBrowser

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-multi-host-e2e-'))
  const mainRepo = join(root, 'main-repo')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
  downFile = join(root, 'tunnel-down')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Main Server Project')

  // Server B: remote hosted server with preview enabled so we prove preview still hides under /h/<id>.
  registry = await new NpmRegistry().start()
  remoteEnv = fixtureServeEnv(remoteData, {
    HSQ_REMOTE: '1', HSQ_PREVIEW: '1', HSQ_AUTONAME: '0',
    npm_config_registry: registry.origin, npm_config_offline: 'false', npm_config_cache: join(root, 'npm-cache'), npm_config_userconfig: join(root, 'no-npmrc'),
  })
  // Hosted mode restricts POST /api/v1/projects to folders inside the server's HOME.
  const remoteRepo = join(remoteEnv.HOME!, 'projects', 'remote-repo')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Remote Lab Project')
  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], {
    env: remoteEnv,
    stdio: 'ignore',
  })
  remoteOrigin = await waitForFixtureServer(remoteServer)
  const remotePort = Number(new URL(remoteOrigin).port)

  const registerRemote = await fetch(`${remoteOrigin}/api/v1/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ root: remoteRepo }),
  })
  const registerRemoteText = await registerRemote.text()
  expect(registerRemote.status, registerRemoteText).toBe(200)
  remoteProjectId = (JSON.parse(registerRemoteText) as { project: { id: string } }).project.id

  // Pin distinct appearance on Server B (ultra/wide) so we prove Server A owns appearance.
  const remoteUiRes = await fetch(`${remoteOrigin}/api/v1/workspace/ui-state`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appearance: { density: 'ultra', width: 'wide' } }),
  })
  expect(remoteUiRes.status).toBe(200)

  const remoteIdentity = await getJson<{ installId: string; version: string }>(`${remoteOrigin}/api/v1/workspace/identity`)
  writeFileSync(fakeSshConfigPath, JSON.stringify({
    remotePort,
    remotePid: remoteServer.pid ?? process.pid,
    remoteInstallId: remoteIdentity.installId,
    remoteVersion: remoteIdentity.version,
    remoteHome: join(remoteData, '.cez-home'),
    downFile,
  }))
  writeFakeSshBinary(fakeBinDir, fakeSshConfigPath)

  // Server A: main server with our fake `ssh` first on PATH.
  const mainEnv = fixtureServeEnv(mainRepo, { HSQ_AUTONAME: '0' })
  mainEnv.PATH = `${fakeBinDir}:${mainEnv.PATH ?? ''}`
  mainServer = spawnFixtureServer([squawkCli, 'serve', '--repo', mainRepo, '--port', '0', '--no-open'], {
    env: mainEnv,
    stdio: 'ignore',
  })
  mainOrigin = await waitForFixtureServer(mainServer)
  mainProjectId = await bootProjectId(mainOrigin)

  // Pin Server A appearance to compact + narrow so it differs visibly from Server B.
  const mainUiRes = await fetch(`${mainOrigin}/api/v1/workspace/ui-state`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appearance: { density: 'compact', width: 'narrow' } }),
  })
  expect(mainUiRes.status).toBe(200)

  const addHost = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab', sshAlias: 'remote-b-ssh', port: remotePort }),
  })
  expect(addHost.status).toBe(201)
  await waitForHostState(mainOrigin, 'remote-b', 'connected')

  browser = AgentBrowser.open(`e2e-multi-host-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  await registry?.stop()
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('multi-host cockpit under /h/<hostId> (hearsay-tools/squawk#4540)', () => {
  it('returns to All hosts from a proxied host and keeps the local scope between stations', () => {
    browser.goto(`${mainOrigin}/h/remote-b/working`)
    openSwitchPanel(browser)
    browser.click(`${SWITCH_PANEL} [data-slot="switch-all-hosts"] a`)
    pathShown(browser, '/working')
    browser.waitForFunction(`document.querySelector('${BAR_SWITCH}')?.textContent === 'All hosts'`)
    openSwitchPanel(browser)
    browser.click(`${switchAllProjects()} a`)
    urlShown(browser, '/working?scope=local')
    browser.waitForFunction(`document.querySelector('${BAR_SWITCH} [data-slot="project-switch-host"]')?.textContent === location.host`)
    browser.click(station('finished'))
    urlShown(browser, '/finished?scope=local')
  })

  it('returns from a remote project to the main Hosts page and lists only direct connections', () => {
    browser.goto(`${mainOrigin}/h/remote-b/p/${remoteProjectId}/needs-you`)
    openSwitchPanel(browser)
    browser.click('[data-slot="manage-hosts"]')
    pathShown(browser, '/hosts')
    browser.waitForFunction(`document.querySelector('[data-route="hosts"]')?.textContent?.includes('2 of 2 online')`)
    browser.waitForFunction(`document.querySelector('#host-remote-b')?.textContent?.includes('remote-b-ssh')`)
    expect(browser.count('[data-slot="host-row"]')).toBe(2)
  })

  it('shows hosts in the project switch, runs a remote task through the gateway without touching main routes or sockets, handles offline/reconnect, and renders unknown hosts', async () => {
    // 1. Identify both servers by name, and confirm the cross-host link keeps the station.
    browser.goto(`${mainOrigin}/p/${mainProjectId}/`)
    pathShown(browser, `/p/${mainProjectId}/needs-you`)
    openSwitchPanel(browser)
    browser.waitForFunction(`document.querySelector('${SWITCH_PANEL} [data-slot="switch-host"][data-host-id="local"]')?.textContent?.includes(location.host)`)
    browser.waitForFunction(`document.querySelector('${SWITCH_PANEL} [data-slot="switch-host"][data-host-id="remote-b"]')?.textContent?.includes('Remote Lab')`)

    expect(browser.text(BAR_SWITCH)).toContain(new URL(mainOrigin).host)
    const remoteLink = `${switchRow(remoteProjectId, 'remote-b')} [data-slot="switch-link"]`
    const remoteHref = browser.waitForValue(`document.querySelector('${remoteLink}')?.getAttribute('href')`)
    // The link keeps the station of the open page: Tower.
    expect(remoteHref).toBe(`/h/remote-b/p/${remoteProjectId}/needs-you`)

    const ALLOWED_MAIN_API = new Set(['/api/v1/hosts', '/api/v1/hosts/projects', '/api/v1/hosts/signals', '/api/v1/workspace/ui-state', '/api/v1/health'])

    let remoteRunId = ''
    await withHostNetworkTrace(browser, async (net) => {
      // 2. Follow the cross-host link (full page load into Tower of the remote project).
      browser.click(remoteLink)
      pathShown(browser, path => path.startsWith(`/h/remote-b/p/${remoteProjectId}/`))
      waitForBar(browser)

      browser.waitForFunction(`document.querySelector('${BAR_SWITCH} [data-slot="project-switch-host"]')?.textContent === 'Remote Lab'`)

      // Appearance comes from main server (compact), not remote server (ultra).
      browser.waitForFunction(`document.documentElement.dataset.density === 'compact'`)
      expect(browser.evaluate(`document.documentElement.dataset.width ?? 'narrow'`)).toBe('narrow')

      // 3. Start a task on the remote host (mock:cezar-ask + mock:resume-cezar-done), answer the question, open Changes diff.
      browser.click(`${BAR_NEW_TASK}[href$="/new"]`)
      browser.waitForFunction(`document.querySelector('[data-slot="new-task-panel"]') !== null`)
      browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label="Choose a skill or workflow"]'); return b !== null && !b.hasAttribute('disabled') && !b.textContent?.includes('…'); })()`)
      browser.click('[data-slot="composer"] textarea')
      browser.fill('[data-slot="composer"] textarea', 'mock:cezar-ask mock:resume-cezar-done')
      browser.click('[aria-label="Start task"]')
      browser.click('[data-slot="toast-action"]')
      const runId = pathShown(browser, path => path.startsWith(`/h/remote-b/p/${remoteProjectId}/tasks/`)).split('/').pop() ?? ''
      expect(runId).not.toBe('')
      remoteRunId = runId

      // Preview is hidden under /h/<hostId>/ even though Server B has HSQ_PREVIEW=1: the tab row
      // has no Preview tab (hearsay-tools/squawk#4695).
      const tabs = browser.waitForValue<string[] | null>(
        `(() => { const links = [...document.querySelectorAll('[data-slot="run-tabs"] > a')]; return links.length ? links.map(a => a.textContent.trim()) : null })()`,
      )
      expect(tabs).toEqual(['Session', 'Overview', expect.stringMatching(/^Changes/), 'Commits', 'Files'])
      expect(browser.count(`[data-slot="run-tabs"] a[href$="/tasks/${runId}/preview"]`)).toBe(0)

      // Answer the single-question ask card from the cockpit (one-tap option sends via the card route).
      const qCard = '[data-slot="supervisor-card"][data-card-kind="question"][data-card-view="question"]'
      browser.waitForFunction(`document.querySelector('${qCard} [data-slot="ask-options"] [role="option"]') !== null`)
      browser.click(`${qCard} [data-slot="ask-options"] [role="option"]`)

      // Wait for the remote run to finish, then test offline resilience ON SESSION with unsent composer input.
      browser.waitForFunction(
        `document.body.textContent.includes('All complete') || document.querySelector('[data-slot="review-strip"]') !== null`,
      )
      browser.click('[data-slot="composer"] textarea')
      browser.fill('[data-slot="composer"] textarea', 'Keep this draft while offline')

      // 4. Drop the tunnel on Session -> offline banner + Not live pill while Session & unsent draft stay mounted.
      writeFileSync(downFile, 'down', 'utf8')
      browser.waitForFunction(`document.querySelector('[data-slot="host-offline-banner"]') !== null`)
      expect(browser.text('[data-slot="host-offline-banner"]')).toContain('Remote Lab')
      expect(browser.text('[data-slot="host-offline-banner"]')).toContain('not live')
      expect(browser.count('[data-slot="host-not-live-pill"]')).toBeGreaterThanOrEqual(1)
      expect(browser.evaluate(`document.querySelector('[data-slot="composer"] textarea')?.value`)).toBe('Keep this draft while offline')

      // Bring tunnel back -> banner clears automatically without a reload and composer text survives.
      rmSync(downFile, { force: true })
      browser.waitForFunction(`document.querySelector('[data-slot="host-offline-banner"]') === null`)
      expect(browser.count('[data-slot="host-not-live-pill"]')).toBe(0)
      expect(browser.evaluate(`document.querySelector('[data-slot="composer"] textarea')?.value`)).toBe('Keep this draft while offline')

      // Open Changes tab to confirm the remote diff (`notes.md`).
      browser.click(`a[href="/h/remote-b/p/${remoteProjectId}/tasks/${runId}/changes"]`)
      browser.waitForFunction(`document.body.textContent.includes('notes.md')`)

      // Real CDP network proof: zero WebSockets and every /api/v1 request under /h/remote-b/
      // either went through /api/v1/hosts/remote-b/ or hit only the 4 main-server endpoints.
      await net.flush()
      expect(net.webSockets).toEqual([])
      expect(net.apiPaths.some((p) => p.startsWith('/api/v1/hosts/remote-b/api/v1/'))).toBe(true)
      const strayMainCalls = net.apiPaths.filter(
        (p) => !p.startsWith('/api/v1/hosts/remote-b/') && !ALLOWED_MAIN_API.has(p),
      )
      expect(strayMainCalls).toEqual([])
      expect(await getJson<unknown[]>(`${mainOrigin}/api/v1/p/${mainProjectId}/runs`)).toEqual([])
      expect((await getJson<Array<{ id: string }>>(`${remoteOrigin}/api/v1/p/${remoteProjectId}/runs`)).map((r) => r.id)).toContain(runId)

      // 5. Unknown host page lists saved hosts and sends nothing to another host.
      browser.goto(`${mainOrigin}/h/no-such-host/p/any/`)
      browser.waitForFunction(`document.querySelector('[data-route="unknown-host"]') !== null`)
      expect(browser.text('[data-route="unknown-host"]')).toContain('isn’t a saved host')
      expect(browser.text('[data-route="unknown-host"]')).toContain('Remote Lab')
      await net.flush()
      expect(net.webSockets).toEqual([])
    })

    // 6. The host cannot preview under its prefix, so the Preview route goes to Session and
    //    replaces its history entry (hearsay-tools/squawk#4695).
    const sessionPath = `/h/remote-b/p/${remoteProjectId}/tasks/${remoteRunId}`
    browser.goto(`${mainOrigin}${sessionPath}/preview`)
    const landed = browser.waitForValue<{ path: string; current: string | null } | null>(`(() => {
      if (location.pathname !== ${JSON.stringify(sessionPath)}) return null
      const current = document.querySelector('[data-slot="run-tabs"] a[aria-current="page"]')
      return current ? { path: location.pathname, current: current.textContent.trim() } : null
    })()`)
    expect(landed).toEqual({ path: sessionPath, current: 'Session' })
    expect(browser.count('[data-slot="run-tabs"] a[href$="/preview"]')).toBe(0)
    // Back reaches step 5's page, not /preview: read without leaving the page (`history.length` stops at 50).
    expect(browser.evaluate('new URL(navigation.entries()[navigation.currentEntry.index - 1].url).pathname')).toBe('/h/no-such-host/p/any/')
  }, 120_000)
})

const panel = '[data-slot="host-plugins"]'
const remoteButton = '#host-remote-b [data-action="host-plugins"]'
const dialog = '[data-slot="plugin-review-dialog"]'
const panelText = (selector: string, text: string) => browser.waitForValue(`document.querySelector('${selector}')?.textContent`,
  value => typeof value === 'string' && value.includes(text))

function grant(command: 'enable' | 'disable') {
  execFileSync(process.execPath, [squawkCli, 'remote-settings', command, '--port', new URL(remoteOrigin).port], { env: remoteEnv, stdio: 'ignore' })
}

async function confirmRemote(version: string) {
  expect(panelText(dialog, `Version${version}`)).toContain('Remote Lab (remote-b)')
  browser.click('[data-slot="plugin-trust"]')
  await clickOperation(browser, remoteOrigin, '[data-action="plugin-change"]')
  expect(panelText('#plugin-operation-status', `Restart Remote Lab (remote-b)`)).toContain(version)
  // The dialog returns focus after success. The separate installed read then
  // mounts the pending-release notice above the tabs, moving the click target.
  browser.waitForFunction(`!document.querySelector('${dialog}')`)
  panelText(`${panel} > [role="status"]`, 'Restart Remote Lab (remote-b)')
}

it('reviews and changes only the selected remote home through the direct package handlers', { timeout: 180_000 }, async () => {
  const local = `${mainOrigin}/api/v1/plugins/installed`
  const before = await getJson(local)
  const listing = '*/api/v1/hosts/remote-b/packages/marketplace*'
  browser.routeJson(listing, marketplace([]))
  browser.goto(`${mainOrigin}/hosts`)
  browser.click(remoteButton)
  expect(panelText(panel, `remote-settings enable --port ${new URL(remoteOrigin).port}`)).toContain('Read only')
  browser.click(remoteButton)
  grant('enable')
  try {
    publishPackage(root, registry, '1.0.0')
    browser.click(remoteButton)
    browser.click(`${panel} [role="tab"]:last-child`)
    browser.click('[data-slot="plugin-direct-source"] button')
    browser.fill('[data-slot="plugin-direct-field"]', NAME)
    await clickOperation(browser, remoteOrigin, '[data-slot="plugin-direct-source"] button[type="submit"]')
    await confirmRemote('1.0.0')
    browser.click(`${panel} [role="tab"]:first-child`)
    panelText(`${panel} [role="tab"][aria-selected="true"]`, 'Installed')
    panelText('[data-plugin="notes"]', 'Version 1.0.0')
    expect(await getJson(local)).toEqual(before)
    publishPackage(root, registry, '1.1.0')
    await clickOperation(browser, remoteOrigin, '[data-action="plugin-update"]')
    await confirmRemote('1.1.0')
    panelText('[data-plugin="notes"]', 'Version 1.1.0')
    expect(await getJson(local)).toEqual(before)
    browser.click('[data-action="plugin-remove"]')
    panelText('[data-slot="plugin-remove-dialog"]', 'Remote Lab (remote-b)')
    await clickOperation(browser, remoteOrigin, '[data-action="plugin-confirm-remove"]')
    panelText('#plugin-operation-status', 'Removed notes.')
    panelText(panel, 'No plugins installed')
    expect(await getJson(local)).toEqual(before)
  } finally {
    grant('disable')
    browser.unroute(listing)
  }
})

import { type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, withHostNetworkTrace, writeFakeSshBinary } from './multi-host.testkit'
import { pathShown } from './route-shown'
import { settleVisual } from './visual-ready'
// fixture-server starts: 2

const remoteOnlySetup = `export default function setup(api) {
  api.registerCockpitScreen({
    id: 'remote-notes', title: 'Remote Notes', route: '/remote-notes',
    entryPath: import.meta.dirname + '/screen.mjs',
    stylePath: import.meta.dirname + '/style.css',
  })
  api.registerCockpitNavigation({
    id: 'remote-notes', scope: 'project', icon: 'file-text', order: 76,
    label: 'Remote Notes', target: { kind: 'page', path: '/remote-notes' },
  })
}`

const remoteOnlyScreen = `import { jsx } from 'react/jsx-runtime'
export default function RemoteNotes() {
  return jsx('div', { id: 'remote-notes-ran', children: 'REMOTE CODE RAN' })
}`

function sharedPluginSetup(hostTag: 'main' | 'remote') {
  return `export default function setup(api) {
  api.registerHttpRoute({
    id: 'shared-notes-whoami', method: 'GET', path: '/api/v1/shared-notes/whoami',
    handle: () => Response.json({ host: ${JSON.stringify(hostTag)} }),
  })
  api.registerCockpitScreen({
    id: 'shared-notes', title: 'Shared Notes', route: '/shared-notes',
    entryPath: import.meta.dirname + '/screen.mjs',
    stylePath: import.meta.dirname + '/style.css',
  })
  api.registerCockpitNavigation({
    id: 'shared-notes', scope: 'project', icon: 'file-text', order: 75,
    label: 'Shared Notes', target: { kind: 'page', path: '/shared-notes' },
  })
}`
}

function sharedPluginScreen(moduleOrigin: 'main' | 'remote') {
  return `import { useEffect, useState } from 'react'
import { jsx } from 'react/jsx-runtime'
import { pluginApiRequest } from '@hearsay-tools/squawk/cockpit-kit'
export default function SharedNotes() {
  const [host, setHost] = useState('loading')
  useEffect(() => {
    let active = true
    void pluginApiRequest('/shared-notes/whoami', { scope: 'workspace' }).then(res => {
      if (active) setHost(res.host)
    })
    return () => { active = false }
  }, [])
  return jsx('section', { id: 'shared-notes', 'data-host': host, children: 'module=${moduleOrigin} data=' + host })
}`
}

function writePlugin(pluginsDir: string, name: string, files: Record<string, string>) {
  const dir = join(pluginsDir, name)
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), content, 'utf8')
  }
}

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let remoteProjectId: string
let browser: AgentBrowser

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-remote-screens-e2e-')))
  const mainRepo = join(root, 'main-repo')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
  const downFile = join(root, 'tunnel-down')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Main Server Project')

  // Remote hosted server with both a shared plugin and a remote-only plugin.
  const remoteEnv = fixtureServeEnv(remoteData, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
  const remoteHome = Home.sandbox(remoteEnv.HSQ_HOME!)
  writePlugin(remoteHome.plugins, 'remote-notes', {
    'index.mjs': remoteOnlySetup,
    'screen.mjs': remoteOnlyScreen,
    'style.css': '@layer components { #remote-notes-ran { padding: 31px } }',
  })
  writePlugin(remoteHome.plugins, 'shared-notes', {
    'index.mjs': sharedPluginSetup('remote'),
    'screen.mjs': sharedPluginScreen('remote'),
    'style.css': '@layer components { #shared-notes { padding: 99px } }',
  })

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

  // Main server with only the shared plugin (no remote-notes).
  const mainEnv = fixtureServeEnv(mainRepo, { HSQ_AUTONAME: '0' })
  mainEnv.PATH = `${fakeBinDir}:${mainEnv.PATH ?? ''}`
  const mainHome = Home.sandbox(mainEnv.HSQ_HOME!)
  writePlugin(mainHome.plugins, 'shared-notes', {
    'index.mjs': sharedPluginSetup('main'),
    'screen.mjs': sharedPluginScreen('main'),
    'style.css': '@layer components { #shared-notes { padding: 19px } }',
  })
  mainServer = spawnFixtureServer([squawkCli, 'serve', '--repo', mainRepo, '--port', '0', '--no-open'], {
    env: mainEnv,
    stdio: 'ignore',
  })
  mainOrigin = await waitForFixtureServer(mainServer)

  const addHost = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab', sshAlias: 'remote-b-ssh', port: remotePort }),
  })
  expect(addHost.status).toBe(201)
  await waitForHostState(mainOrigin, 'remote-b', 'connected')

  browser = AgentBrowser.open(`e2e-remote-screens-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('remote host plugin screens (hearsay-tools/squawk#5446)', () => {
  it('loads shared and bundled screens only from the main server, shows a notice for remote-only screens, and refuses gateway screen asset paths', async () => {
    const remotePrefix = `/h/remote-b/p/${remoteProjectId}`

    await withHostNetworkTrace(browser, async (net) => {
      browser.goto(`${mainOrigin}${remotePrefix}/`)
      browser.waitForFunction(`document.querySelector('[data-slot="view-tabs"] a[aria-label="Reports"]') !== null`)

      // 1. Reports loads its module from main and reads data from remote-b.
      browser.click('[data-slot="view-tabs"] a[aria-label="Reports"]')
      settleVisual(browser, '[data-route="reports"]', { idle: true })
      expect(browser.text('[data-route="reports"]')).toContain('Reports')

      // 2. Automations loads its module from main and reads data from remote-b.
      browser.click('[data-slot="view-tabs"] a[aria-label="Automations"]')
      settleVisual(browser, '[data-route="automations"]', { idle: true })
      expect(browser.text('[data-route="automations"]')).toContain('Automations')

      // 3. Shared host-folder plugin uses main's module & stylesheet with remote-b's data.
      browser.click('[data-slot="view-tabs"] a[aria-label="Shared Notes"]')
      settleVisual(browser, '#shared-notes[data-host="remote"]', { idle: true })
      expect(browser.text('#shared-notes')).toBe('module=main data=remote')
      expect(browser.evaluate(`getComputedStyle(document.querySelector('#shared-notes')).paddingTop`)).toBe('19px')

      // 4. Remote-only plugin shows the notice and never loads code or CSS.
      browser.click('[data-slot="view-tabs"] a[aria-label="Remote Notes"]')
      settleVisual(browser, '[data-slot="plugin-screen-remote-notice"]', { idle: true })
      expect(browser.text('[data-slot="plugin-screen-remote-notice"]')).toContain('Remote Notes isn’t available on remote hosts')
      expect(browser.text('[data-slot="plugin-screen-remote-notice"]')).toContain('The cockpit loads screen code only from the main server.')
      expect(browser.count('#remote-notes-ran')).toBe(0)

      // Mobile viewport check on the notice: readable, no horizontal overflow, >= 44px Back to tasks target.
      browser.setViewport(360, 640)
      settleVisual(browser, '[data-slot="plugin-screen-remote-notice"]', { idle: true })
      const mobileMetrics = browser.waitForValue<{ overflow: boolean; backHeight: number } | null>(`(() => {
        const back = document.querySelector('[data-slot="plugin-screen-remote-notice"] a')
        if (!back) return null
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          backHeight: back.getBoundingClientRect().height,
        }
      })()`)
      expect(mobileMetrics).not.toBeNull()
      expect(mobileMetrics!.overflow).toBe(false)
      expect(mobileMetrics!.backHeight).toBeGreaterThanOrEqual(44)

      browser.click('[data-slot="plugin-screen-remote-notice"] a')
      pathShown(browser, `${remotePrefix}/needs-you`)

      // Network proof: zero screen assets requested through the host gateway and zero for remote-notes.
      await net.flush()
      const gatewayScreenRequests = net.apiPaths.filter(p => p.startsWith('/api/v1/hosts/remote-b/api/v1/cockpit/screens/'))
      expect(gatewayScreenRequests).toEqual([])
      const remoteOnlyScreenRequests = net.apiPaths.filter(p => p.includes('/cockpit/screens/remote-notes/'))
      expect(remoteOnlyScreenRequests).toEqual([])

      expect(net.apiPaths).toContain('/api/v1/cockpit/screens/reports/entry.mjs')
      expect(net.apiPaths).toContain('/api/v1/cockpit/screens/automations/entry.mjs')
      expect(net.apiPaths).toContain('/api/v1/cockpit/screens/shared-notes/entry.mjs')
      expect(net.apiPaths).toContain(`/api/v1/hosts/remote-b/api/v1/p/${remoteProjectId}/reports`)
      expect(net.apiPaths).toContain(`/api/v1/hosts/remote-b/api/v1/p/${remoteProjectId}/automations`)
      expect(net.apiPaths).toContain('/api/v1/hosts/remote-b/api/v1/shared-notes/whoami')
    })

    // 5. Host gateway directly refuses /api/v1/cockpit/screens/ paths with 404.
    for (const assetPath of [
      '/api/v1/hosts/remote-b/api/v1/cockpit/screens/remote-notes/entry.mjs',
      '/api/v1/hosts/remote-b/api/v1/cockpit/screens/remote-notes/style.css',
      '/api/v1/hosts/remote-b/api/v1/cockpit/screens/reports/entry.mjs',
    ]) {
      const res = await fetch(`${mainOrigin}${assetPath}`)
      expect(res.status, assetPath).toBe(404)
    }
  }, 120_000)
})

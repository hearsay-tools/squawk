import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { componentFixture, installComponents, writeSettingsPlugin } from './component-places.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, withHostNetworkTrace, writeFakeSshBinary } from './multi-host.testkit'
import { spawnViteFixture, stopViteFixture, viteFixturePath, waitForViteFixture } from './vite-fixture'
import { settleVisual } from './visual-ready'
// fixture-server starts: 2

let vite: ChildProcess
let root: string
let main: ChildProcess
let remote: ChildProcess
let origin: string
let remoteOrigin: string
let project: string
let browser: AgentBrowser

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'settings-places-')))
  const repo = join(root, 'main')
  const data = join(root, 'remote')
  const bin = join(root, 'bin')
  const config = join(root, 'ssh.json')
  mkdirSync(repo)
  mkdirSync(data)
  initFixtureGitRepo(repo, 'Main')
  const env = fixtureServeEnv(data, { HSQ_REMOTE: '1' })
  writeSettingsPlugin(Home.sandbox(env.HSQ_HOME!).plugins)
  installComponents(Home.sandbox(env.HSQ_HOME!).plugins, 'remote')
  const remoteRepo = join(env.HOME!, 'projects', 'sample')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Sample')
  remote = spawnFixtureServer([squawkCli, 'serve', '--repo', remoteRepo, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  remoteOrigin = await waitForFixtureServer(remote)
  project = await bootProjectId(remoteOrigin)
  const port = Number(new URL(remoteOrigin).port)
  const identity = await getJson<{ installId: string; version: string }>(`${remoteOrigin}/api/v1/workspace/identity`)
  writeFileSync(config, JSON.stringify({ remotePort: port, remotePid: remote.pid, remoteInstallId: identity.installId,
    remoteVersion: identity.version, remoteHome: env.HSQ_HOME, downFile: join(root, 'down') }))
  writeFakeSshBinary(bin, config)
  const local = fixtureServeEnv(repo)
  installComponents(Home.sandbox(local.HSQ_HOME!).plugins, 'main')
  local.PATH = `${bin}:${local.PATH}`
  main = spawnFixtureServer([squawkCli, 'serve', '--repo', repo, '--port', '0', '--no-open'], { env: local, stdio: 'ignore' })
  origin = await waitForFixtureServer(main)
  const added = await fetch(`${origin}/api/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab', sshAlias: 'remote-b-ssh', port }) })
  expect(added.status).toBe(201)
  await waitForHostState(origin, 'remote-b', 'connected')
  browser = AgentBrowser.open(`e2e-settings-places-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  browser?.close()
  await stopViteFixture(vite)
  await stopFixtureServer(main)
  await stopFixtureServer(remote)
  if (root) rmSync(root, { recursive: true, force: true })
})

const toggle = '[role="switch"][aria-label="Request reviews"]'
const count = '.settings-panel input[type="number"]'

it('saves project drafts directly and through the gateway with no plugin assets, and enforces the global grant', async () => {
  const path = `/p/${project}/settings/review-options`
  browser.goto(remoteOrigin + path)
  settleVisual(browser, toggle)
  browser.fill(count, '5')
  browser.click('[data-action="settings-save"]')
  browser.waitForFunction(`document.querySelector('[data-slot="settings-save-status"][data-state="saved"]') !== null`)
  await withHostNetworkTrace(browser, async net => {
    browser.goto(`${origin}/h/remote-b${path}`)
    expect(browser.waitForValue(`document.querySelector('${count}')?.value`)).toBe('5')
    browser.click(toggle)
    browser.waitForFunction(`document.querySelector('[data-slot="settings-saved-cue"]')?.textContent === 'Saved'`)
    browser.goto(`${origin}/h/remote-b${path}`)
    settleVisual(browser, `${toggle}[aria-checked="true"]`)
    browser.click('[data-slot="settings-sidebar"] [data-section="review-policy"]')
    settleVisual(browser, `${toggle}:disabled`)
    expect(browser.text('.settings-panel')).toContain('remote-settings enable')
    await net.flush()
    const gateway = '/api/v1/hosts/remote-b/api/v1'
    expect(net.apiPaths).toContain(`${gateway}/p/${project}/review-options`)
    expect(net.apiPaths).toContain(`${gateway}/p/${project}/review-options/save`)
    expect(net.apiPaths.filter(p => p.startsWith(`${gateway}/cockpit/`))).toEqual([])
    expect((await fetch(`${origin}${gateway}/review-policy/save`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"values":{"enabled":true}}' })).status).toBe(409)
  })
}, 90_000)

it('omits absent sections and shows Not found for their direct URLs', async () => {
  const id = await bootProjectId(origin)
  browser.goto(`${origin}/p/${id}/settings`)
  settleVisual(browser, '[data-slot="settings-sidebar"] [data-section="worktrees"]')
  expect(browser.count('[data-section="review-options"], [data-section="review-policy"]')).toBe(0)
  for (const path of [`/p/${id}/settings/review-options`, '/settings/global/review-policy']) {
    browser.goto(origin + path)
    settleVisual(browser, '[data-route="not-found"]')
  }
}, 60_000)

it('mounts data and component fields in General and scopes component sections on the remote host', async () => {
  const host = `${origin}/h/remote-b`
  const general = `${host}/p/${project}/settings`
  const note = 'input[placeholder="Review note"]'
  await withHostNetworkTrace(browser, async net => {
    browser.goto(general)
    settleVisual(browser, '#notes[data-origin="remote"]')
    expect(browser.text('#notes')).toContain(`${project} · module=main data=remote`)
    settleVisual(browser, '[data-slot="project-webhooks"]')
    browser.fill(note, 'remember')
    browser.click('[data-action="settings-save"]')
    browser.waitForFunction(`document.querySelector('[data-slot="settings-save-status"][data-state="saved"]') !== null`)
    browser.goto(general)
    expect(browser.waitForValue(`document.querySelector('${note}')?.value || null`)).toBe('remember')
    for (const [url, id] of [[`${general}/project-notes`, project], [`${host}/settings/global/global-notes`, 'null']] as const) {
      browser.goto(url)
      settleVisual(browser, '#notes[data-origin="remote"]')
      expect(browser.text('#notes')).toContain(`${id} · module=main data=remote`)
    }
    expect(browser.text('.settings-panel')).toContain('remote-settings enable')
    await net.flush()
    expect(net.apiPaths.filter(path => path.includes('/hosts/remote-b/api/v1/cockpit/components/'))).toEqual([])
  })
}, 90_000)

it('loads a host-folder component, retries locally and uses main code with remote data', async () => {
  vi.stubEnv('HSQ_API_PORT', new URL(origin).port)
  const name = 'component-places'
  vite = spawnViteFixture({ ...componentFixture, name })
  const url = await waitForViteFixture(vite) + viteFixturePath({ name })
  browser.setViewport(360, 640)
  browser.goto(`${url}?fail`)
  const retry = '[role="alert"] button'
  browser.waitForFunction(`document.querySelector('${retry}')?.textContent === 'Retry'`)
  expect(browser.evaluate(`document.querySelector('${retry}').getBoundingClientRect().height`)).toBeGreaterThanOrEqual(44)
  expect(browser.text('[role="alert"]')).toContain('Could not load Notes')
  expect(browser.evaluate('document.body.dataset.loadedModule')).toBe('main')
  browser.click(retry)
  browser.waitForFunction(`document.querySelector('#notes')?.dataset.origin === 'main'`)
  expect(browser.text('#notes')).toBe('demo · module=main data=main')
  expect(browser.evaluate(`document.querySelector('#frame-private').childElementCount`)).toBe(0)
  browser.setViewport(1440, 900)
  await withHostNetworkTrace(browser, async net => {
    browser.goto(`${url}?remote`)
    browser.waitForFunction(`document.querySelector('#notes')?.dataset.origin === 'remote'`)
    expect(browser.text('#notes')).toBe('demo · module=main data=remote')
    expect(browser.evaluate(`getComputedStyle(document.querySelector('#notes')).paddingTop`)).toBe('19px')
    expect(browser.text('[data-slot="plugin-component-remote-notice"]')).toContain('Private notes')
    await net.flush()
    expect(net.apiPaths.filter(path => path.includes('/cockpit/components/')).sort()).toEqual([
      '/api/v1/cockpit/components/notes/entry.mjs', '/api/v1/cockpit/components/notes/style.css',
    ])
    expect(net.apiPaths).toContain('/api/v1/hosts/remote-b/api/v1/notes-origin')
  })
  expect((await fetch(`${origin}/api/v1/hosts/remote-b/api/v1/cockpit/components/notes/entry.mjs`)).status).toBe(404)
}, 120_000)

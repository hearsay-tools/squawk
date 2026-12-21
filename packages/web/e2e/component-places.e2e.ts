import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { installReviewPlaces } from './component-places-plugin.testkit'
import { dismissWithEscape } from './contrast'
import { seedRuns } from './seed-runs'
import { seedTranscript } from './seed-transcript'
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
  installReviewPlaces(Home.sandbox(env.HSQ_HOME!).plugins, 'remote')
  const remoteRepo = join(env.HOME!, 'projects', 'sample')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Sample')
  seedRuns(remoteRepo, ['direct', 'gateway'].map(id => ({ id, status: RUN_STATUS.review, title: 'Review ' + id })))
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
  installReviewPlaces(Home.sandbox(local.HSQ_HOME!).plugins, 'main')
  seedRuns(repo, [{ id: 'absent', status: RUN_STATUS.review }])
  mkdirSync(join(repo, '.ai/squawk/runs'), { recursive: true })
  const seededAt = Date.now()
  seedTranscript(join(repo, '.ai/squawk/runs/absent.ndjson'), [
    { seq: 1, ts: new Date(seededAt - 2_000).toISOString(), type: 'review.approved', note: 'Checked absent' },
    { seq: 2, ts: new Date(seededAt - 1_000).toISOString(), type: 'cockpit.note', tone: 'dim', text: 'Control transcript note' },
  ].map(event => JSON.stringify(event)).join('\n') + '\n')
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

const trigger = '[aria-label="Run actions"]'
const frame = '[data-slot="plugin-task-dialog"]'
const badge = '[data-slot="run-title-row"] [data-slot="review-badge"]'
const mark = (id: string) => `[data-slot="task-row"][data-run-id="${id}"] [data-slot="task-row-review"]`
const option = '[data-slot="review-toggle"]'
const artifacts = join(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/component-places')

// Observe attempts (not just responses), including the first navigation and failed imports.
async function tracePlaces(work: (flush: () => Promise<void>) => void | Promise<void>) {
  return browser.withOwnPage(async ({ sessionId }, request, subscribe) => {
    const urls: URL[] = []
    const errors: string[] = []
    const starts: string[] = []
    const off = subscribe(event => {
      if (event.sessionId !== sessionId) return
      const { method, params } = event
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.text)
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(JSON.stringify(params.args))
      if (method !== 'Network.requestWillBeSent') return
      const url = new URL(params.request.url)
      urls.push(url)
      if (params.request.method === 'POST' && url.pathname.endsWith('/runs')) starts.push(params.request.postData)
    })
    try {
      await request('Network.enable', {}, sessionId)
      await request('Runtime.enable', {}, sessionId)
      const flush = async () => { await request('Runtime.evaluate', { expression: '0' }, sessionId) }
      await work(flush)
      await flush()
      expect(errors).toEqual([])
      return { urls, starts }
    } finally {
      off()
    }
  })
}

function checkReviewState(host: 'main' | 'remote', subject: string, state: string) {
  const target = `#review-state[data-state="${state}"]`
  settleVisual(browser, target)
  expect(browser.text(target)).toBe(`${subject}: reviews ${state} (${host})`)
  expect(browser.evaluate(`getComputedStyle(document.querySelector('${target}')).paddingTop`)).toBe(host === 'main' ? '12px' : '16px')
}

function saveReviewSetting(base: string) {
  browser.goto(`${base}/settings/review-setup`)
  const enable = '[role="switch"][aria-label="Enable reviews"]'
  settleVisual(browser, enable)
  const state = browser.count(`${enable}[aria-checked="true"]`) ? 'off' : 'on'
  browser.click(enable)
  browser.waitForFunction(`document.querySelector('[data-slot="settings-saved-cue"]')?.textContent === 'Saved'`)
  return state
}

function openOptions(base: string) {
  browser.goto(`${base}/new`)
  const details = '[data-slot="execution-options"]'
  settleVisual(browser, details, { idle: true })
  if (!browser.count(`${details}[open]`)) browser.click(`${details} > summary`)
  settleVisual(browser, '[data-slot="worktree-toggle"]', { idle: true })
}

it.each(['direct', 'gateway'] as const)('uses the host-folder review plugin across all places: %s', async id => {
  const gateway = id === 'gateway'
  const server = gateway ? origin : remoteOrigin
  const base = `${server}${gateway ? '/h/remote-b' : ''}/p/${project}`
  const api = `${gateway ? '/api/v1/hosts/remote-b' : ''}/api/v1`
  const host = gateway ? 'main' : 'remote'
  const { urls, starts } = await tracePlaces(async flush => {
    const state = saveReviewSetting(base)
    browser.goto(`${base}/settings`)
    checkReviewState(host, 'Project', state)
    browser.screenshotElement('#review-state', join(artifacts, `${id}-field.png`))
    await flush()
    browser.goto(`${base}/tasks/${id}`)
    settleVisual(browser, mark(id))
    settleVisual(browser, badge)
    expect(browser.count(`${badge}[aria-label="Under review"]`)).toBe(1)
    browser.click(trigger)
    browser.click('[data-action="approve"]')
    browser.waitForFunction(`document.querySelector('[data-slot="run-title-row"]')?.textContent.includes('Approved ${id}')`)
    browser.waitForFunction(`document.querySelector('[data-route="task-thread"]')?.textContent.includes('Review approved by plugin — Checked ${id}')`)
    browser.waitForFunction(`!document.querySelector('[data-slot="run-actions-menu"]') && getComputedStyle(document.body).pointerEvents !== 'none'`)
    settleVisual(browser, trigger, { idle: true })
    await flush()
    expect(browser.evaluate(`performance.getEntriesByType('resource').filter(r => r.name.includes('/cockpit/components/')).length`)).toBe(0)
    browser.click(trigger)
    browser.click('[data-action="review-dialog"]')
    settleVisual(browser, `${frame} #review-state`)
    checkReviewState(host, id, state)
    browser.screenshot(join(artifacts, `${id}-dialog.png`))
    dismissWithEscape(browser, { content: frame, focus: trigger })
    if (gateway) {
      browser.click(trigger)
      browser.click('[data-action="private-review"]')
      const notice = `${frame} [data-slot="plugin-component-remote-notice"]`
      settleVisual(browser, notice)
      expect(browser.text(notice)).toContain('Private review is only installed on the remote host')
      browser.screenshot(join(artifacts, 'notice.png'))
      dismissWithEscape(browser, { content: frame, focus: trigger })
    }
    await flush()
    openOptions(base)
    browser.click(option)
    settleVisual(browser, `${option}[aria-checked="true"]`)
    browser.screenshotElement(option, join(artifacts, `${id}-option.png`))
    browser.fill('[data-slot="composer"] textarea', 'Check the review option')
    browser.click('[aria-label="Start task"]')
    settleVisual(browser, '[data-route="task-thread"]')
  })
  expect(starts).toHaveLength(1)
  expect(JSON.parse(starts[0]!)).toMatchObject({ pluginOptions: { review: true } })
  const paths = urls.map(url => url.pathname)
  expect(paths).toContain(`${api}/p/${project}/review-state/save`)
  expect(paths.filter(path => path.includes('/cockpit-actions/'))).toEqual([`${api}/p/${project}/runs/${id}/cockpit-actions/approve`])
  const assets = urls.filter(url => url.pathname.includes('/cockpit/components/'))
  expect(assets.filter(url => url.origin !== server || !url.pathname.startsWith('/api/v1/cockpit/components/'))).toEqual([])
  expect(assets.some(url => url.pathname.includes('/private-review/'))).toBe(false)
  for (const component of ['review-field', 'review-dialog']) {
    for (const asset of ['entry.mjs', 'style.css']) expect(paths).toContain(`/api/v1/cockpit/components/${component}/${asset}`)
  }
}, 120_000)

it('keeps every review place absent on main without the host-folder plugin', async () => {
  const base = `${origin}/p/${await bootProjectId(origin)}`
  const { urls } = await tracePlaces(async flush => {
    browser.goto(`${base}/settings`)
    settleVisual(browser, '[data-slot="project-general"]', { idle: true })
    expect(browser.count('[data-section="review-setup"], #review-state')).toBe(0)
    await flush()
    browser.goto(`${base}/settings/review-setup`)
    settleVisual(browser, '[data-route="not-found"]')
    openOptions(base)
    expect(browser.count(option)).toBe(0)
    await flush()
    browser.goto(`${base}/tasks/absent`)
    browser.waitForFunction(`document.querySelector('[data-route="task-thread"]')?.textContent.includes('Control transcript note')`)
    settleVisual(browser, '[data-slot="task-row"][data-run-id="absent"]', { idle: true })
    browser.click(trigger)
    settleVisual(browser, '[data-slot="run-actions-menu"]', { idle: true })
    browser.screenshot(join(artifacts, 'absent.png'))
    expect(browser.text('[data-route="task-thread"]')).not.toContain('Review approved by plugin')
    expect(browser.count(`${badge}, ${mark('absent')}, ${frame}, [data-action="approve"], [data-action="review-dialog"], [data-action="private-review"]`)).toBe(0)
  })
  expect(urls.filter(url => /\/cockpit\/components\/(?:review-|private-review)|\/review-state/.test(url.pathname))).toEqual([])
}, 90_000)

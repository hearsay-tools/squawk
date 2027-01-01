import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { healthResponseSchema } from '@open-mercato/cezar-api-client/contract/health'
import { NOW } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { GROUND_SHEET, openGroundSheet } from './phone-sheets.testkit'
import { pollFor } from './poll'
import { seedRuns } from './seed-runs'
import { openSessionActivity, openSessionActivityRow } from './session-activity'
import { settleVisual } from './visual-ready'
import { currentStation, goToGround, groundItem, navigationLabels, openGroundMenu, waitForHealth } from './desktop-bar.testkit'
// fixture-server starts: 1

const runId = randomUUID()
const workflow = '[data-slot="run-activity-workflow"]'
let root: string, repo: string, env: NodeJS.ProcessEnv, browser: AgentBrowser
let server: ChildProcess | undefined

beforeAll(() => {
  browser = AgentBrowser.open(`cockpit-items-${process.pid}`)
  browser.setViewport(1440, 900)
})
afterAll(() => browser?.close())

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-cockpit-items-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  env = fixtureServeEnv(repo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  const home = Home.sandbox(env.HSQ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: 'demo', root: repo }] })))
  // Only a contributed line can make Workflow appear on this task.
  seedRuns(repo, [{
    id: runId, workflow: '', steps: [],
    automationTrigger: {
      automationId: 'nightly', automationRevision: 1, receiptId: 'nightly:schedule:x',
      trigger: 'schedule', occurrenceAt: NOW,
    },
  }])
})

afterEach(async () => {
  await stopFixtureServer(server)
  server = undefined
  if (root) rmSync(root, { recursive: true, force: true })
})

async function start(cli: string, origin?: string) {
  const port = origin ? new URL(origin).port : '0'
  server = spawnFixtureServer([cli, 'serve', '--repo', repo, '--port', port, '--no-open'], { env })
  const base = await waitForFixtureServer(server, origin ? { expectedOrigin: origin } : {})
  const project = `${base}/p/${await bootProjectId(base)}`
  browser.goto(`${project}/`)
  settleVisual(browser, currentStation('needs-you'), { idle: true })
  waitForHealth(browser)
  return { base, project }
}

/** The stations, then the labels of the project and workspace groups of Ground. */
const desktopNav = (project: string[]) => ({ stations: ['needs-you', 'working', 'finished'], ground: [project, ['Tools', 'Hosts', 'Global settings']] })

it.each(['default', 'disabled'])('keeps desktop, phone and automation history consistent: %s', async mode => {
  const enabled = mode === 'default'
  if (!enabled) env.HSQ_AUTOMATIONS = '0'
  const { project } = await start(squawkCli)
  const automation = enabled ? ['Automations'] : []
  expect(navigationLabels(browser)).toEqual(desktopNav(['Git', ...automation, 'Skills', 'Workflows', 'Reports', 'Settings']))

  browser.setViewport(390, 844)
  openGroundSheet(browser)
  expect(browser.waitForValue(`['/working', '/finished'].map(tab => document.querySelectorAll('[data-slot="mobile-tab-bar"] a[data-tab="' + tab + '"]').length)`)).toEqual([1, 1])
  expect(browser.evaluate(`[...document.querySelectorAll('${GROUND_SHEET} [data-slot="ground-group"] a')].map(a => a.textContent.trim())`))
    .toEqual(['Git', ...automation, 'Skills', 'Workflows', 'Reports', 'Settings', 'Tools', 'Hosts', 'Global settings'])

  browser.setViewport(1440, 900)
  browser.goto(`${project}/tasks/${runId}`)
  openSessionActivityRow(browser, 'workflow')
  settleVisual(browser, workflow, { idle: true })
  expect(browser.text(`${workflow} > button`)).toContain('1 plugin line')
  expect(browser.text(workflow)).toMatch(/Launched by\s+Automation/)
  expect(browser.count(`${workflow} a`)).toBe(enabled ? 1 : 0)
  if (enabled) expect(browser.count(`${workflow} a[href$="/automations/nightly/log"]`)).toBe(1)
}, 90_000)

const notesPlugin = `export default function setup(api) {
  api.registerHttpRoute({ id: 'notes', method: 'GET', path: '/api/v1/notes',
    handle: () => new Response('Notes from the host') })
  api.registerCockpitNavigation({ id: 'notes', scope: 'project', icon: 'notes', order: 75,
    label: 'Notes', target: { kind: 'route', path: '/api/v1/notes' } })
  api.registerCockpitTaskLine({ id: 'notes-line', render: run => ({ text: 'Notes available' }) })
}`

function hostFixture() {
  const dist = dirname(squawkCli)
  const bundledFeaturesDir = join(root, 'empty-features')
  const pluginsDir = join(root, 'plugins')
  mkdirSync(bundledFeaturesDir)
  mkdirSync(join(pluginsDir, 'notes'), { recursive: true })
  writeFileSync(join(pluginsDir, 'notes/index.mjs'), notesPlugin)
  cpSync(join(dist, 'features/reports'), join(pluginsDir, 'reports'), { recursive: true })
  const cli = join(root, 'serve-host.mjs')
  writeFileSync(cli, `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(dist, 'boot.js')).href)}
    await bootRuntime(${JSON.stringify({ bundledFeaturesDir, pluginsDir })})
    await import(${JSON.stringify(pathToFileURL(squawkCli).href)})`)
  return { cli, pluginsDir }
}

async function followNotes(base: string) {
  const link = groundItem('/api/v1/notes')
  openGroundMenu(browser)
  const destination = browser.waitForValue<string>(`document.querySelector('${link}')?.href`)
  const url = new URL(destination)
  expect(url.origin + url.pathname).toBe(`${base}/api/v1/notes`)
  const original = browser.url()
  await browser.withCdp(async request => {
    type Page = { type: string; url: string; targetId: string }
    const pageAt = async (url: string): Promise<Page | undefined> => (await request('Target.getTargets')).targetInfos
      .find((target: Page) => target.type === 'page' && target.url === url)
    const cockpit = await pageAt(original)
    if (!cockpit) throw new Error(`Missing cockpit tab: ${original}`)
    browser.click(link)
    const notes = await pollFor<Page>(() => pageAt(destination), () => 'Notes did not open on the owning host')
    expect(notes.targetId).not.toBe(cockpit.targetId)
    try {
      browser.switchTab(notes.targetId)
      browser.waitForFunction(`document.body.innerText.includes('Notes from the host')`)
      expect(browser.evaluate('window.opener === null')).toBe(true)
    } finally {
      browser.switchTab(cockpit.targetId)
      await request('Target.closeTarget', { targetId: notes.targetId })
    }
    expect(browser.url()).toBe(original)
  })
}

it('opens host Reports and Notes, then loses both links and the task line after removal and restart', async () => {
  const { cli, pluginsDir } = hostFixture()
  const { base, project } = await start(cli)
  const { plugins } = healthResponseSchema.parse(await (await fetch(`${base}/api/v1/health`)).json())
  expect(plugins.failed).toEqual([])
  expect(plugins.loaded.filter(p => p.name === 'reports' || p.name === 'notes')).toEqual([
    expect.objectContaining({ name: 'notes', source: 'host' }),
    expect.objectContaining({ name: 'reports', source: 'host' }),
  ])
  goToGround(browser, '/reports')
  browser.waitForFunction(`document.querySelector('[data-slot="reports-list"]')?.innerText.includes('No published reports yet')`)
  await followNotes(base)
  const task = `${project}/tasks/${runId}`
  browser.goto(task)
  openSessionActivityRow(browser, 'workflow')
  settleVisual(browser, workflow, { idle: true })
  const text = browser.text(workflow)
  expect(text).toContain('Notes available')
  expect(text).not.toContain('Launched by')

  browser.goto('about:blank')
  await stopFixtureServer(server)
  rmSync(pluginsDir, { recursive: true })
  mkdirSync(pluginsDir)
  await start(cli, base)
  expect(navigationLabels(browser)).toEqual(desktopNav(['Git', 'Skills', 'Workflows', 'Settings']))
  browser.goto(task)
  openSessionActivity(browser)
  settleVisual(browser, '[data-slot="run-activity-dock"]', { idle: true })
  expect(browser.count(workflow)).toBe(0)
  expect(browser.text('[data-slot="run-activity-dock"]')).not.toContain('Notes available')
}, 120_000)

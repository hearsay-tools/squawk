// real-clock: the seeded automationTrigger needs an ISO occurrenceAt timestamp; no assertion depends on the clock.
import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, withHostNetworkTrace, writeFakeSshBinary } from './multi-host.testkit'
import { pathShown, searchShown } from './route-shown'
import { seedRuns } from './seed-runs'
import { settleVisual } from './visual-ready'
import { listRow, TASK_LIST } from './desktop-bar.testkit'
// fixture-server starts: 2

const QA_LOCAL_ID = '11111111-1111-4111-8111-000000000001'
const PLAIN_LOCAL_ID = '22222222-2222-4222-8222-000000000001'
const AUTO_LOCAL_ID = '33333333-3333-4333-8333-000000000001'
const QA_REMOTE_ID = '11111111-1111-4111-8111-000000000002'
const PLAIN_REMOTE_ID = '22222222-2222-4222-8222-000000000002'

const archiveId = (id: string) => id.replace('-00000000000', '-10000000000')
const archivedRow = (id: string) => `[data-slot="task-status-group"] [data-run-id="${archiveId(id)}"]`
const archivedBadge = (id: string) => `${archivedRow(id)} [data-slot="task-row-label"][data-label-id="qa-badge"]`

function archivedExamples(qa: string, plain: string) {
  return [qa, plain].map(id => ({ id: archiveId(id), title: id === qa ? 'QA history' : 'Plain history', archived: true, status: RUN_STATUS.done }))
}

const QA_PLACES_PLUGIN = `import { artifactIndex } from '@hearsay-tools/squawk/plugin/feature'

export default function setup(api) {
  api.registerCockpitTaskFilter({
    id: 'qa-flagged',
    label: 'QA Flagged',
    emptyText: 'No QA flagged tasks.',
    order: 20,
    matches: (run) => run.id.startsWith('11111111-'),
  })

  api.registerCockpitTaskRowLabel({
    id: 'qa-badge',
    order: 20,
    prepare: () => (run) => run.id.startsWith('11111111-')
      ? { text: 'QA Ready', icon: 'zap', title: 'QA Ready task', sidebarMark: true, searchText: 'qa-ready-tag' }
      : null,
  })

  api.registerCockpitTaskTab({
    id: 'qa-briefs',
    order: 5,
    icon: 'file-text',
    tabs: async (project, run) => {
      if (!run.id.startsWith('11111111-') || project.store.unavailable) return []
      const files = await artifactIndex(project.store).list()
      const brief = files.find((file) => file.runId === run.id && file.name.endsWith('.html'))
      if (!brief) return []
      return [{ id: 'qa-brief', title: 'QA Brief', target: { kind: 'artifact', artifactId: brief.id } }]
    },
  })
}
`

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/embedded-cockpit-places')

function writeHostPlugin(pluginsDir: string): string {
  const dir = join(pluginsDir, 'qa-places')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), QA_PLACES_PLUGIN, 'utf8')
  return dir
}

function writeServeWithoutAutomationsWrapper(rootDir: string, pluginsDir: string): string {
  const distDir = dirname(squawkCli)
  const featuresSrc = join(distDir, 'features')
  const bundledFeaturesDir = join(rootDir, 'bundled-features-no-automations')
  mkdirSync(bundledFeaturesDir, { recursive: true })
  for (const entry of readdirSync(featuresSrc, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'automations') continue
    const targetDir = join(bundledFeaturesDir, entry.name)
    mkdirSync(targetDir, { recursive: true })
    // Re-export the built feature from dist so relative imports (e.g. ../../workflows/...)
    // resolve inside dist while preserving real directories for bundledFeatureFolders().
    writeFileSync(
      join(targetDir, 'index.mjs'),
      `export { default } from ${JSON.stringify(pathToFileURL(join(featuresSrc, entry.name, 'index.js')).href)};\n`,
      'utf8',
    )
  }
  const wrapper = join(rootDir, 'serve-without-automations.mjs')
  writeFileSync(
    wrapper,
    `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(distDir, 'boot.js')).href)};\n`
      + `await bootRuntime(${JSON.stringify({ bundledFeaturesDir, pluginsDir })});\n`
      + `await import(${JSON.stringify(pathToFileURL(squawkCli).href)});\n`,
    'utf8',
  )
  return wrapper
}

function publishBrief(
  rootDir: string,
  repo: string,
  env: NodeJS.ProcessEnv,
  projectId: string,
  runId: string,
  heading: string,
): string {
  const runsDir = join(repo, '.ai/squawk/runs')
  mkdirSync(runsDir, { recursive: true })
  const source = join(rootDir, `${runId}-brief.html`)
  writeFileSync(source, `<title>Fixture Brief</title><h1>${heading}</h1>`, 'utf8')
  const { id } = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...env,
      HSQ_PROJECT_ID: projectId,
      HSQ_TASK_ID: runId,
      HSQ_ARTIFACTS_DIR: join(runsDir, `${runId}-artifacts`),
    },
  })) as { id: string }
  return id
}

function tabByTitleSelector(title: string): string {
  return `(() => [...document.querySelectorAll('[data-slot="plugin-tab"]')].find(el => el.querySelector('[data-slot="plugin-tab-title"]')?.textContent?.trim() === ${JSON.stringify(title)}) ?? null)()`
}

let root: string
let mainRepo: string
let mainEnv: NodeJS.ProcessEnv
let mainServeWrapper: string
let mainPluginDir: string
let mainServer: ChildProcess | undefined
let remoteServer: ChildProcess | undefined
let mainOrigin: string
let mainProjectId: string
let localArtifactId: string
let remoteProjectId: string
let remotePort: number
let remoteArtifactId: string
let browser: AgentBrowser

async function startMainServer(origin?: string): Promise<string> {
  const port = origin ? new URL(origin).port : '0'
  mainServer = spawnFixtureServer([mainServeWrapper, 'serve', '--repo', mainRepo, '--port', port, '--no-open'], {
    env: mainEnv,
    stdio: 'ignore',
  })
  return await waitForFixtureServer(mainServer, origin ? { expectedOrigin: origin } : {})
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-embedded-places-e2e-')))
  mkdirSync(artifactsDir, { recursive: true })
  mainRepo = join(root, 'main-repo')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
  const downFile = join(root, 'tunnel-down')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Main Embedded Places Project')

  // Remote server: has qa-places host plugin installed; HSQ_AUTOMATIONS=0 isolates plugin filter.
  const remoteEnv = fixtureServeEnv(remoteData, { HSQ_REMOTE: '1', HSQ_AUTOMATIONS: '0', HSQ_AUTONAME: '0' })
  const remoteHome = Home.sandbox(remoteEnv.HSQ_HOME!)
  writeHostPlugin(remoteHome.plugins)

  const remoteRepo = join(remoteEnv.HOME!, 'projects', 'remote-repo')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Remote Embedded Places Project')
  remoteArtifactId = publishBrief(root, remoteRepo, remoteEnv, 'remote-proj', QA_REMOTE_ID, 'Remote QA Brief Content')
  seedRuns(remoteRepo, [
    ...archivedExamples(QA_REMOTE_ID, PLAIN_REMOTE_ID),
    { id: QA_REMOTE_ID, title: 'QA remote task', task: 'QA remote task', status: RUN_STATUS.done, pinned: true },
    { id: PLAIN_REMOTE_ID, title: 'Plain remote task', task: 'Plain remote task', status: RUN_STATUS.done },
  ])

  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], {
    env: remoteEnv,
    stdio: 'ignore',
  })
  const remoteOrigin = await waitForFixtureServer(remoteServer)
  remotePort = Number(new URL(remoteOrigin).port)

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

  // Main server: boots with the bundled automations feature folder absent and qa-places installed.
  mainEnv = fixtureServeEnv(mainRepo, { HSQ_AUTONAME: '0' })
  mainEnv.PATH = `${fakeBinDir}:${mainEnv.PATH ?? ''}`
  const mainHome = Home.sandbox(mainEnv.HSQ_HOME!)
  mainPluginDir = writeHostPlugin(mainHome.plugins)
  mainServeWrapper = writeServeWithoutAutomationsWrapper(root, mainHome.plugins)
  localArtifactId = publishBrief(root, mainRepo, mainEnv, 'main-proj', QA_LOCAL_ID, 'Local QA Brief Content')
  seedRuns(mainRepo, [
    ...archivedExamples(QA_LOCAL_ID, PLAIN_LOCAL_ID),
    { id: QA_LOCAL_ID, title: 'QA local task', task: 'QA local task', status: RUN_STATUS.done, pinned: true },
    { id: PLAIN_LOCAL_ID, title: 'Plain local task', task: 'Plain local task', status: RUN_STATUS.done },
    {
      id: AUTO_LOCAL_ID,
      title: 'Automation local task',
      task: 'Automation local task',
      status: RUN_STATUS.done,
      pinned: true,
      automationTrigger: {
        automationId: 'nightly-auto',
        automationRevision: 1,
        receiptId: 'r-auto-1',
        trigger: 'schedule',
        occurrenceAt: '2026-10-04T09:00:00.000Z',
      },
    },
  ])

  mainOrigin = await startMainServer()
  mainProjectId = await bootProjectId(mainOrigin)

  browser = AgentBrowser.open(`e2e-embedded-places-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('embedded cockpit places from host-folder plugin and remote host (hearsay-tools/squawk#5463)', () => {
  it('renders task tab, filter chip, and row label when loaded, hides all three when absent, and serves them as pure data over a remote gateway', async () => {
    const localPrefix = `/p/${mainProjectId}`

    // 1. Loaded from <config>/plugins/qa-places/ (while bundled automations is absent)
    const loadedHealth = await getJson<{
      capabilities: Record<string, boolean | undefined>
      plugins: { loaded: Array<{ name: string; source: string }> }
      cockpitTaskFilters?: Array<{ id: string; label: string }>
    }>(`${mainOrigin}/api/v1/health`)
    expect(loadedHealth.plugins.loaded).toContainEqual(expect.objectContaining({ name: 'qa-places', source: 'host' }))
    expect(loadedHealth.plugins.loaded.map(plugin => plugin.name)).not.toContain('automations')
    expect(Object.hasOwn(loadedHealth.capabilities, 'automations')).toBe(false)
    expect(loadedHealth.cockpitTaskFilters).toContainEqual(expect.objectContaining({ id: 'qa-flagged', label: 'QA Flagged' }))

    browser.goto(`${mainOrigin}${localPrefix}/finished?archived=1`)
    settleVisual(browser, '[data-slot="origin-filter"] [data-origin="qa-flagged"]', { idle: true })
    expect(browser.text('[data-slot="origin-filter"] [data-origin="qa-flagged"]')).toContain('QA Flagged')
    expect(browser.text(archivedBadge(QA_LOCAL_ID))).toBe('QA Ready')
    expect(browser.count(archivedRow(PLAIN_LOCAL_ID))).toBe(1)
    expect(browser.count(archivedBadge(PLAIN_LOCAL_ID))).toBe(0)
    browser.screenshot(join(artifactsDir, 'loaded-tasks-list.png'), { viewport: true })

    // Filter chip narrows the Tasks list to matching rows only.
    browser.click('[data-slot="origin-filter"] [data-origin="qa-flagged"]')
    searchShown(browser, search => search.includes('origin=qa-flagged'))
    expect(browser.waitForValue(`document.querySelector('${archivedRow(QA_LOCAL_ID)}') !== null && document.querySelector('${archivedRow(PLAIN_LOCAL_ID)}') === null`, Boolean)).toBe(true)
    browser.screenshot(join(artifactsDir, 'loaded-tasks-filtered.png'), { viewport: true })

    // Task tab renders in the task header and opens the brief artifact.
    browser.goto(`${mainOrigin}${localPrefix}/tasks/${QA_LOCAL_ID}`)
    settleVisual(browser, `${listRow(QA_LOCAL_ID)} [data-slot="task-row-qa-badge"]`, { idle: true })
    expect(browser.count(listRow(PLAIN_LOCAL_ID))).toBe(1)
    expect(browser.count(`${listRow(PLAIN_LOCAL_ID)} [data-slot="task-row-qa-badge"]`)).toBe(0)
    browser.waitForFunction(`${tabByTitleSelector('QA Brief')} !== null`)
    browser.evaluate(`${tabByTitleSelector('QA Brief')}.click()`)
    pathShown(browser, `${localPrefix}/tasks/${QA_LOCAL_ID}/report/${localArtifactId}`)
    expect(browser.waitForValue(`${tabByTitleSelector('QA Brief')}?.getAttribute('aria-current')`)).toBe('page')
    const frame = '[data-route="task-report"] [data-slot="html-report-frame"]'
    expect(browser.waitForValue(`document.querySelector('${frame}')?.getAttribute('srcdoc')`)).toContain('Local QA Brief Content')
    settleVisual(browser, frame, { idle: true })
    browser.screenshot(join(artifactsDir, 'loaded-task-tab.png'), { viewport: true })

    // 2. Absent: remove host plugin folder and restart main server (automations folder stays absent).
    browser.goto('about:blank')
    await stopFixtureServer(mainServer)
    rmSync(mainPluginDir, { recursive: true, force: true })
    await startMainServer(mainOrigin)

    const absentHealth = await getJson<{
      capabilities: Record<string, boolean | undefined>
      plugins: { loaded: Array<{ name: string; source: string }> }
      cockpitTaskFilters?: Array<{ id: string; label: string }>
    }>(`${mainOrigin}/api/v1/health`)
    expect(absentHealth.plugins.loaded.map(plugin => plugin.name)).not.toContain('automations')
    expect(absentHealth.plugins.loaded.map(plugin => plugin.name)).not.toContain('qa-places')
    expect(Object.hasOwn(absentHealth.capabilities, 'automations')).toBe(false)
    expect(absentHealth.cockpitTaskFilters ?? []).toEqual([])

    // Check the same archived task and label slot, not just the unarchived Finished view.
    browser.goto(`${mainOrigin}${localPrefix}/finished?archived=1`)
    settleVisual(browser, archivedRow(QA_LOCAL_ID), { idle: true })
    expect(browser.count(archivedBadge(QA_LOCAL_ID))).toBe(0)
    expect(browser.count('[data-slot="origin-filter"]')).toBe(0)

    // 2a. Project Tasks (/p/:id/finished): automation-started task renders with no origin filter or row labels.
    browser.goto(`${mainOrigin}${localPrefix}/finished`)
    settleVisual(browser, `[data-slot="hangar-read-row"][data-run-id="${AUTO_LOCAL_ID}"]`, { idle: true })
    expect(browser.count(`[data-slot="hangar-read-row"][data-run-id="${AUTO_LOCAL_ID}"]`)).toBe(1)
    expect(browser.count(`[data-slot="hangar-read-row"][data-run-id="${QA_LOCAL_ID}"]`)).toBe(1)
    expect(browser.count('[data-slot="origin-filter"]')).toBe(0)
    expect(browser.count('[data-slot="task-row-label"]')).toBe(0)
    expect(browser.count('[data-slot="task-row-automation"]')).toBe(0)
    expect(browser.count('[data-slot="task-row-qa-badge"]')).toBe(0)

    browser.screenshot(join(artifactsDir, 'absent-tasks-list.png'), { viewport: true })

    // 2b. The task list beside a thread: automation-started task renders with no origin filter or marks.
    browser.goto(`${mainOrigin}${localPrefix}/tasks/${PLAIN_LOCAL_ID}`)
    settleVisual(browser, listRow(AUTO_LOCAL_ID), { idle: true })
    expect(browser.count(listRow(QA_LOCAL_ID))).toBe(1)
    expect(browser.count(`${TASK_LIST} [data-slot="sidebar-origin-filter"]`)).toBe(0)
    expect(browser.count(`${TASK_LIST} [data-slot="origin-filter"]`)).toBe(0)
    expect(browser.count(`${TASK_LIST} [data-slot="task-row-label"]`)).toBe(0)
    expect(browser.count(`${TASK_LIST} [data-slot="task-row-automation"]`)).toBe(0)
    expect(browser.count(`${TASK_LIST} [data-slot="task-row-qa-badge"]`)).toBe(0)

    // 2c. All Tasks (/finished): automation-started task renders with no origin filter or row labels/marks.
    browser.goto(`${mainOrigin}/finished`)
    settleVisual(browser, `[data-slot="hangar-read-row"][data-run-id="${AUTO_LOCAL_ID}"]`, { idle: true })
    expect(browser.count(`[data-slot="hangar-read-row"][data-run-id="${AUTO_LOCAL_ID}"]`)).toBe(1)
    expect(browser.count('[data-slot="origin-filter"]')).toBe(0)
    expect(browser.count('[data-slot="sidebar-origin-filter"]')).toBe(0)
    expect(browser.count('[data-slot="task-row-label"]')).toBe(0)
    expect(browser.count('[data-slot="task-row-automation"]')).toBe(0)
    expect(browser.count('[data-slot="task-row-qa-badge"]')).toBe(0)
    browser.screenshot(join(artifactsDir, 'absent-all-tasks.png'), { viewport: true })

    browser.goto(`${mainOrigin}${localPrefix}/tasks/${QA_LOCAL_ID}`)
    settleVisual(browser, '[data-slot="run-tabs"]', { idle: true })
    const absentItems = await getJson<{ tabGroups: Array<{ id: string }> }>(`${mainOrigin}/api/v1/p/${mainProjectId}/runs/${QA_LOCAL_ID}/cockpit-items`)
    expect(absentItems.tabGroups.some(group => group.id === 'qa-briefs')).toBe(false)
    expect(browser.evaluate(`${tabByTitleSelector('QA Brief')} === null`)).toBe(true)
    browser.screenshot(join(artifactsDir, 'absent-task-page.png'), { viewport: true })

    // 3. Remote host gateway: remote-only qa-places works via pure JSON with zero remote plugin JS/CSS requests.
    const addHost = await fetch(`${mainOrigin}/api/v1/hosts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'remote-b', label: 'Remote QA', sshAlias: 'remote-b-ssh', port: remotePort }),
    })
    expect(addHost.status).toBe(201)
    await waitForHostState(mainOrigin, 'remote-b', 'connected')

    const remotePrefix = `/h/remote-b/p/${remoteProjectId}`
    await withHostNetworkTrace(browser, async (net) => {
      browser.goto(`${mainOrigin}${remotePrefix}/finished?archived=1`)
      settleVisual(browser, '[data-slot="origin-filter"] [data-origin="qa-flagged"]', { idle: true })
      expect(browser.text(archivedBadge(QA_REMOTE_ID))).toBe('QA Ready')
      expect(browser.count(archivedRow(PLAIN_REMOTE_ID))).toBe(1)
      expect(browser.count(archivedBadge(PLAIN_REMOTE_ID))).toBe(0)

      browser.click('[data-slot="origin-filter"] [data-origin="qa-flagged"]')
      searchShown(browser, search => search.includes('origin=qa-flagged'))
      expect(browser.waitForValue(`document.querySelector('${archivedRow(QA_REMOTE_ID)}') !== null && document.querySelector('${archivedRow(PLAIN_REMOTE_ID)}') === null`, Boolean)).toBe(true)
      browser.screenshot(join(artifactsDir, 'remote-tasks-filtered.png'), { viewport: true })

      browser.goto(`${mainOrigin}${remotePrefix}/tasks/${QA_REMOTE_ID}`)
      settleVisual(browser, `${listRow(QA_REMOTE_ID)} [data-slot="task-row-qa-badge"]`, { idle: true })
      expect(browser.count(listRow(PLAIN_REMOTE_ID))).toBe(1)
      expect(browser.count(`${listRow(PLAIN_REMOTE_ID)} [data-slot="task-row-qa-badge"]`)).toBe(0)
      browser.waitForFunction(`${tabByTitleSelector('QA Brief')} !== null`)
      browser.evaluate(`${tabByTitleSelector('QA Brief')}.click()`)
      pathShown(browser, `${remotePrefix}/tasks/${QA_REMOTE_ID}/report/${remoteArtifactId}`)
      expect(browser.waitForValue(`${tabByTitleSelector('QA Brief')}?.getAttribute('aria-current')`)).toBe('page')
      expect(browser.waitForValue(`document.querySelector('${frame}')?.getAttribute('srcdoc')`)).toContain('Remote QA Brief Content')
      settleVisual(browser, frame, { idle: true })
      browser.screenshot(join(artifactsDir, 'remote-task-tab.png'), { viewport: true })

      await net.flush()
      const pluginModuleRequests = net.apiPaths.filter(
        p => p.includes('/cockpit/screens/') || (p.startsWith('/api/v1/hosts/remote-b/') && /\.(?:m?js|css)(?:$|\?)/.test(p)),
      )
      expect(pluginModuleRequests).toEqual([])
      expect(net.apiPaths).toContain('/api/v1/hosts/remote-b/api/v1/health')
      expect(net.apiPaths).toContain(`/api/v1/hosts/remote-b/api/v1/p/${remoteProjectId}/run-summaries`)
      expect(net.apiPaths).toContain(`/api/v1/hosts/remote-b/api/v1/p/${remoteProjectId}/runs/${QA_REMOTE_ID}/cockpit-items`)
    })
  }, 120_000)
})

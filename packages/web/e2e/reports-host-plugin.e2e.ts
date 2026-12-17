import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, expect, it } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pathShown } from './route-shown'
import { seedRuns } from './seed-runs'
// fixture-server starts: 1

let root: string
let server: ChildProcess | undefined
let browser: AgentBrowser

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

function publish(repo: string, env: NodeJS.ProcessEnv) {
  const runId = randomUUID()
  const dir = join(repo, '.ai/squawk/runs')
  mkdirSync(dir, { recursive: true })
  const source = join(root, 'quarterly.html')
  writeFileSync(source, '<title>Quarterly report</title><h1>Published results</h1>')
  const { id } = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
    cwd: repo, encoding: 'utf8',
    env: { ...env, CEZ_PROJECT_ID: 'shop', CEZ_TASK_ID: runId, CEZ_ARTIFACTS_DIR: join(dir, `${runId}-artifacts`) },
  })) as { id: string }
  seedRuns(repo, [makeRunRecord({ id: runId, title: 'Review sales', task: 'Review sales', status: RUN_STATUS.done })])
  return { runId, id }
}

function installReports(plugins: string) {
  const dist = dirname(squawkCli)
  const reports = join(plugins, 'reports')
  cpSync(join(dist, 'features/reports'), reports, { recursive: true })
  for (let dir = realpathSync(reports); ; dir = dirname(dir)) {
    expect(existsSync(join(dir, 'node_modules')), dir).toBe(false)
    if (dirname(dir) === dir) break
  }
  // Boot the built CLI with no bundled features. Only the operator's copy can supply /reports.
  const empty = join(root, 'empty-features')
  mkdirSync(empty)
  const wrapper = join(root, 'serve.mjs')
  writeFileSync(wrapper, `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(dist, 'boot.js')).href)};
    await bootRuntime(${JSON.stringify({ bundledFeaturesDir: empty, pluginsDir: plugins })});
    await import(${JSON.stringify(pathToFileURL(squawkCli).href)});`)
  return wrapper
}

it('loads the Reports screen and reads a published snapshot from a standalone host plugin', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-host-reports-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const env = fixtureServeEnv(repo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  const home = Home.sandbox(env.CEZ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: 'shop', root: repo }] })))
  const { runId, id } = publish(repo, env)
  const wrapper = installReports(home.plugins)
  server = spawnFixtureServer([wrapper, 'serve', '--repo', repo, '--port', '0', '--no-open'], { env })
  const base = await waitForFixtureServer(server)
  const health = await fetch(`${base}/api/v1/health`).then(response => response.json()) as {
    plugins: { loaded: { name: string; source: string; path: string }[] }
  }
  expect(health.plugins.loaded.filter(plugin => plugin.name === 'reports')).toMatchObject([
    { source: 'host', path: join(home.plugins, 'reports') },
  ])
  browser = AgentBrowser.open(`host-reports-${process.pid}`)
  browser.setViewport(1440, 900)
  // Prove the external host plugin contributes the task report tab on the task page.
  browser.goto(`${base}/p/shop/tasks/${runId}`)
  const reportTab = `[data-slot="run-tabs"] > a[href="/p/shop/tasks/${runId}/report/${id}"]`
  expect(browser.waitForValue(`document.querySelector('${reportTab} [data-slot="plugin-tab-title"]')?.textContent?.trim()`)).toBe('Quarterly report')
  browser.click(reportTab)
  pathShown(browser, `/p/shop/tasks/${runId}/report/${id}`)
  expect(browser.waitForValue(`document.querySelector('${reportTab}')?.getAttribute('aria-current')`)).toBe('page')
  const frame = '[data-route="task-report"] [data-slot="html-report-frame"]'
  expect(browser.waitForValue(`document.querySelector('${frame}')?.getAttribute('srcdoc')`)).toContain('Published results')
  // Prove the external host plugin also serves the Reports screen and links to the same report tab.
  browser.goto(`${base}/p/shop/reports`)
  const row = `[data-slot="report-row"] [data-report-id="${id}"]`
  expect(browser.waitForValue(`document.querySelector('${row}')?.textContent`)).toBe('Quarterly report')
  browser.click(row)
  pathShown(browser, `/p/shop/tasks/${runId}/report/${id}`)
  expect(browser.waitForValue(`document.querySelector('${frame}')?.getAttribute('srcdoc')`)).toContain('Published results')
}, 60_000)

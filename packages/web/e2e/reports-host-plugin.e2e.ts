import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pathShown } from './route-shown'
import { seedRuns } from './seed-runs'
import { settleVisual } from './visual-ready'
import { closeGroundMenu, GROUND_MENU, openGroundMenu, waitForHealth } from './desktop-bar.testkit'
// fixture-server starts: 1

const repoRoot = resolve(import.meta.dirname, '../../..')
const reportsSource = join(repoRoot, 'plugins/reports')
const navigationItem = `${GROUND_MENU} [data-slot="ground-group"] a[href="/p/shop/reports"]`
let root: string
let repo: string
let env: NodeJS.ProcessEnv
let home: Home
let wrapper: string
let builtOutsidePackage: string
let report: { runId: string; id: string }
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
    env: { ...env, HSQ_PROJECT_ID: 'shop', HSQ_TASK_ID: runId, HSQ_ARTIFACTS_DIR: join(dir, `${runId}-artifacts`) },
  })) as { id: string }
  seedRuns(repo, [makeRunRecord({ id: runId, title: 'Review sales', task: 'Review sales', status: RUN_STATUS.done })])
  return { runId, id }
}

/** `hsq` with no bundled feature: `plugins <args>` runs that command, other arguments run the CLI. Only the operator's copy can supply Reports. */
function writeWrapper() {
  const empty = join(root, 'empty-features')
  mkdirSync(empty)
  const module = (path: string) => JSON.stringify(pathToFileURL(join(dirname(squawkCli), path)).href)
  const wrapper = join(root, 'hsq.mjs')
  writeFileSync(wrapper, `import { bootRuntime, hostPluginRoots } from ${module('boot.js')};
    import { resolveHome } from ${module('home/resolve.js')};
    import { runPluginsCommand } from ${module('plugin/cli.js')};
    const home = () => resolveHome({ purpose: 'cli' });
    const [command, ...args] = process.argv.slice(2);
    if (command === 'plugins') {
      process.exitCode = await runPluginsCommand(args, process.env, console, { home, context: { bundledIds: () => [] } });
    } else {
      await bootRuntime({ bundledFeaturesDir: ${JSON.stringify(empty)}, ...hostPluginRoots(home) });
      await import(${module('hsq.js')});
    }`)
  return wrapper
}

/** Copy `plugins/reports/` outside the source tree and run its own `build.mjs` there. */
function buildReportsOutsideSourceTree(): string {
  const standalone = join(root, 'standalone-reports')
  cpSync(reportsSource, standalone, {
    recursive: true,
    filter: path => ![join(reportsSource, 'dist'), join(reportsSource, 'node_modules')].includes(path),
  })
  const rel = relative(repoRoot, standalone)
  expect(rel.startsWith('..'), 'standalone build must sit outside the repository source tree').toBe(true)
  expect(existsSync(join(standalone, 'dist'))).toBe(false)

  const esbuildUrl = pathToFileURL(createRequire(join(repoRoot, 'packages/cezar/package.json')).resolve('esbuild')).href
  const buildScriptUrl = pathToFileURL(join(standalone, 'build.mjs')).href
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'esbuild') return { url: ${JSON.stringify(esbuildUrl)}, shortCircuit: true };
  return next(specifier, context);
} });
const { buildReports } = await import(${JSON.stringify(buildScriptUrl)});
await buildReports();`,
  ], { cwd: standalone, env, encoding: 'utf8', stdio: 'pipe' })

  for (const file of ['dist/index.js', 'dist/screen.mjs', 'dist/style.css']) {
    expect(existsSync(join(standalone, file)), file).toBe(true)
  }
  return standalone
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-host-reports-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  env = fixtureServeEnv(repo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  home = Home.sandbox(env.HSQ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: 'shop', root: repo }] })))
  report = publish(repo, env)
  wrapper = writeWrapper()
  builtOutsidePackage = buildReportsOutsideSourceTree()
  browser = AgentBrowser.open(`host-reports-${process.pid}`)
  browser.setViewport(1440, 900)
})

afterEach(() => stopFixtureServer(server))

const plugins = (...args: string[]) => execFileSync(process.execPath, [wrapper, 'plugins', ...args], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' })

/** Start the cockpit and return its URL and the sources that supply Reports. */
async function serve() {
  await stopFixtureServer(server)
  server = spawnFixtureServer([wrapper, 'serve', '--repo', repo, '--port', '0', '--no-open'], { env })
  const base = await waitForFixtureServer(server)
  const { plugins: { loaded } } = await getJson<{ plugins: { loaded: { name: string; source: string; path: string }[] } }>(`${base}/api/v1/health`)
  return { base, reports: loaded.filter(plugin => plugin.name === 'reports') }
}

const taskPath = () => `/p/shop/tasks/${report.runId}`
const reportTab = () => `[data-slot="plugin-tab"][href="${taskPath()}/report/${report.id}"]`

/** The task tab, the navigation item and the screen show the published report. */
function expectReports(base: string) {
  const frame = '[data-route="task-report"] [data-slot="html-report-frame"]'
  const expectReader = () => {
    pathShown(browser, `${taskPath()}/report/${report.id}`)
    expect(browser.waitForValue(`document.querySelector('${frame}')?.getAttribute('srcdoc')`)).toContain('Published results')
  }
  browser.goto(`${base}${taskPath()}`)
  expect(browser.waitForValue(`document.querySelector('${reportTab()} [data-slot="plugin-tab-title"]')?.textContent?.trim()`)).toBe('Quarterly report')
  browser.click(reportTab())
  expectReader()
  expect(browser.waitForValue(`document.querySelector('${reportTab()}')?.getAttribute('aria-current')`)).toBe('page')
  openGroundMenu(browser)
  browser.waitForFunction(`document.querySelector('${navigationItem}') !== null`)
  browser.click(navigationItem)
  pathShown(browser, '/p/shop/reports')
  const row = `[data-slot="report-row"] [data-report-id="${report.id}"]`
  expect(browser.waitForValue(`document.querySelector('${row}')?.textContent`)).toBe('Quarterly report')
  browser.click(row)
  expectReader()
}

it('shows Reports from a host plugin folder', async () => {
  const folder = join(home.plugins, 'reports')
  cpSync(join(builtOutsidePackage, 'dist'), folder, { recursive: true })
  for (let dir = realpathSync(folder); ; dir = dirname(dir)) {
    expect(existsSync(join(dir, 'node_modules')), dir).toBe(false)
    if (dirname(dir) === dir) break
  }
  const { base, reports } = await serve()
  expect(reports).toMatchObject([{ source: 'host', path: folder }])
  expectReports(base)
  rmSync(folder, { recursive: true })
}, 60_000)

it('shows Reports from the installed package built outside the source tree, and nothing of it after the remove', async () => {
  const source = join(root, 'package')
  cpSync(join(builtOutsidePackage, 'dist'), join(source, 'dist'), { recursive: true })
  cpSync(join(builtOutsidePackage, 'package.json'), join(source, 'package.json'))
  plugins('install', source, '--name', 'reports', '--yes')
  const installed = await serve()
  expect(installed.reports).toMatchObject([{ source: 'installed' }])
  expectReports(installed.base)

  plugins('remove', 'reports')
  const { base, reports } = await serve()
  expect(reports).toEqual([])
  expect(await getJson(`${base}/api/v1/p/shop/runs/${report.runId}/cockpit-items`)).toMatchObject({ tabGroups: [] })
  browser.goto(`${base}${taskPath()}`)
  settleVisual(browser, '[data-slot="run-header"]', { idle: true })
  expect(browser.count('[data-slot="plugin-tab"]')).toBe(0)
  waitForHealth(browser)
  openGroundMenu(browser)
  expect(browser.count(`${GROUND_MENU} [data-slot="ground-group"] a[href="/p/shop/workflows"]`)).toBe(1)
  expect(browser.count(navigationItem)).toBe(0)
  closeGroundMenu(browser)
  browser.goto(`${base}/p/shop/reports`)
  expect(browser.waitForValue(`document.querySelector('main h1')?.textContent`)).toBe('Page not found')
}, 90_000)

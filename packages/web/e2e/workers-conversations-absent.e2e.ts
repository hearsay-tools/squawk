import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
// fixture-server starts: 1

type BundledFeature = 'automations' | 'workers' | 'conversations'

interface Scenario {
  name: string
  features: readonly BundledFeature[]
  workers: boolean
  conversations: boolean
}

const SCENARIOS: readonly Scenario[] = [
  { name: 'both-present', features: ['automations', 'workers', 'conversations'], workers: true, conversations: true },
  { name: 'workers-absent', features: ['automations', 'conversations'], workers: false, conversations: true },
  { name: 'conversations-absent', features: ['automations', 'workers'], workers: true, conversations: false },
  { name: 'both-absent', features: ['automations'], workers: false, conversations: false },
]

let root: string
let browser: AgentBrowser
let activeServer: ChildProcess | undefined

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-workers-conversations-absent-')))
  browser = AgentBrowser.open(`e2e-workers-conversations-absent-${process.pid}`)
  browser.setViewport(1440, 900)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(activeServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

async function startScenarioServer(scenario: Scenario): Promise<{ base: string; project: string; repoDir: string; runId: string; stop: () => Promise<void> }> {
  const scenarioDir = join(root, scenario.name)
  const repoDir = join(scenarioDir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const env = fixtureServeEnv(repoDir)
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { env })
  mkdirSync(env.HSQ_HOME!, { recursive: true })

  const runId = randomUUID()
  seedRuns(repoDir, [
    makeRunRecord({
      id: runId,
      title: `Seeded task (${scenario.name})`,
      task: `Seeded task (${scenario.name})`,
      status: RUN_STATUS.done,
    }),
  ])

  const distDir = dirname(squawkCli)
  const featuresDir = join(scenarioDir, 'features')
  const emptyPluginsDir = join(scenarioDir, 'empty-plugins')
  mkdirSync(featuresDir, { recursive: true })
  mkdirSync(emptyPluginsDir, { recursive: true })
  for (const name of scenario.features) {
    const folder = join(featuresDir, name)
    mkdirSync(folder, { recursive: true })
    const entryUrl = pathToFileURL(join(distDir, 'features', name, 'index.js')).href
    writeFileSync(join(folder, 'index.mjs'), `export { default } from ${JSON.stringify(entryUrl)};\n`)
  }

  const wrapper = join(scenarioDir, 'serve-subset.mjs')
  writeFileSync(
    wrapper,
    `import { bootRuntime } from ${JSON.stringify(pathToFileURL(join(distDir, 'boot.js')).href)};\n`
      + `await bootRuntime({ bundledFeaturesDir: ${JSON.stringify(featuresDir)}, pluginsDir: ${JSON.stringify(emptyPluginsDir)} });\n`
      + `await import(${JSON.stringify(pathToFileURL(squawkCli).href)});\n`,
  )
  const server = spawnFixtureServer([wrapper, 'serve', '--repo', repoDir, '--port', '0', '--no-open'], {
    env,
    stdio: 'ignore',
  })
  activeServer = server
  try {
    const base = await waitForFixtureServer(server)
    const project = await bootProjectId(base)
    return {
      base,
      project,
      repoDir,
      runId,
      stop: async () => {
        await stopFixtureServer(server)
        if (activeServer === server) activeServer = undefined
      },
    }
  } catch (error) {
    await stopFixtureServer(server)
    if (activeServer === server) activeServer = undefined
    throw error
  }
}

it('gates worker and messaging switches across New Task, automation editor, and task header menu as features appear or are absent (hearsay-tools/squawk#4810)', async () => {
  for (const scenario of SCENARIOS) {
    const { base, project, repoDir, runId, stop } = await startScenarioServer(scenario)
    try {
      const health = (await fetch(`${base}/api/v1/health`).then((response) => response.json())) as {
        capabilities: Record<string, boolean | undefined>
        plugins: { loaded: Array<{ name: string }> }
      }
      expect(health.capabilities.workers, `${scenario.name}: capabilities.workers`).toBe(scenario.workers ? true : undefined)
      expect(health.capabilities.conversations, `${scenario.name}: capabilities.conversations`).toBe(scenario.conversations ? true : undefined)
      const loaded = health.plugins.loaded.map((plugin) => plugin.name)
      expect(loaded.includes('workers'), `${scenario.name}: workers loaded`).toBe(scenario.workers)
      expect(loaded.includes('conversations'), `${scenario.name}: conversations loaded`).toBe(scenario.conversations)
      expect(loaded, `${scenario.name}: automations loaded`).toContain('automations')

      const expectGroup = scenario.workers || scenario.conversations

      // 1. New Task execution settings.
      browser.goto(`${base}/p/${project}/new`)
      browser.waitForFunction(
        `document.querySelector('[data-slot="autonomous-toggle"]') !== null`
        + ` && document.querySelector('[data-slot="version-chip"]') !== null`,
      )
      expect(browser.count('[data-slot="task-access-controls"]'), `${scenario.name}: new-task group`).toBe(expectGroup ? 1 : 0)
      expect(browser.count('[data-slot="task-access-workers"]'), `${scenario.name}: new-task workers`).toBe(scenario.workers ? 1 : 0)
      expect(browser.count('[data-slot="task-access-messaging"]'), `${scenario.name}: new-task messaging`).toBe(scenario.conversations ? 1 : 0)

      // 2. Automation editor execution settings.
      browser.goto(`${base}/p/${project}/automations/new`)
      browser.waitForFunction(
        `document.querySelector('#automation-name') !== null`
        + ` && document.querySelector('[data-slot="completion-controls"]') !== null`
        + ` && document.querySelector('[data-slot="version-chip"]') !== null`,
      )
      expect(browser.count('[data-slot="task-access-controls"]'), `${scenario.name}: automation group`).toBe(expectGroup ? 1 : 0)
      expect(browser.count('[data-slot="task-access-workers"]'), `${scenario.name}: automation workers`).toBe(scenario.workers ? 1 : 0)
      expect(browser.count('[data-slot="task-access-messaging"]'), `${scenario.name}: automation messaging`).toBe(scenario.conversations ? 1 : 0)

      // 3. Task settings dialog opened from the task header actions menu.
      browser.goto(`${base}/p/${project}/tasks/${runId}`)
      browser.waitForFunction(
        `document.querySelector('[data-slot="run-header"]') !== null`
        + ` && document.querySelector('[data-slot="version-chip"]') !== null`,
      )
      browser.click('[data-slot="run-title-row"] [aria-label="Run actions"]')
      browser.waitForFunction(`document.querySelector('[data-slot="run-actions-menu"] [data-action="task-settings"]') !== null`)
      browser.click('[data-slot="run-actions-menu"] [data-action="task-settings"]')
      browser.waitForFunction(`document.querySelector('[data-slot="task-settings"] [data-slot="completion-controls"]') !== null`)
      expect(browser.count('[data-slot="task-settings"] [data-slot="task-access-controls"]'), `${scenario.name}: settings group`).toBe(expectGroup ? 1 : 0)
      expect(browser.count('[data-slot="task-settings"] [data-slot="task-access-workers"]'), `${scenario.name}: settings workers`).toBe(scenario.workers ? 1 : 0)
      expect(browser.count('[data-slot="task-settings"] [data-slot="task-access-messaging"]'), `${scenario.name}: settings messaging`).toBe(scenario.conversations ? 1 : 0)
      expect(browser.count('[data-slot="task-settings"] [data-slot="task-access-session-note"]'), `${scenario.name}: settings session note`).toBe(expectGroup ? 1 : 0)
      expect(browser.text('[data-slot="task-settings"]').includes('Task access'), `${scenario.name}: settings label`).toBe(expectGroup)
      browser.press('Escape')
      browser.waitForFunction(`document.querySelector('[data-slot="task-settings"]') === null`)

      // 4. Project settings sections contributed by workers and conversations plugins.
      browser.goto(`${base}/p/${project}/settings`)
      browser.waitForFunction(
        `document.querySelector('[data-slot="settings-sidebar"]') !== null`
        + ` && document.querySelector('[data-slot="version-chip"]') !== null`,
      )
      expect(browser.count('[data-slot="settings-sidebar"] [data-section="workers"]'), `${scenario.name}: settings nav workers`).toBe(scenario.workers ? 1 : 0)
      expect(browser.count('[data-slot="settings-sidebar"] [data-section="messaging"]'), `${scenario.name}: settings nav messaging`).toBe(scenario.conversations ? 1 : 0)

      if (scenario.name === 'both-present') {
        browser.click('[data-slot="settings-sidebar"] [data-section="workers"]')
        browser.waitForFunction(`document.querySelector('[data-slot="workers-settings-section"]') !== null`)
        browser.click('[data-slot="workers-allow-switch"]')
        browser.waitForFunction(`document.querySelector('[data-slot="workers-allow-switch"]')?.getAttribute('aria-checked') === 'false'`)

        browser.fill('[data-slot="workers-hop1-live"]', '6')
        browser.waitForFunction(`document.querySelector('[data-action="settings-save"]')?.hasAttribute('disabled') === false`)
        browser.click('[data-action="settings-save"]')
        browser.waitForFunction(`document.querySelector('[data-action="workers-reset-defaults"]') !== null`)

        const savedWorkers = JSON.parse(readFileSync(join(repoDir, '.ai/squawk/config.json'), 'utf8')) as {
          allowWorkers?: boolean
          spawnGrant?: { live?: number }
        }
        expect(savedWorkers.allowWorkers).toBe(false)
        expect(savedWorkers.spawnGrant?.live).toBe(6)

        browser.click('[data-slot="settings-sidebar"] [data-section="messaging"]')
        browser.waitForFunction(`document.querySelector('[role="switch"][aria-label="Allow task messaging"]') !== null`)
        browser.click('[role="switch"][aria-label="Allow task messaging"]')
        browser.waitForFunction(
          `document.querySelector('[role="switch"][aria-label="Allow task messaging"]')?.getAttribute('aria-checked') === 'false'`
          + ` && document.querySelector('[data-slot="settings-saved-cue"]')?.textContent?.includes('Saved') === true`,
        )

        const savedMessaging = JSON.parse(readFileSync(join(repoDir, '.ai/squawk/config.json'), 'utf8')) as {
          allowMessaging?: boolean
        }
        expect(savedMessaging.allowMessaging).toBe(false)

        // Verify New Task reflects both saved project defaults immediately.
        browser.goto(`${base}/p/${project}/new`)
        browser.waitForFunction(
          `['task-access-workers', 'task-access-messaging'].every(slot => document.querySelector('[data-slot="' + slot + '"] [role="switch"]')?.getAttribute('aria-checked') === 'false')`,
        )
        expect(browser.evaluate(`document.querySelector('[data-slot="task-access-workers"] [role="switch"]')?.getAttribute('aria-checked')`)).toBe('false')
        expect(browser.evaluate(`document.querySelector('[data-slot="task-access-messaging"] [role="switch"]')?.getAttribute('aria-checked')`)).toBe('false')
      }
    } finally {
      await stop()
    }
  }
}, 180_000)

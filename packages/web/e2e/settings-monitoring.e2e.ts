import { Home } from '../../cezar/src/home/home.ts';
import { defined } from '@open-mercato/cezar-api-client/contract/defined'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, squawkCli, fixtureServeEnv } from './agent-browser'
import { chooseSelectOption } from './settings-control'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { applyContrastQaVariant, contrastQaVariants, restoreContrastQaDefaults } from './contrast'
import { pollFor } from './poll'
// fixture-server starts: 2

/**
 * Global Resources monitoring controls against an isolated fixture server.
 *
 * The shared dry-run env's `HSQ_HOME` is mutated by preceding browser specs, and a client
 * navigation is not a reboot — #232 failed with `maxMonitoringSessions` still at 2 after the
 * UI dispatched 3. This spec owns its workspace config, captures the PUT, and kills/restarts
 * the process so restore is proven from disk.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-settings-monitoring-${process.pid}`
const DESKTOP = { width: 1440, height: 900 }

interface WorkspaceResources {
  maxParallel: number
  cpuWatermarks?: { high: number }
  loadAware?: boolean
  maxMonitoringSessions: number
  monitoringWakeIntervalMinutes: number | null
}

interface WorkspaceConfig {
  resources: WorkspaceResources
}

type MutationRecord = { status: number; body: string }

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let home: Home
let baseUrl: string
let port: number

function startServer(): ChildProcess {
  return spawnFixtureServer(
    [squawkCli, 'serve', '--repo', dataRoot, '--port', String(port), '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
}

async function workspaceConfig(signal?: AbortSignal): Promise<WorkspaceConfig> {
  const response = await fetch(`${baseUrl}/api/v1/workspace/config`, { ...defined({ signal }) })
  if (!response.ok) throw new Error(`workspace config answered ${response.status}`)
  return await response.json() as WorkspaceConfig
}

function diskResources(): string {
  const path = home.workspaceConfig
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { resources?: unknown }
    return JSON.stringify(parsed.resources ?? null)
  } catch (error) {
    return `unreadable: ${error instanceof Error ? error.message : String(error)}`
  }
}

function mutations(): MutationRecord[] {
  return (browser.evaluate(`window.__cezWorkspaceMutations ?? []`) as MutationRecord[] | null) ?? []
}

function mutationFailure(label: string, stored: WorkspaceResources): string {
  return `${label}: stored=${JSON.stringify(stored)} mutations=${JSON.stringify(mutations())} disk=${diskResources()}`
}

async function waitForResources(
  check: (resources: WorkspaceResources) => boolean,
  label: string,
): Promise<WorkspaceConfig> {
  const stored = await pollFor(
    async (signal) => {
      const resources = (await workspaceConfig(signal)).resources
      return check(resources) ? resources : undefined
    },
    async signal => mutationFailure(label, (await workspaceConfig(signal)).resources),
  )
  return { resources: stored }
}

function installMutationSpy(): void {
  browser.evaluate(`(() => {
    if (window.__cezWorkspaceMutations) return true
    window.__cezWorkspaceMutations = []
    const orig = window.fetch.bind(window)
    window.fetch = async (input, init = {}) => {
      const res = await orig(input, init)
      const url = typeof input === 'string' ? input : (input && input.url) || String(input)
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase()
      if (String(url).includes('/workspace/config') && method === 'PUT') {
        window.__cezWorkspaceMutations.push({ status: res.status, body: await res.clone().text() })
      }
      return res
    }
    return true
  })()`)
}

async function waitForPut(
  check: (parsed: unknown, status: number) => boolean,
  label: string,
): Promise<MutationRecord> {
  const matched = await pollFor(
    () => {
      for (const mutation of mutations()) {
        let parsed: unknown = mutation.body
        try {
          parsed = JSON.parse(mutation.body) as unknown
        } catch {
          // Keep the raw body when the server did not answer JSON.
        }
        if (check(parsed, mutation.status)) return mutation
      }
      return undefined
    },
    async signal => mutationFailure(`${label} PUT never observed`, (await workspaceConfig(signal)).resources),
  )
  // A matching PUT that failed is a failure of this spec, not something to keep polling for.
  if (matched.status < 200 || matched.status >= 300) {
    throw new Error(mutationFailure(`${label} PUT ${matched.status} ${matched.body}`, (await workspaceConfig()).resources))
  }
  return matched
}

function choose(selector: string, value: string): void {
  chooseSelectOption(browser, selector, value)
}

function gotoResources(): void {
  browser.goto(`${baseUrl}/settings/global/resources`)
  browser.waitForFunction(`document.querySelector('[data-slot="resources-section"]') !== null`)
  installMutationSpy()
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-settings-monitoring-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# monitoring settings fixture\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')

  const cezHome = join(dataRoot, '.cez-home')
  mkdirSync(cezHome, { recursive: true })
  home = Home.sandbox(cezHome)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(`${JSON.stringify({
      resources: {
        maxParallel: 2,
        maxMonitoringSessions: 2,
        monitoringWakeIntervalMinutes: null,
      },
    }, null, 2)}\n`))

  port = 0
  server = startServer()
  baseUrl = await waitForFixtureServer(server)
  port = Number(new URL(baseUrl).port)
  browser = AgentBrowser.open(sessionId)
  browser.setViewport(DESKTOP.width, DESKTOP.height)
}, 60_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

describe('global Resources monitoring controls', () => {
  it('persists capacity and interval mode through a cold reload', async () => {
    gotoResources()
    expect((await workspaceConfig()).resources.maxMonitoringSessions).toBe(2)

    choose('[data-slot="resources-max-monitoring"]', '3')
    await waitForPut((parsed) => {
      const resources = (parsed as { resources?: { maxMonitoringSessions?: number } }).resources
      return resources?.maxMonitoringSessions === 3
    }, 'capacity')
    await waitForResources((resources) => resources.maxMonitoringSessions === 3, 'capacity')

    if (browser.evaluate(`document.querySelector('[data-slot="resources-monitoring-wake-mode"]').getAttribute('aria-checked')`) !== 'true') {
      browser.click('[data-slot="resources-monitoring-wake-mode"]')
    }
    browser.waitForFunction(`document.querySelector('[data-slot="resources-monitoring-wake-interval"]:not([disabled])') !== null`)
    browser.fill('[data-slot="resources-monitoring-wake-interval"]', '7')
    // The form's answer to the edit is an enabled Save: the draft differs from the saved interval.
    // The PUT below shows the exact value it held.
    browser.waitForFunction(`document.querySelector('[data-action="settings-save"]:not([disabled])') !== null`)
    browser.click('[data-action="settings-save"]')
    await waitForPut((parsed) => {
      const resources = (parsed as { resources?: { monitoringWakeIntervalMinutes?: number | null } }).resources
      return resources?.monitoringWakeIntervalMinutes === 7
    }, 'interval')
    await waitForResources((resources) => resources.monitoringWakeIntervalMinutes === 7, 'interval')

    await stopFixtureServer(server)
    server = startServer()
    await waitForFixtureServer(server, { expectedOrigin: baseUrl })
    const restored = (await workspaceConfig()).resources
    expect(restored.maxMonitoringSessions, mutationFailure('cold GET capacity', restored)).toBe(3)
    expect(restored.monitoringWakeIntervalMinutes, mutationFailure('cold GET interval', restored)).toBe(7)

    gotoResources()
    expect(String(browser.evaluate(`document.querySelector('[data-slot="resources-max-monitoring"]').getAttribute('data-value')`))).toBe('3')
    expect(String(browser.evaluate(`document.querySelector('[data-slot="resources-monitoring-wake-mode"]').getAttribute('aria-checked')`))).toBe('true')
    expect(String(browser.evaluate(`document.querySelector('[data-slot="resources-monitoring-wake-interval"]').value`))).toBe('7')
    expect(browser.text('[data-slot="resources-section"]')).toContain('Capacity:')
    expect(browser.text('[data-slot="resources-section"]')).toContain('3 monitoring')
    browser.screenshot(`${artifactsDir}/settings-monitoring-controls.png`)
  })
})

async function drive(action: string) {
  const control = join(dataRoot, '.cez-home')
  writeFileSync(join(control, `command-${action}`), '')
  const reply = join(control, `reply-${action}`)
  return pollFor(() => existsSync(reply) ? JSON.parse(readFileSync(reply, 'utf8')) as { project: string; run: string } : undefined,
    () => `No fixture response for ${action}`)
}

function captureLoad(view: string) {
  const variants = contrastQaVariants.filter(v => v.density === 'comfortable')
  for (const variant of variants.reverse()) {
    applyContrastQaVariant(browser, variant)
    const width = variant.viewport.width
    browser.waitForFunction(`innerWidth === ${width} && document.documentElement.scrollWidth <= innerWidth`)
    if (view === 'resources' && width === 360) {
      browser.evaluate(`document.querySelector('[data-slot="resources-live"]').closest('section').scrollIntoView({ block: 'start' })`)
      browser.waitForFunction(`document.querySelector('[data-slot="resources-memory-low"]').getBoundingClientRect().bottom < innerHeight - 55`)
    }
    browser.waitForFunction(`document.getAnimations().every(animation => animation.effect?.getTiming().iterations === Infinity || animation.playState !== 'running')`)
    browser.screenshot(`${artifactsDir}/load-${view}-${width}-${variant.theme}.png`, { viewport: true })
  }
  restoreContrastQaDefaults(browser)
}

it('holds at high and intermediate load, starts once at low load and still counts slots with stale readings', async () => {
  await stopFixtureServer(server)
  const script = resolve(import.meta.dirname, '../scripts/load-fixture.mjs')
  server = spawnFixtureServer([script, 'serve', squawkCli, dataRoot, String(port)], { env: fixtureServeEnv(dataRoot) })
  await waitForFixtureServer(server, { expectedOrigin: baseUrl })
  gotoResources()
  choose('[data-slot="resources-max-parallel"]', '1')
  await waitForResources(r => r.maxParallel === 1, 'parallel count')
  browser.waitForFunction(`document.querySelector('[data-slot="resources-load-aware"]:enabled') !== null`)
  browser.click('[data-slot="resources-load-aware"]')
  await waitForResources(r => r.loadAware === true, 'load switch')
  browser.waitForFunction(`document.querySelector('[data-slot="resources-cpu-high"]:enabled') !== null`)
  browser.fill('[data-slot="resources-cpu-high"]', '85.5')
  browser.waitForFunction(`document.querySelector('[data-action="settings-save"]:enabled') !== null`)
  browser.click('[data-action="settings-save"]')
  await waitForResources(r => r.cpuWatermarks?.high === .855, 'CPU threshold')
  gotoResources()
  browser.waitForFunction(`document.querySelector('[data-slot="resources-cpu-high"]').value === '85.5' && document.body.innerText.includes('Waiting for CPU use to fall')`)
  captureLoad('resources')
  const first = await drive('first')
  const task = `${baseUrl}/p/${first.project}/tasks/${first.run}`
  browser.goto(task)
  browser.waitForFunction(`document.querySelector('[data-slot="queued-state"]')?.innerText.includes('Waiting for host CPU')`)
  captureLoad('task')
  await drive('between')
  browser.goto(task)
  browser.waitForFunction(`document.querySelector('[data-slot="queued-state"]')?.innerText.includes('Waiting for host CPU')`)
  const starts = join(dataRoot, '.cez-home', 'starts')
  expect(existsSync(starts)).toBe(false)
  await drive('low')
  await pollFor(() => existsSync(starts) || undefined, () => 'Check did not start')
  await drive('stale')
  gotoResources()
  browser.waitForFunction(`document.body.innerText.includes('No fresh readings. Count limits still apply.')`)
  const second = await drive('second')
  browser.goto(`${baseUrl}/p/${second.project}/tasks/${second.run}`)
  browser.waitForFunction(`document.body.innerText.includes('Waiting for workspace slots')`)
  expect(readFileSync(starts, 'utf8')).toBe('start\n')
  writeFileSync(join(dataRoot, '.cez-home', 'finish'), '')
}, 120_000)

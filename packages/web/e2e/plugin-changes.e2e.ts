import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NpmRegistry } from '../../cezar/src/plugin-marketplace/manage/npm-registry.testkit.ts'
import { marketplace } from '../src/routes/settings/plugins/marketplace.testkit'
import { AgentBrowser, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor } from './poll'
// fixture-server starts: 1

/**
 * Global Settings → Plugins changes real plugins: the server runs `hsq plugins`, and npm reads a
 * registry on loopback (spec 2026-12-25-plugin-marketplace § The page).
 */

const NAME = '@fixture/notes'
const LIST_ROUTE = '*/api/v1/plugins/marketplace'

let root: string
let registry: NpmRegistry
let env: NodeJS.ProcessEnv
let server: ChildProcess | undefined
let url: string
let browser: AgentBrowser

/** Start the server, again on the same address after the first time. */
async function serve() {
  const port = url ? new URL(url).port : '0'
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', port, '--no-open'], { env })
  url = await waitForFixtureServer(server, url ? { expectedOrigin: url } : {})
}

async function restart() {
  await stopFixtureServer(server)
  await serve()
}

/** Make `version` the latest one of the package. */
function publish(version: string) {
  const parent = mkdtempSync(join(root, 'package-'))
  mkdirSync(join(parent, 'package'))
  writeFileSync(join(parent, 'package/package.json'), JSON.stringify({ name: NAME, version, type: 'module', main: './index.mjs', engines: { squawk: '*' } }))
  writeFileSync(join(parent, 'package/index.mjs'), 'export default function setup() {}\n')
  const archive = join(parent, 'package.tgz')
  execFileSync('tar', ['-czf', archive, '-C', parent, 'package'])
  registry.publish(NAME, version, archive)
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'hsq-plugin-changes-'))
  registry = await new NpmRegistry().start()
  execFileSync('git', ['init', '-b', 'main', root], { stdio: 'ignore' })
  execFileSync('git', ['-C', root, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' })
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  env = fixtureServeEnv(root, {
    npm_config_registry: registry.origin, npm_config_offline: 'false', npm_config_cache: join(root, 'npm-cache'), npm_config_userconfig: join(root, 'no-npmrc'),
  })
  await serve()
  browser = AgentBrowser.open(`e2e-plugin-changes-${process.pid}`)
  browser.setViewport(1440, 900)
  browser.routeJson(LIST_ROUTE, marketplace([]))
}, 120_000)

afterAll(async () => {
  browser?.unroute(LIST_ROUTE)
  browser?.close()
  await stopFixtureServer(server)
  await registry?.stop()
  rmSync(root, { recursive: true, force: true })
})

const DIALOG = '[data-slot="plugin-review-dialog"]'
const textOf = (selector: string) => `document.querySelector(${JSON.stringify(selector)})?.textContent`
const waitForText = (selector: string, text: string) => browser.waitForValue(textOf(selector), value => typeof value === 'string' && value.includes(text))
const waitForStatus = (text: string) => waitForText('#plugin-operation-status', text)
/** The versions and the state of the row. */
const row = () => browser.waitForValue(`(() => {
  const row = document.querySelector('[data-slot="installed-plugin"][data-plugin="notes"]')
  return row && [row.dataset.state, row.querySelector('[data-slot="installed-version"]').textContent]
})()`, value => Array.isArray(value))

let lastOperation: string | undefined

/**
 * Click `selector` and wait until the operation that it starts ends. A browser command blocks this
 * process, and with it the registry, so npm gets its answers only during this wait.
 */
async function runOperation(selector: string) {
  browser.click(selector)
  let operation: { id: string; state: string } | null = null
  lastOperation = await pollFor(async signal => {
    operation = await (await fetch(`${url}/api/v1/plugins/operations/current`, { signal })).json() as typeof operation
    return operation && operation.id !== lastOperation && operation.state !== 'running' ? operation.id : undefined
  }, () => `no operation ended after a click on ${selector}; the last one: ${JSON.stringify(operation)}`, { timeoutMs: 60_000 })
}

/** Read the review, give the consent, and run the change. */
async function acceptReview(version: string) {
  waitForText(DIALOG, `Version${version}`)
  browser.click('[data-slot="plugin-trust"]')
  await runOperation('[data-action="plugin-change"]')
}

describe('plugin changes', () => {
  it('installs only what was reviewed, runs it after a restart, then updates and removes it', { timeout: 180_000 }, async () => {
    publish('1.0.0')
    browser.goto(`${url}/settings/global/plugins?tab=marketplace`)
    browser.click('[data-slot="plugin-direct-source"] button')
    browser.fill('[data-slot="plugin-direct-field"]', NAME)
    await runOperation('[data-slot="plugin-direct-source"] button[type="submit"]')
    waitForText(DIALOG, 'Version1.0.0')
    // The title takes the focus, but it is no control, so it has no frame.
    expect(browser.evaluate(`[document.activeElement.textContent, getComputedStyle(document.activeElement).outlineStyle]`)).toEqual([`Review ${NAME}`, 'none'])
    publish('1.1.0')
    await acceptReview('1.0.0')
    waitForText(DIALOG, 'The package changed after your review.')
    await runOperation('[data-action="plugin-review-again"]')
    await acceptReview('1.1.0')
    waitForStatus('Installed notes 1.1.0.')
    browser.goto(`${url}/settings/global/plugins`)
    expect(row()).toEqual(['pending-install', 'Version 1.1.0.'])

    await restart()
    browser.goto(`${url}/settings/global/plugins`)
    expect(row()).toEqual(['active', 'Version 1.1.0.'])
    expect(browser.waitForValue(textOf('#plugin-operation-status'), value => value === '')).toBe('')

    publish('1.2.0')
    await runOperation('[data-action="plugin-update"]')
    waitForText(DIALOG, 'Installed version1.1.0')
    await acceptReview('1.2.0')
    waitForStatus('Updated notes from 1.1.0 to 1.2.0.')
    browser.waitForFunction(`${textOf('[data-slot="installed-version"]')} === 'Version 1.2.0. This cockpit runs 1.1.0.'`)
    browser.click('[data-action="plugin-remove"]')
    waitForText('[data-slot="plugin-remove-dialog"]', 'Remove notes?')
    await runOperation('[data-action="plugin-confirm-remove"]')
    waitForStatus('Removed notes.')
    browser.waitForFunction(`document.querySelector('[data-slot="installed-plugin"][data-plugin="notes"]')?.dataset.state === 'pending-remove'`)
    await restart()
    browser.goto(`${url}/settings/global/plugins`)
    waitForText('[data-slot="centered-state"] h2', 'No plugins installed')
  })
})

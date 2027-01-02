import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NpmRegistry } from '../../cezar/src/plugin-marketplace/manage/npm-registry.testkit.ts'
import { marketplace } from '../src/routes/settings/plugins/marketplace.testkit'
import { AgentBrowser, fixtureServeEnv, squawkCli } from './agent-browser'
import { withFiniteLive } from './finite-live'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { clickOperation, NAME, publishPackage } from './plugin-operations.testkit'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * Global Settings → Plugins changes real plugins: the server runs `hsq plugins`, and npm reads a
 * registry on loopback (spec 2026-12-25-plugin-marketplace § The page).
 */

const LIST_ROUTE = '*/api/v1/plugins/marketplace'
const CAPACITY_ROUTE = '*/api/v1/workspace/capacity'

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

const publish = (version: string) => publishPackage(root, registry, version)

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

const runOperation = (selector: string) => clickOperation(browser, url, selector)

const DIRECT_BUTTON = '[data-slot="plugin-direct-source"] button'
const DIRECT_TOP = `document.querySelector('${DIRECT_BUTTON}')?.getBoundingClientRect().top`

/** Holds the plugin list in the page until the test calls `answerList()`. */
const HOLD_LIST = `
  const send = window.fetch.bind(window)
  const released = new Promise(resolve => { window.answerList = () => resolve() })
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href)
    if (pathname === '/api/v1/plugins/marketplace') await released
    return send(input, init)
  }`

/** Keeps each new position of the button, read on every frame, in `window.directTops`. */
const RECORD_TOPS = `(() => {
  window.directTops = []
  const read = () => {
    const top = ${DIRECT_TOP}
    if (top !== window.directTops.at(-1)) window.directTops.push(top)
    requestAnimationFrame(read)
  }
  read()
})()`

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

  it('uses the pinned local process for a phone review and cancels without installing', { timeout: 90_000 }, async () => {
    publish('1.3.0')
    browser.setViewport(390, 844)
    browser.goto(`${url}/hosts`)
    browser.click('#host-local [data-action="host-plugins"]')
    browser.click('[data-slot="host-plugins"] [role="tab"]:last-child')
    browser.click('[data-slot="plugin-direct-source"] button')
    browser.fill('[data-slot="plugin-direct-field"]', NAME)
    await runOperation('[data-slot="plugin-direct-source"] button[type="submit"]')
    waitForText(DIALOG, 'Version1.3.0')
    expect(browser.text(DIALOG)).toContain('This server (local)')
    browser.press('Escape')
    browser.waitForFunction(`!document.querySelector('${DIALOG}')`)
    browser.click('[data-slot="host-plugins"] [role="tab"]:first-child')
    waitForText('[data-slot="centered-state"] h2', 'No plugins installed')
  })

  for (const [width, height] of [[390, 844], [1440, 900]] as const) {
    it(`keeps the controls in place when the plugin list answers, ${width}px`, async () => {
      // A reading that arrives now can add a line to the host row above.
      browser.routeJson(CAPACITY_ROUTE, { cpu: 'measuring', memory: 'measuring', ageMs: null })
      try {
        browser.setViewport(width, height)
        await withFiniteLive(browser, () => {
          browser.goto(`${url}/hosts`)
          browser.click('#host-local [data-action="host-plugins"]')
          browser.click('[data-slot="host-plugins"] [role="tab"]:last-child')
          browser.waitForFunction(`document.querySelector('[data-slot="plugins-skeleton"]') !== null`)
          browser.evaluate(`document.querySelector('${DIRECT_BUTTON}').scrollIntoView({ block: 'center', behavior: 'instant' })`)
          const pending = waitForSettledSample<number>(browser, DIRECT_TOP)
          browser.evaluate(RECORD_TOPS)
          browser.evaluate('window.answerList()')
          waitForText('[data-slot="centered-state"] h2', 'No plugins found')
          waitForSettledSample<number>(browser, DIRECT_TOP)
          expect(browser.evaluate('window.directTops')).toEqual([pending])
        }, HOLD_LIST)
      } finally {
        browser.unroute(CAPACITY_ROUTE)
      }
    })
  }
})

import type { ChildProcess } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { closeSheet, GROUND_SHEET, openGroundSheet, openSwitchSheet, SWITCH_SHEET } from './phone-sheets.testkit'
import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { focusWithKeyboard } from './contrast'
import { openSwitchPanel, station, switchRow, waitForBar } from './desktop-bar.testkit'
// fixture-server starts: 1

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const fixtures: Array<{ root: string; server: ChildProcess; url: string; project: string; remote: boolean }> = []
let browser: AgentBrowser
beforeAll(async () => {
  for (const remote of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'cez-header-'))
    execFileSync('git', ['init', '-b', 'main', root], { stdio: 'ignore' })
    execFileSync('git', ['-C', root, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' })
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/example/header-fixture.git'], { stdio: 'ignore' })
    mkdirSync(join(root, '.ai/squawk'), { recursive: true })
    seedRuns(root, [RUN_STATUS.done, RUN_STATUS.failed].map(status => ({
      id: status, title: `${status} task`, task: 'Header test', workflow: 'default', status,
      createdAt: '2026-09-01T00:00:00Z', finishedAt: '2026-09-01T01:00:00Z', tokensUsed: 0, archived: false, steps: [],
    } satisfies Partial<RunRecord>)))
    const server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
      env: fixtureServeEnv(root, { HSQ_REMOTE: remote ? '1' : '0', HSQ_AUTOMATIONS: '1' }), stdio: 'ignore',
    })
    fixtures.push({ root, server, url: '', project: '', remote })
    const url = await waitForFixtureServer(server)
    fixtures[fixtures.length - 1]!.url = url
    fixtures[fixtures.length - 1]!.project = await bootProjectId(url)
  }
  mkdirSync(artifacts, { recursive: true })
  browser = AgentBrowser.open(`header-${process.pid}`)
})
afterAll(async () => {
  browser?.close()
  for (const fixture of fixtures) {
    await stopFixtureServer(fixture.server)
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

function settleMenu() {
  browser.moveTo(0, 0)
  browser.waitForFunction(`(() => {
    const menu = document.querySelector('[role="menu"]')
    return menu && getComputedStyle(menu).opacity === '1' &&
      menu.getAnimations().every(animation => animation.playState !== 'running') &&
      document.querySelector('[data-slot="tooltip-content"]') === null
  })()`)
}

describe('project header actions', () => {
  it('clears both finished signal states through Mark all read without a reload', async () => {
    const fixture = fixtures[0]!
    browser.setViewport(1440, 900)
    browser.goto(`${fixture.url}/p/${fixture.project}/`)
    const finished = `${station('finished')} [data-slot="station-count"]`
    const row = switchRow(fixture.project)
    const trigger = `${row} [data-slot="project-menu-trigger"]`
    // The unread failure is the Finished station's count and the current project's fact.
    browser.waitForFunction(`document.querySelector('${finished}[data-tone="red"]') !== null`)
    openSwitchPanel(browser)
    browser.waitForFunction(`document.querySelector('${row}')?.textContent.includes('1 failed, 1 finished results unread')`)
    browser.click(trigger)
    browser.waitForFunction(`document.querySelector('[role="menu"]')?.textContent.includes('2 unread')`)
    browser.click('[role="menu"] [role="menuitem"]:first-child')
    // Both unread results go: no green count takes the red one's place.
    browser.waitForFunction(`document.querySelector('${finished}') === null && document.querySelector('${row}')?.textContent.includes('idle')`)
    const records = await fetch(`${fixture.url}/api/v1/runs`).then(response => response.json()) as Array<{ seenAt?: string | undefined }>
    expect(records).toHaveLength(2)
    expect(records.every(run => typeof run.seenAt === 'string')).toBe(true)
    browser.waitForFunction(`document.querySelector('[role="menu"]') === null && document.activeElement === document.querySelector('${trigger}')`)
    focusWithKeyboard(browser, trigger)
    browser.press('Enter')
    expect(browser.waitForValue(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.includes('Mark all read'))?.getAttribute('aria-disabled')`)).toBe('true')
  })

  it.each(['dark', 'light'])('keeps the remote project row and menu free of host actions in %s theme', theme => {
    const fixture = fixtures[1]!
    browser.setViewport(1440, 900)
    browser.goto(`${fixture.url}/p/${fixture.project}/`)
    waitForBar(browser)
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    openSwitchPanel(browser)
    const row = switchRow(fixture.project)
    expect(browser.waitForValue(`document.querySelector('${row} [data-slot="switch-branch"]')?.textContent`, value => value === 'main')).toBe('main')
    focusWithKeyboard(browser, `${row} [data-slot="project-menu-trigger"]`)
    browser.press('Enter')
    const menu = browser.waitForValue(`document.querySelector('[role="menu"]')?.textContent`, value => typeof value === 'string' && value.includes('Mark all read')) as string
    expect(menu).not.toMatch(/Copy path|Open in/)
    settleMenu()
    browser.screenshot(`${artifacts}/sidebar-remote-${theme}.png`)
  })

  it.each(['dark', 'light'])('keeps all view controls reachable at 360px in %s theme', theme => {
    const fixture = fixtures[0]!
    browser.setViewport(360, 640)
    browser.goto(`${fixture.url}/p/${fixture.project}/`)
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    // The tab bar has the stations and its Ground sheet the rest, so "every view is reachable at
    // 360px" is asserted there, at 44px.
    const tabs = waitForSettledSample(browser, `Array.from(document.querySelectorAll('[data-slot="mobile-tab-bar"] a, [data-slot="mobile-tab-bar"] button')).map(el => ({ width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height }))`, value => Array.isArray(value) && value.length > 0) as Array<{ width: number; height: number }>
    expect(tabs.length).toBeGreaterThanOrEqual(3)
    expect(tabs.every(size => size.width >= 44 && size.height >= 44)).toBe(true)
    openGroundSheet(browser)
    // Automations arrives with health capabilities, after the permanent rows render.
    const expectedRows = ['/git', '/skills', '/workflows', '/reports', '/settings', '/automations', '/tools', '/hosts', '/settings/global/appearance']
    const rows = browser.waitForValue(`Array.from(document.querySelectorAll('${GROUND_SHEET} [data-slot="ground-group"] a')).map(el => el.getAttribute('href').replace(/^\\/p\\/[^/]+/, ''))`, value => Array.isArray(value) && value.length === expectedRows.length) as string[]
    expect([...rows].sort()).toEqual([...expectedRows].sort())
    closeSheet(browser, GROUND_SHEET)
    // The project switch has the project menu, on the current project's row.
    openSwitchSheet(browser)
    const trigger = `${SWITCH_SHEET} [data-slot="switch-project"][data-project-id="${fixture.project}"] [data-slot="project-menu-trigger"]`
    const size = waitForSettledSample(browser, `(() => { const el = document.querySelector('${trigger}'); if (!el) return null; const box = el.getBoundingClientRect(); return { width: box.width, height: box.height, inLink: !!el.closest('a') } })()`) as { width: number; height: number; inLink: boolean }
    expect(size.width).toBeGreaterThanOrEqual(44)
    expect(size.height).toBeGreaterThanOrEqual(44)
    expect(size.inLink).toBe(false)
    browser.click(trigger)
    const menu = browser.waitForValue(`document.querySelector('[role="menu"]')?.textContent`, value => typeof value === 'string' && value.includes('Copy path')) as string
    expect(menu).toContain('Mark all read')
    expect(menu).toContain('Open in')
    settleMenu()
    browser.screenshot(`${artifacts}/sidebar-mobile-${theme}.png`)
  })
})

import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { marketplace, REPORTS, SOURCE_ONLY, TOO_NEW, WEBHOOKS } from '../src/routes/settings/plugins/marketplace.testkit'
import { AgentBrowser, readTestEnv } from './agent-browser'
import { settleVisual, waitForSettledSample } from './visual-ready'

/**
 * Global Settings → Plugins with the marketplace answer served through Chrome's network layer, so
 * the server never reads npm or GitHub (spec 2026-12-25-plugin-marketplace § The page).
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const LIST_ROUTE = '*/api/v1/plugins/marketplace'
const SEARCH_ROUTE = '*/api/v1/plugins/marketplace?*'
const NAMES = `[...document.querySelectorAll('[data-slot="plugin-entry"] h3')].map(el => el.textContent)`

let browser: AgentBrowser
let baseUrl: string

beforeAll(() => {
  baseUrl = readTestEnv().baseUrl
  browser = AgentBrowser.open(`e2e-plugin-marketplace-${process.pid}`)
  browser.setViewport(1440, 900)
  browser.routeJson(LIST_ROUTE, marketplace([WEBHOOKS, REPORTS, TOO_NEW, SOURCE_ONLY]))
  browser.routeJson(SEARCH_ROUTE, marketplace([]))
}, 120_000)

afterAll(() => {
  browser?.unroute(LIST_ROUTE)
  browser?.unroute(SEARCH_ROUTE)
  browser?.close()
})

const waitForNames = (expected: string[]) => {
  browser.waitForFunction(`JSON.stringify(${NAMES}) === ${JSON.stringify(JSON.stringify(expected))}`)
}

/** The space between the tab bar and its selected tab, above and below. */
const TAB_INSETS = `(() => {
  const [bar, tab] = ['[data-slot="tabs-list"]', '[data-slot="tabs-trigger"][data-state="active"]'].map(selector => document.querySelector(selector).getBoundingClientRect())
  return [tab.top - bar.top, bar.bottom - tab.bottom]
})()`

describe('the plugin marketplace', () => {
  it('opens from Workspace tools, filters, searches and clears', () => {
    browser.goto(`${baseUrl}/tools`)
    // A missing tool's hint and the checkout folder can still move the button.
    browser.waitForFunction(`document.querySelector('[data-slot="tool-row"]') !== null &&
      document.querySelector('[data-slot="projects-checkout"] [data-slot="path"]') !== null`)
    browser.click('[data-slot="tools-plugins"]')
    waitForNames([WEBHOOKS.name, REPORTS.name, TOO_NEW.name, SOURCE_ONLY.name])
    expect(waitForSettledSample(browser, TAB_INSETS)).toEqual([3, 3])

    browser.click('[data-slot="plugin-tier-filter"] [data-value="third-party"]')
    browser.click('[data-slot="plugin-compatible-filter"]')
    waitForNames([REPORTS.name, SOURCE_ONLY.name])

    browser.fill('[data-slot="plugin-search"]', 'no such plugin')
    browser.waitForFunction(`document.querySelector('[data-slot="centered-state"] h2')?.textContent === 'No plugins match'`)
    browser.click('[data-slot="centered-state"] button')
    waitForNames([WEBHOOKS.name, REPORTS.name, TOO_NEW.name, SOURCE_ONLY.name])
  })

  it('fits a 360 px phone with 44 px touch targets', () => {
    browser.setViewport(360, 780)
    browser.goto(`${baseUrl}/settings/global/plugins?tab=marketplace`)
    waitForNames([WEBHOOKS.name, REPORTS.name, TOO_NEW.name, SOURCE_ONLY.name])
    settleVisual(browser, '[data-slot="plugins-section"]', { idle: true })
    const [scrollWidth, innerWidth, small] = waitForSettledSample<[number, number, string[]]>(
      browser,
      `(() => {
        const targets = [...document.querySelectorAll('[data-slot="plugins-section"] :is(a, button:not([role=switch]), input)')]
        const small = targets.filter(el => { const box = el.getBoundingClientRect(); return box.width < 44 || box.height < 44 })
        return [document.documentElement.scrollWidth, window.innerWidth, small.map(el => el.outerHTML.slice(0, 120))]
      })()`,
    )
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth)
    expect(small).toEqual([])
    expect(waitForSettledSample(browser, TAB_INSETS)).toEqual([3, 3])
    browser.screenshot(`${artifactsDir}/plugin-marketplace-phone.png`)
  })
})

import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, readTestEnv } from './agent-browser'
import { expectSectionPage } from './section-page.testkit'

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
let browser: AgentBrowser
let base: string
beforeAll(() => {
  base = readTestEnv().baseUrl
  mkdirSync(artifacts, { recursive: true })
  browser = AgentBrowser.open(`settings-sidebar-${process.pid}`)
})
afterAll(() => browser?.close())

const sidebar = '[data-slot="settings-sidebar"]'

describe('Settings section list (#622), the first column of the page (hearsay-tools/squawk#5570)', () => {
  for (const theme of ['light', 'dark']) {
    it(`${theme}: navigates between project and global sections with one section list, inside the page`, () => {
      browser.setViewport(1440, 900)
      browser.goto(`${base}/p/default/settings/agent-defaults`)
      browser.waitForFunction(`document.querySelector('${sidebar} [data-section="agent-defaults"][aria-current="page"]') !== null`)
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      const facts = waitForSettledSample(browser, `(() => {
        const row = document.querySelector('${sidebar} [data-section="agent-defaults"]');
        const nav = document.querySelector('${sidebar}');
        if (!row || !nav) return null;
        return { groups: [...nav.querySelectorAll('nav')].map(n => n.dataset.scope),
          lists: document.querySelectorAll('${sidebar}').length,
          inPage: nav.closest('[data-slot="main"] [data-slot="section-page-list"]') !== null,
          taskList: document.querySelector('[data-slot="task-quick-list"]') !== null };
      })()`)
      expect(facts).toEqual({ groups: ['project', 'global'], lists: 1, inPage: true, taskList: true })
      browser.screenshot(`${artifacts}/settings-sidebar-${theme}.png`, { viewport: true })
      browser.click(`${sidebar} [data-section="appearance"]`)
      expect(browser.waitForValue(`document.querySelector('${sidebar} [data-section="appearance"][aria-current="page"]')?.getAttribute('href')`)).toBe('/settings/global/appearance')
      browser.waitForFunction(`document.querySelector('[data-route="settings-global-appearance"]') !== null`)
      browser.goto(`${base}/settings/global/appearance`)
      browser.waitForFunction(`document.querySelector('${sidebar} [data-section="appearance"][aria-current="page"]') !== null`)
      // A global page shows no project group, and links the workspace pages (hearsay-tools/squawk#5163).
      // The core rows mount before health supplies the workspace plugin links.
      expect(browser.waitForValue(`document.querySelector('${sidebar} [data-slot="settings-workspace-nav"] a[href="/working"]') && JSON.stringify({ groups: [...document.querySelectorAll('${sidebar} [data-slot="settings-nav"]')].map(n => n.dataset.scope),
        workspace: [...document.querySelectorAll('${sidebar} [data-slot="settings-workspace-nav"] a')].map(a => a.getAttribute('href')) })`))
        .toBe(JSON.stringify({ groups: ['global'], workspace: ['/needs-you', '/working', '/finished', '/tools'] }))
      browser.goto(`${base}/p/default/settings/agent-defaults`)
      browser.waitForFunction(`document.querySelector('${sidebar} [data-section="agent-defaults"][aria-current="page"]') !== null`)
      // The project index has its own row, General, and the Settings view tab lands there too.
      browser.click(`${sidebar} [data-section="general"]`)
      browser.waitForFunction(`document.querySelector('[data-route="settings"]') !== null`)
      expect(browser.waitForValue(`document.querySelector('${sidebar} [aria-current="page"]')?.dataset.section`)).toBe('general')
      browser.goto(`${base}/p/default/settings/agent-defaults`)
      browser.waitForFunction(`document.querySelector('[data-route="settings-agent-defaults"]') !== null`)
      browser.click('[data-slot="view-tabs"] a[aria-label="Settings"]')
      expect(browser.waitForValue(`document.querySelector('[data-route="settings"]') && document.querySelector('${sidebar} [aria-current="page"]')?.dataset.section`)).toBe('general')
      browser.click('[data-slot="view-tabs"] a[aria-label="Needs you"]')
      browser.waitForFunction(`document.querySelector('[data-slot="task-quick-list"]') !== null && document.querySelector('${sidebar}') === null`)
    })
  }

  it('shows the list on a wide page and the picker on a narrow one, never both (hearsay-tools/squawk#5570)', () => {
    expectSectionPage(browser, {
      url: `${base}/p/default/settings/agent-defaults`, ready: '[data-route="settings-agent-defaults"] [data-slot="agents-system-prompt"]',
      list: sidebar, picker: '.settings-section-picker', shot: `${artifacts}/section-page-settings`,
    })
  })

  it('keeps an unsaved edit when the page changes between the list and the picker', () => {
    const prompt = '[data-slot="agents-system-prompt"]'
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/default/settings/agent-defaults`)
    browser.fill(prompt, 'Unsaved words')
    browser.setViewport(1024, 900)
    browser.waitForFunction(`document.querySelector('.settings-section-picker')?.checkVisibility() === true`)
    expect(browser.evaluate(`document.querySelector('${prompt}').value`)).toBe('Unsaved words')
    browser.setViewport(1440, 900)
    browser.waitForFunction(`document.querySelector('${sidebar}')?.checkVisibility() === true`)
    expect(browser.evaluate(`document.querySelector('${prompt}').value`)).toBe('Unsaved words')
  })

  it('scrolls a list longer than the window by itself, and keeps it in place while the page scrolls', () => {
    browser.setViewport(1440, 420)
    browser.goto(`${base}/p/default/settings/agent-defaults`)
    browser.waitForFunction(`document.querySelector('[data-slot="agents-system-prompt"]') !== null`)
    const facts = waitForSettledSample(browser, `(() => {
      const main = document.querySelector('[data-slot="main"]');
      const list = document.querySelector('[data-slot="section-page-list"]');
      const last = list?.querySelector('nav:last-of-type a:last-of-type');
      if (!main || !last) return null;
      main.scrollTop = 200;
      list.scrollTop = list.scrollHeight;
      const box = last.getBoundingClientRect(), view = main.getBoundingClientRect();
      return { pageScrolls: main.scrollTop === 200, listScrolls: list.scrollTop > 0,
        inPlace: Math.abs(list.getBoundingClientRect().top - view.top) <= 1, lastRowShown: box.top >= view.top && box.bottom <= view.bottom };
    })()`)
    expect(facts).toEqual({ pageScrolls: true, listScrolls: true, inPlace: true, lastRowShown: true })
  })

  it('keeps the mobile section picker and index cards at 360px', () => {
    browser.setViewport(360, 640)
    browser.goto(`${base}/settings/global/appearance`)
    browser.waitForFunction(`document.querySelector('[data-route="settings-global-appearance"]') !== null`)
    browser.click('.settings-section-picker summary')
    browser.click('[data-slot="settings-nav-mobile"] [data-section="resources"]')
    browser.waitForFunction(`document.querySelector('[data-route="settings-global-resources"]') !== null`)
    const facts = waitForSettledSample(browser, `(() => {
      const picker = document.querySelector('.settings-section-picker');
      if (!picker || picker.querySelector('summary')?.textContent !== 'Resources') return null;
      return { open: picker.open, sidebarHidden: getComputedStyle(document.querySelector('[data-slot="sidebar"]')).display === 'none',
        overflow: document.documentElement.scrollWidth > innerWidth };
    })()`)
    expect(facts).toEqual({ open: false, sidebarHidden: true, overflow: false })
    // The global area has no index, so its picker has no General entry; the project one does.
    expect(browser.count('[data-slot="settings-nav-mobile"] [data-slot="settings-nav-index"]')).toBe(0)
    browser.goto(`${base}/p/default/settings/agent-defaults`)
    browser.waitForFunction(`document.querySelector('[data-route="settings-agent-defaults"]') !== null`)
    browser.click('.settings-section-picker summary')
    browser.click('[data-slot="settings-nav-mobile"] [data-slot="settings-nav-index"]')
    browser.waitForFunction(`document.querySelector('[data-route="settings"]') !== null`)
    const otherCard = waitForSettledSample<{
      headingInsideCard: boolean
      firstRowAligned: boolean
      gapBelowHeading: number
      minRowHeight: number
      overflow: boolean
    }>(browser, `(() => {
      const card = document.querySelector('[data-slot="settings-other-card"]');
      const heading = card?.querySelector('h2');
      const index = card?.querySelector('[data-slot="settings-index"]');
      if (!card || !heading || !index) return null;
      const cardRect = card.getBoundingClientRect();
      const headingRect = heading.getBoundingClientRect();
      const links = [...index.querySelectorAll('a')].map((a) => a.getBoundingClientRect());
      if (cardRect.height === 0 || links.length === 0) return null;
      return {
        headingInsideCard: headingRect.top >= cardRect.top && headingRect.left >= cardRect.left && headingRect.right <= cardRect.right,
        firstRowAligned: Math.abs(headingRect.left - links[0].left) <= 1,
        gapBelowHeading: Math.round(links[0].top - headingRect.bottom),
        minRowHeight: Math.round(Math.min(...links.map((r) => r.height))),
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    })()`)
    expect(otherCard.headingInsideCard).toBe(true)
    expect(otherCard.firstRowAligned).toBe(true)
    expect(otherCard.gapBelowHeading).toBeLessThanOrEqual(16)
    expect(otherCard.minRowHeight).toBeGreaterThanOrEqual(44)
    expect(otherCard.overflow).toBe(false)
    browser.screenshot(`${artifacts}/settings-sidebar-mobile.png`, { viewport: true })
  })
})

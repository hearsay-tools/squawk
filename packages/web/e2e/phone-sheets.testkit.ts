import type { AgentBrowser } from './agent-browser'

/** The two sheets of the phone shell, each with the control that opens it. */
export const PROJECT_SWITCH = '[data-slot="mobile-top-bar"] [data-slot="project-switch-button"]'
export const SWITCH_SHEET = '[data-slot="project-switch-sheet"]'
export const GROUND_TAB = '[data-slot="mobile-tab-bar"] [data-tab="ground"]'
export const GROUND_SHEET = '[data-slot="ground-sheet"]'

/** A row of the Ground sheet, by the flat path of its page. */
export const groundRow = (path: string) => `${GROUND_SHEET} [data-slot="ground-group"] a[href$="${path}"]`

/** Click `opener` and wait until `sheet` has slid in and stopped. The click waits for the boot: a
 *  navigation closes the sheet, and the project index redirects once the registry answers. */
function openSheet(browser: AgentBrowser, opener: string, sheet: string): void {
  browser.waitForFunction(`window.__cezIdle === true && document.querySelector(${JSON.stringify(opener)}) !== null`)
  browser.click(opener)
  waitForSheet(browser, sheet)
}

export function waitForSheet(browser: AgentBrowser, sheet: string): void {
  browser.waitForStable(`(() => {
    const sheet = document.querySelector(${JSON.stringify(sheet)})
    if (!sheet || sheet.getAnimations().some((animation) => animation.playState === 'running')) return null
    return Math.round(sheet.getBoundingClientRect().bottom)
  })()`, { holdMs: 150, matcher: (bottom: number | null) => bottom !== null })
}

export const openSwitchSheet = (browser: AgentBrowser) => openSheet(browser, PROJECT_SWITCH, SWITCH_SHEET)
export const openGroundSheet = (browser: AgentBrowser) => openSheet(browser, GROUND_TAB, GROUND_SHEET)

export function waitForSheetGone(browser: AgentBrowser, sheet: string): void {
  browser.waitForFunction(`document.querySelector(${JSON.stringify(sheet)}) === null`)
}

export function closeSheet(browser: AgentBrowser, sheet: string): void {
  browser.press('Escape')
  waitForSheetGone(browser, sheet)
}

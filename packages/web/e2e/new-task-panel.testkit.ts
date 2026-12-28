import type { AgentBrowser } from './agent-browser'
import { NEW_TASK_PANEL } from './desktop-bar.testkit'

/** The task text of the New task panel. */
export const PANEL_PROMPT = `${NEW_TASK_PANEL} textarea`

/** The form took the panel's text box into use: a key now goes to it. */
export const waitForPanelPrompt = (browser: AgentBrowser) =>
  browser.waitForFunction(`document.activeElement === document.querySelector('${PANEL_PROMPT}') && !document.activeElement.disabled`)

export const waitForPanel = (browser: AgentBrowser, open: boolean) =>
  browser.waitForFunction(`(document.querySelector('${NEW_TASK_PANEL}') !== null) === ${open}`)

/** Press Start task of the shown issue or pull request. It opens the panel and starts nothing. */
export function openItemPanel(browser: AgentBrowser, place: 'header' | 'row' = 'header'): void {
  const start = `[data-action="gh-${place}-start"]`
  // The button waits for the list of tasks.
  browser.waitForFunction(`document.querySelector('${start}')?.disabled === false`)
  browser.click(start)
  waitForPanelPrompt(browser)
}

/** Open the menu of skills and workflows of the panel, with the focus in its search field. */
export function openSourceMenu(browser: AgentBrowser): void {
  browser.click(`${NEW_TASK_PANEL} [data-slot="source-pill"]`)
  browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]') !== null`)
  browser.waitForFunction(`document.activeElement.dataset.slot === 'command-input'`)
}

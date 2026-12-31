import type { AgentBrowser } from './agent-browser'
import { dismissWithEscape } from './contrast'
import { settleVisual } from './visual-ready'

/** The bar of the desktop shell (from 768 px) and its panels. The phone bars are in the page too,
 *  hidden, so every selector here starts at the bar. */
export const BAR = '[data-slot="station-bar"]'
export const BAR_SWITCH = `${BAR} [data-slot="project-switch-button"]`
export const SWITCH_PANEL = '[data-slot="project-switch-panel"]'
export const GROUND_BUTTON = `${BAR} [data-slot="ground-button"]`
export const GROUND_MENU = '[role="menu"]:has([data-slot="ground-group"])'
export const BAR_NEW_TASK = `${BAR} [data-bar-item="new-task"]`
/** The same button in the top bar of a list screen, below `md`. */
export const PHONE_NEW_TASK = '[data-slot="mobile-top-bar"] [data-bar-item="new-task"]'
export const BAR_SEARCH = `${BAR} [data-slot="bar-search"]`
/** New task opens here, beside the page. */
export const NEW_TASK_PANEL = '[data-slot="new-task-panel"]'
/** The list beside a thread. It is open by default from 1404 px. */
export const TASK_LIST = '[data-slot="thread-task-list"]'

export type StationId = 'needs-you' | 'working' | 'finished' | 'github'

export const station = (id: StationId) => `${BAR} [data-slot="station"][data-station="${id}"]`
export const currentStation = (id: StationId) => `${station(id)}[aria-current="page"]`
/** A page of the Ground menu, by the flat path of its page. The row exists while the menu is open. */
export const groundItem = (path: string) => `${GROUND_MENU} [data-slot="ground-group"] a[href$="${path}"]`
/** A project under its host in the open switch panel. `host` is `local` for This server. */
export const switchRow = (projectId: string, host = 'local') => `${SWITCH_PANEL} [data-slot="switch-host"] [data-slot="switch-project"][data-project-id="${projectId}"][data-host-id="${host}"]`
/** All projects of a server in the open switch panel. */
export const switchAllProjects = (host = 'local') => `${SWITCH_PANEL} [data-slot="switch-all-projects"][data-host-id="${host}"]`
export const listRow = (runId: string) => `${TASK_LIST} [data-slot="task-row"][data-run-id="${runId}"]`

const exists = (selector: string) => `document.querySelector(${JSON.stringify(selector)}) !== null`

/** The shell answered: the bar has its stations, so the registry is known. */
export function waitForBar(browser: AgentBrowser): void {
  browser.waitForFunction(`window.__cezIdle === true && ${exists(station('needs-you'))}`)
}

/** A click on a control of the bar. It waits for the boot: a navigation closes an open panel, and
 *  the project index redirects once the registry answers. */
function openPanel(browser: AgentBrowser, opener: string, panel: string): void {
  waitForBar(browser)
  browser.click(opener)
  browser.waitForFunction(exists(panel))
}

export const openGroundMenu = (browser: AgentBrowser) => openPanel(browser, GROUND_BUTTON, GROUND_MENU)
export const openSwitchPanel = (browser: AgentBrowser) => openPanel(browser, BAR_SWITCH, SWITCH_PANEL)

/** Waits until the health answer reached the shell: only then does Ground have its version, and the
 *  bar and Ground their plugin and forge entries. Leaves the menu closed. */
export function waitForHealth(browser: AgentBrowser): void {
  openGroundMenu(browser)
  browser.waitForFunction(exists(`${GROUND_MENU} [data-slot="version-chip"]`))
  closeGroundMenu(browser)
}

export const closeGroundMenu = (browser: AgentBrowser) => dismissWithEscape(browser, { content: GROUND_MENU, focus: GROUND_BUTTON })
export const closeSwitchPanel = (browser: AgentBrowser) => dismissWithEscape(browser, { content: SWITCH_PANEL, focus: BAR_SWITCH })

/** Goes to a page of the Ground menu by its row. */
export function goToGround(browser: AgentBrowser, path: string): void {
  openGroundMenu(browser)
  const row = groundItem(path)
  settleVisual(browser, row)
  browser.click(row)
  browser.waitForFunction(`!(${exists(GROUND_MENU)}) && location.pathname.endsWith(${JSON.stringify(path)}) && document.querySelector(${JSON.stringify(`${GROUND_BUTTON}[aria-current="page"]`)}) !== null`)
}

/** The labels of the stations, then of each Ground group, in their order. Leaves the menu closed. */
export function navigationLabels(browser: AgentBrowser): { stations: string[]; ground: string[][] } {
  openGroundMenu(browser)
  const labels = browser.evaluate(`(() => ({
    stations: [...document.querySelectorAll(${JSON.stringify(`${BAR} [data-slot="station"]`)})].map((el) => el.dataset.station),
    ground: [...document.querySelectorAll(${JSON.stringify(`${GROUND_MENU} [data-slot="ground-group"]`)})].map((group) => [...group.querySelectorAll('a')].map((el) => el.textContent.trim())).filter((group) => group.length > 0),
  }))()`) as { stations: string[]; ground: string[][] }
  closeGroundMenu(browser)
  return labels
}

/** Stores the browser's choice for the list beside a thread. Takes effect at the next page load. */
export function storeTaskList(browser: AgentBrowser, choice: 'open' | 'closed'): void {
  browser.evaluate(`localStorage.setItem('cez-thread-task-list', ${JSON.stringify(choice)})`)
}

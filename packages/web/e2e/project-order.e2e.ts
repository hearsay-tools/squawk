import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { AgentBrowser } from './agent-browser'
import { focusWithKeyboard } from './contrast'
import { pollFor, pollJson } from './poll'
import { startProjectsFixture, type ProjectsFixture } from './projects-fixture'
import { pathShown } from './route-shown'
import { openSwitchPanel, switchRow, SWITCH_PANEL } from './desktop-bar.testkit'

/**
 * The hand-picked project order (hearsay-tools/cezarion#438, port of open-mercato/cezar#952), end
 * to end on the project switch: a pointer drag on a row and a keyboard reorder on its grip, each
 * persisted to `~/.cezar/ui-state.json`, kept across a reload and seen by a second, separate
 * browser.
 *
 * The extra projects are throwaway git repos registered next to the boot project. The repos
 * and the server belong to this spec, and every test starts from a cleared order through the API.
 */

const sessionId = `e2e-project-order-${process.pid}`
const secondSessionId = `e2e-project-order-second-${process.pid}`
const DESKTOP = { width: 1600, height: 900 }
const [A, B, C] = ['e2e-order-a', 'e2e-order-b', 'e2e-order-c'] as const
const EXTRA = [A, B, C]

let browser: AgentBrowser
let second: AgentBrowser | undefined
let baseUrl: string
let bootProject: string
let fixture: ProjectsFixture | undefined

beforeAll(async () => {
  fixture = await startProjectsFixture('cezar-e2e-order-', EXTRA.map((id) => ({ id, name: id })))
  ;({ baseUrl, bootProject } = fixture)

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(DESKTOP.width, DESKTOP.height)
})

afterAll(async () => {
  browser?.close()
  second?.close()
  await fixture?.stop()
})

/** Clear the stored order through the route (the whole `sidebar` object, as the cockpit sends it). */
beforeEach(async () => {
  const current = await pollJson<{ sidebar?: Record<string, unknown> }>(`${baseUrl}/api/v1/workspace/ui-state`, AbortSignal.timeout(2_000))
  const { projectOrder: _dropped, ...sidebar } = current.sidebar ?? {}
  const res = await fetch(`${baseUrl}/api/v1/workspace/ui-state`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ sidebar }),
  })
  expect(res.status).toBe(200)
})

const REGISTRY_ORDER = () => [bootProject, ...EXTRA]
const LOCAL = `${SWITCH_PANEL} [data-slot="switch-host"][data-host-id="local"]`
const ORDER_JS = `[...document.querySelectorAll('${LOCAL} [data-slot="switch-project"]')].map((el) => el.getAttribute('data-project-id')).join(',')`

/** The switch's order, once it equals `expected`. */
function waitForSwitchOrder(on: AgentBrowser, expected: string[]): string {
  return on.waitForValue<string>(ORDER_JS, (value: string) => value === expected.join(','))
}

/** The stored order, once the server holds `expected`. */
function waitForStoredOrder(expected: string[]): Promise<string[]> {
  return pollFor(
    async (signal) => {
      const state = await pollJson<{ sidebar?: { projectOrder?: string[] } }>(`${baseUrl}/api/v1/workspace/ui-state`, signal)
      const stored = state.sidebar?.projectOrder
      return stored?.join(',') === expected.join(',') ? stored : undefined
    },
    () => `ui-state never stored projectOrder ${expected.join(',')}`,
  )
}

/** Lift with Space and wait until the lift has HELD across consecutive polls. dnd-kit marks the
 *  row lifted at once but adds its keydown listener in a `setTimeout` after the lift
 *  (`@dnd-kit/core` 6.3.1 `KeyboardSensor.attach`), and an arrow that lands in that gap is
 *  dropped. A held sample spans a poll interval, which that zero-delay timer has always run
 *  inside. */
function liftWithSpace(on: AgentBrowser, id: string): void {
  on.press('Space')
  on.waitForStable(`document.querySelector('${switchRow(id)}')?.hasAttribute('data-dragging') === true`, { holdMs: 150 })
}

/** Press a key during a keyboard drag, then wait for dnd-kit's live region to say it took. Keys
 *  sent back to back land before the sortable has processed the previous move, which a hand on a
 *  keyboard never does — so each step waits for its own announcement. */
function pressAndHear(on: AgentBrowser, key: string, announcement: string): void {
  on.press(key)
  on.waitForFunction(
    `[...document.querySelectorAll('[id^="DndLiveRegion"]')].some((el) => el.textContent.includes(${JSON.stringify(announcement)}))`,
  )
}

/** Open the boot project and its switch, and wait until the rows are sortable. */
function openSwitch(on: AgentBrowser): void {
  on.goto(baseUrl + `/p/${bootProject}/`)
  openSwitchPanel(on)
  // Sortable once the ui-state and the drag code have loaded: dnd-kit attaches its instructions to
  // the grip.
  on.waitForFunction(
    `document.querySelectorAll('${LOCAL} [data-slot="switch-grip"][aria-describedby^="DndDescribedBy"]').length === ${REGISTRY_ORDER().length}`,
  )
}

describe('project order', () => {
  it('drags a row with the pointer, without following its link, and keeps the order after a reload', async () => {
    openSwitch(browser)
    waitForSwitchOrder(browser, REGISTRY_ORDER())

    // Measured in the same poll that confirms both rows are laid out.
    const points = browser.waitForStable<{ from: { x: number; y: number }; to: { x: number; y: number } } | null>(`(() => {
      const box = (selector) => document.querySelector(selector)?.getBoundingClientRect()
      const from = box('${switchRow(A)}'), to = box('${switchRow(C)}')
      if (!from || !to || from.height === 0 || to.height === 0) return null
      return { from: { x: Math.round(from.x + from.width / 2), y: Math.round(from.y + from.height / 2) },
               to: { x: Math.round(to.x + to.width / 2), y: Math.round(to.y + to.height / 2) + 4 } }
    })()`, { holdMs: 150 })
    browser.dragHeld(points!.from, points!.to, {
      lifted: `document.querySelector('${switchRow(A)}')?.hasAttribute('data-dragging')`,
      // dnd-kit's live region says where the drop would land once it has measured the targets.
      over: `[...document.querySelectorAll('[id^="DndLiveRegion"]')].some((el) => el.textContent.includes('${A} moved to position 4 of 4'))`,
    })

    const expected = [bootProject, B, C, A]
    expect(waitForSwitchOrder(browser, expected)).toBe(expected.join(','))
    // The click that ended the drag landed on a link; it must not have navigated anywhere.
    pathShown(browser, `/p/${bootProject}/needs-you`)
    expect(await waitForStoredOrder(expected)).toEqual(expected)

    openSwitch(browser)
    expect(waitForSwitchOrder(browser, expected)).toBe(expected.join(','))
  })

  it('reorders from the keyboard on the grip, and a second browser sees the same order', async () => {
    openSwitch(browser)
    waitForSwitchOrder(browser, REGISTRY_ORDER())

    const grip = `${switchRow(C)} [data-slot="switch-grip"]`
    focusWithKeyboard(browser, grip)
    liftWithSpace(browser, C)
    pressAndHear(browser, 'ArrowUp', `${C} moved to position 3 of 4.`)
    pressAndHear(browser, 'ArrowUp', `${C} moved to position 2 of 4.`)
    pressAndHear(browser, 'Space', `${C} dropped at position 2 of 4.`)

    const expected = [bootProject, C, A, B]
    expect(waitForSwitchOrder(browser, expected)).toBe(expected.join(','))
    expect(await waitForStoredOrder(expected)).toEqual(expected)
    // Focus returns to the grip it lifted from, so the next move is one keypress away.
    expect(browser.waitForValue(`document.activeElement?.getAttribute('data-slot')`, (value) => value === 'switch-grip')).toBe('switch-grip')

    // A separate browser session: its own storage, nothing shared but the server.
    second = AgentBrowser.open(secondSessionId)
    second.setViewport(DESKTOP.width, DESKTOP.height)
    openSwitch(second)
    expect(waitForSwitchOrder(second, expected)).toBe(expected.join(','))
  })
})

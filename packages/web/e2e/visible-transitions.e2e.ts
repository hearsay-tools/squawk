import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser } from './agent-browser'
import { VISIBLE_TRANSITIONS_ENDED, waitForVisibleTransitions } from './visual-ready'

/**
 * hearsay-tools/squawk#5072: a theme fade that runs when its `content-visibility: auto` row
 * scrolls out of view stays in `document.getAnimations()` while the row is skipped. A wait for
 * "no CSS transition at all" then never ends. The fade is one minute long, so it still runs at
 * every read below.
 */
const page = `<!doctype html><style>
  :root { --ink: rgb(255, 255, 255) } .light { --ink: rgb(0, 0, 0) }
  #scroller { height: 400px; overflow: auto }
  .row { content-visibility: auto; contain-intrinsic-size: auto 50px }
  #fade { color: var(--ink); transition: color 60s linear }
  .spacer { height: 20000px }
</style><div id="scroller"><div class="row"><span id="fade">row</span></div><div class="spacer"></div></div>`
let browser: AgentBrowser
beforeAll(() => {
  browser = AgentBrowser.open(`visible-transitions-${process.pid}`)
  browser.goto(`data:text/html,${encodeURIComponent(page)}`)
  browser.waitForFunction(`document.getElementById('fade') !== null`)
})
afterAll(() => browser?.close())

const fadeTransitions = `document.getAnimations().filter(animation => animation instanceof CSSTransition && animation.effect.target.id === 'fade').length`
const fadeShown = (shown: boolean) => browser.waitForValue(`document.getElementById('fade').checkVisibility({ contentVisibilityAuto: true })`,
  (value): value is boolean => value === shown, { failure: `the fade row did not become ${shown ? 'shown' : 'skipped'}` })

it('ignores a fade in a skipped row and waits for a fade in a shown row', () => {
  fadeShown(true)
  expect(browser.evaluate(`(() => {
    document.documentElement.classList.add('light');
    getComputedStyle(document.getElementById('fade')).color;
    return ${fadeTransitions};
  })()`)).toBe(1)
  // A shown row's fade blocks the wait.
  expect(browser.evaluate(VISIBLE_TRANSITIONS_ENDED)).toBe(false)

  browser.evaluate(`document.getElementById('scroller').scrollTop = 15000`)
  fadeShown(false)
  // The skipped row keeps its fade in the document's list, and only the shown-element wait ends.
  expect(browser.evaluate(fadeTransitions)).toBe(1)
  waitForVisibleTransitions(browser)

  browser.evaluate(`document.getElementById('scroller').scrollTop = 0`)
  fadeShown(true)
  expect(browser.evaluate(VISIBLE_TRANSITIONS_ENDED)).toBe(false)
})

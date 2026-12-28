import { writeMockSkills, refreshMockSkills } from './runner-skills-fixture'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectForge, bootProjectId, readTestEnv } from './agent-browser'
import { servedRoot } from './served-project'
import { PROJECT_SWITCH } from './phone-sheets.testkit'
import { waitForStatus } from './poll'

/**
 * The R7 iOS sweep (spec step 21): every primary view at an iPhone viewport (390×844 CSS px),
 * against the shared dry-run environment. Per view this asserts the three things a phone user
 * cannot live without and a desktop-run suite never notices:
 *
 *   1. no horizontal overflow — `document.documentElement.scrollWidth <= window.innerWidth`
 *      (a page that scrolls sideways on a phone is broken, whatever else works);
 *   2. the mobile chrome is reachable — the top bar's project switch exists and is visible,
 *      because below `md` it is the ONLY way to the nav;
 *   3. a screenshot into the e2e artifacts dir, so a checkpoint reviewer sees what an iPhone sees.
 *
 * The own behavior of the sheets (open/close/navigate/overflow-while-open) is smoke.e2e.ts territory
 * and is not re-proven here — this file is about every VIEW fitting the phone, not the chrome.
 *
 * Degradation matrix — only the honestly reachable states run live; the rest are already pinned:
 *   - forge OFF: github.e2e.ts's gating spec asserts whichever branch the LIVE health payload
 *     reports (nav item present iff available), and the structural forge-off branches (hidden
 *     nav item, unavailable explainer) are pinned by the unit suites (nav-items/app-shell/
 *     command-palette tests, github.test.tsx). Here `/github` runs only when the live health
 *     payload reports the forge available — same gate as github.e2e.ts.
 *   - no web/dist: the built-in "run `npm run build:web`" hint page is pinned by the unit tests
 *     on `resolveIndexHtml` (src/server/static-ui.test.ts, R7 Step 1.1). Booting a second,
 *     dist-less environment here would re-prove a pure function — not worth a live spec.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-ios-${process.pid}`

const IPHONE = { width: 390, height: 844 } // iPhone 14/15 CSS pixels

/** The skills view needs one skill row. This spec seeds it rather than counting on the skills
 *  the host or this checkout happens to have (README.md, "Seed the catalog entries a spec
 *  relies on", hearsay-tools/cezarion#1683). */
const SKILL = 'e2e-ios-sweep-skill'

/** The pushed screen's way out (mobile-top-bar.tsx PushedTopBar). */
const BACK_BUTTON = '[data-slot="mobile-top-bar"] [data-slot="mobile-back"]'

let browser: AgentBrowser
let baseUrl: string
let forgeAvailable = false
let restoreSkills: (() => void) | undefined
/** The task-thread view's subject: a dry run this spec starts and settles. */
let threadRunId: string

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  const forge = await bootProjectForge(baseUrl)
  forgeAvailable = forge?.kind === 'github' && forge.available

  restoreSkills = writeMockSkills(servedRoot(), [{ name: SKILL, description: 'An e2e-seeded project skill', scope: 'repo' }])
  await refreshMockSkills(baseUrl)

  // The thread view needs a run. The spec starts its own dry run rather than reading whatever an
  // earlier spec left on the shared server, so the swept thread is the same in every order. It
  // settles the run via /finish, so the shared env is never left holding an open session another
  // spec would trip over.
  const created = (await (
    await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Say hello to the iOS sweep.', workflow: 'quick-task' }),
    })
  ).json()) as { id: string }
  threadRunId = created.id
  // The dry-run mock makes no squawk_done call, so the run parks at `waiting`.
  const status = await waitForStatus(baseUrl, threadRunId, ['waiting', 'review', 'done', 'failed'])
  if (status === 'waiting') {
    await fetch(`${baseUrl}/api/v1/runs/${threadRunId}/finish`, { method: 'POST' })
    await waitForStatus(baseUrl, threadRunId, ['review', 'done', 'failed'])
  }

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(IPHONE.width, IPHONE.height)
}, 180_000)

afterAll(async () => {
  browser?.close()
  restoreSkills?.()
  if (baseUrl) await refreshMockSkills(baseUrl)
})

/** One view's sweep: settle it, then assert the three phone invariants and shoot it.
 *  `ready` waits on real view content (not just the route div) because the lazy routes render
 *  a loading skeleton under the same `data-route` — sampling that would measure the wrong page. */
function sweep(slug: string, path: string, ready: string, chrome: 'list' | 'pushed' = 'list'): void {
  browser.goto(baseUrl + path)
  browser.waitForFunction(`document.querySelector(${JSON.stringify(ready)}) !== null`)

  // The mobile chrome is reachable. A list screen has the project switch (the way to the project
  // list) — its absence strands the user on whatever view they deep-linked. A pushed screen (an
  // opened task, #621) swaps it for Back, the way out to the list, and shows no tab bar.
  if (chrome === 'pushed') {
    expect(browser.count(BACK_BUTTON)).toBe(1)
    expect(browser.isVisible(BACK_BUTTON)).toBe(true)
    expect(browser.count(PROJECT_SWITCH)).toBe(0)
    expect(browser.count('[data-slot="mobile-tab-bar"]')).toBe(0)
  } else {
    expect(browser.count(PROJECT_SWITCH)).toBe(1)
    expect(browser.isVisible(PROJECT_SWITCH)).toBe(true)
  }

  // `<=`, not `===`: the document may be narrower than the viewport, never wider.
  const [scrollWidth, innerWidth] = waitForSettledSample(browser,
    `[document.documentElement.scrollWidth, window.innerWidth]`,
  ) as [number, number]
  expect(scrollWidth, `${path} overflows the iPhone viewport horizontally`).toBeLessThanOrEqual(
    innerWidth,
  )

  // Viewport capture, not full-page: the sweep documents what an iPhone frame shows, and
  // full-page stitching is pathological on the virtualized thread (see agent-browser.ts).
  browser.screenshot(`${artifactsDir}/ios-${slug}.png`, { viewport: true })
}

describe('iOS sweep — every primary view at 390×844', () => {
  it('/finished (finished tasks)', async () => {
    browser.goto(`${baseUrl}/p/${await bootProjectId(baseUrl)}/finished`)
    browser.waitForFunction(`document.querySelector('[data-route="finished"]') !== null`)
    browser.evaluate(`localStorage.removeItem('cez-last-location')`)
    // Ready = the view answered /api/v1/runs: an unread result, the cards/table of read ones, or
    // the empty state. An open result settles the view only when its details are there.
    sweep('finished', '/finished', '[data-route="finished"]:not(:has([data-slot="hangar-result-frame"] [role="status"])) :is([data-slot="tasks-table"], [data-slot="task-cards"], [data-slot="tasks-empty"], [data-slot="hangar-result-frame"])')
  })


  it('/git (Recently on main under the checkout block and section pills)', () => {
    // Bare /git opens on its commits below md too (hearsay-tools/squawk#5169).
    sweep('git', '/p/default/git', '[data-slot="git-phone-sections"] [data-slot="git-sections"]')
  })

  it('/github (forge-gated, like github.e2e.ts)', () => {
    // The shared env runs under HSQ_DRY_RUN=1, whose forge driver always reports available.
    expect(forgeAvailable).toBe(true)
    // Bare /github opens on the All open issues under the filter pills (hearsay-tools/squawk#5169).
    sweep('github', '/p/default/github', '[data-slot="gh-header"] [data-slot="gh-filter-pills"]')
  })

  // Automations are opt-in (#801) and this shared environment runs without the flag, so a sweep
  // here would only measure the "Automations are off" page. The enabled list and editor at 390 px
  // are asserted in automations.e2e.ts, on its own opted-in fixture server.

  it('/workflows (builder)', () => {
    sweep('workflows', '/p/default/workflows', '[data-slot="wb-main"]')
  })

  // Global settings live outside `/p/:projectId` (step 3.5) — swept at their real URLs.
  it('/settings/global/appearance', () => {
    sweep('settings-appearance', '/settings/global/appearance', '[data-route="settings-global-appearance"]')
  })

  it('/settings/skills', () => {
    // The route div renders around a "Loading…" list — wait for a real skill row (the seeded
    // SKILL guarantees one), so the overflow check measures actual content.
    sweep('settings-skills', '/p/default/settings/skills', '[data-slot="skill-row"]')
  })

  it('/settings/agent-defaults', () => {
    sweep('settings-agent-defaults', '/p/default/settings/agent-defaults', '[data-route="settings-agent-defaults"]')
  })

  it('/settings/global/preferences', () => {
    sweep(
      'settings-preferences',
      '/settings/global/preferences',
      '[data-route="settings-global-preferences"]',
    )
  })

  it('/new (full-screen composer)', () => {
    sweep('new', '/p/default/new', '[data-route="new"]')
  })

  it('/tasks/:id (task thread)', () => {
    // The dock (composer area) renders only in the settled thread view, never in the
    // loading skeleton — so waiting on it means the transcript pipe has answered.
    sweep('task-thread', `/p/default/tasks/${threadRunId}`, '[data-slot="thread-dock"]', 'pushed')
  })
})

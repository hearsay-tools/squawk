import { normalizeColorSample } from './contrast'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { visibilitySampleExpression, waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectForge, bootProjectId, readTestEnv } from './agent-browser'
import { withFiniteLive } from './finite-live'
import { readSharedProjects, writeSharedProjects } from './workspace-registry'
import { closeSheet, GROUND_SHEET, groundRow, openGroundSheet, openSwitchSheet, SWITCH_SHEET, waitForSheetGone } from './phone-sheets.testkit'
import { pathShown } from './route-shown'
import { BAR, BAR_NEW_TASK, closeGroundMenu, closeSwitchPanel, currentStation, GROUND_BUTTON, GROUND_MENU, groundItem, navigationLabels, openGroundMenu, openSwitchPanel, switchRow, waitForHealth } from './desktop-bar.testkit'

/**
 * R1 smoke test — the real app, a real Chrome, through the agent-browser provider.
 *
 * Scope stays deliberately small: prove the shell the server serves is the right one, is wired
 * to the right routes, and actually lays out. Feature coverage belongs to the steps that add
 * features; this file must stay fast and boring so a checkpoint failure always means something real.
 *
 * Since Step 2.3 the `/` route renders the real app shell (bar + single scrolling main),
 * so the assertions below are about that shell rather than the old placeholder.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const runId = `e2e-${process.pid}`

const DESKTOP = { width: 1440, height: 900 }
const IPHONE = { width: 390, height: 844 } // iPhone 14/15 CSS pixels

let browser: AgentBrowser
let baseUrl: string

let forgeAvailable = false
let automationsAvailable = false
let bootProject: string

/** A flat route target under the shared env's project prefix (multi-project spec, step 3.2):
 *  every project link is scoped. */
const scoped = (path: string) => `/p/${bootProject}${path}`

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  browser = AgentBrowser.open(runId)
  const health = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as {
    capabilities: { automations: boolean }
  }
  automationsAvailable = health.capabilities.automations
  bootProject = await bootProjectId(baseUrl)
  writeSharedProjects(readSharedProjects().filter((project) => project.id === bootProject))
  forgeAvailable = (await bootProjectForge(baseUrl))?.kind === 'github'
})

/** The stations, then the labels of the project and workspace groups of Ground, in nav order. */
function expectedNavigation() {
  return {
    stations: ['needs-you', 'working', 'finished', ...(forgeAvailable ? ['github'] : [])],
    ground: [
      ['Git', ...(automationsAvailable ? ['Automations'] : []), 'Skills', 'Workflows', 'Reports', 'Settings'],
      ['Tools', 'Hosts', 'Global settings'],
    ],
  }
}

afterAll(() => {
  browser?.close()
})

/** Flip the theme the way the pre-paint script does, then let React pick it up on reload.
 *  Driving the storage key (rather than the toggle button) keeps this independent of where the
 *  toggle currently sits in the chrome. The toggle itself is covered by the unit tests. */
function setTheme(theme: 'light' | 'dark'): void {
  browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)})`)
  browser.goto(baseUrl + scoped('/'))
}

type BrandFacts = {
  text: string
  width: number
  height: number
  color: string
  foreground: string
  headerOverflow: number
}

/** Measure the token-driven Poppins project name as the browser actually paints it. */
function brandFacts(scope: string): BrandFacts {
  return waitForSettledSample(browser, `(() => {
    const root = document.querySelector(${JSON.stringify(scope)})
    const wordmark = root.querySelector('[data-slot="project-switch-name"]')
    // Registry loading paints a real placeholder with a different width. Measure identity
    // only after bootstrap settles, so the two theme samples describe the same project.
    if (window.__cezIdle !== true || !wordmark || wordmark.getBoundingClientRect().width === 0) return null
    const header = root.querySelector('[data-slot="project-switch"]')
    const rect = wordmark.getBoundingClientRect()
    const style = getComputedStyle(wordmark)
    const probe = document.createElement('span')
    probe.style.color = 'var(--foreground)'
    document.body.appendChild(probe)
    const foreground = getComputedStyle(probe).color
    probe.remove()
    return {
      text: wordmark.textContent,
      width: rect.width,
      height: rect.height,
      color: style.color,
      foreground,
      headerOverflow: header.scrollWidth - header.clientWidth,
    }
  })()`) as BrandFacts
}

describe('cockpit app shell', () => {
  beforeEach(() => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
  })

  it('serves the React cockpit at /', () => {
    browser.goto(baseUrl + scoped('/'))

    // React actually mounted — an empty #root would mean the bundle failed to execute,
    // which is the failure a "200 OK" curl check would happily miss.
    expect(browser.evaluate('document.getElementById("root")?.childElementCount ?? 0')).toBeGreaterThan(0)

    // The token-driven background reaches the DOM: compare the shell's computed color against
    // the value `--background` resolves to, rather than a hardcoded rgb() — this stays true
    // when the palette changes, and fails if the token pipeline breaks.
    const [applied, token] = browser.evaluate(`(() => {
      const probe = document.createElement('div')
      probe.style.backgroundColor = 'var(--background)'
      document.body.appendChild(probe)
      const token = getComputedStyle(probe).backgroundColor
      probe.remove()
      const shell = getComputedStyle(document.querySelector('[data-slot="app-shell"]')).backgroundColor
      return [shell, token]
    })()`) as [string, string]
    expect(token).toMatch(/^(?:rgba?|oklch)\(/)
    expect(applied).toBe(token)

    // The legacy shell must not be what we just loaded.
    expect(browser.evaluate('document.getElementById("brand") === null')).toBe(true)
  })

  it('renders the project switch and the whole nav in the bar', () => {
    browser.goto(baseUrl + scoped('/'))

    expect(browser.waitForValue(visibilitySampleExpression(BAR), (visible: boolean | null) => visible === true)).toBe(true)
    expect(browser.isVisible(`${BAR} [data-slot="project-switch-name"]`)).toBe(true)
    browser.waitForFunction(`document.querySelector('${BAR} nav[aria-label="Stations"]') !== null`)
    browser.waitForFunction(`document.querySelector('${currentStation('needs-you')}') !== null`)

    // The GitHub station and the plugin rows wait on the health answer.
    waitForHealth(browser)
    expect(navigationLabels(browser)).toEqual(expectedNavigation())

    expect(browser.text(`${BAR_NEW_TASK}[href="${scoped('/new')}"]`)).toContain('New task')

    // Theme, version and Tools are in Ground, and the bar does not repeat them.
    openGroundMenu(browser)
    expect(browser.count(`${GROUND_MENU} [data-slot="theme-toggle"]`)).toBe(1)
    expect(browser.count(`${GROUND_MENU} [data-slot="version-chip"]`)).toBe(1)
    expect(browser.count(groundItem('/tools'))).toBe(1)
    closeGroundMenu(browser)
    expect(browser.count(`${BAR} [data-slot="theme-toggle"], ${BAR} [data-slot="version-chip"], ${BAR} [aria-label="Add project"]`)).toBe(0)
  })

  it('keeps the themed project name readable and geometry-stable in the bar', () => {
    browser.goto(baseUrl + scoped('/'))
    setTheme('light')
    const light = brandFacts(BAR)

    expect(light.text.length).toBeGreaterThan(0)
    expect(light.color).toBe(light.foreground)
    expect(light.headerOverflow).toBeLessThanOrEqual(0)

    openGroundMenu(browser)
    browser.click(`${GROUND_MENU} [data-slot="theme-toggle"]`)
    browser.waitForFunction(`!document.documentElement.classList.contains('light')`)
    closeGroundMenu(browser)
    const dark = brandFacts(BAR)
    expect(dark.text).toBe(light.text)
    expect({ width: dark.width, height: dark.height }).toEqual({ width: light.width, height: light.height })
    expect(dark.color).toBe(dark.foreground)
    expect(dark.color).not.toBe(light.color)
    expect(dark.headerOverflow).toBeLessThanOrEqual(0)
  })

  it('keeps the version inside the Ground menu even on a nightly-length release', async () => {
    const NIGHTLY = '0.9.2-nightly.20260813.1.abcdef1234567890'
    // The e2e server reports this checkout's own (short) semver, which never overflowed. The
    // regression first appeared with nightly releases (#876), and the CLI reads its version from
    // `package.json` at boot. Serve a long nightly through Chrome's route fixture before navigation so
    // the application reads it as its initial health answer.
    //
    // Without an empty update-action slot, the shorter nightly now fits in full. Use a longer
    // release string to exercise truncation without pushing the chip outside the menu.
    //
    // The live SharedWorker would push the server's real health over its socket; a version that
    // differs from the routed one reads as an upgrade and reloads the page. `withFiniteLive`
    // keeps every health read on the routed fixture.
    const health = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as { version: string; latestVersion?: string; capabilities: Record<string, unknown> }
    const { latestVersion: _omit, ...healthWithoutLatest } = health
    browser.routeJson('**/api/v1/health', {
      ...healthWithoutLatest, capabilities: { ...healthWithoutLatest.capabilities, localHandoff: false },
      version: NIGHTLY,
    })
    let overflow!: { label: string; title: string; escaped: boolean; truncated: boolean }
    try {
      await withFiniteLive(browser, () => {
        browser.goto(baseUrl + scoped('/'))
        openGroundMenu(browser)
        overflow = waitForSettledSample(browser, `(() => {
        const menu = document.querySelector('${GROUND_MENU}')
        const chip = menu?.querySelector('[data-slot="version-chip"]')
        if (chip?.textContent !== ${JSON.stringify(`v${NIGHTLY}`)}) return null
        const label = chip.querySelector('span:not([data-slot])')
        if (!label) return null
        return {
          label: label.textContent,
          title: chip.getAttribute('title'),
          escaped: chip.getBoundingClientRect().right > menu.getBoundingClientRect().right,
          truncated: label.scrollWidth > Math.ceil(label.getBoundingClientRect().width),
        }
      })()`) as typeof overflow
      })

      expect(overflow.label).toBe(`v${NIGHTLY}`)
      expect(overflow.escaped).toBe(false)
      expect(overflow.truncated).toBe(true)
      expect(overflow.title).toBe(`v${NIGHTLY}`)
    } finally {
      browser.unroute('**/api/v1/health')
    }

    // Back to the server's own version, so nothing after this measures a stubbed page.
    browser.goto(baseUrl + scoped('/'))
    openGroundMenu(browser)
    browser.waitForFunction(
      `document.querySelector('${GROUND_MENU} [data-slot="version-chip"]')?.textContent === ${JSON.stringify(`v${health.version}`)}`,
    )
    closeGroundMenu(browser)
  })

  it('fills the project switch and the version chip from the live /api/v1/health', async () => {
    // The server runs against this checkout (a real git repo), so health is real data — the one
    // thing a jsdom test with a mocked fetch cannot prove. Ask it from here rather than inside
    // the page: `eval` hands back whatever the expression evaluates to, and a promise is not a
    // value — an `await` in there would assert against `{}` and pass on nothing.
    const health = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as {
      version: string
      repoRoot: string
      repo: { branch: string } | null
    }
    expect(health.repo).not.toBeNull()

    browser.goto(baseUrl + scoped('/'))
    const repoName = health.repoRoot.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    openSwitchPanel(browser)
    const branch = `${switchRow(bootProject)} [data-slot="switch-branch"]`
    const rendered = browser.waitForValue(`(() => {
      const name = document.querySelector('${BAR} [data-slot="project-switch-name"]')?.textContent
      const detail = document.querySelector('${branch}')?.textContent
      return name && detail ? { name, detail } : null
    })()`) as { name: string; detail: string }
    expect(rendered.name).toBe(repoName)
    expect(rendered.detail).toContain(health.repo?.branch)
    browser.screenshot(`${artifactsDir}/shell-project-header.png`)
    closeSwitchPanel(browser)
    openGroundMenu(browser)
    expect(browser.waitForValue(`document.querySelector('${GROUND_MENU} [data-slot="version-chip"]')?.textContent ?? null`)).toBe(`v${health.version}`)
    closeGroundMenu(browser)

    // Real values, not a placeholder that happens to match itself.
    expect(health.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(repoName).toBeTruthy()
  })

  it('marks exactly one place of the bar active, following the route', () => {
    // Pathname can update a tick before
    // React commits `aria-current`, so wait for both — sampling the bar on URL alone reads the
    // previous screen's answer.
    const settleAt = (pathname: string, place: string) =>
      browser.waitForStable(
        `(() => {
        if (location.pathname !== '${pathname}') return null
        const places = [
          ...[...document.querySelectorAll('${BAR} [data-slot="station"][aria-current="page"]')].map(a => a.dataset.station),
          ...document.querySelector('${GROUND_BUTTON}[aria-current="page"]') ? ['ground'] : [],
        ]
        return places.length === 1 && places[0] === '${place}' ? places : null
      })()`,
        { holdMs: 250 },
      )

    // Clear route memory on this origin before testing the bare-root default.
    browser.goto(baseUrl + scoped('/'))
    browser.waitForFunction('window.__cezIdle === true')
    browser.evaluate(`localStorage.removeItem('cez-last-location'); localStorage.removeItem('cez-project-locations')`)
    browser.goto(baseUrl + '/')
    expect(settleAt(scoped('/needs-you'), 'needs-you')).toEqual(['needs-you'])

    browser.goto(baseUrl + scoped('/working'))
    expect(settleAt(scoped('/working'), 'working')).toEqual(['working'])

    browser.goto(baseUrl + scoped('/finished'))
    expect(settleAt(scoped('/finished'), 'finished')).toEqual(['finished'])

    // The nested Settings area: the more specific item wins, and only it. `/settings/skills`
    // is itself a redirect onto the top-level catalog, so check the final location.
    browser.goto(baseUrl + scoped('/settings/skills'))
    expect(settleAt(scoped('/skills'), 'ground')).toEqual(['ground'])
    openGroundMenu(browser)
    expect(browser.evaluate(`[...document.querySelectorAll('${GROUND_MENU} a[aria-current="page"]')].map(a => a.textContent.trim())`)).toEqual(['Skills'])
    closeGroundMenu(browser)
  })

  it('makes main the only scroller — the document never scrolls', () => {
    browser.goto(baseUrl + scoped('/'))

    const layout = waitForSettledSample(browser, `(() => {
      const shell = document.querySelector('[data-slot="app-shell"]')
      return { shellHeight: shell.getBoundingClientRect().height, viewport: window.innerHeight }
    })()`) as { shellHeight: number; viewport: number }

    // The shell is exactly one viewport tall — this is what `h-dvh` has to produce.
    expect(layout.shellHeight).toBe(layout.viewport)

    // A short viewport makes main's content overflow: main scrolls, the document does not.
    browser.setViewport(DESKTOP.width, 240)
    try {
      browser.waitForFunction(`(() => { const main = document.querySelector('[data-slot="main"]'); return main.scrollHeight > main.clientHeight })()`)
      browser.evaluate(`(() => {
        const main = document.querySelector('[data-slot="main"]')
        main.scrollTop = main.scrollHeight
        window.scrollTo(0, main.scrollHeight)
      })()`)
      const scrolled = waitForSettledSample(browser, `(() => ({
        main: document.querySelector('[data-slot="main"]').scrollTop, document: window.scrollY,
        documentFits: document.documentElement.scrollHeight <= window.innerHeight,
      }))()`) as { main: number; document: number; documentFits: boolean }
      expect(scrolled.main).toBeGreaterThan(0)
      expect(scrolled.document).toBe(0)
      expect(scrolled.documentFits).toBe(true)
    } finally {
      browser.setViewport(DESKTOP.width, DESKTOP.height)
    }
  })

  it('screenshots the shell in both themes', () => {
    browser.goto(baseUrl + scoped('/'))
    browser.waitForFunction(`document.querySelector('[data-slot="app-shell"]') !== null`)
    const shellBackground = () => normalizeColorSample(browser, browser.evaluate(`getComputedStyle(document.querySelector('[data-slot="app-shell"]')).backgroundColor`))
    setTheme('dark')
    expect(browser.evaluate('document.documentElement.classList.contains("light")')).toBe(false)
    const dark = shellBackground()
    browser.screenshot(`${artifactsDir}/shell-dark.png`)

    setTheme('light')
    expect(browser.evaluate('document.documentElement.classList.contains("light")')).toBe(true)
    // The palette really flipped.
    expect(shellBackground()).not.toBe(dark)
    browser.screenshot(`${artifactsDir}/shell-light.png`)

    setTheme('dark')
  })
})

describe('mobile shell', () => {
  /** The name of the current tab, without its count. */
  const currentTab = `document.querySelector('[data-slot="mobile-tab-bar"] [aria-current="page"] > span:last-child')?.textContent ?? null`

  beforeEach(() => {
    browser.setViewport(IPHONE.width, IPHONE.height)
  })

  afterAll(() => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
  })

  it('hides the desktop bar and shows the top bar at an iPhone viewport', () => {
    browser.goto(baseUrl + scoped('/'))

    browser.waitForFunction(`document.querySelector('[data-slot="mobile-top-bar"]') !== null`)
    expect(browser.count(BAR)).toBe(0)
    expect(browser.isVisible('[data-slot="mobile-top-bar"]')).toBe(true)
    // `/p/<id>/` marks nothing: its index redirects to Needs you only once the project registry
    // answers, so wait for the current tab, not the first paint.
    expect(browser.waitForValue(currentTab, (tab: string | null) => tab === 'Tower')).toBe('Tower')

    const bar = waitForSettledSample(browser, `(() => {
      const top = document.querySelector('[data-slot="mobile-top-bar"]')
      const button = top.querySelector('button')
      const rect = button.getBoundingClientRect()
      const y = rect.top + rect.height / 2
      return { width: rect.width, height: rect.height, label: button.getAttribute('aria-label'),
        edgesHit: [rect.left + 1, rect.right - 1].every(x => button.contains(document.elementFromPoint(x, y))) }
    })()`) as { width: number; height: number; label: string; edgesHit: boolean }

    expect(bar.label).toMatch(/^Switch project: /)
    // Touch targets ≥44px (spec's mobile rules).
    expect(bar.width).toBeGreaterThanOrEqual(44)
    expect(bar.height).toBeGreaterThanOrEqual(44)
    expect(bar.edgesHit).toBe(true)

    browser.screenshot(`${artifactsDir}/shell-iphone.png`)
  })

  it('never overflows the viewport horizontally', () => {
    browser.goto(baseUrl + scoped('/'))

    // A desktop bar that stayed, or a nav row wider than the phone, shows up here
    // first — as a page that scrolls sideways. `<=`, not `===`: the document may legitimately
    // be narrower than the viewport, it just must never be wider.
    const overflow = waitForSettledSample(browser,
      `[document.documentElement.scrollWidth, window.innerWidth]`
    ) as [number, number]
    expect(overflow[0]).toBeLessThanOrEqual(overflow[1])
  })

  // Each sheet slides in and out, so every assertion waits for it to come to rest: mid-flight it is
  // already mounted and "visible", and still off-screen.
  describe.each([
    { name: 'project switch', sheet: SWITCH_SHEET, open: openSwitchSheet },
    { name: 'Ground', sheet: GROUND_SHEET, open: openGroundSheet },
  ])('the $name sheet', ({ name, sheet, open }) => {
    it('opens over a backdrop, on the lower edge of the viewport', () => {
      browser.goto(baseUrl + scoped('/'))
      // Closed means unmounted, not merely hidden — hence count rather than isVisible. Count once
      // the shell's top bar has mounted, so the sample is of the rendered page.
      expect(browser.waitForValue(
        `document.querySelector('[data-slot="mobile-top-bar"]') ? document.querySelectorAll('${sheet}').length : null`,
        (sheets: number | null) => sheets !== null,
      )).toBe(0)

      open(browser)
      expect(browser.isVisible(sheet)).toBe(true)
      expect(browser.isVisible('[data-slot="sheet-overlay"]')).toBe(true)

      const box = waitForSettledSample(browser, `(() => {
        const rect = document.querySelector('${sheet}').getBoundingClientRect()
        const rows = [...document.querySelectorAll('${sheet} a, ${sheet} button')].filter((row) => row.checkVisibility())
        const overlay = document.querySelector('[data-slot="sheet-overlay"]').getBoundingClientRect()
        return {
          left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
          viewport: [innerWidth, innerHeight], overlay: [overlay.width, overlay.height],
          small: rows.map((row) => ({ name: row.textContent.trim(), height: row.getBoundingClientRect().height })).filter((row) => row.height < 44),
          rows: rows.length, overflow: document.documentElement.scrollWidth - innerWidth,
        }
      })()`) as { left: number; top: number; right: number; bottom: number; viewport: number[]; overlay: number[]; small: unknown[]; rows: number; overflow: number }

      expect([box.left, box.right, box.bottom]).toEqual([0, ...box.viewport])
      // The page stays in sight above it.
      expect(box.top).toBeGreaterThan(0)
      // The backdrop really is a backdrop: it dims the whole viewport, not just the gap.
      expect(box.overlay).toEqual(box.viewport)
      expect(box.rows).toBeGreaterThan(0)
      expect(box.small).toEqual([])
      expect(box.overflow).toBeLessThanOrEqual(0)

      browser.screenshot(`${artifactsDir}/sheet-${name === 'Ground' ? 'ground' : 'switch'}-iphone.png`)
    })

    it('closes when the backdrop is tapped, without navigating', () => {
      browser.goto(baseUrl + scoped('/'))
      open(browser)
      // By coordinate, in the dimmed strip at the top: the centre of the overlay is under the sheet.
      browser.tapAt(Math.round(IPHONE.width / 2), 10)
      waitForSheetGone(browser, sheet)
      expect(browser.url()).toBe(baseUrl + scoped('/needs-you'))
    })

    it('closes on Escape', () => {
      browser.goto(baseUrl + scoped('/'))
      open(browser)
      closeSheet(browser, sheet)
      expect(browser.count(sheet)).toBe(0)
    })
  })

  it('keeps the sheets out of a desktop viewport', () => {
    browser.setViewport(DESKTOP.width, DESKTOP.height)
    try {
      browser.goto(baseUrl + scoped('/'))
      // The openers are `md:hidden`, so there is no way in — and the real bar is the nav.
      expect(browser.waitForValue(visibilitySampleExpression('[data-slot="mobile-top-bar"]'), (visible: boolean | null) => visible === false)).toBe(false)
      expect(browser.waitForValue(visibilitySampleExpression('[data-slot="mobile-tab-bar"]'), (visible: boolean | null) => visible === false)).toBe(false)
      expect(browser.count(`${SWITCH_SHEET}, ${GROUND_SHEET}`)).toBe(0)
      expect(browser.isVisible(BAR)).toBe(true)
    } finally {
      browser.setViewport(IPHONE.width, IPHONE.height)
    }
  })

  it('changes the theme from Ground, which stays open and readable at 360×640', () => {
    const row = groundRow('/workflows')
    const facts = () => waitForSettledSample(browser, `(() => {
      const el = document.querySelector(${JSON.stringify(row)})
      const label = el?.querySelector(':scope > span:last-child')
      if (!label || label.getBoundingClientRect().width === 0) return null
      const probe = document.createElement('span')
      probe.style.color = 'var(--foreground)'
      document.body.appendChild(probe)
      const foreground = getComputedStyle(probe).color
      probe.remove()
      return { text: label.textContent, color: getComputedStyle(label).color, foreground, clipped: label.scrollWidth - label.clientWidth }
    })()`) as { text: string; color: string; foreground: string; clipped: number }
    browser.setViewport(360, 640)
    try {
      browser.goto(baseUrl + scoped('/'))
      setTheme('light')
      openGroundSheet(browser)
      const light = facts()
      expect(light).toMatchObject({ text: 'Workflows', color: light.foreground })
      expect(light.clipped).toBeLessThanOrEqual(0)

      browser.click(`${GROUND_SHEET} [data-slot="theme-toggle"]`)
      browser.waitForFunction(`!document.documentElement.classList.contains('light')`)
      const dark = browser.waitForValue(`(() => {
        const el = document.querySelector(${JSON.stringify(row)})
        if (!el || document.documentElement.classList.contains('light')) return null
        return getComputedStyle(el).color
      })()`) as string
      expect(dark).not.toBe(light.color)
    } finally {
      browser.setViewport(IPHONE.width, IPHONE.height)
    }
  })

  it('navigates and closes when a row of Ground is tapped', () => {
    browser.goto(baseUrl + scoped('/'))
    openGroundSheet(browser)
    browser.click(groundRow('/settings/global/appearance'))
    waitForSheetGone(browser, GROUND_SHEET)
    // Both halves: it routed, *and* the sheet is not still sitting on top of the new view.
    expect(browser.url()).toBe(baseUrl + '/settings/global/appearance')
    expect(browser.count(GROUND_SHEET)).toBe(0)
  })

  it('navigates from the tab bar', () => {
    browser.goto(baseUrl + scoped('/'))
    // Wait for bootstrap before tapping: it can replace the initial navigation tree.
    browser.waitForFunction('window.__cezIdle === true')
    browser.click(`[data-slot="mobile-tab-bar"] a[data-tab="/working"]`)
    pathShown(browser, scoped('/working'))
    expect(browser.waitForValue(currentTab, (tab: string | null) => tab === 'In flight')).toBe('In flight')
  })
})

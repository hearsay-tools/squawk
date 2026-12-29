import { writeMockSkills } from './runner-skills-fixture'
import { Home } from '../../cezar/src/home/home.ts'
import { HomeStore } from '../../cezar/src/home/store.ts'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns } from './seed-runs'
import { installWatchers, WATCHED } from './component-places-plugin.testkit'
import { clickInView, waitForSettledSample as rawSettledSample } from './visual-ready'
import { normalizeColorExpression, normalizeColorSample } from './contrast'
import { openSwitchSheet, SWITCH_SHEET } from './phone-sheets.testkit'
import { BAR_NEW_TASK, GROUND_BUTTON, GROUND_MENU, currentStation, groundItem, openGroundMenu, openSwitchPanel, station, switchRow, waitForBar } from './desktop-bar.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { applyContrastQaVariant, contrastQaVariants, type ContrastQaVariant, contrastSampleExpression, focusWithKeyboard, hoverVisiblePoint, type ContrastSample } from './contrast'
// fixture-server starts: 1

const originalBrowserArgs = process.env.AGENT_BROWSER_ARGS
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
let browser: AgentBrowser
let server: ChildProcess
let root: string
let baseUrl: string
let project: string
let variantId: string
const samples: Array<{ variant: string; target: string; state: string } & ContrastSample> = []

beforeAll(async () => {
  // Headless Chrome can report hover:none even for mouse events. Exercise the actual hover CSS
  // at both widths, with a mouse (`hover: hover`, `pointer: fine`, as `pointer-hover:` needs);
  // moving a pointer alone would silently test the rest style.
  process.env.AGENT_BROWSER_ARGS = [originalBrowserArgs, '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'].filter(Boolean).join(',')
  // No Git: model selection stays available.
  root = mkdtempSync(join(tmpdir(), 'cez-states-'))
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  writeMockSkills(root, ['review', 'ship'].map(name => ({ name, description: `${name} the changes`, scope: 'repo' })))
  // An unread finished run never contributes to the Needs you count.
  const fin = { id: 'fin', title: 'Finished task', task: 'Check the work', workflow: 'default', status: RUN_STATUS.done, tokensUsed: 0,
    createdAt: new Date(Date.now() - 7_200_000).toISOString(), finishedAt: new Date(Date.now() - 7_200_000).toISOString(), archived: false, steps: [] } satisfies Partial<RunRecord>
  seedRuns(root, [...['one', 'two'].map((id) => ({
    id, title: `Review task ${id}`, task: 'Check the work', workflow: 'default', status: RUN_STATUS.review, tokensUsed: 0,
    createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), archived: false, steps: [],
    // One reference, on the row this spec hovers: the pointer path keeps it a real link (#617 01b).
    ...(id === 'two' ? ({ referencedPullRequestUrl: 'https://github.com/o/r/pull/594' } satisfies Partial<RunRecord>) : {}),
    // #729: both rows carry a plugin mark, so the glyph is sampled on the selected and the hover fill.
    ...WATCHED,
  } satisfies Partial<RunRecord>)),
    fin,
    // The same run, read and pinned: the open task outside Needs you, which takes the neutral selected fill.
    ({ ...fin, id: 'seen', title: 'Seen task', seenAt: fin.finishedAt, pinned: true } satisfies Partial<RunRecord>),
  ])
  const env = fixtureServeEnv(root)
  installWatchers(Home.sandbox(env.HSQ_HOME!).plugins)
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  baseUrl = await waitForFixtureServer(server)
  expect((await (await fetch(`${baseUrl}/api/v1/runs`)).json()).map((run: { id: string }) => run.id).sort()).toEqual(['fin', 'one', 'seen', 'two'])
  project = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(`states-${process.pid}`)
})

afterAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  writeFileSync(join(artifacts, 'selection-state-contrast.json'), JSON.stringify(samples, null, 2))
  browser?.close()
  if (originalBrowserArgs === undefined) delete process.env.AGENT_BROWSER_ARGS
  else process.env.AGENT_BROWSER_ARGS = originalBrowserArgs
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

function style(selector: string): Record<string, string> {
  return colorSample(`(() => {
    const s = getComputedStyle(document.querySelector(${JSON.stringify(selector)}))
    return { background: s.backgroundColor, outline: s.outlineStyle }
  })()`) as Record<string, string>
}

function selectedSurface(selector: string, filled = true): void {
  const facts = colorSample(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const s = getComputedStyle(el), parent = getComputedStyle(el.parentElement);
    return { background: s.backgroundColor, color: s.color, parent: parent.backgroundColor,
      selected: el.getAttribute('data-active') === 'true' || el.getAttribute('aria-current') === 'page' };
  })()`) as { background: string; parent: string; selected: boolean }
  expect(facts.selected).toBe(true)
  if (filled) {
    expect(facts.background).not.toBe('rgba(0, 0, 0, 0)')
    expect(facts.background).not.toBe(facts.parent)
  }
  const sample = colorSample(contrastSampleExpression(selector)) as ContrastSample
  samples.push({ variant: variantId, target: selector, state: 'selected surface text', ...sample })
  expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5)
}

function focus(selector: string): void {
  focusWithKeyboard(browser, selector)
  expect(colorSample(`document.querySelector(${JSON.stringify(selector)}) === document.activeElement && document.activeElement.matches(':focus-visible')`)).toBe(true)
  expect(style(selector).outline).not.toBe('none')
  const sample = colorSample(contrastSampleExpression(selector, 'outline-color', 'parent')) as ContrastSample
  samples.push({ variant: variantId, target: selector, state: 'keyboard focus', ...sample })
  expect(sample.ratio, JSON.stringify(sample)).toBeGreaterThanOrEqual(3)
}

/*
 * One selection language: the current station has the underline, the current Ground row and New task
 * on /new have a fill, hover is distinct from both, and a count follows its meaning. Every value
 * comes from the real stylesheet in this theme and density.
 */
function checkNavSelection(variant: ContrastQaVariant, { base, projectId }: { base: string; projectId: string }): void {
  variantId = variant.id
  const open = (path: string, ready: string) => {
    browser.setViewport(variant.viewport.width, variant.viewport.height)
    browser.goto(`${base}/p/${projectId}${path}`)
    waitForBar(browser)
    applyContrastQaVariant(browser, variant)
    browser.moveTo(0, 0)
    browser.waitForFunction(`document.querySelector(${JSON.stringify(ready)})?.getBoundingClientRect().width > 0`)
  }
  const record = (target: string, state: string, min: number, property = 'color', source: 'element' | 'parent' = 'element') => {
    const sample = colorSample(contrastSampleExpression(target, property, source)) as ContrastSample
    samples.push({ variant: variantId, target, state, ...sample })
    expect(sample.ratio, `${state}: ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(min)
  }
  checkStations(variant, { open, record })
  checkGroundRows(variant, { base, open, record })
}

type Open = (path: string, ready: string) => void
type Record_ = (target: string, state: string, min: number, property?: string, source?: 'element' | 'parent') => void
type Surface = { bg: string }
const TRANSPARENT = 'rgba(0, 0, 0, 0)'
const surface = (selector: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null
  return { bg: getComputedStyle(el).backgroundColor }
})()`

function checkStations(variant: ContrastQaVariant, { open, record }: { open: Open; record: Record_ }): void {
  const current = currentStation('needs-you')
  const other = station('working')
  const underline = (selector: string) => colorSample(`getComputedStyle(document.querySelector(${JSON.stringify(selector)}), '::after').backgroundColor`)
  const ink = (selector: string) => colorSample(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).color`)
  open('/needs-you', current)
  record(current, 'current station label', 4.5)
  expect(underline(current)).not.toBe(TRANSPARENT)
  expect(underline(other)).toBe(TRANSPARENT)
  const count = `${station('needs-you')} [data-slot="station-count"]`
  browser.waitForFunction(`document.querySelector('${count}')?.textContent.startsWith('2') === true`)
  record(count, 'Needs you decision count', 4.5)

  const resting = ink(other)
  hoverVisiblePoint(browser, other)
  browser.waitForStable(`getComputedStyle(document.querySelector('${other}')).color !== getComputedStyle(document.querySelector('${station('finished')}')).color`, { holdMs: 150 })
  expect(ink(other)).not.toBe(resting)
  record(other, 'hover station label', 4.5)
  browser.screenshot(`${artifacts}/states-nav-${variant.id}.png`, { viewport: true })

  // The station stays current on a thread of that station, with the same count.
  open('/tasks/one', current)
  browser.waitForFunction(`document.querySelector('${count}')?.textContent.startsWith('2') === true`)
}

function checkGroundRows(variant: ContrastQaVariant, { base, open, record }: { base: string; open: Open; record: Record_ }): void {
  const skills = groundItem('/skills')
  const current = `${skills}[aria-current="page"]`
  const other = groundItem('/workflows')
  open('/skills', `${GROUND_BUTTON}[aria-current="page"]`)
  openGroundMenu(browser)
  const selected = browser.waitForValue(normalizeColorExpression(surface(current)), (v: Surface | null) => v !== null && v.bg !== TRANSPARENT) as Surface
  record(current, 'selected Ground row label', 4.5)
  record(`${current} svg`, 'selected Ground row icon', 3)
  const resting = waitForSettledSample(browser, surface(other)) as Surface
  expect(resting.bg).not.toBe(selected.bg)
  hoverVisiblePoint(browser, other)
  const hovered = browser.waitForValue(normalizeColorExpression(surface(other)), (v: Surface | null) => v !== null && v.bg !== resting.bg) as Surface
  expect(hovered.bg).not.toBe(TRANSPARENT)
  record(other, 'hover Ground row label', 4.5)
  record(`${other} svg`, 'hover Ground row icon', 3)

  // New task on /new has the fill of a current page.
  open('/new', `${BAR_NEW_TASK}[aria-current="page"]`)
  const composer = waitForSettledSample(browser, surface(BAR_NEW_TASK)) as Surface
  expect(composer.bg).not.toBe(TRANSPARENT)
  record(BAR_NEW_TASK, 'new task on /new', 4.5)

  // The Global settings row carries the selection on its own page.
  browser.goto(`${base}/settings/global/appearance`)
  // A cold navigation can hydrate default appearance after the QA override,
  // restoring a 36px control while this variant expects ultra density's 27px.
  waitForBar(browser)
  applyContrastQaVariant(browser, variant)
  openGroundMenu(browser)
  const row = `${GROUND_MENU} [data-slot="ground-group"] a[href="/settings/global/appearance"][aria-current="page"]`
  const global = waitForSettledSample(browser, surface(row)) as Surface
  expect(global.bg).not.toBe(TRANSPARENT)
  record(`${row} svg`, 'active global settings icon', 3)
}

describe('selection and control states (#171)', () => {
  for (const variant of contrastQaVariants) {
    it(`${variant.id}: task selection and skill disclosures expose their persistent state`, () => {
      variantId = variant.id
      browser.setViewport(variant.viewport.width, variant.viewport.height)
      browser.goto(`${baseUrl}/p/${project}/tasks/one`)
      if (variant.viewport.width === 360) browser.waitForFunction(`document.querySelector('[data-slot="mobile-top-bar"]') !== null`)
      else waitForBar(browser)
      applyContrastQaVariant(browser, variant)
      // The selected task row and station live in the desktop shell. The phone's selected states
      // are the skills list below and the tab bar's active tab (mobile-tab-bar.e2e.ts).
      if (variant.viewport.width !== 360) {
        browser.waitForFunction(`document.querySelector('[data-slot="task-row"][data-active="true"]') !== null`)
        const row = `[data-slot="task-row"][data-active="true"]`
        const link = `${row} a[aria-current="page"]`
        browser.waitForFunction(`document.querySelector(${JSON.stringify(link)}).getBoundingClientRect().width > 0`)
        selectedSurface(row)
        hoverVisiblePoint(browser, row)
        selectedSurface(row)
        focus(link)
        browser.goto(`${baseUrl}/p/${project}/needs-you`)
        const nav = currentStation('needs-you')
        browser.waitForFunction(`document.querySelector(${JSON.stringify(nav)})?.getBoundingClientRect().width > 0`)
        applyContrastQaVariant(browser, variant)
        // A station is current by its underline, not by a fill.
        selectedSurface(nav, false)
        focus(nav)
        browser.screenshot(`${artifacts}/states-tasks-${variant.id}.png`, { viewport: true })
      }

      browser.goto(`${baseUrl}/p/${project}/skills?skill=review`)
      const row = '[data-slot="skill-row"][data-skill="review"][open]'
      browser.waitForFunction(`document.querySelector('${row}') !== null`)
      applyContrastQaVariant(browser, variant)
      // A wider runner roster must scroll inside its switch, not widen every skill row.
      const inventory = waitForSettledSample<{ content: number; available: number }>(browser, `(() => {
        const route = document.querySelector('[data-route="skills"]')
        return route && { content: route.scrollWidth, available: route.clientWidth }
      })()`)
      expect(inventory.content).toBeLessThanOrEqual(inventory.available)
      focus(`${row} summary`)
      expect((colorSample(contrastSampleExpression(`${row} summary`)) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
      browser.screenshot(`${artifacts}/states-skills-${variant.id}.png`, { viewport: true })
      // The expanded inline inventory puts the next row below the phone fold.
      clickInView(browser, '[data-slot="skill-row"][data-skill="ship"] summary')
      browser.waitForFunction(`document.querySelector('[data-slot="skill-row"][data-skill="ship"]')?.open === true`)
      browser.waitForFunction(`document.querySelector('[data-slot="skill-row"][data-skill="ship"] [data-slot="skill-detail"]')?.textContent.includes('ship')`)
    })

    if (variant.viewport.width === 1440) it(`${variant.id}: hover keeps the pressed side pane icon distinct`, () => {
      const toggle = '[data-slot="side-pane-switch"]'
      browser.setViewport(variant.viewport.width, variant.viewport.height)
      browser.goto(`${baseUrl}/p/${project}/tasks/one`)
      browser.waitForFunction(`document.querySelector('${toggle}[aria-pressed="false"]') !== null`)
      applyContrastQaVariant(browser, variant)
      const iconInk = (hovered: boolean) => {
        const color = waitForSettledSample<string>(browser, `getComputedStyle(document.querySelector('${toggle} svg')).color`)
        expect(colorSample(`document.querySelector('${toggle}').matches(':hover')`)).toBe(hovered)
        return color
      }
      hoverVisiblePoint(browser, toggle)
      const off = iconInk(true)
      browser.click(toggle)
      browser.waitForFunction(`document.querySelector('${toggle}[aria-pressed="true"]') !== null`)
      hoverVisiblePoint(browser, toggle)
      const on = iconInk(true)
      browser.moveTo(0, 0)
      const pressed = iconInk(false)
      browser.click(toggle)
      browser.waitForFunction(`document.querySelector('${toggle}[aria-pressed="false"]') !== null`)
      expect(on).toBe(pressed)
      expect(on).not.toBe(off)
    })

    // The calmer task row (#617). Desktop only: the phone has no task list,
    // and this spec's primaryHoverType=2 flag is what makes `hover:` CSS resolve at all.
    if (variant.viewport.width === 1440) it(`${variant.id}: the task row keeps its geometry under the pointer and its ink readable (#617)`, () => {
      variantId = variant.id
      // The list is mounted from `md` only, so the viewport comes before the page.
      browser.setViewport(variant.viewport.width, variant.viewport.height)
      browser.goto(`${baseUrl}/p/${project}/tasks/one`)
      browser.waitForFunction(`document.querySelector('[data-slot="task-row"][data-run-id="one"][data-active="true"] [data-slot="task-row-meta"]') !== null`)
      applyContrastQaVariant(browser, variant)
      browser.moveTo(0, 0)
      const selected = '[data-slot="task-row"][data-run-id="one"]'
      const other = '[data-slot="task-row"][data-run-id="two"]'
      type Geometry = { title: string; row: number; bg: string; pin: string | null }
      const geometry = (selector: string) => `(() => {
        const row = document.querySelector(${JSON.stringify(selector)})
        const t = row.querySelector('[data-slot="task-row-title"]').getBoundingClientRect()
        const pin = row.querySelector('[data-slot="pin-toggle"]')
        return { title: [t.left, t.top, t.width, t.height].map(Math.round).join(','), row: Math.round(row.getBoundingClientRect().height),
          bg: getComputedStyle(row).backgroundColor, pin: pin && getComputedStyle(pin).opacity }
      })()`
      // At rest: no fill, pin quiet but painted.
      const rest = waitForSettledSample(browser, geometry(other)) as Geometry
      expect(rest.pin).toBe('0.7')
      const selectedBg = colorSample(`getComputedStyle(document.querySelector('${selected}')).backgroundColor`)
      expect(selectedBg).not.toBe(rest.bg)
      const fill = (token: string) => colorSample(`(() => { const probe = document.createElement('i'); probe.style.backgroundColor = 'var(${token})'; document.body.append(probe); const fill = getComputedStyle(probe).backgroundColor; probe.remove(); return fill })()`)
      expect(selectedBg).toBe(fill('--sidebar-row-selected'))
      hoverVisiblePoint(browser, other)
      // Hovered: a hover fill and the pin revealed — and the title box and the row
      // height identical to rest, to the pixel. This is the jump the old w-0→w-5 pin caused.
      const hovered = waitForSettledSample(browser, geometry(other)) as Geometry
      expect(hovered.pin).toBe('1')
      expect(hovered.bg).not.toBe(rest.bg)
      expect(hovered.bg).not.toBe(selectedBg)
      expect(hovered.bg).toBe(fill('--sidebar-row-hover'))
      expect({ title: hovered.title, row: hovered.row }).toEqual({ title: rest.title, row: rest.row })
      // Every row is the same two-line height.
      expect(waitForSettledSample(browser, `Math.round(document.querySelector('${selected}').getBoundingClientRect().height)`)).toBe(rest.row)
      // Ink on both fills: text at 4.5:1, the state glyph as a non-text mark at 3:1.
      for (const [row, state] of [[selected, 'selected'], [other, 'hover']] as const) {
        for (const part of ['[data-slot="task-row-title"]', '[data-slot="task-row-meta"]']) {
          const sample = colorSample(contrastSampleExpression(`${row} ${part}`)) as ContrastSample
          samples.push({ variant: variantId, target: `${row} ${part}`, state: `${state} row text`, ...sample })
          expect(sample.ratio, `${state} ${part}: ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(4.5)
        }
        // The glyph of a plugin mark (#729): the meta line's own ink (not a tone), a 3:1 non-text mark.
        const glyph = colorSample(contrastSampleExpression(`${row} [data-slot="task-row-watch"] svg`, 'stroke')) as ContrastSample
        samples.push({ variant: variantId, target: `${row} task-row-watch`, state: `${state} row glyph`, ...glyph })
        expect(glyph.ratio, `${state} glyph: ${JSON.stringify(glyph)}`).toBeGreaterThanOrEqual(3)
        const ink = colorSample(`(() => { const r = document.querySelector('${row}'); return [getComputedStyle(r.querySelector('[data-slot="task-row-watch"] svg')).stroke, getComputedStyle(r.querySelector('[data-slot="task-row-meta"]')).color] })()`) as [string, string]
        expect(ink[0], `${state} glyph follows the meta ink`).toBe(ink[1])
        const dot = colorSample(contrastSampleExpression(`${row} [data-slot="task-row-dot"] [data-glyph]`, 'background-color', 'parent')) as ContrastSample
        samples.push({ variant: variantId, target: `${row} state glyph`, state: `${state} row dot`, ...dot })
        expect(dot.ratio, `${state} dot: ${JSON.stringify(dot)}`).toBeGreaterThanOrEqual(3)
      }
      const pin = colorSample(contrastSampleExpression(`${other} [data-slot="pin-toggle"]`, 'color', 'parent')) as ContrastSample
      samples.push({ variant: variantId, target: `${other} pin`, state: 'hover pin', ...pin })
      expect(pin.ratio, `pin: ${JSON.stringify(pin)}`).toBeGreaterThanOrEqual(3)
      browser.screenshot(`${artifacts}/states-task-row-${variant.id}.png`, { viewport: true })
    })

    // The selection cues of the bar and its Ground menu (see checkNavSelection).
    // Desktop only: the phone's view switcher is the tab bar since #621 (active tab: mobile-tab-bar.e2e.ts).
    if (variant.viewport.width === 1440) it(`${variant.id}: the bar and the Ground menu carry their selection, and counts follow their meaning (#617)`, () => {
      checkNavSelection(variant, { base: baseUrl, projectId: project })
    })

    it(`${variant.id}: enabled control icons contrast`, () => {
      variantId = variant.id
      browser.goto(`${baseUrl}/p/${project}/new`)
      const model = 'button[data-slot="model-pill"]'
      browser.waitForFunction(`document.querySelector('${model}')?.disabled === false`)
      applyContrastQaVariant(browser, variant)
      clickInView(browser, '[data-slot="execution-options"] summary')
      browser.moveTo(0, 0)
      const bounds = () => waitForSettledSample(browser, `(() => {
        const r = document.querySelector('${model}').getBoundingClientRect(); return { width: r.width, height: r.height }
      })()`) as { width: number; height: number }
      const originalBounds = bounds()
      if (variant.viewport.width === 360) {
        expect(originalBounds.width).toBeGreaterThanOrEqual(44)
        expect(originalBounds.height).toBeGreaterThanOrEqual(44)
      }
      const source = 'button[data-slot="source-pill"]'
      // Sources load independently of the model providers.
      browser.waitForFunction(`document.querySelector('${source}')?.disabled === false`)
      expect((colorSample(contrastSampleExpression(source)) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
      for (const state of ['rest', 'hover', 'focus']) {
        if (state === 'hover') {
          hoverVisiblePoint(browser, model)
          expect(colorSample(`({
            hover: matchMedia('(hover: hover)').matches,
            target: document.querySelector('${model}').matches(':hover'),
          })`)).toEqual({ hover: true, target: true })
        }
        if (state === 'focus') focus(model)
        // Source1A/1B has no model border; source23 uses a subtle1px border (1.26/1.39:1).
        // The CPU glyph and label identify the control. Focus is independently checked above.
        const sample = colorSample(contrastSampleExpression(`${model} svg`, 'color')) as ContrastSample
        samples.push({ variant: variantId, target: model, state: `${state} icon`, ...sample })
        expect(sample.ratio, `${state}: ${JSON.stringify(sample)}`).toBeGreaterThanOrEqual(3)
        expect(bounds()).toEqual(originalBounds)
        expect((colorSample(contrastSampleExpression(model)) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
      }
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('[role="menuitemradio"][aria-checked="true"]') !== null`)
      const checked = '[role="menuitemradio"][aria-checked="true"] [data-slot="dropdown-menu-radio-indicator"]'
      // size-2 follows density. Layout dimensions ignore the menu's opening transform.
      const diameter = variant.density === 'ultra' ? 6 : 8
      expect(colorSample(`(() => {
        const dot = document.querySelector('${checked}')
        return [dot?.offsetWidth, dot?.offsetHeight]
      })()`)).toEqual([diameter, diameter])
      const indicator = colorSample(contrastSampleExpression(checked, 'background-color', 'parent')) as ContrastSample
      samples.push({ variant: variantId, target: checked, state: 'selected radio', ...indicator })
      expect(indicator.ratio, JSON.stringify(indicator)).toBeGreaterThanOrEqual(3)
      browser.press('ArrowDown')
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('[role="menu"]') === null`)
      expect(waitForSettledSample(browser, 'document.documentElement.scrollWidth <= innerWidth')).toBe(true)
      browser.screenshot(`${artifacts}/states-composer-${variant.id}.png`, { viewport: true })
    })
  }
  // Rule: Accessibility rules (contrast, focus; styles/accessibility.css).
  it('keeps the same selection cue in the multi-project navigation', () => {
    const home = Home.sandbox(join(root, '.cez-home'))
    const config = JSON.parse(new HomeStore(home).read(home.workspaceConfig))
    const sibling = join(root, 'sibling')
    mkdirSync(sibling)
    config.projects.push({ id: 'sibling', name: 'Sibling', root: sibling, source: 'local',
      addedAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString() })
    Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify(config)))
    for (const variant of contrastQaVariants) {
      variantId = variant.id
      browser.setViewport(variant.viewport.width, variant.viewport.height)
      const mobile = variant.viewport.width === 360
      // The phone's multi-project navigation is the project switch: the row of the current project
      // carries the selection, on its wrapper's fill.
      browser.goto(`${baseUrl}/p/${project}/needs-you`)
      if (mobile) browser.waitForFunction(`document.querySelector('[data-slot="mobile-top-bar"]') !== null`)
      else waitForBar(browser)
      applyContrastQaVariant(browser, variant)
      if (mobile) {
        openSwitchSheet(browser)
        const row = `${SWITCH_SHEET} [data-slot="switch-project"][data-project-id="${project}"]`
        const current = `${row} [data-slot="switch-link"][aria-current="page"]`
        selectedSurface(current, false)
        expect(style(row).background).not.toBe('rgba(0, 0, 0, 0)')
        focus(current)
      } else {
        openSwitchPanel(browser)
        const row = switchRow(project)
        const current = `${row} [data-slot="switch-link"][aria-current="page"]`
        browser.waitForFunction(`document.querySelector(${JSON.stringify(current)})?.getBoundingClientRect().width > 0`)
        selectedSurface(current, false)
        expect(style(row).background).not.toBe('rgba(0, 0, 0, 0)')
        focus(current)
      }
      browser.screenshot(`${artifacts}/states-grouped-${variant.id}.png`, { viewport: true })
    }
  })

})

function colorSample(expression: string): unknown {
  return normalizeColorSample(browser, browser.evaluate(expression))
}
function waitForSettledSample<T = unknown>(...args: Parameters<typeof rawSettledSample<T>>): T {
  args[1] = normalizeColorExpression(args[1])
  return rawSettledSample<T>(...args)
}

import { readProjectPath } from '../../cezar/src/project-paths.ts'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { settleVisual, waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, squawkCli, fixtureServeEnv } from './agent-browser'
// fixture-server starts: 3

let browser: AgentBrowser
let server: ChildProcess
let root: string
let baseUrl: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-picker-layout-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(root, 'README.md'), '# Picker layout fixture\n')
  const opencode = join(root, 'opencode-fixture')
  writeFileSync(opencode, '#!/bin/sh\necho 1.0.0\n')
  chmodSync(opencode, 0o755)
  const pi = join(root, 'pi-fixture')
  writeFileSync(pi, '#!/bin/sh\necho 1.0.0\n')
  chmodSync(pi, 0o755)
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  writeFileSync(join(root, '.ai/squawk/config.json'), JSON.stringify({
    defaultModels: { opencode: 'opencode/muse-spark-1.3-contributor-free' },
  }))
  git('add', '.')
  git('commit', '-qm', 'init')

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(root, { HSQ_OPENCODE_BIN: opencode, HSQ_PI_BIN: pi }), stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  browser = AgentBrowser.open(`picker-layout-${process.pid}`)
  browser.setViewport(1440, 900)
  browser.goto(`${baseUrl}/p/default/new`)
  browser.waitForFunction(`document.querySelector('[data-slot="effort-pill"]')?.checkVisibility() === true && document.querySelector('[data-slot="version-chip"]') !== null`)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

/** The project rail (#618) is a 60px column left of the sidebar from `md` up. These sizes name the
 *  width the New Task column gets, so desktop viewports grow by the rail and keep that column. */
const RAIL_WIDTH = 60
const viewportWidth = (width: number): number => (width >= 768 ? width + RAIL_WIDTH : width)
/** The runner picker names each agent by its display name, not its id. */
const RUNNER_NAME = 'OpenCode'

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number }
type Layout = { runner: Box; model: Box; effort: Box; group: Box; editorWidth: number; editorBottom: number; executionTop: number; sidebarWidth: number; viewportOverflow: boolean; clipped: string[]; truncated: string[]; incorrectPrefixes: string[]; stacked: boolean }

/** Wait until providers and accounts have settled so every picker pill is enabled and unwrapped
 *  from `<span data-slot="picker-pill-disabled-wrapper">` (hearsay-tools/squawk#4960). */
function waitForAgentOptionsReady(): void {
  browser.waitForFunction(`(() => {
    const group = document.querySelector('[data-slot="agent-options"]');
    if (!group || group.getAttribute('aria-busy') === 'true') return false;
    return ['runner-pill', 'model-pill', 'effort-pill'].every((slot) => {
      const pill = group.querySelector('[data-slot="' + slot + '"]');
      return pill?.checkVisibility() === true && !pill.disabled;
    });
  })()`)
}

function layout(): Layout {
  return waitForSettledSample(browser, `(() => {
    const group = document.querySelector('[data-slot="agent-options"]');
    const get = (slot) => { const r = group.querySelector('[data-slot="' + slot + '"]').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const r = group.getBoundingClientRect();
    const editor = document.querySelector('.new-task-editor').getBoundingClientRect();
    const execution = document.querySelector('[data-slot="composer-execution-panel"]').getBoundingClientRect();
    return {
      runner: get('runner-pill'), model: get('model-pill'), effort: get('effort-pill'),
      group: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
      editorWidth: editor.width, editorBottom: editor.bottom, executionTop: execution.top,
      sidebarWidth: document.querySelector('[data-slot="sidebar"]')?.getBoundingClientRect().width ?? 0,
      viewportOverflow: document.documentElement.scrollWidth > innerWidth,
      stacked: getComputedStyle(group).display === 'grid' && !/\\s/.test(getComputedStyle(group).gridTemplateColumns.trim()),
      clipped: [...group.querySelectorAll('[data-slot$="pill"]')].filter(el => {
        const box = el.getBoundingClientRect();
        return box.left < r.left - 1 || box.right > r.right + 1;
      }).map(el => el.getAttribute('data-slot')),
      truncated: [...group.querySelectorAll('[data-slot$="pill"]')].filter(el => {
        const label = el.querySelector('[data-slot="picker-label"]');
        return label && label.scrollWidth > label.clientWidth + 1;
      }).map(el => el.getAttribute('data-slot')),
      incorrectPrefixes: (() => {
        // Row-level rule (#541): a prefix shows only when EVERY pill in the row fits with its own.
        // One pill per line keeps every prefix (hearsay-tools/squawk#4839).
        const pills = [...group.querySelectorAll('[data-slot$="pill"]')];
        const stacked = getComputedStyle(group).display === 'grid' && !/\\s/.test(getComputedStyle(group).gridTemplateColumns.trim());
        const fitsWithPrefix = (pill) => {
          const label = pill.querySelector('[data-slot="picker-label"]');
          return label.previousElementSibling.getBoundingClientRect().width <= label.getBoundingClientRect().width + 0.5;
        };
        const allFit = stacked || pills.every(fitsWithPrefix);
        return pills.filter(pill => {
          const label = pill.querySelector('[data-slot="picker-label"]');
          const full = pill.getAttribute('aria-label');
          const value = full.slice(full.indexOf(' · ') + 3);
          return label.textContent !== (allFit ? full : value) || pill.title !== full;
        }).map(el => el.getAttribute('data-slot'));
      })(),
    };
  })()`) as Layout
}

it('lays out New Task pickers in reading order without clipping at desktop, narrow desktop, and mobile widths', () => {
  for (const theme of ['dark', 'light']) {
    const sizes: Array<[number, number]> = [[1440, 264], [1440, 420], [1280, 264], [768, 420], [767, 0], [375, 0], [360, 0], [500, 0]]
    for (const [width, sidebar] of sizes) {
      browser.setViewport(viewportWidth(width), 900)
      browser.evaluate(`localStorage.setItem('cez-sidebar-width', '${sidebar}')`)
      browser.goto(`${baseUrl}/p/default/new`)
      waitForAgentOptionsReady()
      browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
      // Exercise the long selected values at every layout size, not just on desktop.
      browser.click('[data-slot="runner-pill"]')
      browser.waitForFunction(`document.querySelector('[data-testid="runner-pill-menu"] [role="menuitemradio"]') !== null`)
      const runnerIndex = browser.evaluate(`[...document.querySelectorAll('[data-testid="runner-pill-menu"] [role="menuitemradio"]')].findIndex(el => el.textContent.includes('${RUNNER_NAME}')) + 1`) as number
      expect(runnerIndex).toBeGreaterThan(0)
      browser.click(`[data-testid="runner-pill-menu"] [role="menuitemradio"]:nth-child(${runnerIndex})`)
      browser.waitForFunction(`document.querySelector('[data-slot="runner-pill"]')?.textContent?.includes('${RUNNER_NAME}') === true`)
      // The closing runner menu can cover the stacked pickers below it: click Effort once the menu is gone.
      browser.waitForFunction(`document.querySelector('[data-testid="runner-pill-menu"]') === null`)
      browser.click('[data-slot="effort-pill"]')
      browser.waitForFunction(`document.querySelector('[data-testid="effort-pill-menu"] [role="menuitemradio"]') !== null`)
      const effortIndex = browser.evaluate(`[...document.querySelectorAll('[data-testid="effort-pill-menu"] [role="menuitemradio"]')].findIndex(el => el.textContent.includes('medium')) + 1`) as number
      expect(effortIndex).toBeGreaterThan(0)
      browser.click(`[data-testid="effort-pill-menu"] [role="menuitemradio"]:nth-child(${effortIndex})`)
      browser.waitForFunction(`document.querySelector('[data-slot="effort-pill"]')?.textContent?.includes('medium') === true`)
      browser.waitForFunction(`document.querySelector('[data-testid="effort-pill-menu"]') === null`)
      // The opencode default model reaches the pill after the runner switch, once `/config`
      // answers. Measure the long value, not `Model · auto` (hearsay-tools/cezarion#946).
      browser.waitForFunction(`document.querySelector('[data-slot="model-pill"]')?.textContent?.includes('opencode/muse-spark-1.3-contributor-free') === true`)
      expect(browser.text('[data-slot="runner-pill"]')).toContain(RUNNER_NAME)
      expect(browser.text('[data-slot="effort-pill"]')).toContain('medium')
      const boxes = layout()
      browser.recordLayout(`new-task-pickers-${width}-${sidebar}-${theme}`, {
        group: '[data-slot="agent-options"]',
        runner: '[data-slot="runner-pill"]',
        model: '[data-slot="model-pill"]',
        effort: '[data-slot="effort-pill"]',
      })
      if (theme === 'light' && ((width === 375 && sidebar === 0) || (width === 1440 && sidebar === 420))) {
        mkdirSync(join(import.meta.dirname, '../../../.ai/qa/artifacts_issue-522'), { recursive: true })
        browser.screenshot(join(import.meta.dirname, `../../../.ai/qa/artifacts_issue-522/522-new-task-long-${width}.png`), { viewport: true })
      }
      if (sidebar === 420) expect(boxes.sidebarWidth).toBe(420)
      if ((width === 1280 && sidebar === 264) || (width === 1440 && sidebar === 420)) {
        // A wide sidebar leaves too little room for the split. Use the full editor
        // track and place execution settings below it, independently of viewport width.
        expect(boxes.group.width).toBeCloseTo(boxes.editorWidth, 0)
        expect(boxes.executionTop).toBeGreaterThanOrEqual(boxes.editorBottom)
      }
      expect(boxes.incorrectPrefixes, `${width}px: remove the whole field before truncating the value`).toEqual([])
      expect(boxes.viewportOverflow, `${width}px ${theme}: page overflow`).toBe(false)
      expect(boxes.clipped, `${width}px ${theme}: clipped picker labels or boxes`).toEqual([])
      const truncatedValues = boxes.truncated.filter((slot) => slot !== 'model-pill')
      expect(truncatedValues, `${width}px ${theme}: selected values truncated`).toEqual([])
      expect(browser.text('[data-slot="model-pill"]')).toContain('opencode/muse-spark-1.3-contributor-free')
      // Composer pills share the Button contract: 36px on desktop, 44px below 48rem (Button sizes, components/ui/button.tsx).
      const minPill = width < 768 ? 44 : 36
      for (const pill of [boxes.runner, boxes.model, boxes.effort]) expect(pill.height).toBeGreaterThanOrEqual(minPill)
      if (width >= 1280) {
        expect(boxes.runner.top).toBe(boxes.model.top)
        expect(boxes.model.top).toBe(boxes.effort.top)
        expect(boxes.runner.right).toBeLessThan(boxes.model.left)
        expect(boxes.model.right).toBeLessThan(boxes.effort.left)
        if (width === 1440 && sidebar === 264) {
          expect(boxes.model.width).toBeGreaterThan(boxes.runner.width)
          expect(boxes.model.width).toBeGreaterThan(boxes.effort.width)
        }
      } else {
        // Narrow: one full-width pill per line, in the order Runner, Model, Effort, each keeping its
        // field name, so two `Runner default` values stay told apart (hearsay-tools/squawk#4839).
        expect(boxes.stacked, `${width}px ${theme}: one picker per line`).toBe(true)
        expect(boxes.model.top).toBeGreaterThanOrEqual(boxes.runner.bottom)
        expect(boxes.effort.top).toBeGreaterThanOrEqual(boxes.model.bottom)
        for (const pill of [boxes.runner, boxes.model, boxes.effort]) {
          expect(pill.left).toBeCloseTo(boxes.group.left, 0)
          expect(pill.right).toBeCloseTo(boxes.group.right, 0)
        }
        expect(browser.text('[data-slot="runner-pill"] [data-slot="picker-label"]')).toMatch(/^Runner · /)
        expect(browser.text('[data-slot="model-pill"] [data-slot="picker-label"]')).toMatch(/^Model · /)
        expect(browser.text('[data-slot="effort-pill"] [data-slot="picker-label"]')).toBe('Effort · medium')
        expect(browser.evaluate(`[...document.querySelectorAll('[data-slot="agent-options"] [data-slot$="-pill"]')].every((pill) => pill.querySelector('svg:first-child')?.checkVisibility() === true)`)).toBe(true)
      }
    }
  }
})

it('keeps the composer pickers in place while the skill and workflow catalog loads at 375px', () => {
  // hearsay-tools/squawk#4621: the empty source pill grew from "…" to "Skill" when the catalog
  // answered, wrapped the composer's tool row, and moved every picker under the finger.
  const WORKFLOWS_ROUTE = '**/workflows'
  type Still = { busy: boolean; label: string; sourceWidth: number; sourceTop: number; runnerTop: number; modeTop: number }
  const sample = (loading: boolean) => waitForSettledSample(browser, `(() => {
    const source = document.querySelector('[data-slot="source-pill"]');
    const runner = document.querySelector('[data-slot="runner-pill"]');
    const mode = document.querySelector('[role="radio"]');
    if (!source || !runner?.checkVisibility() || !mode || source.disabled !== ${loading}) return null;
    if (!document.querySelector('[data-slot="model-pill"]')?.checkVisibility() || !document.querySelector('[data-slot="version-chip"]')) return null;
    const box = (el) => el.getBoundingClientRect();
    return { busy: source.getAttribute('aria-busy') === 'true', label: source.textContent, sourceWidth: box(source).width, sourceTop: box(source).top, runnerTop: box(runner).top, modeTop: box(mode).top };
  })()`) as Still
  browser.setViewport(375, 900)
  browser.evaluate(`localStorage.setItem('cez-sidebar-width', '0')`)
  browser.abortRoute(WORKFLOWS_ROUTE)
  let loading: Still
  try {
    browser.goto(`${baseUrl}/p/default/new`)
    loading = sample(true)
  } finally {
    browser.unroute(WORKFLOWS_ROUTE)
  }
  browser.goto(`${baseUrl}/p/default/new`)
  const loaded = sample(false)
  expect(loaded).toEqual({ ...loading, busy: false, label: 'Skill' })
  expect(loading).toMatchObject({ busy: true, label: '…' })
})

it('Tabs through picker controls in Runner, Model, Effort order across compact and wide layouts', () => {
  const order = ['runner-pill', 'model-pill', 'effort-pill']
  for (const [width, sidebar, compact] of [
    [360, 0, true],
    [768, 420, true],
    [1280, 264, false],
    [1440, 420, false],
    [1440, 264, false],
  ] as const) {
    browser.setViewport(viewportWidth(width), 900)
    browser.evaluate(`localStorage.setItem('cez-sidebar-width', '${sidebar}')`)
    browser.goto(`${baseUrl}/p/default/new`)
    waitForAgentOptionsReady()
    const boxes = layout()
    if (compact) expect(boxes.model.top, `${width}px/${sidebar}px sidebar`).toBeGreaterThanOrEqual(boxes.runner.bottom)
    else expect(boxes.runner.top, `${width}px/${sidebar}px sidebar`).toBe(boxes.model.top)
    browser.evaluate(`document.querySelector('[data-slot="runner-pill"]').focus()`)
    for (const slot of order) {
      expect(browser.evaluate(`document.activeElement?.getAttribute('data-slot')`), `${width}px/${sidebar}px sidebar: Tab focus`).toBe(slot)
      browser.press('Tab')
    }
  }
})

it('lets Model occupy the freed desktop track when Runner is unavailable', () => {
  browser.setViewport(1440, 900)
  browser.evaluate(`localStorage.setItem('cez-sidebar-width', '264')`)
  browser.goto(`${baseUrl}/p/default/new`)
  waitForAgentOptionsReady()
  settleVisual(browser, '[data-slot="agent-options"]')
  // The real app renders no Runner pill with a single provider. Clone the rendered controls
  // into a test-owned container so Chrome applies the route CSS without mutating React's tree.
  const boxes = browser.evaluate(`(() => {
    const wrapper = document.createElement('div');
    wrapper.dataset.route = 'new';
    const container = document.createElement('div');
    container.dataset.slot = 'composer-agent-options';
    container.style.width = '734px';
    const group = document.querySelector('[data-slot="agent-options"]').cloneNode(true);
    const runner = group.querySelector('[data-slot="runner-pill"]');
    (runner.closest('[data-slot="picker-pill-disabled-wrapper"]') ?? runner).remove();
    container.append(group); wrapper.append(container); document.body.append(wrapper);
    const bounds = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
    const result = {
      group: bounds(group), model: bounds(group.querySelector('[data-slot="model-pill"]')),
      effort: bounds(group.querySelector('[data-slot="effort-pill"]')),
    };
    wrapper.remove();
    return result;
  })()`) as { group: Box; model: Box; effort: Box }
  expect(boxes.model.left).toBeCloseTo(boxes.group.left, 0)
  expect(boxes.model.right).toBeLessThan(boxes.effort.left)
  expect(boxes.effort.right).toBeCloseTo(boxes.group.right, 0)
  expect(boxes.model.width).toBeGreaterThan(boxes.effort.width)
})

it('shows the fractional-width Model prefix when pi / grok-4.6 fits at three-column width', async () => {
  const configPath = readProjectPath(root, 'config.json')
  const originalConfig = readFileSync(configPath, 'utf8')
  try {
    await stopFixtureServer(server)
    writeFileSync(configPath, JSON.stringify({
      defaultModels: { pi: 'grok-4.6' },
    }))
    server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', baseUrl.split(':').at(-1)!, '--no-open'], {
      env: fixtureServeEnv(root, { HSQ_OPENCODE_BIN: join(root, 'opencode-fixture'), HSQ_PI_BIN: join(root, 'pi-fixture') }), stdio: 'ignore',
    })
    baseUrl = await waitForFixtureServer(server, { expectedOrigin: baseUrl })
    browser.setViewport(viewportWidth(1440), 900)
    browser.evaluate(`localStorage.setItem('cez-sidebar-width', '420')`)
    browser.goto(`${baseUrl}/p/default/new`)
    waitForAgentOptionsReady()
    browser.click('[data-slot="runner-pill"]')
    browser.waitForFunction(`document.querySelector('[data-testid="runner-pill-menu"] [role="menuitemradio"]') !== null`)
    const index = browser.evaluate(`[...document.querySelectorAll('[data-testid="runner-pill-menu"] [role="menuitemradio"]')].findIndex(el => el.textContent.includes('pi CLI')) + 1`) as number
    expect(index).toBeGreaterThan(0)
    browser.click(`[data-testid="runner-pill-menu"] [role="menuitemradio"]:nth-child(${index})`)
    browser.waitForFunction(`document.querySelector('[data-slot="model-pill"]')?.getAttribute('aria-label') === 'Model · grok-4.6'`)
    browser.waitForFunction(`document.querySelector('[data-testid="runner-pill-menu"]') === null`)
    const facts = waitForSettledSample(browser, `(() => {
      const group = document.querySelector('[data-slot="agent-options"]');
      const pill = group.querySelector('[data-slot="model-pill"]');
      const label = pill.querySelector('[data-slot="picker-label"]');
      const fullWidth = label.previousElementSibling.getBoundingClientRect().width;
      const slotWidth = label.getBoundingClientRect().width;
      return { groupWidth: group.getBoundingClientRect().width, fullWidth, slotWidth, text: label.textContent };
    })()`) as { groupWidth: number; fullWidth: number; slotWidth: number; text: string }
    expect(facts.groupWidth).toBeGreaterThanOrEqual(550)
    expect(facts.fullWidth % 1).toBeGreaterThan(0.01)
    expect(facts.fullWidth).toBeLessThanOrEqual(facts.slotWidth + 0.5)
    expect(facts.text).toBe('Model · grok-4.6')
    expect(layout().incorrectPrefixes).toEqual([])
    mkdirSync(join(import.meta.dirname, '../../../.ai/qa/artifacts_issue-522'), { recursive: true })
    browser.screenshot(join(import.meta.dirname, '../../../.ai/qa/artifacts_issue-522/522-new-task-short-1440.png'), { viewport: true })
    browser.setViewport(375, 800)
    browser.waitForFunction(`document.querySelector('[data-slot="model-pill"]')?.getAttribute('aria-label') === 'Model · grok-4.6'`)
    expect(layout().incorrectPrefixes).toEqual([])
    browser.screenshot(join(import.meta.dirname, '../../../.ai/qa/artifacts_issue-522/522-new-task-short-375.png'), { viewport: true })
  } finally {
    await stopFixtureServer(server)
    writeFileSync(configPath, originalConfig)
    server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', baseUrl.split(':').at(-1)!, '--no-open'], {
      env: fixtureServeEnv(root, { HSQ_OPENCODE_BIN: join(root, 'opencode-fixture'), HSQ_PI_BIN: join(root, 'pi-fixture') }), stdio: 'ignore',
    })
    baseUrl = await waitForFixtureServer(server, { expectedOrigin: baseUrl })
    browser.goto(`${baseUrl}/p/default/new`)
    browser.evaluate(`(() => {
      localStorage.removeItem('cez-sidebar-width')
      for (const key of Object.keys(localStorage)) {
        if (key === 'cez-new-task-draft' || key.startsWith('cez-new-task-draft:')) localStorage.removeItem(key)
      }
    })()`)
  }
})

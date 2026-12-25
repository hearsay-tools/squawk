import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { installWatchers, WATCHED } from './component-places-plugin.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * The phone task header in two rows (hearsay-tools/squawk#4581): the shell's top bar and the tab
 * row. The status line under the title is the Session activity trigger, Preview is a tab in the
 * tab row (hearsay-tools/squawk#4695), and Rename and the actions of plugins are run-actions-menu items. jsdom has no layout, so the row
 * count, the heights, the facts that leave first and the 44px hit areas are measured here. The
 * live-preview states are measured in live-preview.e2e.ts, the one spec that streams a page.
 */
let browser: AgentBrowser
let server: ChildProcess
let root: string
let baseUrl: string
let project: string
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/task-header-phone')
const WIDTHS = [390, 320] as const
const TRIGGER = '[data-slot="run-activity-trigger-mobile"]'
const MENU = '[data-slot="run-actions-menu"]'
/** The badge of the watchers plugin beside the status. */
const BADGE = '[data-slot="watch-status"]'
// real-clock: the seeded records need a fixed createdAt; the fixture server and the browser run on the real clock, and no check reads a date or an age.
const CREATED = '2026-11-30T10:00:00.000Z'

/** A title long enough to take two lines at 390px, as most task titles do. */
const run = (id: string, extra: Partial<RunRecord> = {}): Partial<RunRecord> & { id: string } => ({
  id, title: `${id}: guarding unsaved edits in three editors`, task: `Header ${id}`, workflow: 'quick-task',
  status: RUN_STATUS.review, archived: false, createdAt: CREATED, tokensUsed: 0, steps: [], ...extra,
})
const served = { previewServers: [{ port: 5173, command: 'npm run dev', label: 'web', registeredAt: CREATED, answeredAtRegistration: false }] }
/** Every fact the trigger can show except subagents (they come from the transcript): a step that
 *  failed, a cost and two workers. */
const facts = (): Partial<RunRecord> => ({
  status: RUN_STATUS.failed,
  costUsd: 7.72,
  steps: [{ id: 'task', name: 'Implement the change', kind: STEP_KIND.agent, status: STEP_STATUS.failed, iterations: 1, tokensUsed: 0 }],
  currentStepId: 'task',
  delegation: {
    role: 'root', permissions: [],
    receipts: [1, 2].map(() => ({ workerId: randomUUID(), requestId: randomUUID(), requestHash: 'c'.repeat(64) })),
  },
})

/** A root that waits for its worker's reply: the longest status labels ("Waiting for worker
 *  replies"). */
const waiting = (): Partial<RunRecord> => {
  const workerId = randomUUID()
  return {
    status: RUN_STATUS.waiting,
    delegation: {
      role: 'root', permissions: [],
      receipts: [{ workerId, requestId: randomUUID(), requestHash: 'c'.repeat(64) }],
      wait: { id: randomUUID(), deadline: new Date(Date.now() + 3_600_000).toISOString(), phase: 'parked', outcomes: [], workerIds: [workerId], requestIds: [randomUUID()] },
    },
  }
}

beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  root = mkdtempSync(join(tmpdir(), 'cez-header-phone-'))
  mkdirSync(join(root, '.ai/squawk'), { recursive: true })
  seedRuns(root, [
    // No worktree: no Preview.
    run('plain'),
    run('idle', { worktreePath: root }),
    run('served', { worktreePath: root, ...served }),
    run('badge', { worktreePath: root, ...served, ...WATCHED }),
    run('facts', { worktreePath: root, ...served, ...WATCHED, ...facts() }),
    // A long waiting status beside Preview and the badge: the pill truncates.
    run('waiting', { worktreePath: root, ...served, ...WATCHED, ...waiting() }),
    run('actions', { worktreePath: root }),
    run('rename', { worktreePath: root }),
  ])
  const env = fixtureServeEnv(root, { HSQ_PREVIEW: '1' })
  installWatchers(Home.sandbox(env.HSQ_HOME!).plugins)
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' })
  baseUrl = await waitForFixtureServer(server)
  project = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(`header-phone-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

/** Idle: the badge (`cockpit-items`) and the Preview tab (`health`) come from their own requests,
 *  and the trigger shows before either answers. */
const open = (id: string, width: number, theme: 'dark' | 'light' = 'dark') => {
  browser.setViewport(width, 844)
  browser.goto(`${baseUrl}/p/${project}/tasks/${id}`)
  browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)})`)
  browser.goto(`${baseUrl}/p/${project}/tasks/${id}`)
  browser.waitForFunction(`document.querySelector('${TRIGGER}') !== null && document.documentElement.classList.contains('light') === ${theme === 'light'} && window.__cezIdle === true`)
}

type Box = { top: number; bottom: number; left: number; right: number; width: number; height: number }
type Header = {
  bar: Box; header: Box; tabs: Box; title: Box; room: Box; trigger: Box
  controls: Array<Box & { name: string; hit: boolean }>
  triggerHits: boolean[]
  summary: Array<{ id: string; hidden: boolean }>
  pill: boolean; chevron: boolean; preview: (Box & { name: string; hit: boolean }) | null; badge: string | null
  status: string; line: { right: number; chevronRight: number; pillRight: number }
  overflow: boolean; strip: boolean; extras: string[]
}

/** The header parts the probe measures. A failure bundle records the same parts in `layout.json`. */
const PARTS = {
  bar: '[data-slot="mobile-top-bar"] > div',
  header: '[data-slot="run-header"]',
  tabs: '[data-slot="run-tabs"]',
  title: '[data-slot="mobile-run-title"]',
  room: '[data-slot="mobile-status-room"]',
  trigger: TRIGGER,
}

/** The phone header in one settled sample: the boxes, every top-bar control with a hit test at
 *  its centre, and the trigger hit at its top, centre and bottom edge. */
const HEADER = `(() => {
  const q = s => document.querySelector(s);
  const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } };
  const bar = q('${PARTS.bar}'), header = q('${PARTS.header}'), tabs = q('${PARTS.tabs}');
  const title = q('${PARTS.title}'), room = q('${PARTS.room}'), trigger = q('${PARTS.trigger}');
  if (!bar || !header || !tabs || !title || !room || !trigger) return null;
  const hit = (el, x, y) => el.contains(document.elementFromPoint(x, y));
  const t = box(trigger);
  const controls = [...bar.querySelectorAll('button, a')].map(el => {
    const b = box(el);
    return { ...b, name: el.getAttribute('aria-label') ?? el.textContent.trim(), hit: hit(el, b.left + b.width / 2, b.top + b.height / 2) };
  });
  return {
    bar: box(bar), header: box(header), tabs: box(tabs), title: box(title), room: box(room), trigger: t, controls,
    triggerHits: [t.top + 1, t.top + t.height / 2, t.bottom - 1].map(y => hit(trigger, t.left + Math.min(12, t.width / 2), y)),
    summary: [...trigger.querySelectorAll('[data-summary-item]')].map(el => ({ id: el.dataset.summaryItem, hidden: el.dataset.hidden === 'true' })),
    pill: !!trigger.querySelector('[data-slot="mobile-run-status"]')?.getBoundingClientRect().width,
    status: trigger.querySelector('[data-slot="mobile-run-status"]')?.textContent ?? '',
    line: {
      right: Math.max(...[...room.firstElementChild.children].map(el => el.getBoundingClientRect().right)),
      chevronRight: trigger.querySelector(':scope > svg:last-child')?.getBoundingClientRect().right ?? Infinity,
      pillRight: trigger.querySelector('[data-slot="mobile-run-status"]')?.getBoundingClientRect().right ?? Infinity,
    },
    chevron: !!trigger.querySelector(':scope > svg:last-child')?.getBoundingClientRect().width,
    preview: (() => {
      const tab = tabs.querySelector(':scope > a[href$="/preview"]');
      if (!tab) return null;
      const b = box(tab);
      return { ...b, name: tab.getAttribute('aria-label') ?? tab.textContent.trim(), hit: hit(tab, b.left + b.width / 2, b.top + b.height / 2) };
    })(),
    badge: q('${BADGE}')?.getAttribute('aria-label') ?? null,
    overflow: document.documentElement.scrollWidth > innerWidth,
    // The completion strip (hearsay-tools/squawk#4582) may sit above the tabs.
    strip: !!header.querySelector(':scope > [data-slot="completion-status"]'),
    extras: [...header.querySelectorAll(':scope > *, :scope > div > *')]
      .filter(el => el.matches(':not([data-slot="completion-status"], [data-slot="run-tabs"])') && !el.contains(tabs) && el.getBoundingClientRect().height > 0)
      .map(el => el.dataset.slot ?? el.tagName),
  };
})()`

const measure = () => waitForSettledSample<Header | null>(browser, HEADER, value => value !== null) as Header

/** Two rows: the header under the top bar holds the tab row and nothing else (the completion
 *  strip aside), the top bar keeps its controls on one line, and the
 *  status line is one 18px line. The bar is no taller than today's with a two-line title:
 *  8 + 36 + 4 + 18 + 8. */
const expectTwoRows = (h: Header, width: number) => {
  browser.recordLayout(`two-rows-${width}`, PARTS)
  expect(h.header.top).toBeGreaterThanOrEqual(h.bar.bottom - 0.5)
  expect(h.extras).toEqual([])
  expect(h.header.bottom - h.tabs.bottom).toBeLessThanOrEqual(1.5)
  if (!h.strip) expect(h.tabs.top - h.header.top).toBeLessThanOrEqual(0.5)
  expect(h.room.height).toBeLessThanOrEqual(18.5)
  // The status line stays inside the title column: the pill, the chevron and the marks after it.
  expect(h.line.right).toBeLessThanOrEqual(h.room.right + 0.5)
  expect(h.line.chevronRight).toBeLessThanOrEqual(h.trigger.right + 0.5)
  expect(h.line.pillRight).toBeLessThanOrEqual(h.line.chevronRight)
  expect(h.bar.height).toBeLessThanOrEqual(74.5)
  // The buttons beside the title share one line; the trigger sits under the title, in its column.
  const tops = h.controls.filter(c => !c.name.startsWith('Session activity')).map(c => c.top)
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(0.5)
  expect(h.trigger.left).toBeGreaterThanOrEqual(h.title.left - 0.5)
  expect(h.trigger.right).toBeLessThanOrEqual(h.title.right + 0.5)
  for (const control of h.controls) {
    expect(control.top, control.name).toBeGreaterThanOrEqual(h.bar.top - 0.5)
    expect(control.bottom, control.name).toBeLessThanOrEqual(h.bar.bottom + 0.5)
    expect(control.right, control.name).toBeLessThanOrEqual(width + 0.5)
  }
  expect(h.overflow).toBe(false)
}

/** Each control a finger reaches is at least 44 × 44 and takes a tap at its centre; the trigger
 *  also at its top and bottom edge, which reach over the title and into the bar's padding. */
const expectHitAreas = (h: Header) => {
  // The tab row scrolls sideways, so the Preview tab may sit past the edge: its size, not a tap.
  if (h.preview) {
    expect(h.preview.width, h.preview.name).toBeGreaterThanOrEqual(44)
    expect(h.preview.height, h.preview.name).toBeGreaterThanOrEqual(44)
  }
  for (const control of h.controls) {
    expect(control.width, control.name).toBeGreaterThanOrEqual(44)
    expect(control.height, control.name).toBeGreaterThanOrEqual(44)
    expect(control.hit, control.name).toBe(true)
  }
  expect(h.triggerHits).toEqual([true, true, true])
}

/** Whole facts leave lowest priority first: step, cost, subagents, workers. A shown fact never
 *  has a lower priority than a hidden one. The status and the chevron always show. */
const PRIORITY: Record<string, number> = { step: 0, cost: 1, subagents: 2, workers: 3 }
const expectDropOrder = (h: Header) => {
  const shown = h.summary.filter(f => !f.hidden).map(f => PRIORITY[f.id]!)
  const hidden = h.summary.filter(f => f.hidden).map(f => PRIORITY[f.id]!)
  if (shown.length && hidden.length) expect(Math.min(...shown)).toBeGreaterThan(Math.max(...hidden))
  expect(h.pill).toBe(true)
  expect(h.chevron).toBe(true)
}

/** The chip counts the other fixture tasks that need the user, and leads to Tower. */
const CONTROLS = ['Back', '5 other tasks need you: open Tower', expect.stringMatching(/^Copy @\d{4,}$/), expect.stringMatching(/^Session activity: /), 'Run actions']

describe('the phone Session header (hearsay-tools/squawk#4581)', () => {
  it('is two rows with no preview and no badge', () => {
    for (const width of WIDTHS) {
      open('plain', width)
      const h = measure()
      expectTwoRows(h, width)
      expectHitAreas(h)
      expect(h.preview).toBeNull()
      expect(h.badge).toBeNull()
      expect(h.controls.map(c => c.name)).toEqual(CONTROLS)
      browser.screenshot(join(artifacts, `1-default-${width}.png`))
    }
  })

  it.each([
    ['idle', 'Preview', null],
    ['served', 'Preview :5173', null],
    ['badge', 'Preview :5173', 'Watched by Ana'],
  ] as const)('is two rows for %s: Preview reads %s', (id, preview, badge) => {
    for (const width of WIDTHS) {
      open(id, width)
      const h = measure()
      expectTwoRows(h, width)
      expectHitAreas(h)
      // Preview is a tab in the tab row; the top bar keeps no Preview icon (hearsay-tools/squawk#4695).
      expect(h.preview?.name).toBe(preview)
      expect(h.controls.map(c => c.name)).toEqual(CONTROLS)
      expect(h.badge).toBe(badge)
      browser.screenshot(join(artifacts, `${id}-${width}.png`))
    }
  })

  it('truncates a long waiting status at 320px beside Preview and a plugin badge', () => {
    for (const width of WIDTHS) {
      open('waiting', width)
      const h = measure()
      expect(h.status).toMatch(/^Waiting for /)
      expect(h.preview?.name).toBe('Preview :5173')
      expect(h.badge).toBe('Watched by Ana')
      expectTwoRows(h, width)
      expectHitAreas(h)
      expectDropOrder(h)
      browser.screenshot(join(artifacts, `waiting-${width}.png`))
    }
  })

  it('drops whole facts by priority and keeps the status and the chevron', () => {
    const seen = new Set<string>()
    for (const width of [430, 390, 360, 320]) {
      open('facts', width)
      const h = measure()
      expectTwoRows(h, width)
      expectDropOrder(h)
      for (const fact of h.summary) if (!fact.hidden) seen.add(fact.id)
      if (width === 320) expect(h.summary.filter(f => f.hidden).map(f => f.id)).toContain('step')
    }
    expect(seen).toContain('workers')
  })

  it.each(WIDTHS)('opens Session activity at %spx without moving the header, inside the viewport', width => {
    open('facts', width)
    const before = measure()
    browser.click(TRIGGER)
    const panel = waitForSettledSample<{ left: number; right: number; top: number; expanded: string } | null>(browser, `(() => {
      const p = document.querySelector('[data-slot="run-activity-popover"]');
      if (!p || p.getAnimations().some(a => a.playState === 'running')) return null;
      const r = p.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, expanded: document.querySelector('${TRIGGER}').getAttribute('aria-expanded') };
    })()`, value => value !== null)!
    const after = measure()
    expect(panel.expanded).toBe('true')
    expect(panel.left).toBeGreaterThanOrEqual(0)
    expect(panel.right).toBeLessThanOrEqual(width)
    expect(panel.top).toBeGreaterThanOrEqual(before.bar.bottom - 0.5)
    for (const key of ['bar', 'header', 'tabs'] as const) expect(after[key]).toEqual(before[key])
    browser.screenshot(join(artifacts, `activity-open-${width}.png`))
    browser.click(TRIGGER)
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-popover"]') === null`)
  })

  it('opens Preview from the tab row under the header at 390px (hearsay-tools/squawk#4695)', () => {
    open('served', 390)
    const tab = `[data-slot="run-tabs"] > a[href="/p/${project}/tasks/served/preview"]`
    browser.click(tab)
    const page = waitForSettledSample<{ path: string; current: string | null; bar: Box; tabs: Box; preview: Box; pill: boolean; trigger: boolean } | null>(browser, `(() => {
      const q = s => document.querySelector(s);
      const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } };
      const bar = q('[data-slot="mobile-top-bar"] > div'), tabs = q('[data-slot="run-tabs"]'), preview = q('[data-slot="preview-page"]');
      if (!bar || !tabs || !preview || !preview.firstElementChild) return null;
      return { path: location.pathname, current: q('${tab}')?.getAttribute('aria-current') ?? null, bar: box(bar), tabs: box(tabs), preview: box(preview),
        pill: !!q('[data-slot="mobile-top-bar"] [data-slot="mobile-run-status"]'), trigger: !!q('${TRIGGER}') };
    })()`, value => value !== null)!
    expect(page.path).toBe(`/p/${project}/tasks/served/preview`)
    expect(page.current).toBe('page')
    // The header stays: the top bar and the tab row on screen, the Activity trigger pill, and Preview below them.
    expect(page.bar.top).toBeGreaterThanOrEqual(-0.5)
    expect(page.tabs.top).toBeGreaterThanOrEqual(page.bar.bottom - 0.5)
    expect(page.preview.top).toBeGreaterThanOrEqual(page.tabs.bottom - 0.5)
    expect(page.preview.height).toBeGreaterThan(0)
    expect({ pill: page.pill, trigger: page.trigger }).toEqual({ pill: true, trigger: true })
    expect(browser.count('[data-slot="side-pane-switch"]')).toBe(0)
    browser.screenshot(join(artifacts, 'preview-tab-390.png'))
  })

  it('keeps the Activity trigger on Changes and uses the inert Activity chip on the Activity tab', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}/p/${project}/tasks/served/changes`)
    const changesState = waitForSettledSample<{ pill: string; trigger: boolean } | null>(browser, `(() => {
      const pill = document.querySelector('[data-slot="mobile-top-bar"] [data-slot="mobile-run-status"]');
      return pill ? { pill: pill.textContent, trigger: !!document.querySelector('${TRIGGER}') } : null;
    })()`, value => value !== null)!
    expect(changesState).toEqual({ pill: 'Needs review', trigger: true })
    browser.click(TRIGGER)
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-popover"]') !== null`)
    browser.click(TRIGGER)
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-popover"]') === null`)

    browser.goto(`${baseUrl}/p/${project}/tasks/served/overview`)
    const activityState = waitForSettledSample<{ pill: string; trigger: boolean; chip: boolean } | null>(browser, `(() => {
      const pill = document.querySelector('[data-slot="mobile-top-bar"] [data-slot="mobile-run-status"]');
      return pill ? {
        pill: pill.textContent,
        trigger: !!document.querySelector('${TRIGGER}'),
        chip: !!document.querySelector('[data-slot="run-activity-chip-mobile"]'),
      } : null;
    })()`, value => value !== null)!
    expect(activityState).toEqual({ pill: 'Needs review', trigger: false, chip: true })
  })
})

describe('the phone run actions menu (hearsay-tools/squawk#4581)', () => {
  const openMenu = () => {
    browser.click('[data-slot="mobile-top-bar"] [aria-label="Run actions"]')
    // The menu is a bottom sheet (hearsay-tools/squawk#4962): read it once it has slid in and its
    // bottom edge sits on the viewport's. `text` is the row's label, `meta` the muted text at its end.
    return waitForSettledSample<Array<{ action: string; text: string; meta: string | null; height: number }> | null>(browser, `(() => {
      const sheet = document.querySelector('[data-slot="run-actions-sheet"]');
      const menu = sheet?.querySelector('${MENU}');
      if (!menu || sheet.getAnimations().some(a => a.playState === 'running')) return null;
      if (Math.abs(sheet.getBoundingClientRect().bottom - innerHeight) >= 1) return null;
      return [...menu.querySelectorAll('[role="menuitem"]')].map(el => ({
        action: el.dataset.action,
        text: el.querySelector(':scope > span:not([data-slot="task-menu-meta"])').textContent.trim(),
        meta: el.querySelector('[data-slot="task-menu-meta"]')?.textContent ?? null,
        height: el.getBoundingClientRect().height,
      }));
    })()`, value => value !== null)!
  }
  const item = (action: string) => `${MENU} [data-action="${action}"]`
  /** The dialog is a bottom sheet on a phone: act once it has slid in and holds still. */
  const settledDialog = (text: string) => waitForSettledSample(browser, `(() => {
    const el = document.querySelector('[data-slot="watch-dialog"]');
    if (!el || !el.textContent.includes(${JSON.stringify(text)}) || el.getAnimations({ subtree: true }).some(a => a.playState === 'running')) return null;
    return Math.abs(el.getBoundingClientRect().bottom - innerHeight) < 1 || null;
  })()`, value => value === true)

  it('runs the dialog and request actions of a plugin from the menu', async () => {
    const stored = async () => (await getJson<RunRecord>(`${baseUrl}/api/v1/p/${project}/runs/actions`)).pluginOptions?.watch
    open('actions', 390)
    const items = openMenu()
    expect(items.map(i => i.text)).toContain('Ask to watch…')
    // Every row of the sheet is 50px high.
    for (const entry of items) expect(entry.height, entry.text).toBeCloseTo(50, 0)
    expect(items.find(i => i.action === 'watch-start')?.meta).toBe('Ana')
    // Actions only, in their fixed order; the settings are one row.
    const order = ['rename-task', 'pin-run', 'mark-unread', 'open-in', 'copy-resume-command', 'watch-start', 'task-settings', 'archive-task', 'delete-task']
    const actions = items.map(i => i.action)
    expect(actions).toEqual(order.filter(action => actions.includes(action)))
    expect(actions).toEqual(expect.arrayContaining(['rename-task', 'watch-start', 'task-settings']))
    expect(browser.count(`${MENU} :is([role="menuitemcheckbox"], [role="switch"])`)).toBe(0)
    browser.click(item('watch-start'))
    settledDialog('Ask to watch')
    browser.click('#watch-send')
    browser.waitForFunction(`document.querySelector('${BADGE}')?.getAttribute('aria-label') === 'Watched by Ana' && document.querySelector('[data-slot="watch-dialog"]') === null`)
    expect(await stored()).toBe(true)
    expect(measure().badge).toBe('Watched by Ana')

    expect(openMenu().map(i => i.text)).toEqual(expect.arrayContaining(['Send a note…', 'Stop watching']))
    browser.click(item('watch-stop'))
    browser.waitForFunction(`document.querySelector('${BADGE}') === null`)
    // The store keeps the option, set to off.
    expect(await stored()).toBe(false)
  })

  it('renames the task from the menu', async () => {
    open('rename', 390)
    openMenu()
    browser.click(item('rename-task'))
    const input = waitForSettledSample<{ height: number; belowBar: boolean; focused: boolean } | null>(browser, `(() => {
      const input = document.querySelector('[data-slot="title-input"]'), bar = document.querySelector('[data-slot="mobile-top-bar"]');
      if (!input || !bar) return null;
      const r = input.getBoundingClientRect();
      return { height: r.height, belowBar: r.top >= bar.getBoundingClientRect().bottom, focused: document.activeElement === input };
    })()`, value => value !== null)!
    expect(input).toEqual({ height: expect.any(Number), belowBar: true, focused: true })
    expect(input.height).toBeGreaterThanOrEqual(44)
    browser.fill('[data-slot="title-input"]', 'Renamed from the phone menu')
    browser.press('Enter')
    browser.waitForFunction(`document.querySelector('[data-slot="mobile-run-title"] h1')?.textContent === 'Renamed from the phone menu'`)
    expect((await getJson<RunRecord>(`${baseUrl}/api/v1/p/${project}/runs/rename`)).title).toBe('Renamed from the phone menu')
  })
})

describe('screenshots for the review (hearsay-tools/squawk#4581)', () => {
  it.each(['dark', 'light'] as const)('takes the 390px states in the %s theme', theme => {
    for (const id of ['plain', 'idle', 'served', 'badge', 'facts']) {
      open(id, 390, theme)
      measure()
      browser.screenshot(join(artifacts, `390-${theme}-${id}.png`))
    }
  })

  it('leaves the desktop header as it was at 1280px', () => {
    browser.setViewport(1280, 900)
    browser.goto(`${baseUrl}/p/${project}/tasks/served`)
    // Preview is a tab in the tab row; the row's end holds the side-pane switch and nothing else
    // (hearsay-tools/squawk#4695). The header renders before Session, and Session portals the
    // Activity trigger into it only once the history has loaded: read the header after Session's
    // transcript has mounted (hearsay-tools/squawk#4782).
    const desktop = waitForSettledSample<{ preview: string | null; port: string | null; actions: string[]; trigger: boolean; phoneTrigger: boolean } | null>(browser, `(() => {
      const row = document.querySelector('[data-slot="run-title-row"]');
      const actions = document.querySelector('[data-slot="run-tabs"] > [data-slot="run-tab-actions"]');
      const preview = document.querySelector('[data-slot="run-tabs"] > a[href$="/tasks/served/preview"]');
      const session = document.querySelector('[data-slot="thread-transcript"]');
      return row && actions && preview && session ? { preview: preview.getAttribute('aria-label'), port: preview.querySelector('[data-slot="tab-count"]')?.textContent ?? null,
        actions: [...actions.children].map(el => el.dataset.slot ?? el.tagName), trigger: !!row.querySelector('[data-slot="run-activity-trigger"]'), phoneTrigger: !!document.querySelector('${TRIGGER}') } : null;
    })()`, value => value !== null)!
    expect(desktop).toEqual({ preview: 'Preview :5173', port: ':5173', actions: ['side-pane-switch'], trigger: true, phoneTrigger: false })
    // A plugin action is a run actions menu item at every width (hearsay-tools/squawk#4694).
    expect(browser.count('[data-slot="run-title-row"] [data-action="watch-start"]')).toBe(0)
    browser.screenshot(join(artifacts, 'desktop-1280.png'))
  })
})

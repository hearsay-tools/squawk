import { type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser } from './agent-browser'
import { pollFor } from './poll'
import { spawnViteFixture, stopViteFixture, viteFixturePath, waitForViteFixture } from './vite-fixture'
import { waitForSettledSample } from './visual-ready'

// The four stations bar (.ai/specs/2026-12-18-four-stations-shell.md §1, §2) with real layout and
// the real stylesheet. A private page renders it, to give it every state; `desktop-shell.e2e.ts` has
// the bar in the shell.
const fixtureName = 'station-bar'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/station-bar')
let browser: AgentBrowser
let server: ChildProcess
let url: string

beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  const html = '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>'
  const tsx = `
    import React, { useState } from 'react';
    import { flushSync } from 'react-dom';
    import { createRoot } from 'react-dom/client';
    import { QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router';
    import { createQueryClient } from '../../src/api/query-client';
    import { StationBar } from '../../src/components/station-bar/station-bar';
    import { visibleNavItems, workspaceNavItems } from '../../src/components/nav-items';
    import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem,
      DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuPortal, DropdownMenuSubContent }
      from '../../src/components/ui/dropdown-menu'
    import { Popover, PopoverAnchor, PopoverContent } from '../../src/components/ui/popover'
    import '../../src/styles/index.css';
    // Days: a shown age cannot change while a test runs.
    const since = days => new Date(Date.now() - days * 86_400_000).toISOString();
    const decision = (key, days) => ({ key, title: 'Fix the flaky address validator test', kind: 'Permission', since: since(days), askedAt: since(days) });
    const waiting = [decision('a', 14), decision('b', 6), decision('c', 2)];
    const base = { scopeHost: 'build-box', project: { id: 'parcel-pilot', name: 'parcel-pilot' }, items: visibleNavItems({ forge: true }), place: 'working',
      counts: { needsYou: 0, inMotion: 9, failedUnread: 0, finishedUnread: 3 }, decisions: waiting, elsewhere: { needsYou: 2, failedUnread: 0, finishedUnread: 0 }, host: null, onTower: false };
    const failed = { counts: { needsYou: 0, inMotion: 9, failedUnread: 1, finishedUnread: 3 } };
    const states = {
      decisions: base,
      calm: { ...base, counts: { needsYou: 0, inMotion: 9, failedUnread: 0, finishedUnread: 0 }, decisions: [], elsewhere: null },
      failed: { ...base, ...failed, decisions: [], elsewhere: { needsYou: 0, failedUnread: 1, finishedUnread: 0 } },
      full: { ...base, ...failed, elsewhere: { needsYou: 2, failedUnread: 1, finishedUnread: 4 }, host: { id: 'night-owl', name: 'night-owl', health: 'offline' } },
      long: { ...base, ...failed, project: { id: 'x', name: 'a-project-with-a-name-that-does-not-fit-anywhere' }, elsewhere: { needsYou: 12, failedUnread: 11, finishedUnread: 14 },
        counts: { needsYou: 0, inMotion: 128, failedUnread: 42, finishedUnread: 3 }, host: { id: 'night-owl', name: 'a-host-with-a-long-name', health: 'degraded' } },
      workspace: { ...base, project: null, items: workspaceNavItems(undefined), place: 'ground', elsewhere: { needsYou: 2, failedUnread: 0, finishedUnread: 0 } },
    };
    const view = new URLSearchParams(location.search).get('view');
    function Fixture() {
      const [state, setState] = useState(states[view]);
      const [openPanel, onOpenPanel] = useState(null);
      const [clicked, setClicked] = useState(false);
      // Exercise the shared defaults, not any per-panel overrides. Hold exits at
      // their first frame so driver latency cannot outlast a fade.
      if (view === 'menus') return <MemoryRouter>
        <style>{'[data-state="closed"] { animation-play-state: paused !important }'}</style>
        <StationBar {...base} openPanel={openPanel} onOpenPanel={onOpenPanel}
          wrapGround={button => <DropdownMenu>
            <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
                <DropdownMenuPortal>
                  <DropdownMenuSubContent><DropdownMenuItem>Option</DropdownMenuItem></DropdownMenuSubContent>
                </DropdownMenuPortal>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>}
          wrapSwitch={anchor => <Popover open={openPanel === 'projects'} onOpenChange={open => !open && onOpenPanel(null)}>
            <PopoverAnchor asChild>{anchor}</PopoverAnchor>
            <PopoverContent align="start">Projects</PopoverContent>
          </Popover>} />
        <button data-slot="target" style={{width: '100%', height: 240}} onClick={() => setClicked(true)}>{clicked ? 'Clicked' : 'Target'}</button>
      </MemoryRouter>;
      window.arrive = () => flushSync(() => setState(current => ({ ...current, decisions: [...current.decisions, decision('new-' + current.decisions.length, 0)] })));
      return <MemoryRouter initialEntries={['/p/parcel-pilot/working']}><div className="flex h-dvh flex-col bg-background">
        <StationBar {...state} openPanel={openPanel} onOpenPanel={onOpenPanel} />
        <main className="p-8"><input data-slot="field" aria-label="Message" className="rounded-md border border-input bg-card px-3 py-2" /></main>
      </div></MemoryRouter>;
    }
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={createQueryClient()}><Fixture /></QueryClientProvider>);
  `
  server = spawnViteFixture({ name: fixtureName, html, tsx })
  url = `${await waitForViteFixture(server)}${viteFixturePath({ name: fixtureName })}`
  await pollFor(async signal => (await fetch(url, { signal })).ok || undefined, () => 'station bar fixture did not start', { tries: 60 })
  browser = AgentBrowser.open(`station-bar-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopViteFixture(server)
})

function open(view: string, width: number, theme = 'dark') {
  browser.setViewport(width, 900)
  browser.goto(`${url}?view=${view}`)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
  const ready = view === 'menus' ? 'target' : 'field'
  browser.waitForFunction(`document.querySelector('[data-slot="${ready}"]') !== null`)
}

interface BarSample {
  drop: string
  height: number
  /** Parts whose box ends outside the bar, or starts before the end of the part to its left. */
  misplaced: string[]
  /** Text a box cuts off, except host and project names, which may be ellipsized. */
  cut: string[]
  stations: string[]
  search: number
  labels: string[]
  scrolls: boolean
}

const barSample = `(() => {
  const row = document.querySelector('[data-slot="station-bar-row"]')
  const box = el => el.getBoundingClientRect(), shown = el => el.checkVisibility() && box(el).width > 0
  const text = el => [...el.childNodes].map(node => node.nodeType === 3 ? node.data : node.classList?.contains('sr-only') || !shown(node) ? '' : text(node)).join('')
  const parts = [row.querySelector('[data-slot="project-switch"]'), ...row.querySelectorAll('[data-slot="station"]'), ...row.querySelectorAll('[data-slot="host-chip"], [data-slot="bar-search"], [data-bar-item], [data-slot="ground-button"]')].filter(shown)
  const name = el => el.dataset.station ?? el.dataset.barItem ?? el.dataset.slot
  return {
    drop: row.dataset.drop,
    height: box(document.querySelector('[data-slot="station-bar"]')).height,
    misplaced: parts.filter((el, i) => box(el).right > innerWidth - 11.5 || (i > 0 && box(el).left < box(parts[i - 1]).right)).map(name),
    cut: parts.flatMap(el => [el, ...el.querySelectorAll('*')]).filter(el => shown(el) && !el.closest('svg, .sr-only') && !['project-switch-name', 'project-switch-host'].includes(el.dataset.slot) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).map(name),
    stations: [...row.querySelectorAll('[data-slot="station"]')].filter(shown).map(text),
    search: box(row.querySelector('[data-slot="bar-search"]')).width,
    labels: [...row.querySelectorAll('[data-slot="project-switch"], [data-slot="host-chip"], [data-bar-item], [data-slot="ground-button"]')].map(text),
    scrolls: document.documentElement.scrollWidth > innerWidth || row.scrollWidth > row.clientWidth,
  }
})()`

/** The bar after its fonts and its drops settled. */
const measure = () => waitForSettledSample<BarSample>(browser, barSample)

const FULL_COUNTS = ['Tower3', 'In flight9', 'Hangar1', 'Intake']

describe('the width of the bar', () => {
  it('draws every part at 1600 px, with the search field at 280 px', () => {
    open('full', 1600)
    expect(measure()).toEqual({
      drop: '', height: 48, misplaced: [], cut: [], scrolls: false, search: 280,
      stations: ['Tower3· 14d', 'In flight9', 'Hangar1', 'Intake'],
      labels: ['build-box/parcel-pilot214elsewhere', 'night-owl offline', 'New task', 'Ground'],
    })
  })

  it.each([900, 768])('keeps every station and every count at %i px in the fullest state, with no overflow', (width) => {
    open('full', width)
    const bar = measure()
    expect(bar).toMatchObject({ height: 48, misplaced: [], cut: [], scrolls: false, stations: FULL_COUNTS })
    browser.screenshot(join(artifacts, `full-${width}.png`))
  })

  it('keeps them at 768 px with long names and three-digit counts', () => {
    open('long', 768)
    expect(measure()).toMatchObject({ misplaced: [], cut: [], scrolls: false, stations: ['Tower3', 'In flight128', 'Hangar42', 'Intake'] })
    // Leave room for more than an ellipsis on both lines.
    for (const slot of ['project-switch-host', 'project-switch-name']) {
      expect(browser.evaluate(`document.querySelector('[data-slot="${slot}"]').clientWidth`)).toBeGreaterThan(30)
    }
  })

  it('gives up its parts in the order of the spec as the window narrows', () => {
    open('full', 1600)
    const seen: string[] = []
    const fieldWidths: number[] = []
    for (let width = 1600; width >= 768; width -= 32) {
      browser.setViewport(width, 900)
      const { drop, misplaced, search, labels, stations } = measure()
      expect(misplaced).toEqual([])
      const [project, host, newTask, ground] = labels
      const hidden = [
        search < 150 && 'search',
        !project!.includes('elsewhere') && 'detail',
        !ground && 'ground',
        !newTask && 'new-task',
        !host && 'host',
      ].filter(Boolean).join(' ')
      expect(hidden, `visible parts at ${width}px`).toBe(drop)
      if (!drop) fieldWidths.push(search)
      if (width === 768) expect(stations).toEqual(FULL_COUNTS)
      if (seen.at(-1) !== drop) seen.push(drop)
    }
    expect(fieldWidths[0]).toBe(280)
    expect(fieldWidths.at(-1)).toBeLessThan(280)
    expect(seen).toEqual(['', 'search', 'search detail', 'search detail ground', 'search detail ground new-task', 'search detail ground new-task host'])
  })

  it('draws nothing below 768 px', () => {
    open('full', 767)
    expect(waitForSettledSample<boolean[]>(browser, `['station-bar', 'tower-edge'].map(slot => document.querySelector('[data-slot="' + slot + '"]').checkVisibility())`)).toEqual([false, false])
  })
})

describe('an arrival', () => {
  const edge = `(() => {
    const line = document.querySelector('[data-slot="tower-edge"]'), glow = document.querySelector('[data-slot="tower-glow"]')
    return { line: line === null ? null : { width: line.getBoundingClientRect().width, height: line.getBoundingClientRect().height },
      glow: glow?.getAnimations().map(animation => animation.effect.getTiming().iterations) ?? null,
      note: document.querySelector('[data-slot="arrival-note"]')?.textContent ?? null, focus: document.activeElement?.dataset.slot }
  })()`

  async function withReducedMotion(value: 'reduce' | 'no-preference', work: () => void) {
    const page = browser.url()
    await browser.withCdp(async (request) => {
      const { targetInfos } = await request('Target.getTargets')
      const target = targetInfos.find((entry: { type: string; url: string }) => entry.type === 'page' && entry.url === page)
      const { sessionId } = await request('Target.attachToTarget', { targetId: target.targetId, flatten: true })
      await request('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] }, sessionId)
      try { work() } finally { await request('Emulation.setEmulatedMedia', { features: [] }, sessionId) }
    })
  }

  it.each([['no-preference', [1]], ['reduce', null]] as const)('with reduced motion %s: line, note and glow, with the focus kept in the field', async (motion, glow) => {
    open('decisions', 1440)
    await pollFor(() => {
      browser.click('[data-slot="field"]')
      return browser.evaluate(`document.activeElement?.dataset.slot === 'field'`) || undefined
    }, () => 'the field did not take focus')
    await withReducedMotion(motion, () => {
      // One call acts and reads, so the 2 s of the glow cannot pass between them.
      const arrived = browser.evaluate(`(() => { window.arrive(); return ${edge} })()`)
      expect(arrived).toEqual({
        line: { width: 4, height: 900 }, glow, focus: 'field',
        note: 'New decisionFix the flaky address validator testPermissionOpen in Tower4 decisions wait',
      })
    })
  })
})

it.each(['dropdown-menu', 'popover'])('delivers the click under a %s just dismissed with Escape', kind => {
  open('menus', 1440)
  browser.click(kind === 'popover' ? '[data-slot="project-switch-button"]' : '[data-slot="ground-button"]')
  const point = waitForSettledSample<{ x: number; y: number }>(browser, `(() => {
    const panel = document.querySelector('[data-slot="${kind}-content"][data-state="open"]')
    if (!panel) return null
    const box = panel.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })()`)
  browser.press('Escape')
  // A selector click would wait for the covering panel to disappear.
  browser.tapAt(point.x, point.y)
  expect(waitForSettledSample(browser, `document.querySelector('[data-slot="target"]').textContent`)).toBe('Clicked')
})

it('releases the submenu while the parent menu stays open', () => {
  open('menus', 1440)
  browser.click('[data-slot="ground-button"]')
  browser.press('ArrowDown')
  browser.press('ArrowRight')
  browser.waitForFunction(`document.querySelector('[data-slot="dropdown-menu-sub-content"][data-state="open"]') !== null`)
  browser.press('ArrowLeft')
  browser.waitForFunction(`document.querySelector('[data-slot="dropdown-menu-sub-trigger"][data-state="closed"]') !== null`)
  expect(browser.count('[role="menu"]')).toBe(1)
})

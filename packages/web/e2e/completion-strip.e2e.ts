import { type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { contrastSampleExpression, focusWithKeyboard, type ContrastSample } from './contrast'
import { seedRuns } from './seed-runs'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor } from './poll'
import { spawnViteFixture, waitForViteFixture } from './vite-fixture'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

// hearsay-tools/squawk#4582: below 768 px the completion and archive banner is one closed strip.
// The real component and the real stylesheet render against a local API double; the banner needs a
// run with an archive blocker or a pending completion action, which no mock scenario produces.
const webRoot = resolve(import.meta.dirname, '..')
const fixtureDir = resolve(webRoot, '.e2e-fixtures', `completion-strip-${process.pid}`)
const artifacts = resolve(webRoot, '../../.ai/qa/artifacts_e2e/completion-strip')
let browser: AgentBrowser
let server: ChildProcess
let url: string

beforeAll(async () => {
  mkdirSync(fixtureDir, { recursive: true })
  mkdirSync(artifacts, { recursive: true })
  writeFileSync(resolve(fixtureDir, 'index.html'), '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>')
  writeFileSync(resolve(fixtureDir, 'fixture.tsx'), `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router';
    import { createQueryClient } from '../../src/api/query-client';
    import { CompletionStatus } from '../../src/routes/task-thread/completion-status';
    import { Toaster } from '../../src/components/ui/toaster';
    import '../../src/styles/index.css';
    const base = { id: 'task', title: 'Ship the change', task: 'Ship the change', workflow: 'quick-task', status: 'done',
      archived: false, tokensUsed: 0, steps: [], createdAt: '2026-10-01T00:00:00Z', pullRequestUrl: 'https://github.com/owner/repo/pull/42' };
    const completion = phase => ({ id: '00000000-0000-4000-8000-000000000001', phase,
      message: 'Required checks have not passed for the current head, so the pull request stays open until they do.' });
    const states = {
      archive: { ...base, archiveBlocker: { message: 'PR apptension/toolkit-dev#1021 is not confirmed merged. Check the PR association or archive manually.',
        runId: 'worker', pullRequestUrl: 'https://github.com/owner/repo/pull/43' } },
      blocked: { ...base, autoMergePr: true, completionAction: completion('blocked') },
      pending: { ...base, autoMergePr: true, completionAction: completion('pending') },
      both: { ...base, autoMergePr: true, completionAction: completion('pending'),
        archiveBlocker: { message: 'A worker still has an open PR.', runId: 'worker', pullRequestUrl: 'https://github.com/owner/repo/pull/43' } },
    };
    window.requests = [];
    window.fetch = async (input, init = {}) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      window.requests.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    };
    const client = createQueryClient();
    const view = new URLSearchParams(location.search).get('view') || 'archive';
    function Fixture() {
      const [run] = useState(states[view]);
      return <QueryClientProvider client={client}><MemoryRouter><main className="min-w-0 px-4 py-3">
        <p>Above the banner</p>
        <CompletionStatus run={run} />
        <p>Below the banner</p>
      </main><Toaster /></MemoryRouter></QueryClientProvider>;
    }
    createRoot(document.getElementById('root')).render(<Fixture />);
  `)
  server = spawnViteFixture()
  const origin = await waitForViteFixture(server)
  url = `${origin}/.e2e-fixtures/completion-strip-${process.pid}/index.html`
  await pollFor(async signal => (await fetch(url, { signal })).ok || undefined, () => 'completion strip fixture did not start', { tries: 60 })
  browser = AgentBrowser.open(`completion-strip-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  rmSync(fixtureDir, { recursive: true, force: true })
})

const banner = '[data-slot="completion-status"]'
const toggle = `${banner} [data-slot="completion-status-toggle"]`

function open(view: string, width: number, theme: string) {
  browser.setViewport(width, width === 1280 ? 900 : 844)
  browser.goto(`${url}?view=${view}`)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
  browser.waitForFunction(`document.querySelector('${banner}')?.checkVisibility()`)
}

interface Box { top: number; width: number; height: number }
/** The banner's own height, and the box of every interactive control inside it. */
function measure() {
  return waitForSettledSample(browser, `(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), width: r.width, height: r.height } };
    const banner = document.querySelector('${banner}'), reason = banner.querySelector('${toggle} > .truncate');
    return {
      banner: box(banner),
      controls: [...banner.querySelectorAll('a, button')].map(box),
      names: [...banner.querySelectorAll('a, button')].map(el => el.getAttribute('aria-label') ?? el.textContent.trim()),
      labels: [...banner.querySelectorAll('a, button')].map(el => el.textContent.trim()),
      truncated: reason ? reason.scrollWidth > reason.clientWidth : null,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`) as { banner: Box; controls: Box[]; names: string[]; labels: string[]; truncated: boolean | null; overflow: boolean }
}

/** WCAG 2.5.3: every phone button's accessible name starts with the text a person sees on it. */
function expectNamesStartWithLabels({ names, labels }: { names: string[]; labels: string[] }) {
  names.forEach((name, index) => expect(name.toLowerCase().startsWith(labels[index]!.toLowerCase())).toBe(true))
}

const phones = [{ width: 390, theme: 'light' }, { width: 390, theme: 'dark' }, { width: 320, theme: 'light' }, { width: 320, theme: 'dark' }]

it.each(phones.flatMap(phone => ['archive', 'blocked', 'pending'].map(view => ({ ...phone, view }))))('closes to one strip of at most 48 px for $view at $width px in $theme', ({ view, width, theme }) => {
  open(view, width, theme)
  const closed = measure()
  expect(closed.banner.height).toBeLessThanOrEqual(48)
  expect(closed.controls).toHaveLength(1)
  expect(closed.controls[0]!.height).toBeGreaterThanOrEqual(44)
  expect(closed.controls[0]!.width).toBeGreaterThanOrEqual(44)
  expect(closed.truncated).toBe(true)
  // A flat strip: the screen's full width, no radius, shadow or margin, one hairline under it.
  expect(closed.banner.width).toBe(width)
  expect(browser.evaluate(`(() => { const s = getComputedStyle(document.querySelector('${banner}')); return [s.borderTopLeftRadius, s.boxShadow, s.marginTop, s.marginBottom, s.borderTopWidth, s.borderBottomWidth].join('|') })()`)).toBe('0px|none|0px|0px|0px|1px')
  expect(closed.overflow).toBe(false)
  // Pending is progress, not a warning: its icon takes the muted text colour; the others stay amber.
  const sameInk = browser.evaluate(`getComputedStyle(document.querySelector('${toggle} > svg')).color === getComputedStyle(document.querySelector('${toggle} > .truncate')).color`)
  expect(sameInk).toBe(view === 'pending')
  expect(browser.evaluate(`document.querySelector('${toggle} > svg').getAttribute('data-icon') ?? document.querySelector('${toggle} > svg').getAttribute('class')`)).toBeTruthy()
  expect(browser.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`)).toBe('false')
  // The full reason stays in the accessibility tree while the row shows an ellipsis.
  const status = browser.evaluate(`(() => { const el = document.querySelector('${banner} [role="status"]'); return { live: el.getAttribute('aria-live'), atomic: el.getAttribute('aria-atomic'), hidden: el.checkVisibility(), text: el.textContent } })()`) as { live: string; atomic: string; hidden: boolean; text: string }
  expect(status.live).toBe('polite')
  expect(status.atomic).toBe('true')
  expect(status.text).toMatch(/not confirmed merged\. Check the PR association or archive manually\.|Required checks have not passed for the current head, so the pull request stays open until they do\./)
  // The row's own reason copy is out of the accessibility tree: a screen reader hears it once.
  expect(browser.evaluate(`document.querySelector('${toggle} > .truncate').getAttribute('aria-hidden')`)).toBe('true')
  const ink = browser.evaluate(contrastSampleExpression(`${toggle} > .truncate`)) as ContrastSample
  expect(ink.ratio).toBeGreaterThanOrEqual(4.5)
  browser.screenshot(resolve(artifacts, `closed-${view}-${theme}-${width}.png`), { viewport: true })
}, 120_000)

it.each(phones)('opens to the reason and all three archive actions at $width px in $theme', ({ width, theme }) => {
  open('archive', width, theme)
  focusWithKeyboard(browser, toggle)
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'true'`)
  const opened = measure()
  expectNamesStartWithLabels(opened)
  expect(opened.names.slice(1)).toEqual(['Open task that blocks the archive', 'Open PR that blocks the archive', 'Archive task'])
  expect(opened.labels.slice(1)).toEqual(['Open task', 'Open PR', 'Archive'])
  // Three actions fit one row at 390 px; at 320 px they wrap inside the card rather than overflow it.
  expect(new Set(opened.controls.slice(1).map(control => control.top)).size).toBe(width >= 390 ? 1 : 2)
  for (const control of opened.controls) {
    expect(control.width).toBeGreaterThanOrEqual(44)
    expect(control.height).toBeGreaterThanOrEqual(44)
  }
  expect(opened.overflow).toBe(false)
  expect(browser.evaluate(`document.querySelector('${banner} [role="status"]').checkVisibility()`)).toBe(true)
  expect(browser.text(`${banner} [role="status"]`)).toContain('PR apptension/toolkit-dev#1021 is not confirmed merged. Check the PR association or archive manually.')
  browser.screenshot(resolve(artifacts, `open-archive-${theme}-${width}.png`), { viewport: true })
  // A tap closes it again, and the actions leave the page.
  browser.click(toggle)
  browser.waitForFunction(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'false' && document.querySelectorAll('${banner} a').length === 0`)
}, 120_000)

it.each([{ view: 'blocked', width: 390 }, { view: 'pending', width: 390 }])('opens the $view completion actions on one row at $width px', ({ view, width }) => {
  open(view, width, 'light')
  browser.click(toggle)
  browser.waitForFunction(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'true'`)
  const opened = measure()
  expectNamesStartWithLabels(opened)
  expect(opened.names.slice(1)).toEqual(['Open PR', 'Disable auto-merge'])
  expect(new Set(opened.controls.slice(1).map(control => control.top)).size).toBe(1)
  for (const control of opened.controls) expect(control.height).toBeGreaterThanOrEqual(44)
  browser.screenshot(resolve(artifacts, `open-${view}-light-${width}.png`), { viewport: true })
  browser.click(`${banner} button:not([data-slot="completion-status-toggle"])`)
  browser.waitForFunction(`window.requests.some(request => request.method === 'PATCH' && request.body.autoMergePr === false)`)
}, 120_000)

it.each(['light', 'dark'])('shows the first heading with +1 and opens to both blocks at 390 px in %s', theme => {
  open('both', 390, theme)
  const closed = measure()
  expect(closed.banner.height).toBeLessThanOrEqual(48)
  expect(browser.text(toggle)).toContain('Completion pending')
  expect(browser.text(toggle)).toContain('+1')
  expect(browser.count(`${banner} [role="status"]`)).toBe(2)
  browser.screenshot(resolve(artifacts, `closed-both-${theme}-390.png`), { viewport: true })
  browser.click(toggle)
  browser.waitForFunction(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'true'`)
  const opened = measure()
  expectNamesStartWithLabels(opened)
  expect(opened.names.slice(1)).toEqual(['Open PR', 'Disable auto-merge', 'Open task that blocks the archive', 'Open PR that blocks the archive', 'Archive task'])
  expect(browser.evaluate(`[...document.querySelectorAll('${banner} [role="status"]')].every(el => el.checkVisibility())`)).toBe(true)
  for (const control of opened.controls) expect(control.height).toBeGreaterThanOrEqual(44)
  browser.screenshot(resolve(artifacts, `open-both-${theme}-390.png`), { viewport: true })
}, 120_000)

it.each(['light', 'dark'])('keeps the card at 1280 px in %s: no strip, the full reason, every full label', theme => {
  open('archive', 1280, theme)
  const card = measure()
  expect(browser.count(toggle)).toBe(0)
  expect(card.labels).toEqual(['Open blocking task', 'Open blocking PR', 'Archive task'])
  expect(card.names).toEqual(card.labels)
  expect(browser.evaluate(`document.querySelector('${banner} [role="status"]').checkVisibility()`)).toBe(true)
  expect(browser.text(`${banner} [role="status"]`)).toContain('Archive blocked · PR apptension/toolkit-dev#1021')
  expect(card.banner.height).toBeGreaterThan(48)
  browser.screenshot(resolve(artifacts, `card-archive-${theme}-1280.png`), { viewport: true })
}, 120_000)

describe('inside the real task header', () => {
  let shell: ChildProcess
  let root: string
  let base: string
  let project: string
  let tab: AgentBrowser

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'cez-strip-'))
    seedRuns(root, [{ id: 'done', title: 'Strip', task: 'Strip', workflow: 'quick-task', status: RUN_STATUS.done }])
    shell = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env: fixtureServeEnv(root), stdio: 'ignore' })
    base = await waitForFixtureServer(shell)
    project = await bootProjectId(base)
    tab = AgentBrowser.open(`completion-strip-shell-${process.pid}`)
  })

  afterAll(async () => {
    tab?.close()
    await stopFixtureServer(shell)
    if (root) rmSync(root, { recursive: true, force: true })
  })

  // No mock scenario yields an archive blocker, so the run the page reads carries one: the real
  // record with the field added, served through the browser's network layer.
  it.each(['light', 'dark'])('adds at most 48 px between the top bar and the tab row while closed, in %s', async theme => {
    const record = await getJson<Record<string, unknown>>(`${base}/api/v1/p/${project}/runs/done`)
    tab.routeJson('*/runs/done', { ...record, archiveBlocker: { message: 'PR apptension/toolkit-dev#1021 is not confirmed merged. Check the PR association or archive manually.', runId: 'worker', pullRequestUrl: 'https://github.com/owner/repo/pull/43' } })
    tab.setViewport(390, 844)
    tab.goto(`${base}/p/${project}/tasks/done`)
    tab.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
    tab.goto(`${base}/p/${project}/tasks/done`)
    tab.waitForFunction(`document.querySelector('${banner}')?.checkVisibility() && document.querySelector('[data-slot="run-tabs"]')?.checkVisibility()`)
    const gap = () => waitForSettledSample(tab, `(() => {
      const bar = document.querySelector('[data-slot="mobile-top-bar"]').getBoundingClientRect();
      const tabs = document.querySelector('[data-slot="run-tabs"]').getBoundingClientRect();
      const strip = document.querySelector('${banner}').getBoundingClientRect();
      return { gap: Math.round(tabs.top - bar.bottom), strip: { left: strip.left, width: strip.width, height: strip.height }, viewport: innerWidth };
    })()`) as { gap: number; strip: { left: number; width: number; height: number }; viewport: number }
    const closed = gap()
    expect(closed.gap).toBeLessThanOrEqual(48)
    expect(closed.strip.left).toBe(0)
    expect(closed.strip.width).toBe(closed.viewport)
    tab.screenshot(resolve(artifacts, `shell-closed-${theme}-390.png`), { viewport: true })
    tab.click(toggle)
    tab.waitForFunction(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'true'`)
    expect(gap().gap).toBeGreaterThan(closed.gap)
    tab.screenshot(resolve(artifacts, `shell-open-${theme}-390.png`), { viewport: true })
    tab.unroute('*/runs/done')
  }, 120_000)
})

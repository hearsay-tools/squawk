import { type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { compileScreen, compileScreenStyle } from '../../cezar/scripts/build-plugin-screens.mjs'
import { AgentBrowser } from './agent-browser'
import { focusWithKeyboard } from './contrast'
import { pollFor } from './poll'
import { spawnViteFixture, stopViteFixture, viteFixturePath, waitForViteFixture } from './vite-fixture'
import { waitForSettledSample } from './visual-ready'

// Real production forms and CSS with a local API double. The parent integration tests cover
// coordinator/CI behavior; these tests pin the browser's exact requests and available actions.
const webRoot = resolve(import.meta.dirname, '..')
const fixtureName = 'completion-controls'
const artifacts = resolve(webRoot, '../../.ai/qa/artifacts_e2e/completion-controls')
let browser: AgentBrowser
let server: ChildProcess
let url: string

beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  const html = '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root" data-slot="plugin-screen-host"></div><script type="module" src="./fixture.tsx"></script></body></html>'
  // Compile the moved editor exactly like a plugin. Let the cockpit import map supply
  // the shared runtime instead of asking Vite to resolve the types-only kit package.
  const editor = resolve(webRoot, '../cezar/src/features/automations/screen-src/editor.tsx')
  const editorUrl = `data:text/javascript;base64,${Buffer.from(await compileScreen(editor)).toString('base64')}`
  const tsx = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter, Routes, Route } from 'react-router';
    import { createQueryClient } from '../../src/api/query-client';
    import { NewTaskRoute } from '../../src/routes/new-task';
    import { RunHeader } from '../../src/routes/task-thread/run-header';
    import { Toaster } from '../../src/components/ui/toaster';
    import '../../src/styles/index.css';
    const editorUrl = '${editorUrl}';
    const { AutomationEditor } = await import(/* @vite-ignore */ editorUrl);
    const style = document.createElement('style');
    style.textContent = ${JSON.stringify(await compileScreenStyle(editor))};
    document.head.append(style);
    const view = new URLSearchParams(location.search).get('view') || 'new';
    let record = { id: 'task', title: 'Ship the change', task: 'Ship the change', workflow: 'quick-task',
      status: 'done', archived: false, tokensUsed: 0, steps: [], createdAt: '2026-10-01T00:00:00Z',
      archiveWhenDone: true, autoMergePr: true, pullRequestUrl: 'https://github.com/owner/repo/pull/42',
      completionAction: { id: '00000000-0000-4000-8000-000000000001', phase: 'blocked', message: 'Required checks have not passed for the current head.' } };
    window.requests = [];
    window.fetch = async (input, init = {}) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : undefined;
      window.requests.push({ path, method, body });
      const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
      if (method === 'PATCH') { record = { ...record, ...body }; window.setRun?.(record); return json(record); }
      if (method !== 'GET') return json(path.endsWith('/runs') ? { id: 'created' } : { automation: { id: 'saved', revision: 2 } });
      if (path.endsWith('/run-summaries')) return json([]);
      if (path.endsWith('/runner-skills')) return json({ runner: 'claude', skills: [], problems: [], source: 'live' });
      if (path.endsWith('/health')) return json({ version: 'test', projects: [], bootProject: 'default', repoRoot: '/repo',
        repo: { root: '/repo', branch: 'main' }, defaultRunner: 'claude', forge: null, checks: [{ name: 'claude', available: true }, { name: 'git', available: true }],
        capabilities: { followups: false, preview: false, localHandoff: false, automations: true, workers: true, conversations: true } });
      if (path.endsWith('/providers/status')) return json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] });
      // The registered runners (GET /api/v1/runners): the composer and its runner picker wait for them.
      if (path.endsWith('/runners')) return json({ runners: [{
        id: 'claude', displayName: 'Claude Code', modelListName: 'Claude', modelIdScope: 'own', pickerLabel: 'claude',
        pickerDescription: 'Claude Code CLI', icon: 'bot', installHint: 'npm i -g @anthropic-ai/claude-code', loginCommand: 'claude auth login',
        models: { suggested: [{ id: '', label: 'auto', desc: 'Pick the best model per step' }], retired: [] },
        agentConfig: { label: 'Claude', groups: [] },
      }] });
      if (path.endsWith('/workflows')) return json({ workflows: [{ name: 'quick-task', source: 'built-in', steps: [] }], issues: [] });
      if (path.endsWith('/repo')) return json({ info: { root: '/repo', branch: 'main' }, status: [], log: [], branches: ['main'], baseBranch: null });
      if (path.endsWith('/workspace/config')) return json({ agentDefaults: {}, composerDefaults: { inheritedAutonomous: 'source-dependent', inheritedWorktree: true } });
      if (path.endsWith('/config')) return json({ defaultRunner: 'claude', baseBranch: null, maxParallel: 2 });
      if (path.endsWith('/ui-state')) return json({});
      if (path.endsWith('/models')) return json({ runner: 'claude', models: [], source: 'unavailable', stale: false });
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    };
    const automation = { id: 'automation', revision: 1, name: 'Ship daily', kind: 'schedule', enabled: false,
      schedule: { type: 'daily', hour: 4, minute: 0 }, task: { prompt: 'Ship', archiveWhenDone: true, autoMergePr: true }, createdAt: '', updatedAt: '' };
    const client = createQueryClient();
    function Fixture() {
      const [run, setRun] = useState(record);
      window.setRun = setRun;
      const route = view === 'task' ? '/tasks/task' : view.startsWith('automation') ? '/automations/new' : '/new';
      return <QueryClientProvider client={client}><MemoryRouter initialEntries={[route]}><main className="min-w-0">
        <Routes><Route path="/new" element={<NewTaskRoute />} />
          <Route path="/automations/new" element={<AutomationEditor automation={view === 'automation-edit' ? automation : undefined} forge={{available: false}} timeZone="UTC" onSaved={() => window.saved = true} />} />
          <Route path="/tasks/task" element={<RunHeader run={run} />} />
          <Route path="/tasks/created" element={<p>Created task</p>} /></Routes>
      </main><Toaster /></MemoryRouter></QueryClientProvider>;
    }
    createRoot(document.getElementById('root')).render(<Fixture />);
  `
  server = spawnViteFixture({ name: fixtureName, html, tsx })
  const origin = await waitForViteFixture(server)
  url = `${origin}${viteFixturePath({ name: fixtureName })}`
  await pollFor(async signal => (await fetch(url, { signal })).ok || undefined, () => 'completion browser fixture did not start', { tries: 60 })
  browser = AgentBrowser.open(`completion-${process.pid}`)
})

afterAll(async () => {
  browser?.close()
  await stopViteFixture(server)
})

const switches = '[data-slot="completion-controls"] [role="switch"]'
const checked = () => browser.evaluate(`[...document.querySelectorAll('${switches}')].map(el => el.getAttribute('aria-checked'))`)
function open(view: string, theme = 'dark') {
  browser.goto(`${url}?view=${view}`)
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
}
/** A phone shows the banner as a closed strip (hearsay-tools/squawk#4582): prove that default,
 *  then open it with the keyboard so the buttons below are reachable. Wider viewports keep the card. */
function openPhoneStrip() {
  const strip = '[data-slot="completion-status"] [data-slot="completion-status-toggle"]'
  if (browser.count(strip) === 0) return
  expect(browser.evaluate(`document.querySelector('${strip}').getAttribute('aria-expanded')`)).toBe('false')
  expect(browser.count('[data-slot="completion-status"] :is(a, button):not([data-slot="completion-status-toggle"])')).toBe(0)
  focusWithKeyboard(browser, strip)
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${strip}').getAttribute('aria-expanded') === 'true'`)
}
const settings = '[data-slot="execution-options"]'
/** A phone opens New Task with Execution settings folded under Start; open it from the keyboard. */
function expandExecutionSettings() {
  focusWithKeyboard(browser, `${settings} > summary`)
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${settings}').open && [...document.querySelectorAll('${switches}')].every(control => control.checkVisibility())`)
}
function keyboardSwitches() {
  focusWithKeyboard(browser, `${switches}:first-of-type`)
  expect(waitForSettledSample(browser, `getComputedStyle(document.activeElement).outlineStyle !== 'none'`)).toBe(true)
  browser.press('Space')
  browser.press('Tab')
  browser.press('Space')
}
const taskSettings = '[data-slot="task-settings"]'
/** An existing task keeps its settings behind the run actions menu's "Task settings" row
 *  (hearsay-tools/squawk#4962): a dialog at desktop width, the second page of the bottom sheet on a phone. */
function openTaskSettings() {
  const row = '[data-slot="run-actions-menu"] [data-action="task-settings"]'
  browser.click('button[aria-label="Run actions"]')
  browser.waitForFunction(`document.querySelector('${row}') !== null`)
  // The menu holds actions only: no setting is switched from it.
  expect(browser.count('[data-slot="run-actions-menu"] :is([role="menuitemcheckbox"], [role="switch"])')).toBe(0)
  const phone = browser.evaluate(`window.innerWidth < 768`) as boolean
  expect(browser.count('[data-slot="run-actions-sheet"]')).toBe(phone ? 1 : 0)
  if (phone) {
    // Rows a finger can hit, once the sheet has slid in.
    const heights = waitForSettledSample(browser, `(() => {
      const sheet = document.querySelector('[data-slot="run-actions-sheet"]');
      if (!sheet || sheet.getAnimations().some(a => a.playState === 'running')) return null;
      return [...sheet.querySelectorAll('[role="menuitem"]')].map(el => el.getBoundingClientRect().height);
    })()`) as number[]
    expect(heights.length).toBeGreaterThan(0)
    for (const height of heights) expect(height).toBeGreaterThanOrEqual(44)
  }
  browser.click(row)
  browser.waitForFunction(`document.querySelector('${taskSettings} [role="switch"]') !== null`)
  expect(browser.count('[data-slot="task-settings-dialog"]')).toBe(phone ? 0 : 1)
  expect(browser.count('[aria-label="Back to task actions"]')).toBe(phone ? 1 : 0)
  // Hold still before anything is measured or clicked: the dialog zooms in, the sheet may still slide.
  browser.waitForFunction(`document.querySelector('${taskSettings}').closest('[role="dialog"]').getAnimations().every(a => a.playState !== 'running')`)
}
function assertLayout() {
  const sizes = waitForSettledSample(browser, `(() => ({ overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    targets: [...document.querySelectorAll('.completion-control, [data-slot="completion-status"] :is(a, button)')].map(el => ({width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height,
      // A desktop Button follows the size contract (36px default); everything else keeps 44px.
      min: window.innerWidth >= 768 && el.hasAttribute('data-button-size') ? 36 : 44})) }))()`
  ) as { overflow: boolean; targets: Array<{ width: number; height: number; min: number }> }
  expect(sizes.overflow).toBe(false)
  expect(sizes.targets.length).toBeGreaterThan(0)
  for (const target of sizes.targets) {
    expect(target.width).toBeGreaterThanOrEqual(target.min)
    expect(target.height).toBeGreaterThanOrEqual(target.min)
  }
}

it.each([360, 1440])('keeps all settings inside one disclosure at %s px', width => {
  // Desktop shows the settings beside the editor; a phone folds them under Start.
  const startsOpen = width !== 360
  browser.setViewport(width, width === 360 ? 640 : 900)
  open('new')
  browser.waitForFunction(`document.querySelectorAll('${switches}').length === 2`)
  const layout = waitForSettledSample(browser, `(() => {
    const details = document.querySelector('${settings}');
    return {
      open: details.open,
      containsCompletion: [...document.querySelectorAll('${switches}')].every(control => details.contains(control)),
      visible: [...document.querySelectorAll('${switches}')].map(control => control.checkVisibility()),
    };
  })()`) as { open: boolean; containsCompletion: boolean; visible: boolean[] }
  expect(layout.open).toBe(startsOpen)
  expect(layout.containsCompletion).toBe(true)
  expect(layout.visible).toEqual([startsOpen, startsOpen])
  browser.evaluate(`document.querySelector('${settings} summary').focus()`)
  browser.press('Space')
  browser.waitForFunction(`document.querySelector('${settings}').open === ${!startsOpen}`)
  expect(browser.evaluate(`[...document.querySelectorAll('${switches}')].every(control => control.checkVisibility() === ${!startsOpen})`)).toBe(true)
  if (!startsOpen) browser.screenshot(resolve(artifacts, `combined-settings-${width}.png`), { full: true })
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${settings}').open === ${startsOpen}`)
  expect(browser.evaluate(`[...document.querySelectorAll('${switches}')].every(control => control.checkVisibility() === ${startsOpen})`)).toBe(true)
  if (startsOpen) browser.screenshot(resolve(artifacts, `combined-settings-${width}.png`), { full: true })
})

it.each([{ width: 360, theme: 'dark' }, { width: 360, theme: 'light' }, { width: 1440, theme: 'light' }])('persists a new-task draft and submits keyboard choices at $width px in $theme', ({ width, theme }) => {
  browser.setViewport(width, width === 360 ? 640 : 900)
  open('new', theme)
  browser.evaluate(`for (const k of Object.keys(localStorage)) if (k.startsWith('cez-new-task-draft')) localStorage.removeItem(k)`)
  open('new', theme)
  browser.waitForFunction(`document.querySelectorAll('${switches}').length === 2`)
  expect(checked()).toEqual(['false', 'false'])
  if (width === 360) expandExecutionSettings()
  keyboardSwitches()
  expect(checked()).toEqual(['true', 'true'])
  assertLayout()
  browser.screenshot(resolve(artifacts, `new-${theme}-${width}.png`), { viewport: true })
  open('new', theme)
  browser.waitForFunction(`document.querySelectorAll('${switches}').length === 2`)
  expect(checked()).toEqual(['true', 'true'])
  browser.fill('textarea[aria-label="Describe a task for the agent"]', 'Ship it')
  browser.click('button[aria-label="Start task"]')
  const body = browser.waitForValue(`window.requests.find(request => request.method === 'POST' && request.path.endsWith('/runs'))?.body`) as Record<string, unknown>
  expect(body).toMatchObject({ archiveWhenDone: true, autoMergePr: true })
}, 120_000)

it('creates with both switches off by default, then sends saved automation switches explicitly off', () => {
  browser.setViewport(360, 640)
  open('automation-new', 'light')
  browser.waitForFunction(`document.querySelectorAll('${switches}').length === 2`)
  expect(checked()).toEqual(['false', 'false'])
  keyboardSwitches()
  browser.fill('#automation-name', 'Ship daily')
  browser.fill('#automation-prompt', 'Ship')
  assertLayout()
  browser.click('button[type="submit"]')
  const created = browser.waitForValue(`window.requests.find(request => request.method === 'POST' && request.path.endsWith('/automations'))?.body`) as { task: Record<string, unknown> }
  expect(created.task).toMatchObject({ archiveWhenDone: true, autoMergePr: true })
  open('automation-edit')
  browser.waitForFunction(`document.querySelectorAll('${switches}').length === 2`)
  expect(checked()).toEqual(['true', 'true'])
  keyboardSwitches()
  expect(checked()).toEqual(['false', 'false'])
  browser.click('button[type="submit"]')
  const updated = browser.waitForValue(`window.requests.find(request => request.method === 'PUT')?.body`) as { task: Record<string, unknown> }
  expect(updated.task).toMatchObject({ archiveWhenDone: false, autoMergePr: false })
}, 120_000)

it.each([{ width: 360, theme: 'light' }, { width: 360, theme: 'dark' }, { width: 1440, theme: 'dark' }])('exposes blocked completion and edits existing-task settings at $width px in $theme', ({ width, theme }) => {
  browser.setViewport(width, width === 360 ? 640 : 900)
  open('task', theme)
  browser.waitForFunction(`document.querySelector('[data-slot="completion-status"] [role="status"]') !== null`)
  openPhoneStrip()
  expect(browser.text('[data-slot="completion-status"]')).toContain('Required checks have not passed for the current head.')
  expect(browser.evaluate(`document.querySelector('[data-slot="completion-status"] [role="status"]').getAttribute('aria-live')`)).toBe('polite')
  const disable = '[data-slot="completion-status"] button:not([data-slot="completion-status-toggle"])'
  focusWithKeyboard(browser, disable)
  browser.press('Enter')
  browser.waitForFunction(`window.requests.some(request => request.method === 'PATCH' && request.body.autoMergePr === false)`)
  openTaskSettings()
  assertLayout()
  const archive = `${taskSettings} [data-slot="completion-controls"] label:nth-of-type(1) [role="switch"]`
  // Archive is still on; auto-merge was disabled from the banner above.
  expect(browser.evaluate(`[...document.querySelectorAll('${taskSettings} [data-slot="completion-controls"] [role="switch"]')].map(el => el.getAttribute('aria-checked'))`)).toEqual(['true', 'false'])
  browser.click(archive)
  browser.waitForFunction(`window.requests.some(request => request.method === 'PATCH' && request.body.archiveWhenDone === false)`)
  browser.waitForFunction(`document.querySelector('${archive}')?.getAttribute('aria-checked') === 'false'`)
  assertLayout()
  browser.screenshot(resolve(artifacts, `task-${theme}-${width}.png`), { viewport: true })
}, 120_000)

it.each(['light', 'dark'])('creates a task with workers off, then turns workers back on for an existing task in %s (hearsay-tools/cezarion#2784)', theme => {
  browser.setViewport(360, 640)
  open('new', theme)
  browser.evaluate(`for (const k of Object.keys(localStorage)) if (k.startsWith('cez-new-task-draft')) localStorage.removeItem(k)`)
  open('new', theme)
  const access = '[data-slot="task-access-controls"] [role="switch"]'
  const accessChecked = () => browser.evaluate(`[...document.querySelectorAll('${access}')].map(el => el.getAttribute('aria-checked'))`)
  browser.waitForFunction(`document.querySelectorAll('${access}').length === 2`)
  expect(accessChecked()).toEqual(['true', 'true'])
  expandExecutionSettings()
  focusWithKeyboard(browser, '[data-slot="task-access-workers"] [role="switch"]')
  expect(waitForSettledSample(browser, `getComputedStyle(document.activeElement).outlineStyle !== 'none'`)).toBe(true)
  browser.press('Space')
  expect(accessChecked()).toEqual(['false', 'true'])
  assertLayout()
  browser.screenshotElement('[data-slot="task-access-controls"]', resolve(artifacts, `task-access-new-${theme}-360.png`))
  browser.fill('textarea[aria-label="Describe a task for the agent"]', 'Ship it')
  browser.click('button[aria-label="Start task"]')
  const body = browser.waitForValue(`window.requests.find(request => request.method === 'POST' && request.path.endsWith('/runs'))?.body`) as Record<string, unknown>
  expect(body).toMatchObject({ allowWorkers: false })
  expect(body).not.toHaveProperty('allowMessaging')
  open('task', theme)
  browser.waitForFunction(`typeof window.setRun === 'function'`)
  browser.evaluate(`window.setRun(current => ({ ...current, allowWorkers: false }))`)
  openTaskSettings()
  const workers = `${taskSettings} [data-slot="task-access-workers"] [role="switch"]`
  browser.waitForFunction(`document.querySelector('${workers}')?.getAttribute('aria-checked') === 'false'`)
  expect(browser.evaluate(`document.querySelector('${taskSettings} [data-slot="task-access-messaging"] [role="switch"]').getAttribute('aria-checked')`)).toBe('true')
  expect(browser.count(`${taskSettings} [data-slot="task-access-session-note"]`)).toBe(1)
  assertLayout()
  browser.screenshot(resolve(artifacts, `task-access-menu-${theme}-360.png`), { viewport: true })
  browser.click(workers)
  browser.waitForFunction(`window.requests.some(request => request.method === 'PATCH' && request.body.allowWorkers === true)`)
}, 120_000)

it.each(['light', 'dark'])('updates completion status and keeps archive blockers keyboard accessible on a phone in %s', theme => {
  browser.setViewport(360, 640)
  open('task', theme)
  browser.waitForFunction(`document.querySelector('[data-slot="completion-status"]') !== null`)
  browser.evaluate(`window.setRun({ id: 'task', title: 'Ship', task: 'Ship', workflow: 'quick-task', status: 'done', archived: false,
    tokensUsed: 0, steps: [], createdAt: '', archiveWhenDone: true,
    completionAction: { id: '00000000-0000-4000-8000-000000000001', phase: 'pending', message: 'Waiting for archive checks.' },
    archiveBlocker: { message: 'A worker has an open PR.', runId: 'worker', pullRequestUrl: 'https://github.com/owner/repo/pull/43' } })`)
  browser.waitForFunction(`document.querySelector('[data-slot="completion-status"]').textContent.includes('Archive blocked')`)
  openPhoneStrip()
  expect(browser.text('[data-slot="completion-status"]')).toContain('Completion pending')
  expect(browser.evaluate(`[...document.querySelectorAll('[data-slot="completion-status"] a')].map(el => el.getAttribute('href'))`)).toEqual(['/tasks/worker', 'https://github.com/owner/repo/pull/43'])
  expect(browser.count('[data-slot="archive-action"]')).toBe(1)
  for (const status of ['queued', 'running', 'waiting']) {
    browser.evaluate(`window.setRun(current => ({ ...current, status: ${JSON.stringify(status)} }))`)
    browser.waitForFunction(`document.querySelector('[data-slot="completion-status"]') === null`)
  }
  browser.evaluate(`window.setRun(current => ({ ...current, status: 'done' }))`)
  browser.waitForFunction(`document.querySelector('[data-slot="completion-status"]') !== null`)
  openPhoneStrip()
  assertLayout()
  focusWithKeyboard(browser, '[data-slot="archive-action"]')
  expect(waitForSettledSample(browser, `document.activeElement === document.querySelector('[data-slot="archive-action"]')`)).toBe(true)
  browser.screenshot(resolve(artifacts, `blocker-${theme}-360.png`), { viewport: true })
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('[role="alertdialog"]') !== null`)
}, 120_000)

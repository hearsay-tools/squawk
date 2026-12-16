import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import { WAIT_KIND, WAIT_SOURCE, WAIT_VIA, WAIT_PHASE } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { waitForSettledSample } from './visual-ready'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { AgentBrowser } from './agent-browser'
import { pollFor } from './poll'
import { spawnViteFixture, stopViteFixture, viteFixturePath, waitForViteFixture } from './vite-fixture'
import { contrastSampleExpression, focusWithKeyboard, type ContrastSample } from './contrast'

// Browser component coverage of the real wait list + production CSS. The list lives in the Overview
// card and the Session activity card's status row; the rows are the ones the server projects into
// `run.waitDisplay`. The parent integration suite owns server lifecycle/SSE evidence; this fixture
// deliberately needs no CI controller.
const webRoot = resolve(import.meta.dirname, '..')
// The fixture loads under the Vite root to share its config and `../../src` imports, but its
// files stay in a temp folder (vite-fixture.ts, hearsay-tools/squawk#4768).
const fixtureName = 'run-header-ci-wait'
const artifacts = resolve(webRoot, '../../.ai/qa/artifacts_e2e/run-header-ci-wait')
const repository = `${'long-owner-'.repeat(3)}/${'long-repository-'.repeat(5)}`
type CiWait = Extract<NonNullable<ApiRun['waits']>[number], { kind: 'pr' }>
type TimerWait = Extract<NonNullable<ApiRun['waits']>[number], { kind: 'timer' }>
const wait: CiWait = {
  id: '00000000-0000-4000-8000-000000000474', kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
  generation: 'generation', turnId: 'turn', timeoutSeconds: 1800, until: 'checks' as const, wakeOnConflict: true,
  repository, prNumber: 474, prUrl: 'https://github.com/owner/repo/pull/474',
  headSha: '123456789abcdef', registeredAt: '2026-09-22T12:00:00.000Z',
  deadline: '2026-09-22T12:30:00.000Z', phase: WAIT_PHASE.open,
}
const timer: TimerWait = {
  id: '00000000-0000-4000-8000-000000000005', kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
  turnId: 'turn', seconds: 300, registeredAt: '2026-09-22T12:00:00.000Z',
  deadline: '2026-09-22T12:05:00.000Z', phase: WAIT_PHASE.open,
  note: `Re-check ${'the-staging-deployment-'.repeat(4)}after the migration finishes`,
}
type WaitDisplay = NonNullable<ApiRun['waitDisplay']>
type WaitRow = WaitDisplay['open'][number]
const prRow = (label: string, over: Partial<WaitRow> = {}): WaitRow => ({
  id: wait.id, waitId: wait.id, icon: WAIT_KIND.pr, slot: 'ci-wait-status', kind: WAIT_KIND.pr, label,
  link: { kind: 'external', label: `${repository}#474`, url: wait.prUrl }, at: wait.deadline, ...over,
})
const timerRow: WaitRow = {
  id: timer.id, waitId: timer.id, icon: WAIT_KIND.timer, slot: 'monitoring-schedule', kind: WAIT_KIND.timer,
  label: 'Next automatic check', detail: timer.note!, at: timer.deadline,
}
const owedRow = prRow('CI result ready — waiting for capacity', { owed: true, at: undefined })
const display = (open: WaitRow[], settled: WaitRow[] = [], error?: string): WaitDisplay => ({ open, settled, ...(error ? { error } : {}) })
const run: ApiRun = {
  id: 'ci-browser', task: 'Wait for checks', title: 'Wait for checks', workflow: 'quick-task',
  status: RUN_STATUS.waiting, createdAt: wait.registeredAt,
  archived: false, tokensUsed: 0, steps: [], waits: [wait], waitDisplay: display([prRow('Waiting for CI')]),
}
let browser: AgentBrowser
let server: ChildProcess
let url: string
const status = '[data-slot="ci-wait-status"]'
const link = `${status} a`

beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  const html = `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`
  const tsx = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router';
    import { createQueryClient } from '../../src/api/query-client';
    import { WaitList } from '../../src/routes/task-thread/activity-waits';
    import '../../src/styles/index.css';
    window.fetch = async input => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      return new Response(JSON.stringify(path.endsWith('/run-summaries') ? [] : {}), {headers: {'content-type': 'application/json'}});
    };
    const client = createQueryClient();
    function Fixture() {
      const [run, setRun] = useState(${JSON.stringify(run)});
      window.setCiRun = setRun;
      return <QueryClientProvider client={client}><MemoryRouter><main className="h-dvh min-w-0 overflow-y-auto p-4"><WaitList run={run} /></main></MemoryRouter></QueryClientProvider>;
    }
    createRoot(document.getElementById('root')).render(<Fixture />);
  `
  server = spawnViteFixture({ name: fixtureName, html, tsx })
  const origin = await waitForViteFixture(server)
  url = `${origin}${viteFixturePath({ name: fixtureName })}`
  await pollFor(async signal => (await fetch(url, { signal })).ok || undefined,
    () => 'CI wait list browser fixture did not start', { tries: 60 })
  browser = AgentBrowser.open(`ci-header-${process.pid}`)
  browser.goto(url)
  browser.waitForFunction(`Boolean(document.querySelector('${link}'))`)
})

afterAll(async () => {
  browser?.close()
  await stopViteFixture(server)
})

describe('CI wait list browser accessibility', () => {
  for (const theme of ['light', 'dark']) {
    for (const width of [360, 1440]) {
      for (const zoom of [1, 2]) {
        it(`${theme}, ${width}px, ${zoom * 100}% zoom: wraps and exposes a readable keyboard target, 44px on a phone`, () => {
          browser.setViewport(width, width === 360 ? 640 : 900)
          browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.style.zoom = '${zoom}'`)
          const phone = width < 768
          if (phone) browser.waitForFunction(`document.querySelector('${link}').getBoundingClientRect().height >= 44`)
          const geometry = waitForSettledSample(browser, `(() => {
            const el = document.querySelector('${link}');
            const rect = el.getBoundingClientRect();
            return {height: rect.height, width: rect.width, left: rect.left, right: rect.right,
              viewport: innerWidth, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth};
          })()`) as { height: number; width: number; left: number; right: number; viewport: number; overflow: boolean }
          browser.recordLayout(`wait-link-${theme}-${width}-${zoom}`, { status, link })
          if (phone) {
            expect(geometry.height).toBeGreaterThanOrEqual(44)
            expect(geometry.width).toBeGreaterThanOrEqual(44)
          }
          expect(geometry.left).toBeGreaterThanOrEqual(0)
          expect(geometry.right).toBeLessThanOrEqual(geometry.viewport)
          expect(geometry.overflow).toBe(false)
          focusWithKeyboard(browser, link)
          browser.waitForFunction(`document.activeElement === document.querySelector('${link}')`)
          expect(browser.evaluate(`window.scrollX`)).toBe(0)
          expect(waitForSettledSample(browser, `document.querySelector('${link}').getBoundingClientRect().left >= 0`)).toBe(true)
          const contrast = browser.evaluate(contrastSampleExpression(link)) as ContrastSample
          expect(contrast.ratio).toBeGreaterThanOrEqual(4.5)
          expect(browser.evaluate(`getComputedStyle(document.querySelector('${link}')).outlineStyle !== 'none'`)).toBe(true)
          browser.screenshot(resolve(artifacts, `${theme}-${width}-${zoom}.png`), { viewport: true })
        })
      }
    }
  }

  it('updates from an open wait to a resolved one without losing the PR link', () => {
    browser.evaluate(`window.setCiRun(${JSON.stringify({ ...run, status: RUN_STATUS.running, waits: [wait] })})`)
    browser.waitForFunction(`document.querySelector('${status}').textContent.includes('Waiting for CI')`)
    expect(browser.text(status)).not.toContain('waiting for capacity')
    browser.evaluate(`window.setCiRun(${JSON.stringify({ ...run, waits: [{ ...wait, phase: WAIT_PHASE.resolved }], waitDisplay: display([owedRow]) })})`)
    browser.waitForFunction(`document.querySelector('${status}').textContent.includes('CI result ready — waiting for capacity')`)
    expect(browser.count(link)).toBe(1)
    expect(browser.count('[data-slot="monitoring-schedule"]')).toBe(0)
  })
  it('shows a standing merge watch and its blocked observation in both themes at 360px', () => {
    const initiated: CiWait = { ...wait, until: 'merge' }
    const blocked: CiWait = { ...initiated, phase: WAIT_PHASE.delivered, result: {
      outcome: 'blocked', headSha: wait.headSha, observedAt: '2026-11-05T11:00:00.000Z',
      checks: [], totalChecks: 0, truncated: false,
      mergeBlock: { reason: 'no_pending_merge', isInMergeQueue: false, autoMergeEnabled: false },
    } }
    for (const theme of ['light', 'dark']) {
      browser.setViewport(360, 640)
      browser.evaluate(`document.documentElement.style.zoom = '1'; document.documentElement.classList.toggle('light', ${theme === 'light'}); window.setCiRun(${JSON.stringify({ ...run, waits: [initiated], waitDisplay: display([prRow('Waiting for merge')]) })})`)
      browser.waitForFunction(`document.querySelector('${status}').textContent.includes('Waiting for merge')`)
      browser.evaluate(`window.setCiRun(${JSON.stringify({ ...run, status: RUN_STATUS.done, waits: [], lastWaits: [blocked],
        waitDisplay: display([], [prRow('Merge blocked — inspect the PR; not merged', { tone: 'danger', at: blocked.result!.observedAt })]) })})`)
      browser.waitForFunction(`document.querySelector('${status}').textContent.includes('Merge blocked')`)
      expect(browser.text(status)).toContain('not merged')
      expect(browser.count(link)).toBe(1)
      expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= document.documentElement.clientWidth`)).toBe(true)
      browser.screenshot(resolve(artifacts, `merge-blocked-${theme}-360.png`), { viewport: true })
    }
  })
  it('keeps a settled result linked while continuation admission is queued or waiting', () => {
    for (const runStatus of ['queued', 'waiting']) {
      browser.evaluate(`window.setCiRun(${JSON.stringify({ ...run, status: runStatus,
        waits: [{ ...wait, phase: WAIT_PHASE.resolved }], waitDisplay: display([owedRow]) })})`)
      browser.waitForFunction(`document.querySelector('${status}').textContent.includes('CI result ready — waiting for capacity')`)
      expect(browser.count(link)).toBe(1)
    }
  })

  it('keeps a cancelled CI wait beside an open timer and its note, and clears it on a new registration', () => {
    const cancelledAt = '2026-09-22T12:03:00.000Z'
    const cancelled = { ...run, waits: [timer],
      lastWaits: [{ ...wait, phase: WAIT_PHASE.cancelled, cancelledAt }],
      waitDisplay: display([timerRow], [prRow('CI wait cancelled', { at: cancelledAt })]) }
    for (const theme of ['light', 'dark']) {
      browser.setViewport(360, 640)
      browser.evaluate(`document.documentElement.style.zoom = '1'; document.documentElement.classList.toggle('light', ${theme === 'light'}); window.setCiRun(${JSON.stringify(cancelled)})`)
      const text = browser.waitForValue(`document.querySelector('${status}')?.textContent`,
        value => typeof value === 'string' && value.includes('CI wait cancelled'))
      expect(text).toContain('CI wait cancelled')
      const schedule = browser.text('[data-slot="monitoring-schedule"]')
      expect(schedule).toContain('Next automatic check')
      expect(schedule).toContain('after the migration finishes')
      expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= document.documentElement.clientWidth`)).toBe(true)
      browser.screenshot(resolve(artifacts, `cancelled-${theme}-360.png`), { viewport: true })
    }
    browser.evaluate(`window.setCiRun(${JSON.stringify(run)})`)
    const registered = browser.waitForValue(`document.querySelector('${status}')?.textContent`,
      value => typeof value === 'string' && value.includes('Waiting for CI'))
    expect(registered).not.toContain('cancelled')
    expect(browser.count('[data-slot="monitoring-schedule"]')).toBe(0)
  })

  it('retains a readable recovery error without fabricating a PR link', () => {
    const lastWaitsError = 'CI wait unavailable — saved observation is unreadable; register a new wait.'
    const recovered = { ...run, status: RUN_STATUS.done, waits: undefined, lastWaitsError, waitDisplay: display([], [], lastWaitsError) }
    browser.setViewport(360, 640)
    browser.evaluate(`document.documentElement.style.zoom = '1'; window.setCiRun(${JSON.stringify(recovered)})`)
    browser.waitForFunction(`document.querySelector('${status}').textContent.includes('saved observation is unreadable')`)
    expect(browser.count(link)).toBe(0)
    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= document.documentElement.clientWidth`)).toBe(true)
    browser.screenshot(resolve(artifacts, 'recovery-error-360.png'), { viewport: true })
  })

})

import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { RunStore } from '../../cezar/src/runs/store.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { seedRuns } from './seed-runs'
// fixture-server starts: 1

const threadId = randomUUID()
const flightId = randomUUID()
const original = 'Check the release candidate'
const renamed = 'Review the revised candidate'
let root: string
let server: ChildProcess | undefined
let origin: string
let project: string
let thread: AgentBrowser
let flight: AgentBrowser

async function serve() {
  const port = origin ? new URL(origin).port : '0'
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', port, '--no-open'], { env: fixtureServeEnv(root) })
  origin = await waitForFixtureServer(server, origin ? { expectedOrigin: origin } : {})
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'hsq-server-connection-'))
  // real-clock: a timer well beyond both boots keeps this task in flight across recovery.
  const now = Date.now()
  const createdAt = new Date(now).toISOString()
  const task = { title: original, titleSummary: original, task: original, runner: 'claude', createdAt, status: RUN_STATUS.waiting } as const
  // A blocking question belongs in Tower, so In flight needs its own timer-only task.
  seedRuns(root, [{
    ...task, id: threadId,
    cards: [{
      id: randomUUID(), kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open',
      title: 'Release notes', createdAt, updatedAt: createdAt, createdByRunId: threadId, phase: WAIT_PHASE.open,
      payload: { questions: [{ header: 'Notes', question: 'What should the release notes say?' }] },
    }],
  }, {
    ...task, id: flightId,
    waits: [{
      id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
      registeredAt: createdAt, phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 1800,
      deadline: new Date(now + 1_800_000).toISOString(),
    }],
  }])
  await serve()
  project = await bootProjectId(origin)
  thread = AgentBrowser.open(`e2e-connection-thread-${process.pid}`)
  flight = AgentBrowser.open(`e2e-connection-flight-${process.pid}`)
}, 120_000)

afterAll(async () => {
  thread?.close()
  flight?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

interface ViewState {
  documentStart: number
  online: boolean
  title: string | null
  banner: string | null
  marker: string | null
}

function openView(browser: AgentBrowser, path: string, titleSelector: string, markerScope: string) {
  browser.watchLiveTopic({ topic: 'health', restUrl: `${origin}/api/v1/health`, traceFile: join(root, '.server-home/live-trace.ndjson') })
  browser.setViewport(1440, 900)
  browser.goto(`${origin}/p/${project}/${path}`)
  const sample = `(() => {
    const visibleText = selector => [...document.querySelectorAll(selector)]
      .find(node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }))?.innerText.trim() ?? null
    return {
      documentStart: performance.timeOrigin,
      online: navigator.onLine,
      title: visibleText('${titleSelector}'),
      banner: visibleText('[data-slot="server-offline-banner"]'),
      marker: visibleText('${markerScope} [data-slot="last-known"]'),
    }
  })()`
  const initial = browser.waitForValue<ViewState>(`window.__cezIdle && ${sample}`, state => state.title === original)
  expect(initial).toMatchObject({ online: true, banner: null, marker: null })
  return { browser, sample, documentStart: initial.documentStart }
}

it('stays live offline while the server answers, and shows the last known state only when it does not', () => {
  const views = [
    openView(thread, `tasks/${threadId}`, '[data-slot="run-title-row"] h1', '[data-slot="run-activity-status-label"]'),
    openView(flight, `working?flight=${project}/${flightId}`, `[data-slot="flight-row"][data-run-id="${flightId}"] [data-slot="flight-title"]`, '[data-route="working"]'),
  ]
  const row = `[data-slot="flight-row"][data-run-id="${flightId}"]`
  const fields = ['[data-slot="column-panel"] [data-field-id="q_0"] textarea', '[data-slot="flight-lock"] textarea']
  const draft = 'Keep this draft through the tunnel'
  flight.click(`${row} [data-slot="flight-stage"]`)
  views.forEach(({ browser }, index) => browser.fill(fields[index]!, draft))
  const stages = ['true', `!!document.querySelector('${row} [data-slot="flight-stage"]') && !!document.querySelector('[data-slot="flight-dial"]')`]
  const sampleOf = (index: number) => `(() => ({
    ...${views[index]!.sample},
    draft: document.querySelector('${fields[index]!}')?.value,
    live: ${stages[index]!},
    heading: document.querySelector('[data-route="working"]')?.innerText.includes('Last known tasks in flight') ?? null,
    healthReads: performance.getEntriesByType('resource').filter(entry => new URL(entry.name).pathname === '/api/v1/health').length,
  }))()`
  interface Sample extends ViewState { draft: string; live: boolean; heading: boolean | null; healthReads: number }

  // The network goes away but this server still answers: only the browser's own report changes.
  const report = (online: boolean) => `(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => ${online} })
    window.dispatchEvent(new Event('${online ? 'online' : 'offline'}'))
    return true
  })()`
  views.forEach(({ browser, documentStart }, index) => {
    const before = (browser.evaluate(sampleOf(index)) as Sample).healthReads
    browser.evaluate(report(false))
    const local = browser.waitForStable<Sample>(sampleOf(index), {
      // Longer than the 5 s deadline of the health read.
      holdMs: 6_000,
      timeoutMs: 20_000,
      matcher: state => !state.online && state.healthReads > before && state.banner === null && state.live,
    })
    expect(local).toMatchObject({ documentStart, marker: null, draft })
    browser.evaluate(`delete navigator.onLine; window.dispatchEvent(new Event('online')); true`)
  })

  try {
    views.forEach(({ browser, documentStart }, index) => {
      browser.setOffline(true)
      const lost = browser.waitForValue<Sample>(sampleOf(index), state =>
        state.banner?.includes('Your browser is offline.') === true && state.marker?.includes('Last known') === true)
      expect(lost).toMatchObject({ documentStart, online: false, draft })
    })
    expect(flight.evaluate(sampleOf(1))).toMatchObject({ heading: true, live: false })
  } finally {
    for (const { browser } of views) browser.setOffline(false)
  }
  views.forEach(({ browser, documentStart }, index) => {
    const back = browser.waitForValue<Sample>(sampleOf(index), state => state.banner === null && state.marker === null && state.live)
    expect(back).toMatchObject({ documentStart, online: true, draft })
  })
}, 180_000)

it('keeps the column draft through a failed send and marks Session and In flight until both reconnect without reloading', async () => {
  const views = [
    openView(thread, `tasks/${threadId}`, '[data-slot="run-title-row"] h1', '[data-slot="run-activity-status-label"]'),
    openView(flight, `working?flight=${project}/${flightId}`, `[data-slot="flight-row"][data-run-id="${flightId}"] [data-slot="flight-title"]`, '[data-route="working"]'),
  ]
  const panel = '[data-slot="column-panel"]'
  const reply = `${panel} [data-field-id="q_0"] textarea`
  const draft = 'Release after the migration finishes.'
  const readDraft = () => thread.waitForValue(`document.querySelector('${reply}')?.value`, value => value === draft)
  thread.fill(reply, draft)
  expect(readDraft()).toBe(draft)
  const row = `[data-slot="flight-row"][data-run-id="${flightId}"]`
  const field = '[data-slot="flight-lock"] textarea'
  const flightDraft = 'Keep this draft through the restart'
  flight.click(`${row} [data-slot="flight-stage"]`)
  flight.fill(field, flightDraft)
  const board = `(() => ({
    selected: document.querySelector('${row}')?.getAttribute('aria-current'),
    text: document.querySelector('${field}')?.value,
    dial: !!document.querySelector('[data-slot="flight-dial"]'),
    stage: !!document.querySelector('${row} [data-slot="flight-stage"]'),
    stale: document.querySelector('[data-slot="flight-lock"] [data-slot="last-known"]')?.innerText.trim() ?? null,
    group: document.querySelector('button[aria-label^="Show all tasks"]')?.innerText.trim(),
  }))()`
  const ready = { selected: 'true', text: flightDraft, dial: true, stage: true, stale: null, group: '1 task of a group' }
  expect(flight.waitForValue<typeof ready>(board, state => state.text === flightDraft)).toEqual(ready)
  await stopFixtureServer(server)
  server = undefined
  for (const { browser, sample, documentStart } of views) {
    const offline = browser.waitForStable<ViewState>(sample, {
      // Span a failed 3 s retry, even if detection takes the 20 s silence backstop.
      holdMs: 3_500,
      timeoutMs: 35_000,
      matcher: state => state.banner?.includes('Connection to Squawk lost.') === true && state.marker?.includes('Last known') === true,
    })
    expect(offline).toMatchObject({ documentStart, online: true, title: original })
  }

  expect(readDraft()).toBe(draft)
  thread.click(`${panel} [data-action="card-submit"]`)
  thread.waitForFunction(`document.querySelector('${panel} [data-slot="card-error"]')?.textContent.includes('Your input is kept')`)
  expect(readDraft()).toBe(draft)
  expect(flight.evaluate(board)).toEqual({ ...ready, dial: false, stage: false, stale: 'Last known:', group: 'Task group' })

  // No live event can deliver this edit. Both pages must reconcile on reconnect.
  const store = RunStore.open(join(root, '.ai/squawk'), { keepLive: true })
  try {
    for (const id of [threadId, flightId]) {
      expect(store.updateRun(id, { title: renamed, titleSummary: renamed })?.title).toBe(renamed)
    }
  } finally {
    store.close()
  }
  await serve()
  for (const { browser, sample, documentStart } of views) {
    const recovered = browser.waitForValue<ViewState>(sample, state =>
      state.title === renamed && state.banner === null && state.marker === null)
    expect(recovered).toMatchObject({ documentStart, online: true })
  }
  expect(readDraft()).toBe(draft)
  expect(flight.waitForValue<typeof ready>(board, state => state.dial && state.stage)).toEqual(ready)
}, 180_000)

import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor, waitForStatus } from './poll'
import { waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * The phone task composer (hearsay-tools/squawk#4583) against a live dry-run Squawk: one row at
 * rest, the full composer in use, the folded engine pickers, and the first tap on Stop or the
 * mic at rest. jsdom has no layout, so the heights, hit areas and one-line placeholders are
 * measured here. A `mock:slow` turn holds a run at `running` for about 25 seconds.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/phone-composer')
const PHONE_PLACEHOLDERS = ['Message the agent', 'Add a prompt…', 'Reply', 'Add to the prompt']

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
const finished: string[] = []

async function startRun(task: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task, workflow: 'quick-task' }),
  })
  expect(response.ok).toBe(true)
  return ((await response.json()) as { id: string }).id
}

beforeAll(async () => {
  // A real git repo: the engine creates a worktree for each run, which needs a commit.
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-phone-composer-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# phone composer e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(dataRoot), stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  for (const index of [1, 2, 3]) finished.push(await startRun(`Finished task ${index}. mock:cezar-done`))
  for (const id of finished) await waitForStatus(baseUrl, id, ['done'])
  browser = AgentBrowser.open(`e2e-phone-composer-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

interface DockSample {
  rest: boolean
  dock: number
  placeholder: string
  /** Each phone placeholder and whether it fits the field's text box on one line. */
  fits: Record<string, boolean>
  oneLine: boolean
  fieldFont: number
  attach: boolean
  focusInField: boolean
  statusLine: boolean
  folded: boolean
  summary: string | null
  controls: { name: string; width: number; height: number }[]
}

const dockSample = `(() => {
  const composer = document.querySelector('[data-slot="composer"]');
  const field = composer?.querySelector('textarea');
  if (!field || document.fonts.status !== 'loaded') return null;
  const style = getComputedStyle(field);
  const context = document.createElement('canvas').getContext('2d');
  context.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
  const room = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const lineHeight = parseFloat(style.lineHeight);
  return {
    rest: composer.hasAttribute('data-rest'),
    dock: document.querySelector('[data-slot="thread-dock"]').getBoundingClientRect().height,
    placeholder: field.placeholder,
    fits: Object.fromEntries(${JSON.stringify(PHONE_PLACEHOLDERS)}.map(text => [text, context.measureText(text).width <= room])),
    oneLine: field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) < lineHeight * 1.5,
    fieldFont: parseFloat(style.fontSize),
    attach: composer.querySelector('[aria-label="Attach files"]').checkVisibility(),
    focusInField: document.activeElement === field,
    statusLine: [...document.querySelectorAll('[data-slot="running-hint"], [data-slot="paused-hint"]')].some(el => el.checkVisibility()),
    folded: composer.querySelector('[data-folded]') !== null,
    summary: composer.querySelector('[data-slot="follow-up-engine-summary"]')?.textContent ?? null,
    controls: [...document.querySelectorAll('[data-slot="thread-dock"] :is(button, textarea)')]
      .filter(el => el.checkVisibility())
      .map(el => { const box = el.getBoundingClientRect(); return { name: el.getAttribute('aria-label') ?? el.tagName, width: box.width, height: box.height } }),
  };
})()`

function sample(matcher: (value: DockSample) => boolean = () => true): DockSample {
  return waitForSettledSample<DockSample>(browser, dockSample, (value) => value !== null && matcher(value as DockSample))
}

/** Where the composer's tools sit: the mic follows Attach in the start half; Stop is in the end half. */
const toolSidesSample = `(() => {
  const composer = document.querySelector('[data-slot="composer"]')
  const rect = (label) => composer.querySelector('[aria-label="' + label + '"]')?.getBoundingClientRect()
  const box = composer.getBoundingClientRect()
  const [attach, mic, stop] = [rect('Attach files'), rect('Start dictation'), rect('Stop')]
  if (!attach || !mic || !stop || attach.width === 0) return null
  const middle = box.left + box.width / 2
  return {
    micAfterAttach: mic.left >= attach.right && mic.left - attach.right <= 16,
    micInStartHalf: mic.right <= middle,
    stopInEndHalf: stop.left >= middle,
    sameRow: Math.abs(mic.top - attach.top) <= 1 && Math.abs(mic.top - stop.top) <= 1,
  }
})()`

function toolSides() {
  return waitForSettledSample(browser, toolSidesSample)
}

function expectTouchSized(controls: DockSample['controls']) {
  for (const control of controls) {
    expect(control.width, control.name).toBeGreaterThanOrEqual(44)
    expect(control.height, control.name).toBeGreaterThanOrEqual(44)
  }
}

function openTask(id: string, width: number, height: number, theme: 'light' | 'dark' = 'dark') {
  browser.setViewport(width, height)
  browser.goto(`${baseUrl}/p/default/tasks/${id}`)
  browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
  browser.goto(`${baseUrl}/p/default/tasks/${id}`)
  browser.waitForFunction(`document.querySelector('[data-slot="composer"] textarea') !== null && window.__cezIdle === true`)
}

/** A press on the transcript's empty gutter: outside the composer, on nothing that acts. */
function pressOutside() {
  const point = browser.evaluate(`(() => {
    const box = document.querySelector('[data-slot="thread-transcript"]').getBoundingClientRect();
    return { x: box.left + 4, y: box.top + 24 };
  })()`) as { x: number; y: number }
  browser.tapAt(point.x, point.y)
}

async function touchTap(selector: string) {
  await browser.enableTouch()
  const point = waitForSettledSample<{ x: number; y: number }>(browser, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)}); if (!el || !el.checkVisibility()) return null;
    const box = el.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`, (value) => value !== null, selector)
  await browser.touchTapAt(point.x, point.y)
}

describe('the phone task composer', () => {
  it('rests a finished task in one row with its engine summary, and a tap in the field unfolds it', () => {
    openTask(finished[0]!, 390, 844)
    const rest = sample((value) => value.rest)
    expect(rest).toMatchObject({ rest: true, attach: false, placeholder: 'Add a prompt…', oneLine: true, folded: true })
    expect(rest.dock).toBeLessThanOrEqual(110)
    expect(rest.fieldFont).toBeGreaterThanOrEqual(16)
    expect(rest.fits['Add a prompt…']).toBe(true)
    expect(rest.summary?.split('·')).toHaveLength(3)
    expectTouchSized(rest.controls)
    browser.screenshot(join(artifacts, 'finished-rest-390.png'), { viewport: true })

    browser.click('[data-slot="composer"] textarea')
    expect(sample((value) => !value.rest)).toMatchObject({ rest: false, attach: true, focusInField: true, folded: true })
    expectTouchSized(sample().controls)
    browser.screenshot(join(artifacts, 'finished-active-390.png'), { viewport: true })

    pressOutside()
    expect(sample((value) => value.rest).attach).toBe(false)

    // A phone can leave the focus in the field after a press outside: the next press on the field
    // brings no focus event, and still starts the use.
    browser.click('[data-slot="composer"] textarea')
    sample((value) => value.focusInField && !value.rest)
    browser.evaluate(`document.querySelector('[data-slot="thread-transcript"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
    expect(sample((value) => value.rest).focusInField).toBe(true)
    browser.click('[data-slot="composer"] textarea')
    expect(sample((value) => !value.rest)).toMatchObject({ attach: true, focusInField: true })

    browser.fill('[data-slot="composer"] textarea', 'A draft that stays')
    pressOutside()
    expect(waitForSettledSample<{ rest: boolean; draft: string }>(browser, `(() => ({
      rest: document.querySelector('[data-slot="composer"]').hasAttribute('data-rest'),
      draft: document.querySelector('[data-slot="composer"] textarea').value,
    }))()`)).toEqual({ rest: false, draft: 'A draft that stays' })
  })

  it('opens the three pickers from the summary and continues with the chosen model', async () => {
    openTask(finished[1]!, 390, 844)
    sample((value) => value.rest)
    browser.click('[data-slot="follow-up-engine-summary"]')
    const pickers = ['[data-slot="runner-pill"], [data-slot="session-runner-value"]', '[data-slot="follow-up-model-pill"]', '[data-slot="follow-up-effort-pill"]']
    browser.waitForFunction(`${JSON.stringify(pickers)}.every(selector => document.querySelector(selector)?.checkVisibility())`)
    expect(sample((value) => !value.rest)).toMatchObject({ rest: false, folded: false, attach: true })
    browser.screenshot(join(artifacts, 'finished-pickers-390.png'), { viewport: true })

    browser.click('[data-slot="follow-up-model-pill"]')
    browser.waitForFunction(`[...document.querySelectorAll('[role="menuitemradio"]')].some(item => item.textContent.trim() === 'sonnet')`)
    expect(sample().rest).toBe(false)
    // The menu holds the focus: typeahead moves it to sonnet, and Enter picks it.
    browser.press('s')
    browser.press('Enter')
    browser.waitForFunction(`document.querySelector('[data-slot="follow-up-model-pill"]')?.textContent.includes('sonnet') && !document.querySelector('[role="menu"]')`)
    expect(sample().rest).toBe(false)

    // Back at rest the pickers fold into the summary, which names the picked model.
    pressOutside()
    const folded = sample((value) => value.rest)
    expect(folded).toMatchObject({ rest: true, folded: true })
    expect(folded.dock).toBeLessThanOrEqual(110)
    expect(folded.summary).toContain('sonnet')

    browser.click('[data-slot="composer"] textarea')
    sample((value) => !value.rest)
    browser.fill('[data-slot="composer"] textarea', 'Carry on. mock:cezar-done')
    browser.click('[data-slot="composer"] [aria-label="Send"]')
    const model = await pollFor(async (signal) => {
      const run = await (await fetch(`${baseUrl}/api/v1/runs/${finished[1]}`, { signal })).json() as { model?: string; steps: unknown[] }
      return run.steps.length > 1 ? run.model ?? 'none' : undefined
    }, () => 'cezar e2e: Continue never reopened the session', { tries: 80 })
    expect(model).toBe('sonnet')
  })

  it('rests a running task in one row without the status line', async () => {
    const id = await startRun('Hold a turn. mock:slow')
    await waitForStatus(baseUrl, id, ['running'])
    openTask(id, 390, 844, 'light')
    browser.waitForFunction(`document.querySelector('[data-slot="composer"] [aria-label="Stop"]') !== null`)
    const rest = sample((value) => value.rest)
    expect(rest).toMatchObject({ rest: true, attach: false, placeholder: 'Message the agent', oneLine: true, statusLine: false })
    expect(rest.dock).toBeLessThanOrEqual(76)
    expect(rest.fits['Message the agent']).toBe(true)
    expectTouchSized(rest.controls)
    browser.screenshot(join(artifacts, 'running-rest-390.png'), { viewport: true })

    // In use, the mic sits beside Attach at the start edge, as on a finished task: Stop and Send
    // keep the end edge to themselves.
    browser.click('[data-slot="composer"] textarea')
    sample((value) => !value.rest && value.attach)
    expect(toolSides()).toEqual({ micAfterAttach: true, micInStartHalf: true, stopInEndHalf: true, sameRow: true })
    browser.screenshot(join(artifacts, 'running-active-390.png'), { viewport: true })
    browser.setViewport(1280, 900)
    browser.waitForFunction(`!document.querySelector('[data-slot="composer"]').hasAttribute('data-rest')`)
    expect(waitForSettledSample(browser, toolSidesSample)).toEqual({ micAfterAttach: true, micInStartHalf: true, stopInEndHalf: true, sameRow: true })
    browser.setViewport(390, 844)
    pressOutside()
    sample((value) => value.rest)

    browser.setViewport(320, 640)
    const narrow = sample((value) => value.rest && value.controls.length > 0)
    expect(narrow.oneLine).toBe(true)
    expect(narrow.fits).toEqual(Object.fromEntries(PHONE_PLACEHOLDERS.map(text => [text, true])))
    expectTouchSized(narrow.controls)
    await fetch(`${baseUrl}/api/v1/runs/${id}/cancel`, { method: 'POST' })
  })

  it('fits the finished placeholder on one line at 320 px', () => {
    openTask(finished[2]!, 320, 640)
    const rest = sample((value) => value.rest)
    expect(rest).toMatchObject({ placeholder: 'Add a prompt…', oneLine: true })
    expect(rest.fits['Add a prompt…']).toBe(true)
    expectTouchSized(rest.controls)
  })

  it('keeps Send visible above the soft keyboard', () => {
    openTask(finished[2]!, 390, 844)
    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', Array.from({ length: 12 }, (_, line) => `Draft line ${line}`).join('\n'))
    // A soft keyboard shrinks the visual viewport to what is left above it.
    browser.setViewport(390, 420)
    const send = waitForSettledSample<{ top: number; bottom: number; height: number }>(browser, `(() => {
      const box = document.querySelector('[data-slot="composer"] [aria-label="Send"]')?.getBoundingClientRect();
      return box ? { top: box.top, bottom: box.bottom, height: innerHeight } : null;
    })()`, (value) => value !== null)
    expect(send.top).toBeGreaterThanOrEqual(0)
    expect(send.bottom).toBeLessThanOrEqual(send.height)
  })

  it('keeps the full composer at 1280 px', () => {
    openTask(finished[2]!, 1280, 900)
    const desktop = sample()
    expect(desktop).toMatchObject({ rest: false, attach: true, folded: false })
    expect(desktop.placeholder).toBe('Continue — add a prompt, or send to just reopen the session…')
  })

  it('starts dictation with one tap on the mic at rest', async () => {
    openTask(finished[2]!, 390, 844)
    browser.fill('[data-slot="composer"] textarea', '')
    pressOutside()
    sample((value) => value.rest)
    // A scriptable stand-in for Web Speech: the adapter reads the global at press time.
    browser.evaluate(`(() => {
      class FakeRecognition { start() { window.__cezRecognition = this } stop() {} abort() {} }
      window.SpeechRecognition = FakeRecognition
      window.webkitSpeechRecognition = FakeRecognition
    })()`)
    await touchTap('[data-slot="composer"] [aria-label="Start dictation"]')
    browser.waitForFunction(`document.querySelector('[data-slot="dictation-overlay"]') !== null`)
  })

  it('stops a running task with one tap on Stop at rest', async () => {
    const id = await startRun('Hold another turn. mock:slow')
    await waitForStatus(baseUrl, id, ['running'])
    openTask(id, 390, 844)
    browser.waitForFunction(`document.querySelector('[data-slot="composer"] [aria-label="Stop"]') !== null`)
    sample((value) => value.rest)
    await touchTap('[data-slot="composer"] [aria-label="Stop"]')
    // Only a stop cancels the run: the turn's own end parks it at waiting.
    expect(await waitForStatus(baseUrl, id, ['cancelled', 'waiting', 'review', 'done', 'failed'])).toBe('cancelled')
  })
})

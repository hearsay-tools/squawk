import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { dismissWithEscape } from './contrast'
import { withFiniteLive } from './finite-live'
import { ids, needsYouApi } from './fixtures/needs-you'
import { settleVisual } from './visual-ready'

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/needs-you-page')
const page = '[data-slot="needs-you-page"]'
const group = `${page} [data-slot="needs-you-group"]`
const row = `${page} [data-slot="needs-you-row"]`
const kind = (name: string) => `${row}[data-kind="${name}"]`
const expanded = '> div > button[aria-expanded="true"]'
const permission = `${kind('permission')} [data-slot="permission-card"][data-state="pending"]`
let browser: AgentBrowser
let base: string
let project: string

beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  base = readTestEnv().baseUrl
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`needs-you-page-${process.pid}`)
  browser.goto('about:blank')
})
afterAll(() => browser?.close())

async function open(mode: Parameters<typeof needsYouApi>[1], width = 1440, height = 1000) {
  browser.setViewport(width, height)
  const url = mode === 'partial' ? `${base}/needs-you` : `${base}/p/${project}/needs-you`
  await withFiniteLive(browser, () => browser.goto(url), needsYouApi(project, mode))
  browser.waitForFunction(`document.querySelector('${page}') !== null`)
  return url
}

/** Identify the visible action by its copy, then use a real pointer click with hit testing. */
function clickAction(name: string, label: string) {
  const point = browser.waitForStable<{ x: number; y: number }>(`(() => {
    const button = [...document.querySelectorAll('${kind(name)} button')].find(button =>
      button.checkVisibility() && !button.disabled && button.textContent.trim() === ${JSON.stringify(label)});
    if (!button) return null;
    button.scrollIntoView({ block: 'center', behavior: 'instant' });
    const box = button.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`, { holdMs: 150, failure: `No visible ${label} action on ${name}` })
  browser.tapAt(point.x, point.y)
}

function expectOpen(name: string) {
  browser.waitForFunction(`document.querySelector('${kind(name)} ${expanded}') !== null`)
  expect(browser.count(`${row} ${expanded}`)).toBe(1)
}

it('settles every decision in order without leaving the project page', async () => {
  const url = await open('settle')
  browser.waitForFunction(`document.querySelectorAll('${row}').length === 6`)
  expect(browser.count(group)).toBe(5)
  expectOpen('permission')
  const prefix = `/api/v1/p/${project}/runs/`
  const writes: unknown[] = []
  function settle(name: string, label: string, path: string, body: unknown) {
    clickAction(name, label)
    browser.waitForFunction(`document.querySelector('${kind(name)}') === null`)
    writes.push({ path: prefix + path, body })
    expect(browser.evaluate('window.writes')).toEqual(writes)
    expect(browser.url()).toBe(url)
  }
  settle('permission', 'Allow once', `${ids.permission}/permissions`, { requestId: 'native-17', optionId: 'grant-17' })
  expectOpen('question')
  settle('question', 'Dublin', `${ids.question}/cards/${ids.target}/submit`, { values: { q_0: 'Dublin' } })
  expectOpen('reply')
  const text = 'Include the escalation contacts.'
  browser.fill(`${kind('reply')} textarea`, text)
  settle('reply', 'Send reply', `${ids.reply}/messages`, { text, images: [] })
  expectOpen('review')
  settle('review', 'Accept', `${ids.review}/finish`, null)
  expectOpen('merge_pr')
  const decision = `${kind('merge_pr')} [data-slot="action-view"]`
  browser.waitForFunction(`document.querySelector('${decision} article[data-role="agent"] [data-slot="ask-context"]')?.innerText.includes('The export now preserves the invoice currency.')`)
  expect(browser.count(`${decision} [data-slot="card-context"]`)).toBe(0)
  expect(browser.count(`${decision} [data-slot="action-header"] [data-slot="pill"]`)).toBe(0)
  settle('merge_pr', 'Merge', `${ids.release}/cards/${ids.merge}/submit`, expect.any(Object))
  expectOpen('manual')
  settle('manual', 'Done', `${ids.release}/cards/${ids.manual}/submit`, expect.any(Object))
  browser.waitForFunction(`document.querySelector('${page}')?.innerText.includes('Clear skies')`)
  expect(browser.count(row)).toBe(0)
}, 90_000)

it('peeks at a pending permission read-only and restores focus without answering', async () => {
  const url = await open('capture')
  browser.waitForFunction(`document.querySelector('${permission}') !== null`)
  clickAction('permission', 'Peek at session')
  const readOnly = '[role="dialog"] [data-slot="permission-card"][data-state="read-only"]'
  browser.waitForFunction(`document.querySelector('${readOnly}')?.innerText.includes('Read the staging deployment log?')`)
  expect(browser.count(`${readOnly} button`)).toBe(0)
  expect(browser.count(`[role="dialog"] a[href="/p/${project}/tasks/${ids.permission}"]`)).toBe(1)
  dismissWithEscape(browser, { content: '[role="dialog"]', focus: `${kind('permission')} :focus` })
  expectOpen('permission')
  browser.waitForFunction(`document.querySelector('${permission}') !== null`)
  expect(browser.evaluate('window.writes')).toEqual([])
  expect(browser.url()).toBe(url)
})

it('does not claim the workspace is clear when a project could not be read', async () => {
  const url = await open('partial')
  browser.waitForFunction(`document.querySelector('${page}')?.innerText.includes('Could not read 1 project')`)
  expect(browser.evaluate(`document.querySelector('${page}').innerText`)).not.toContain('Clear skies')
  expect(browser.url()).toBe(url)
})

it.each([[1440, 1000], [360, 640]] as const)('shows three task groups at %i × %i in both themes', async (width, height) => {
  await open('capture', width, height)
  browser.waitForFunction(`document.querySelectorAll('${row}').length === 4`)
  expect(browser.count(group)).toBe(3)
  if (width === 360) expect(browser.count(`${row} ${expanded}`)).toBe(0)
  else {
    expectOpen('permission')
    browser.waitForFunction(`document.querySelector('${permission}') !== null`)
  }
  for (const theme of ['dark', 'light'] as const) {
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    settleVisual(browser, page, { theme, idle: true })
    expect(browser.evaluate(`Array.from(document.querySelectorAll('${row}')).every(el => el.scrollWidth <= el.clientWidth + 1)`)).toBe(true)
    browser.screenshot(resolve(artifacts, `${width}x${height}-${theme}.png`))
  }
})

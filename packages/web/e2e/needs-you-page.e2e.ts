import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { dismissWithEscape } from './contrast'
import { freezeSweepAt45 } from './fixtures/flight'
import { withFiniteLive } from './finite-live'
import { codePlace } from './code-place'
import { ids, needsYouApi, radarApi, radarTaskRecord, type RadarFixtureOptions } from './fixtures/needs-you'
import { settleVisual, waitForSettledSample } from './visual-ready'

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/needs-you-page')
const page = '[data-slot="needs-you-page"]'
const group = `${page} [data-slot="needs-you-group"]`
const row = `${page} [data-slot="needs-you-row"]`
const kind = (name: string) => `${row}[data-kind="${name}"]`
const expanded = '[data-slot="decision-frame"]'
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
  const url = mode === 'partial' || mode === 'wide' ? `${base}/needs-you` : `${base}/p/${project}/needs-you`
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

function tabTo(selector: string, label?: string) {
  const target = `[...document.querySelectorAll('${selector}')].find(el => !el.disabled && el.checkVisibility() && ${label ? `el.textContent.trim() === ${JSON.stringify(label)}` : 'true'})`
  browser.waitForFunction(`Boolean(${target})`)
  for (let i = 0; i < 40; i++) {
    if (browser.evaluate(`document.activeElement === ${target}`)) return
    browser.press('Tab')
  }
  throw new Error(`Tab did not reach ${label ?? selector}`)
}

// Record the first destination. Retrying Tab could skip an extra stop and hide a wrong order.
function expectNextTab(selector: string) {
  browser.evaluate(`(() => {
    window.nextTab = null;
    document.addEventListener('focusin', event => { window.nextTab = event.target.matches(${JSON.stringify(selector)}) }, { once: true });
  })()`)
  browser.press('Tab')
  browser.waitForFunction('window.nextTab !== null')
  expect(browser.evaluate('window.nextTab')).toBe(true)
  expect(browser.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`)).toBe(true)
}

function keyboardAction(name: string, label: string) {
  if (name === 'question') {
    const frame = `${kind(name)} ${expanded}`
    browser.waitForFunction(`document.querySelector('${frame} [data-slot="ask-options"]') !== null`)
    expect(browser.evaluate(`document.activeElement === document.querySelector('${frame}')`)).toBe(true)
    expect(browser.count(`${frame} [data-marked="true"]`)).toBe(0)
    browser.press('Enter')
    browser.press('ArrowDown')
    browser.waitForFunction(`document.querySelector('${frame} [data-marked="true"]')?.innerText.includes('${label}')`)
    expect(browser.evaluate('window.writes.length')).toBe(1)
  } else tabTo(`${kind(name)} button`, label)
  browser.press('Enter')
}

it.each(['keyboard', 'pointer'])('settles every decision in order by %s without leaving the project page', async input => {
  const url = await open('settle')
  browser.waitForFunction(`document.querySelectorAll('${row}').length === 6`)
  expect(browser.count(group)).toBe(5)
  expectOpen('permission')
  const prefix = `/api/v1/p/${project}/runs/`
  const writes: unknown[] = []
  function settle(name: string, label: string, path: string, body: unknown) {
    if (input === 'keyboard') keyboardAction(name, label)
    else clickAction(name, label)
    browser.waitForFunction(`document.querySelector('${kind(name)}') === null`)
    writes.push({ path: prefix + path, body })
    expect(browser.evaluate('window.writes')).toEqual(writes)
    expect(browser.url()).toBe(url)
  }
  settle('permission', 'Allow once', `${ids.permission}/permissions`, { requestId: 'native-17', optionId: 'grant-17' })
  expectOpen('question')
  settle('question', 'Dublin', `${ids.question}/cards/${ids.target}/submit`, { updatedAt: expect.any(String), values: { q_0: 'Dublin' } })
  expectOpen('reply')
  const text = input === 'keyboard' ? 'y' : 'Include the escalation contacts.'
  if (input === 'keyboard') {
    tabTo(`${kind('reply')} textarea`)
    browser.press(text)
  } else browser.fill(`${kind('reply')} textarea`, text)
  settle('reply', 'Send reply', `${ids.reply}/messages`, { text, images: [] })
  expectOpen('review')
  settle('review', 'Accept', `${ids.review}/finish`, null)
  expectOpen('merge_pr')
  const decision = `${kind('merge_pr')} [data-slot="action-view"]`
  browser.waitForFunction(`document.querySelector('${decision} [data-slot="pr-size"]')?.innerText.includes('14 files')`)
  expect(browser.text(`${decision} [data-slot="pr-brief-summary"]`)).toBe('Invoice exports keep the currency of each invoice.')
  // The context stands once, folded under Details.
  expect(browser.count(`${decision} [data-slot="ask-context"]`)).toBe(0)
  expect(browser.count(`${decision} [data-slot="card-context"]:not([open])`)).toBe(1)
  expect(browser.count(`${decision} [data-slot="action-header"] [data-slot="pill"]`)).toBe(0)
  settle('merge_pr', 'Merge', `${ids.release}/cards/${ids.merge}/submit`, expect.any(Object))
  expectOpen('manual')
  settle('manual', 'Done', `${ids.release}/cards/${ids.manual}/submit`, expect.any(Object))
  browser.waitForFunction(`document.querySelector('${page} [data-slot="flight-dial"]')?.checkVisibility() && document.querySelector('${page} [data-calm="true"]') !== null`)
  expect(browser.count(row)).toBe(0)
}, 90_000)

it.each([[1440, 1000], [360, 640]])('opens the merge card from Review when its brief asks for a decision (%i × %i)', async (width, height) => {
  await open('decide', width, height)
  browser.waitForFunction(`document.querySelector('${kind('merge_pr')} [data-action="card-review"]') !== null`)
  expect(browser.count(`${kind('merge_pr')} [data-action="card-submit"]`)).toBe(0)
  clickAction('merge_pr', 'Review')
  expectOpen('merge_pr')
  browser.waitForFunction(`document.querySelector('${kind('merge_pr')} [data-slot="pr-brief-decide"]')?.innerText.includes('Old exports stay as they are.')`)
  expect(browser.evaluate('window.writes')).toEqual([])
  const links = browser.evaluate(`[...document.querySelectorAll('${kind('merge_pr')} [data-slot="pr-brief"] a')].map(el => ({ text: el.textContent, height: el.getBoundingClientRect().height }))`) as { text: string; height: number }[]
  expect(links.map((link) => link.text)).toEqual(['Unit tests for the CSV writer', 'example/billing#91'])
  if (width === 360) expect(Math.min(...links.map((link) => link.height))).toBeGreaterThanOrEqual(44)
})

it.each([[1440, 1000], [360, 640]])('decides on review threads, each with its own link to GitHub (%i × %i)', async (width, height) => {
  await open('threads', width, height)
  const card = kind('review_threads')
  // The pending reply comes before this optional card. The thread count is in its frame.
  expectOpen('reply')
  browser.click(`${card} [data-action="open-decision"]`)
  expectOpen('review_threads')
  browser.waitForFunction(`document.querySelector('${card}')?.innerText.includes('2 threads to decide')`)
  browser.waitForFunction(`document.querySelectorAll('${card} [data-slot="review-thread-comment"]').length === 3`)
  const links = browser.evaluate(`[...document.querySelectorAll('${card} [data-slot="review-thread"] a')].map(el => ({ text: el.textContent, href: el.href, height: el.getBoundingClientRect().height }))`) as { text: string; href: string; height: number }[]
  const pull = 'https://github.com/example/billing/pull/87'
  expect(links.map(({ text, href }) => [text.split(':')[0], href])).toEqual([
    ['Open thread on GitHub', `${pull}#discussion_r1`], ['Open comment on GitHub', `${pull}#discussion_r1`], ['Open comment on GitHub', `${pull}#discussion_r2`],
    [expect.stringMatching(/^[0-9a-f]{8}$/), expect.stringContaining('/example/billing/commit/')],
    ['Open thread on GitHub', `${pull}#discussion_r3`], ['Open comment on GitHub', `${pull}#discussion_r3`],
  ])
  if (width === 360) {
    const targets = browser.evaluate(`[...document.querySelectorAll('${card} [data-slot="review-threads-view"] :is(a, button)')].map(el => el.getBoundingClientRect().height)`) as number[]
    expect(Math.min(...targets)).toBeGreaterThanOrEqual(44)
    expect(browser.evaluate('document.documentElement.scrollWidth')).toBe(width)
  }
  const first = `${card} [data-thread="1"]`
  const second = `${card} [data-thread="2"]`
  expect(browser.count(`${card} [data-slot="review-thread-choice"] [aria-pressed="true"]`)).toBe(0)
  expect(browser.count(`${card} [data-action="card-submit"]:disabled`)).toBe(1)
  browser.click(`${first} [data-value="resolve"]`)
  const reply = width === 360 ? '' : 'Fixed the totals for each currency.'
  browser.fill(`${first} textarea`, reply)
  browser.click(`${second} [data-value="return"]`)
  browser.fill(`${second} textarea`, 'Check JPY rounding.')
  const summary = `${card} [data-slot="review-threads-writes"]`
  settleVisual(browser, summary)
  expect(browser.text(summary)).toBe(`Squawk will post ${reply ? '1 reply' : 'no replies'} and resolve 1 thread on GitHub as @alex.`)
  expect(browser.evaluate('window.writes')).toEqual([])
  clickAction('review_threads', 'Send 2 choices')
  browser.waitForFunction(`document.querySelector('${card}') === null`)
  expect(browser.evaluate('window.writes')).toEqual([{ path: `/api/v1/p/${project}/runs/${ids.release}/cards/${ids.threads}/submit`, body: { updatedAt: expect.any(String), values: {
    'choice:PRRT_totals': 'resolve', 'reply:PRRT_totals': reply, 'actor:PRRT_totals': 'alex', 'seen:PRRT_totals': 'open C2 unedited 2',
    'choice:PRRT_rounding': 'return', 'note:PRRT_rounding': 'Check JPY rounding.', 'seen:PRRT_rounding': 'open C3 unedited 1',
  } } }])
})

it.each([1440, 390, 360])('links a closed pull request before Merge without opening or submitting at %i px', async width => {
  await open('capture', width, 844)
  const merge = kind('merge_pr')
  browser.waitForFunction(`document.querySelector('${merge} [data-action="card-submit"]') !== null`)
  checkPullRequestLink(merge, true)
})

it('links the pull request beside Open without activating the review row', async () => {
  await open('wide')
  const target = kind('review_threads')
  browser.waitForFunction(`document.querySelector('${target} [data-action="open-decision"]')?.innerText.includes('Open')`)
  checkPullRequestLink(target, false)
  browser.click(`${target} [data-action="open-decision"]`)
  browser.waitForFunction(`document.querySelector('${target} [data-slot="review-threads-view"]') !== null`)
  expectOpen('review_threads')
  expect(browser.evaluate('window.writes')).toEqual([])
})

function checkPullRequestLink(target: string, quick: boolean) {
  const link = `${target} a[data-slot="pr-chip"]`
  expect(browser.evaluate(`document.querySelector('${link}').href`)).toBe('https://github.com/example/billing/pull/87')
  expect(browser.count(`${target} button a`)).toBe(0)
  tabTo(`${target} [data-action="open-decision"]`)
  expectNextTab(link)
  if (quick) expectNextTab(`${target} [data-action="card-submit"]`)
  // Cancel only the external navigation, not the event's path through the row.
  browser.evaluate(`document.querySelector('${link}').addEventListener('click', event => { event.preventDefault(); window.linkClicked = true }, { once: true })`)
  browser.click(link)
  browser.waitForFunction('window.linkClicked === true')
  expectOpen('permission')
  expect(browser.evaluate('window.writes')).toEqual([])
}

it('merges from the closed row in one click when the brief leaves nothing to decide', async () => {
  await open('capture')
  browser.waitForFunction(`document.querySelector('${kind('merge_pr')} [data-action="card-submit"]') !== null`)
  expect(browser.count(`${kind('merge_pr')} ${expanded}`)).toBe(0)
  expect(browser.count(`${kind('merge_pr')} [data-action="card-review"]`)).toBe(0)
  clickAction('merge_pr', 'Merge')
  browser.waitForFunction(`document.querySelector('${kind('merge_pr')}') === null`)
  expect(browser.evaluate('window.writes')).toEqual([{ path: `/api/v1/p/${project}/runs/${ids.release}/cards/${ids.merge}/submit`, body: expect.any(Object) }])
})

it.each([360, 390, 768, 1440])('keeps the complete review kind and project name in a closed workspace row at %i px', async width => {
  await open('wide', width, 844)
  const target = kind('review_threads')
  browser.waitForFunction(`document.querySelector('${target}')?.innerText.includes('Billing exports and international subscriptions')`)
  const sample = waitForSettledSample<{ names: string[]; label: string; overflow: number[] }>(browser, `(() => {
    const row = document.querySelector('${target}');
    const kind = row.querySelector('[data-slot="decision-kind"]');
    const projects = [...document.querySelectorAll('${page} [data-slot="decision-project"]')];
    return {
      names: projects.map(el => el.innerText), label: kind.innerText.replace(/^· /, '').trim(),
      overflow: [row.getBoundingClientRect().right - innerWidth, document.documentElement.scrollWidth - innerWidth,
        ...[kind, row, ...projects].map(el => el.scrollWidth - el.clientWidth)],
    };
  })()`, undefined, target)
  // One order over all projects: the question of Asia blocks its task, the review threads of Europe do not.
  expect(sample.names).toEqual(['Asia', 'Europe'].map(region => `Billing exports and international subscriptions — ${region}`))
  expect(sample.label).toBe('Review threads')
  expect(codePlace(browser, target, '[data-slot="needs-you-headline"]')).toBe(width < 768 ? 'below' : 'before')
  expect(Math.max(...sample.overflow)).toBeLessThanOrEqual(1)
})

it('keeps the page scroll offset when the next decision takes focus', async () => {
  await open('settle', 390, 640)
  browser.waitForFunction(`document.querySelector('${permission} button:enabled') !== null`)
  const scroller = `document.querySelector('[data-slot="main"]')`
  browser.evaluate(`${scroller}.scrollTop = 64`)
  browser.waitForFunction(`${scroller}.scrollTop === 64`)
  browser.click(`${permission} button:first-child`)
  expectOpen('question')
  browser.waitForFunction(`document.querySelector('${kind('question')} [data-slot="ask-options"]') !== null`)
  expect(browser.waitForStable(`${scroller}.scrollTop === 64`, { holdMs: 200 })).toBe(true)
})

it('opens the first decision on a phone and cannot allow permission from a closed row', async () => {
  await open('capture', 390, 844)
  expectOpen('permission')
  browser.press('j')
  expectOpen('question')
  browser.waitForFunction(`document.querySelector('${kind('permission')} [data-slot="permission-card"]') === null`)
  browser.click(`${kind('permission')} [data-action="open-decision"]`)
  expectOpen('permission')
  browser.waitForFunction(`document.querySelector('${permission} button:enabled') !== null`)
  expect(browser.evaluate('window.writes')).toEqual([])
  clickAction('permission', 'Decline')
  browser.waitForFunction(`document.querySelector('${kind('permission')}') === null`)
  expect(browser.evaluate('window.writes')).toEqual([{ path: `/api/v1/p/${project}/runs/${ids.permission}/permissions`, body: { requestId: 'native-17', optionId: 'deny-17' } }])
})

it('keeps keyboard focus in the permission frame after a refusal', async () => {
  await open('capture')
  const allow = `${permission} button:first-child`
  tabTo(allow)
  browser.evaluate(`(() => {
    const previous = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/permissions') && init?.method === 'POST'
      ? new Promise(resolve => { window.refuse = () => resolve(Response.json({error: 'Refused'}, {status: 400})) })
      : previous(input, init);
  })()`)
  browser.press('Enter')
  browser.waitForFunction(`typeof window.refuse === 'function' && document.querySelector('${kind('permission')} fieldset:disabled') !== null`)
  browser.evaluate('window.refuse()')
  browser.waitForFunction(`document.querySelector('${permission} [role="alert"]') !== null`)
  expect(browser.evaluate(`document.activeElement === document.querySelector('${allow}')`)).toBe(true)
  expectNextTab(`${permission} button:last-child`)
})

it('peeks at a pending permission read-only and restores focus without answering', async () => {
  const url = await open('capture')
  browser.waitForFunction(`document.querySelector('${permission}') !== null`)
  const previous = browser.evaluate(`localStorage.getItem('cez-last-threads')`)
  clickAction('permission', 'Peek at session')
  const readOnly = '[role="dialog"] [data-slot="permission-card"][data-state="read-only"]'
  browser.waitForFunction(`document.querySelector('${readOnly}')?.innerText.includes('Read the staging deployment log?')`)
  expect(browser.count(`${readOnly} button`)).toBe(0)
  const link = `[role="dialog"] a[href="/p/${project}/tasks/${ids.permission}"]`
  expect(browser.count(link)).toBe(1)
  browser.hover(link)
  dismissWithEscape(browser, { content: '[role="dialog"]', focus: `${kind('permission')} :focus` })
  expectOpen('permission')
  browser.waitForFunction(`document.querySelector('${permission}') !== null`)
  expect(browser.evaluate(`localStorage.getItem('cez-last-threads')`)).toBe(previous)
  expect(browser.evaluate('window.writes')).toEqual([])
  expect(browser.url()).toBe(url)
})

it('does not claim the workspace is clear when a project could not be read', async () => {
  const url = await open('partial')
  browser.waitForFunction(`document.querySelector('${page}')?.innerText.includes('Could not read 1 project')`)
  expect(browser.text('h1')).toBe('Tower is not complete')
  expect(browser.count('[role="region"][aria-label="No remaining decisions"]')).toBe(0)
  expect(browser.count('[data-slot="flight-dial"]')).toBe(0)
  expect(browser.evaluate(`document.body.innerText`)).not.toContain('No action needed')
  expect(browser.url()).toBe(url)
})

it('hides the side column and its focus targets below 1100px of page width', async () => {
  await open('capture', 1100, 900)
  const side = '[data-slot="tower-side"]'
  browser.waitForFunction(`document.querySelector('${side} [data-slot=flight-mark]')?.checkVisibility()`)
  expect(browser.evaluate(`document.querySelector('.tower-page').clientWidth`)).toBe(1100)
  browser.setViewport(1099, 900)
  browser.waitForFunction(`document.querySelector('${side}') === null`)
  expect(browser.count('[data-slot="flight-mark"]')).toBe(0)
})

it('balances wide Tower gutters and gives the decision more room than the radar', async () => {
  await open('capture', 1726, 1000)
  browser.waitForFunction(`document.querySelector('${expanded}')?.checkVisibility()`)
  browser.recordLayout('wide-tower', { page: '.tower-page', columns: '.tower-columns', card: expanded, side: '.tower-side' })
  expect(browser.evaluate(`(() => {
    const page = document.querySelector('.tower-page').getBoundingClientRect();
    const columns = document.querySelector('.tower-columns').getBoundingClientRect();
    const card = document.querySelector('${expanded}').getBoundingClientRect();
    const side = document.querySelector('.tower-side').getBoundingClientRect();
    return Math.abs(columns.left - page.left - (page.right - columns.right)) <= 1
      && card.width > 2 * side.width && side.left > card.right;
  })()`)).toBe(true)
  // The tasks that need the user stand out from the running one.
  const marks = browser.waitForValue<string[][]>(
    `[...document.querySelectorAll('[data-slot="flight-mark"]')].map(el => [el.dataset.state, getComputedStyle(el).opacity])`,
    value => value.length === 4,
  )
  expect(marks).toEqual([['needs-you', '1'], ['needs-you', '1'], ['needs-you', '1'], ['running', '0.35']])
})

async function openRadar(scope: 'project' | 'workspace', options: RadarFixtureOptions, width = 1440, height = 1000) {
  browser.setViewport(width, height)
  const url = scope === 'workspace' ? `${base}/needs-you` : `${base}/p/${project}/needs-you`
  await withFiniteLive(browser, () => browser.goto(url), radarApi(project, options))
  return url
}

function expectLegend(running: number, holding: number) {
  expect(browser.evaluate(`Array.from(document.querySelectorAll('[data-slot="tower-scope-legend"] dt'),
    term => [term.innerText, term.nextElementSibling.innerText])`)).toEqual([['Running', String(running)], ['Holding', String(holding)]])
}

it.each([[1440, 900], [390, 844]] as const)('returns to the last opened thread on calm Tower at %i × %i with or without a failure', async (width, height) => {
  for (const failed of [false, true]) {
    const fixture = radarApi(project, { runningCount: 1, workspaceMax: 4, waitingCount: 1, failed })
    browser.setViewport(width, height)
    const id = radarTaskRecord(1).id
    const thread = `/p/${project}/tasks/${id}`
    await withFiniteLive(browser, () => browser.goto(base + thread), fixture)
    browser.waitForFunction(`JSON.parse(localStorage.getItem('cez-last-threads') ?? '[]')[0]?.runId === '${id}'`)
    await withFiniteLive(browser, () => browser.goto(`${base}/p/${project}/needs-you`), fixture)
    browser.waitForFunction(`document.querySelector('[aria-label="No remaining decisions"] [data-slot="tower-return"][href="${thread}"]')?.innerText.includes('Radar task 0801')`)
    expect(browser.count(`[aria-label="No remaining decisions"] [data-slot="tower-return"][href="${thread}"]`)).toBe(1)
    // A failed task without an open card is not a decision: Hangar shows it (checked last).
    expect(browser.count(kind('failed'))).toBe(0)
    expect(browser.evaluate(`document.querySelector('h1').innerText`)).toBe('No action needed')
    for (const theme of ['dark', 'light'] as const) {
      browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
      settleVisual(browser, page, { theme, idle: true })
      browser.screenshot(resolve(artifacts, `calm-${failed ? 'failed' : 'return'}-${width}x${height}-${theme}.png`))
    }
    await withFiniteLive(browser, () => browser.goto(`${base}/p/${project}/finished`), fixture)
    browser.waitForFunction(`document.querySelector('[data-route="finished"]') !== null && window.__cezIdle === true`)
    browser.waitForFunction(`(document.querySelector('[data-slot="hangar-unread"]')?.innerText.includes('Radar task 0880') ?? false) === ${failed}`)
  }
}, 90_000)

it('shows the centered 304px radar, ignores parallel limits, updates live without reload, opens a task on click, and stops sweep on reduced motion', async () => {
  const url = await openRadar('project', {
    runningCount: 6,
    workspaceMax: 4,
    projectMax: 8,
    includeWorker: true,
    queuedCount: 1,
    live: true,
  })
  browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-mark"]').length === 7`)
  browser.evaluate(`window.__noReloadToken = 'alive'`)

  const metrics = browser.evaluate(`(() => {
    const dial = document.querySelector('[data-slot="flight-dial"]');
    const dialRect = dial.getBoundingClientRect();
    const pageRect = document.querySelector('.tower-page').getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('h1'));
    const headingRect = range.getBoundingClientRect();
    const sweep = document.querySelector('.flight-sweep');
    const dots = document.querySelectorAll('[data-slot="flight-mark"]');
    const pageCenter = pageRect.left + pageRect.width / 2;
    const headingCenter = headingRect.left + headingRect.width / 2;
    return {
      dialW: Math.round(dialRect.width),
      dialH: Math.round(dialRect.height),
      ariaHidden: dial.querySelector('.flight-face').getAttribute('aria-hidden'),
      dotCount: dots.length,
      headingCentered: Math.abs(pageCenter - headingCenter) <= 2 && Math.abs(pageCenter - dialRect.left - dialRect.width / 2) <= 2,
      sweepAnimation: getComputedStyle(sweep).animationName,
      text: document.querySelector('[data-route="needs-you"]').innerText,
      firstAriaLabel: dots[0]?.getAttribute('aria-label') ?? null,
    };
  })()`) as {
    dialW: number; dialH: number; ariaHidden: string | null; dotCount: number;
    headingCentered: boolean; sweepAnimation: string; text: string; firstAriaLabel: string | null;
  }

  browser.recordLayout('calm-tower', { page: '.tower-page', heading: 'h1', dial: '[data-slot="flight-dial"]' })
  expect(Math.abs(metrics.dialW - 304)).toBeLessThanOrEqual(1)
  expect(Math.abs(metrics.dialH - 304)).toBeLessThanOrEqual(1)
  expect(metrics.ariaHidden).toBe('true')
  expect(metrics.headingCentered).toBe(true)
  expect(metrics.dotCount).toBe(7)
  expect(metrics.text).toContain('View In Flight')
  expect(metrics.text).toContain('We’ll notify you when a task needs your attention.')
  expectLegend(6, 1)
  expect(metrics.firstAriaLabel).toMatch(/^(08\d\d) Radar task \1 · \w+ · Running/)
  expect(metrics.sweepAnimation).not.toBe('none')

  // Verify reduced motion stops the sweep animation
  await browser.withCdp(async (request) => {
    const { targetInfos } = await request('Target.getTargets')
    const target = targetInfos.find((t: { type: string; url: string }) => t.type === 'page' && t.url === url)
    const { sessionId } = await request('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    try {
      await request('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, sessionId)
      const reducedAnim = browser.evaluate(`getComputedStyle(document.querySelector('.flight-sweep')).animationName`) as string
      expect(reducedAnim).toBe('none')
    } finally {
      await request('Emulation.setEmulatedMedia', { features: [] }, sessionId)
      await request('Target.detachFromTarget', { sessionId })
    }
  })

  // Live SSE updates without page reload: finish 3 running tasks -> 3 running dots and 1 holding dot remain
  for (const idx of [4, 5, 6]) {
    const doneSummary = toRunSummary(radarTaskRecord(idx, { status: RUN_STATUS.done }))
    browser.evaluate(`window.__pushRunSummary(${JSON.stringify(doneSummary)})`)
  }
  browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-mark"]').length === 4`)
  expectLegend(3, 1)

  // Live SSE start: add a new running task -> a fifth dot appears without reload
  const liveAdded = toRunSummary(radarTaskRecord(99, { squawkCode: '0899', title: 'Live started task', titleSummary: 'Live started task' }))
  browser.evaluate(`window.__pushRunSummary(${JSON.stringify(liveAdded)})`)
  browser.waitForFunction(`document.querySelectorAll('[data-slot="flight-mark"]').length === 5`)
  expect(browser.count('[data-slot=flight-mark][aria-label^="0899 Live started task"]')).toBe(1)
  expect(browser.evaluate(`window.__noReloadToken`)).toBe('alive')

  // Click the 0801 dot link to open its task
  const point = browser.waitForStable<{ x: number; y: number }>(`(() => {
    const link = document.querySelector('[data-slot="flight-mark"][aria-label^="0801 Radar task 0801"]');
    if (!link) return null;
    const box = link.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    return link.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`, { holdMs: 120, failure: 'Radar dot 0801 not clickable' })
  browser.tapAt(point.x, point.y)
  browser.waitForFunction(`location.pathname === '/p/${project}/tasks/00000000-0000-4000-8000-000000000001' && document.body.innerText.includes('Radar task 0801')`)
}, 60_000)

it('shows an incomplete Tower instead of the radar when workspace config fails to load', async () => {
  await openRadar('project', { runningCount: 2, workspaceMax: 4, configError: true })
  browser.waitForFunction(`document.querySelector('[role="alert"]')?.innerText.includes('Could not load decisions.')`)
  expect(browser.count('[data-slot="flight-dial"]')).toBe(0)
  expect(browser.evaluate(`document.body.innerText`)).not.toContain('No action needed')
  expect(browser.text('h1')).toBe('Tower is not complete')
})

it.each([[1440, 1000], [360, 640]] as const)('plots all 30 tasks without overlap or clipping at %i × %i in both themes', async (width, height) => {
  await openRadar('workspace', { runningCount: 16, waitingCount: 6, queuedCount: 8, workspaceMax: 4 }, width, height)
  browser.waitForFunction(`document.querySelector('[data-slot="flight-mark"]') !== null`)
  expectLegend(16, 14)
  browser.evaluate(freezeSweepAt45)
  for (const theme of ['dark', 'light'] as const) {
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    settleVisual(browser, page, { theme, idle: true })
    const layout = browser.evaluate(`(() => {
      const dial = document.querySelector('[data-slot="flight-dial"]').getBoundingClientRect();
      const points = Array.from(document.querySelectorAll('.flight-point'), el => {
        const box = el.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, r: box.width / 2, count: Number(el.textContent) || 1 };
      });
      const overlaps = points.some((a, i) => points.slice(i + 1).some(b => Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r - 0.05));
      const outside = points.some(p => Math.hypot(p.x - dial.left - dial.width / 2, p.y - dial.top - dial.height / 2) + p.r > dial.width / 2);
      const side = document.querySelector('[data-slot="tower-side"]');
      return { tasks: points.reduce((n, p) => n + p.count, 0), dial: Math.round(dial.width), overlaps, outside,
        clipped: side.scrollWidth > side.clientWidth + 1, overflow: document.documentElement.scrollWidth > innerWidth + 1 };
    })()`)
    expect(layout).toEqual({ tasks: 30, dial: 304, overlaps: false, outside: false, clipped: false, overflow: false })
    browser.screenshot(resolve(artifacts, `tower-30-${width}x${height}-${theme}.png`))
  }
  const [w, h] = width === 360 ? [390, 844] as const : [1440, 900] as const
  browser.setViewport(w, h)
  for (const theme of ['dark', 'light'] as const) {
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    settleVisual(browser, page, { theme, idle: true })
    browser.screenshot(resolve(artifacts, `tower-30-${w}x${h}-${theme}.png`))
  }
}, 60_000)

it.each([[1440, 1000], [360, 640]] as const)('shows three task groups at %i × %i in both themes', async (width, height) => {
  await open('capture', width, height)
  browser.waitForFunction(`document.querySelectorAll('${row}').length === 4`)
  expect(browser.count(group)).toBe(3)
  expectOpen('permission')
  browser.waitForFunction(`document.querySelector('${permission}') !== null`)
  for (const theme of ['dark', 'light'] as const) {
    browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
    settleVisual(browser, page, { theme, idle: true })
    expect(browser.evaluate(`Array.from(document.querySelectorAll('${row}')).every(el => el.scrollWidth <= el.clientWidth + 1)`)).toBe(true)
    browser.screenshot(resolve(artifacts, `${width}x${height}-${theme}.png`))
  }
})

import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedRuns, recordedRun } from './seed-runs'
import { seedTranscript } from './seed-transcript'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { messageClockExpression, messageRowExpression, messageRowTargetFloor, type MessageRowSample } from './transcript-measurements'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { revealControl } from './control-ready'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { applyContrastQaVariant, contrastQaVariants, contrastSampleExpression, focusWithKeyboard, hoverVisiblePoint, type ContrastSample } from './contrast'
import recordJson from './fixtures/thread-run.record.json'
// fixture-server starts: 1

const record = recordedRun(recordJson)

// Real store/history/reducer/rendering, not live provider execution. Deliberately
// interleave work between non-blocking sends and replies, unlike the old QA fixture.
const parent = '11111111-1111-4111-8111-111111111111'
const alpha = '22222222-2222-4222-8222-222222222222'
const bravo = '33333333-3333-4333-8333-333333333333'
const large = '44444444-4444-4444-8444-444444444444'
const diagnostics = '55555555-5555-4555-8555-555555555555'
// oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
const reqA = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', senderRunId: parent, recipientRunId: alpha, kind: 'request', text: 'Inspect the parser and report findings.', createdAt: '2026-09-20T12:00:00Z', state: 'accepted', requestHash: 'a'.repeat(64) }
const reqB = { ...reqA, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', recipientRunId: bravo, createdAt: '2026-09-20T12:03:00Z' }
const reply = { ...reqA, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', senderRunId: alpha, recipientRunId: parent, kind: 'reply', requestId: reqA.id, text: 'Alpha found one parser edge case.', createdAt: '2026-09-20T12:05:00Z' }
const follow = { ...reqA, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'follow-up', requestId: reqA.id, text: 'Also check empty input.' }
const projection = (message: object) => ({ type: 'conversation-message', message, delivery: 'delivered' })
const longRequestText = ['# Full review request', ...Array.from({ length: 45 }, (_, n) =>
  `Paragraph ${n}: inspect the parser and preserve each finding in the complete response.`),
  '[Reference](https://example.com)', '```text\nfinal line of the request\n```'].join('\n\n')
const events = (padding = 0) => [
  projection(padding ? { ...reqA, text: longRequestText } : reqA),
  projection(padding ? { ...reqB, text: longRequestText } : reqB),
  { type: 'item.completed', item: { kind: 'reasoning', id: 'thinking', text: 'Requests are non-blocking; continue independent work.' } },
  { type: 'item.completed', item: { kind: 'tool', id: 'check', name: 'Bash', title: 'Ran npm test', toolKind: 'execute', status: 'completed', output: 'Tests passed', exitCode: 0 } },
  { type: 'item.completed', item: { kind: 'message', id: 'independent', role: 'assistant', text: 'Independent work completed before the reply arrived.' } },
  ...Array.from({ length: padding }, (_, n) => ({ type: 'note', message: `Independent checkpoint ${n}: still working while the request is outstanding.` })),
  projection(follow),
  { type: 'request-outcome', outcome: { requestId: reqA.id, status: 'replied', replyId: reply.id, observedAt: reply.createdAt } },
  projection(reply), projection(reply), // replay is still one visible reply
]

let browser: AgentBrowser
let server: ChildProcess
let root: string
let base: string
let project: string
const card = '[data-slot="worker-conversation-card"]'
const request = `${card}[data-kind="request"]`
const replyCard = `${card}[data-kind="reply"]`
const connector = '[data-slot="conversation-connector"]'
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/worker-conversation')

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cezar-worker-cards-'))
  mkdirSync(join(root, '.ai/squawk/runs'), { recursive: true })
  mkdirSync(artifacts, { recursive: true })
  seedRuns(root, [
    [parent, 'Parent coordinator'], [alpha, 'Alpha'], [bravo, 'Bravo — parser review and integration worker'], [large, 'Long conversation'], [diagnostics, 'Delivery feedback'],
  ].map(([id, title]) => ({ ...record, id: id!, title: title!, titleSummary: title, task: 'Coordinate the workers.', pullRequestUrl: undefined } satisfies Partial<RunRecord>)))
  for (const [id, padding] of [[parent, 0], [large, 70]] as const) {
    const lines = events(padding).map((event, n) => ({ seq: n + 1, ts: '2026-09-20T12:05:00Z', ...event }))
    // The long transcript has its own sender identity, keeping direction truthful.
    seedTranscript(join(root, '.ai/squawk/runs', `${id}.ndjson`), lines.map(line => JSON.stringify(line).replaceAll(parent, id)).join('\n') + '\n')
  }
  seedTranscript(join(root, '.ai/squawk/runs', `${alpha}.ndjson`), [projection(reqA), projection(reply)]
    .map((event, n) => JSON.stringify({ seq: n + 1, ts: reply.createdAt, ...event })).join('\n') + '\n')
  const diagnosticEvents = [
    { ...projection(reqA), deliveredAt: '2026-09-20T12:04:00Z' },
    // One-line rows no longer fill the viewport; these notes keep the thread scrollable.
    ...Array.from({ length: 24 }, (_, n) => ({ type: 'note', message: `Checkpoint ${n}: still working while the request is outstanding.` })),
    { type: 'conversation-message', delivery: 'queued', message: { ...reqB, kind: 'progress', text: 'Latest worker update' } },
    { type: 'conversation-message', delivery: 'not-delivered', message: { ...follow, kind: 'progress', requestId: undefined,
      text: 'Correct the returned result', state: 'continuation-required', instruction: `Not delivered: worker is done. To resume it with a new instruction, run worker resume ${alpha} "<instruction>" --id <new-message-UUID>.` } },
  ]
  seedTranscript(join(root, '.ai/squawk/runs', `${diagnostics}.ndjson`), diagnosticEvents.map((event, n) =>
    JSON.stringify({ seq: n + 1, ts: '2026-09-20T12:05:00Z', ...event }).replaceAll(parent, diagnostics)).join('\n') + '\n')
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env: fixtureServeEnv(root), stdio: 'ignore' })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)
  browser = AgentBrowser.open(`e2e-worker-cards-${process.pid}`)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
})

const toggleOf = (selector: string) => `${selector} [data-slot="conversation-body-toggle"]`
const detailsOf = (selector: string) => `${selector} [data-slot="conversation-details"] [data-slot="disclosure-trigger"]`

/** Folds or unfolds a message row with the keyboard, unless it is already in that state. */
function setFold(selector: string, open: boolean) {
  const expanded = `document.querySelector('${toggleOf(selector)}').getAttribute('aria-expanded')`
  if (browser.waitForValue<string>(expanded) === String(open)) return
  focusWithKeyboard(browser, toggleOf(selector))
  browser.press('Enter')
  browser.waitForFunction(`${expanded} === '${open}'`)
}

/** Measures each agent message row on its own: a row off screen has no rendered box yet. */
function measureRows(count: number): MessageRowSample[] {
  return Array.from({ length: count }, (_, index) => waitForSettledSample<MessageRowSample>(browser, messageRowExpression(card, index)))
}

function waitForFocusedCard(selector: string) {
  browser.waitForFunction(`(() => {
    const card = document.activeElement?.querySelector(${JSON.stringify(selector)});
    const scroller = document.querySelector('[data-slot="thread-transcript"]') ?? document.querySelector('[data-slot="main"]');
    const header = document.querySelector('[data-slot="run-header"]');
    if (!card || !scroller) return false;
    const top = header && getComputedStyle(header).position === 'sticky'
      ? header.getBoundingClientRect().bottom : scroller.getBoundingClientRect().top;
    return card.getBoundingClientRect().top >= top - 1 && card.getBoundingClientRect().top < innerHeight;
  })()`)
}

/** The heights of a virtual row's virtua item and of virtua's list, which is the sum of the
 *  item sizes virtua has applied. */
type VirtualRowHeights = { row: number; list: number }
const virtualRowHeightsExpression = (selector: string) => `(() => {
  const item = document.querySelector(${JSON.stringify(selector)})?.closest('[data-slot="thread-row"]')?.parentElement;
  const list = item?.parentElement;
  return item && list ? { row: item.getBoundingClientRect().height, list: list.getBoundingClientRect().height } : null;
})()`

function virtualRowHeights(selector: string): VirtualRowHeights {
  return waitForSettledSample<VirtualRowHeights>(browser, virtualRowHeightsExpression(selector))
}

/** Waits until virtua has applied a virtual row's new height: its list changed by the same amount.
 *  A scroll before that windows the rows with the old size and can unmount the row. */
function waitForVirtualRowMeasured(selector: string, before: VirtualRowHeights) {
  waitForSettledSample<VirtualRowHeights>(browser, virtualRowHeightsExpression(selector),
    now => Math.abs(now.row - before.row) > 1 && Math.abs(now.list - before.list - (now.row - before.row)) <= 1)
}

describe('chronological worker conversation', () => {
  it('keeps every message clock at its card’s top-right edge, even when worker headings wrap', () => {
    try {
      for (const width of [360, 1440]) {
        browser.setViewport(width, 900)
        browser.goto(`${base}/p/${project}/tasks/${parent}?thread=flat`)
        // #795 review: body readiness excludes skipped rows. Scroll and hold each
        // card separately while its own row renders.
        const selectors = ['[data-slot="user-bubble"]', '[data-slot="assistant-message"]', request, replyCard]
        const insets = selectors.map(selector => waitForSettledSample<{ top: number; right: number; width: number; height: number; overflow: boolean }>(
          browser, messageClockExpression(selector),
        ))
        // The folded row shows the first send; each recipient's own time is in the unfolded message.
        expect(browser.waitForValue<string>(`document.querySelector('${request} [data-slot="message-time"]').dateTime`)).toBe(reqA.createdAt)
        setFold(request, true)
        const batchTimes = browser.waitForValue<string[]>(`[...document.querySelectorAll('${request} ul li time')].map(el => el.dateTime)`, value => value.length === 2)
        expect(batchTimes).toEqual([reqA.createdAt, reqB.createdAt])
        for (const { top, right, width, height, overflow } of insets) {
          expect(top).toBeGreaterThanOrEqual(0)
          expect(top).toBeLessThan(height / 2)
          expect(right).toBeGreaterThanOrEqual(0)
          expect(right).toBeLessThan(width / 2)
          expect(overflow).toBe(false)
        }
      }
    } finally {
      browser.setViewport(1440, 900)
    }
  })

  for (const variant of contrastQaVariants.filter(v => v.density === 'comfortable')) {
    it(`shows actionable delivery feedback and distinct clocks: ${variant.id}`, async () => {
      browser.goto(`${base}/p/${project}/tasks/${diagnostics}?thread=flat`)
      browser.waitForFunction(`document.querySelectorAll('${card}').length === 3`)
      applyContrastQaVariant(browser, variant)
      // A folded row keeps the reason of a message that was not delivered, and only that one.
      const explanationTexts = `[...document.querySelectorAll('[data-slot="conversation-delivery-explanation"]')].map(el => el.textContent)`
      const folded = browser.waitForValue<string[]>(explanationTexts, value => value.length === 1)
      expect(folded[0]).toContain('Not delivered: worker is done')
      expect(folded[0]).toContain('worker resume')
      const rejected = browser.waitForValue<string>(`[...document.querySelectorAll('${card}')].find(el => el.textContent.includes('Correct the returned result'))?.textContent`)
      expect(rejected).toContain('Not delivered')
      // Hover can repin main's scroll so the sticky header covers Details (#548); an explicit
      // wheelAt reaches main where the CLI wheel did not.
      const scroller = browser.waitForStable<{ x: number; y: number; top: number; height: number; scrollHeight: number }>(`(() => {
        const transcript = document.querySelector('[data-slot="thread-transcript"]');
        const rect = transcript.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
          top: transcript.scrollTop, height: transcript.clientHeight, scrollHeight: transcript.scrollHeight };
      })()`, {
        holdMs: 100,
        matcher: (state) => state !== null,
      })
      expect(scroller.scrollHeight > scroller.height && scroller.top >= scroller.scrollHeight - scroller.height - 24).toBe(true)
      browser.evaluate(`window.__cezWheelProbe = null; window.addEventListener('wheel', event => {
        window.__cezWheelProbe = {
          trusted: event.isTrusted,
          inMain: document.querySelector('[data-slot="thread-transcript"]').contains(event.target),
          target: event.target.tagName,
          deltaY: event.deltaY,
        };
      }, { once: true, capture: true })`)
      // The thread arrives pinned to its live tail. A trusted wheel inside its scroll owner
      // records reader intent to move upward; the CLI's plain wheel command fires at (0, 0).
      await browser.wheelAt(scroller.x, scroller.y, -100)
      const wheel = browser.waitForValue<{ trusted: boolean; inMain: boolean; target: string; deltaY: number }>('window.__cezWheelProbe')
      expect(wheel.trusted).toBe(true)
      expect(wheel.inMain).toBe(true)
      expect(wheel.deltaY).toBeLessThan(0)
      const wheelTop = browser.waitForStable<number>(`document.querySelector('[data-slot="thread-transcript"]').scrollTop`, { holdMs: 100 })
      expect(wheelTop).toBeLessThan(scroller.top)
      setFold(request, true)
      hoverVisiblePoint(browser, detailsOf(request))
      const visiblePoint = browser.waitForStable<{ y: number; headerBottom: number; visible: boolean }>(`(() => {
        const target = document.querySelector('${detailsOf(request)}');
        const rect = target.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { y, headerBottom: document.querySelector('[data-slot="run-header"]').getBoundingClientRect().bottom,
          visible: hit === target || target.contains(hit) };
      })()`, {
        holdMs: 100,
        matcher: (point) => point !== null,
      })
      expect(visiblePoint.visible && visiblePoint.y > visiblePoint.headerBottom).toBe(true)
      browser.click(detailsOf(request))
      const detail = browser.waitForValue<string>(`document.querySelector('${request}').textContent`, value => value.includes('Delivery acknowledged'))
      expect(detail).toContain('2026-09-20T12:00:00Z')
      expect(detail).toContain('2026-09-20T12:04:00Z')
      expect(detail).toContain('2026-09-20T12:05:00Z')
      // The queued message says why it waits once it is unfolded.
      const queued = `${card}[data-kind="progress"]:has(a[href$="/${bravo}"])`
      expect(browser.waitForValue<string>(`document.querySelector('${queued} [data-slot="conversation-outcome"]').textContent`)).toBe('Queued')
      setFold(queued, true)
      const unfolded = browser.waitForValue<string[]>(explanationTexts, value => value.length === 2)
      expect(unfolded.some(text => text.includes('Queued for delivery') && text.includes('during its current turn'))).toBe(true)
      const rows = measureRows(3)
      expect(rows.some(row => row.overflow)).toBe(false)
      const targets = rows.flatMap(row => row.targets)
      // Three fold buttons, three task links and two Technical details buttons.
      expect(targets).toHaveLength(8)
      expect(Math.min(...targets)).toBeGreaterThanOrEqual(messageRowTargetFloor(variant.viewport.width))
      const contrast = browser.waitForValue<ContrastSample>(contrastSampleExpression('[data-slot="conversation-delivery-explanation"]'))
      expect(contrast.ratio).toBeGreaterThanOrEqual(4.5)
      browser.screenshot(join(artifacts, `${variant.id}-delivery-feedback.png`), { viewport: true })
      hoverVisiblePoint(browser, `${card}[data-kind="progress"]:has(a[href$="/${alpha}"]) [data-slot="conversation-delivery-explanation"]`)
      browser.screenshot(join(artifacts, `${variant.id}-rejected-delivery.png`), { viewport: true })
    })

    it(`shows one keyboard focus frame around the folded Thinking row: ${variant.id}`, () => {
      const thinking = '[data-slot="reasoning"] button[aria-expanded="false"]'
      browser.goto(`${base}/p/${project}/tasks/${parent}?thread=flat`)
      browser.waitForFunction(`document.querySelector('${thinking}') !== null`)
      applyContrastQaVariant(browser, variant)
      focusWithKeyboard(browser, thinking)
      const frame = waitForSettledSample(browser, `(() => {
        const button = document.querySelector('${thinking}');
        const row = getComputedStyle(button.parentElement);
        return { focused: button.matches(':focus-visible'), outline: row.outlineStyle, width: row.outlineWidth,
          inner: getComputedStyle(button).outlineColor, ring: getComputedStyle(button, '::after').boxShadow };
      })()`)
      expect(frame).toEqual({ focused: true, outline: 'solid', width: '2px', inner: 'rgba(0, 0, 0, 0)', ring: 'none' })
      const row = '[data-slot="reasoning"] [data-slot="conversation-row"]'
      const contrast = waitForSettledSample<ContrastSample>(browser, contrastSampleExpression(row, 'outline-color'))
      expect(contrast.ratio).toBeGreaterThanOrEqual(3)
      browser.screenshotElement(row, join(artifacts, `${variant.id}-thinking-focus.png`))
    })

    it(`keeps direction and interleaved work visible: ${variant.id}`, () => {
      browser.goto(`${base}/p/${project}/tasks/${parent}?thread=flat`)
      browser.waitForFunction(`document.querySelector('${replyCard}') !== null`)
      applyContrastQaVariant(browser, variant)
      const kinds = browser.waitForValue<string[]>(`[...document.querySelectorAll('[data-slot="thread-row"]')].map(row => {
        const card = row.querySelector('${card}');
        return card ? card.dataset.kind : row.querySelector('[data-slot="reasoning"]') ? 'thinking' : row.querySelector('[data-slot="tool-card"]') ? 'tool' : row.querySelector('[data-slot="assistant-message"]') ? 'assistant' : 'user';
      })`, value => value.length === 7)
      expect(kinds).toEqual(['user', 'request', 'thinking', 'tool', 'assistant', 'follow-up', 'reply'])
      const cards = `['[data-slot="user-bubble"]', '${request}', '${replyCard}']`
      // Direction stays distinct: each kind has its own rail colour.
      const rails = browser.waitForValue<string[]>(`${cards}.map(s => getComputedStyle(document.querySelector(s)).borderInlineStartColor)`)
      expect(new Set(rails).size).toBe(3)
      for (const selector of [`${request} [data-slot="conversation-first-line"]`, `${replyCard} [data-slot="conversation-first-line"]`, `${replyCard} [data-slot="conversation-relation"]`]) {
        const contrast = browser.waitForValue<ContrastSample>(contrastSampleExpression(selector))
        expect(contrast.ratio).toBeGreaterThanOrEqual(4.5)
      }
      const rows = measureRows(3)
      expect(rows.some(row => row.overflow)).toBe(false)
      const targets = rows.flatMap(row => row.targets)
      // Three fold buttons, the two task links of the follow-up and the reply, and the reply's `Re:`
      // jump to its request (hearsay-tools/squawk#5142).
      expect(targets).toHaveLength(6)
      expect(Math.min(...targets)).toBeGreaterThanOrEqual(messageRowTargetFloor(variant.viewport.width))
      // Every kind starts folded: the request, the follow-up and the reply.
      const closed = browser.waitForValue<string[]>(`[...document.querySelectorAll('${toggleOf(card)}')].map(el => el.getAttribute('aria-expanded'))`, value => value.length === 3)
      expect(closed).toEqual(['false', 'false', 'false'])
      // A folded row shows no link to its request or reply.
      expect(browser.count(`${card} ${connector}`)).toBe(0)
      focusWithKeyboard(browser, `${request} [data-slot="conversation-body-toggle"]`)
      browser.press('Enter')
      const expanded = browser.waitForValue<string>(`document.querySelector('${request} [data-slot="conversation-body"]').textContent`, value => value.includes(reqA.text))
      expect(expanded).toContain(reqA.text)
      expect(browser.waitForValue<string>(`document.querySelector('${replyCard} [data-slot="conversation-body-toggle"]').getAttribute('aria-expanded')`)).toBe('false')
      focusWithKeyboard(browser, `${request} [data-slot="conversation-body-toggle"]`)
      browser.press('Space')
      browser.waitForFunction(`document.querySelector('${request} [data-slot="conversation-body-toggle"]').getAttribute('aria-expanded') === 'false'`)
      // After collapsing the request, render and settle the reply row before pointer clicks.
      hoverVisiblePoint(browser, `${replyCard} [data-slot="conversation-body-toggle"]`)
      settleVisual(browser, replyCard)
      revealControl(browser, `${replyCard} [data-slot="conversation-body-toggle"]`)
      browser.click(`${replyCard} [data-slot="conversation-body-toggle"]`)
      expect(browser.waitForValue<string>(`document.querySelector('${replyCard} [data-slot="conversation-body"]').textContent`, value => value.includes(reply.text))).toContain(reply.text)
      settleVisual(browser, replyCard)
      revealControl(browser, `${replyCard} [data-slot="conversation-body-toggle"]`)
      browser.click(`${replyCard} [data-slot="conversation-body-toggle"]`)
      browser.waitForFunction(`document.querySelector('${replyCard} [data-slot="conversation-body-toggle"]').getAttribute('aria-expanded') === 'false'`)
      settleVisual(browser, replyCard)
      browser.screenshot(join(artifacts, `${variant.id}-folded.png`), { viewport: true })
      // The link to the request shows in the unfolded reply. The jump moves focus and leaves the
      // request folded.
      setFold(replyCard, true)
      focusWithKeyboard(browser, `${replyCard} ${connector}`)
      browser.press('Enter')
      waitForFocusedCard(request)
      expect(browser.waitForValue<string>(`document.querySelector('${toggleOf(request)}').getAttribute('aria-expanded')`)).toBe('false')
      setFold(request, true)
      settleVisual(browser, request)
      browser.screenshot(join(artifacts, `${variant.id}-request.png`), { viewport: true })
      focusWithKeyboard(browser, `${request} ${connector}`)
      browser.press('Enter')
      waitForFocusedCard(replyCard)
      settleVisual(browser, replyCard)
      browser.screenshot(join(artifacts, `${variant.id}-reply.png`), { viewport: true })
      revealControl(browser, detailsOf(replyCard))
      browser.click(detailsOf(replyCard))
      browser.waitForFunction(`document.querySelector('${replyCard}').textContent.includes('${reply.id}')`)
    })
  }

  it('collapses both incoming requests and outgoing replies in a replayed worker transcript', () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/tasks/${alpha}?thread=flat`)
    const state = browser.waitForValue<{ direction: string; expanded: string; bodyVisible: boolean; firstLine: string }[]>(`[...document.querySelectorAll('${card}')].map(el => ({
      direction: el.dataset.direction,
      expanded: el.querySelector('[data-slot="conversation-body-toggle"]').getAttribute('aria-expanded'),
      bodyVisible: !!el.querySelector('[data-slot="conversation-text"]'),
      firstLine: el.querySelector('[data-slot="conversation-first-line"] .thread-markdown')?.textContent ?? ''
    }))`, value => value.length === 2)
    expect(state).toEqual([
      { direction: 'inbound', expanded: 'false', bodyVisible: false, firstLine: reqA.text },
      { direction: 'outbound', expanded: 'false', bodyVisible: false, firstLine: reply.text },
    ])
    // A folded request and its folded reply together take at most 130 px of the thread: two rows of
    // two short lines each (hearsay-tools/squawk#5106). A third line in either row would pass it.
    const pair = waitForSettledSample<number>(browser, `(() => {
      const cards = [...document.querySelectorAll('${card}')];
      return cards.at(-1).getBoundingClientRect().bottom - cards[0].getBoundingClientRect().top;
    })()`)
    expect(pair).toBeLessThanOrEqual(130)
  })

  for (const focused of [true, false]) {
    it(`keeps the ${focused ? 'focused' : 'unfocused'} request mounted when scroll precedes measurement`, () => {
      browser.setViewport(1440, 900)
      browser.goto(`${base}/p/${project}/tasks/${large}?thread=virtual`)
      browser.waitForFunction(`document.querySelector('${replyCard}') && !!window.__cezThreadScrollTo`)
      browser.evaluate('window.__cezThreadScrollTo(0)')
      settleVisual(browser, request)
      // Commit the disclosure and scroll in one task. The first frame runs after
      // scroll and before resize delivery; the second sees the measured window.
      const result = browser.evaluate(`(async () => {
        const scroller = document.querySelector('[data-slot="thread-transcript"]');
        const button = document.querySelector('${toggleOf(request)}');
        const row = button.closest('[data-slot="thread-row"]');
        const list = row.parentElement.parentElement;
        const listBefore = list.offsetHeight;
        const before = row.offsetHeight;
        if (${focused}) button.focus({ preventScroll: true });
        button.click();
        await Promise.resolve();
        const growth = row.offsetHeight - before;
        const startedFocused = row.contains(document.activeElement);
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise(requestAnimationFrame);
        const mounted = row.isConnected;
        await new Promise(requestAnimationFrame);
        return { grew: growth > 1000, moved: scroller.scrollTop > 500, startedFocused,
          mounted, measured: list.offsetHeight - listBefore > growth / 2,
          focused: document.activeElement === button };
      })()`)
      // Other rows entering the window can also adjust the total by a few pixels.
      // Once measured, the off-screen row belongs only to focus, not the resize.
      expect(result).toEqual({ grew: true, moved: true, startedFocused: focused, mounted: true, measured: true, focused })
      if (focused) browser.evaluate('document.activeElement.blur()')
      browser.waitForFunction(`!document.querySelector('${request}') && !!document.querySelector('${replyCard}')`)
    })
  }

  it('expands a long body and preserves it across virtual row navigation', () => {
    browser.setViewport(1440, 900)
    browser.goto(`${base}/p/${project}/tasks/${large}?thread=virtual`)
    browser.waitForFunction(`document.querySelector('${replyCard}') !== null && document.querySelector('[data-virtualized="true"]') !== null`)
    expect(browser.count(request)).toBe(0)
    setFold(replyCard, true)
    focusWithKeyboard(browser, `${replyCard} ${connector}`)
    browser.press('Enter')
    waitForFocusedCard(request)
    const top = waitForSettledSample<number>(browser, `document.querySelector('${request}').getBoundingClientRect().top`)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(top).toBeLessThan(500)
    focusWithKeyboard(browser, `${request} [data-slot="conversation-body-toggle"]`)
    const collapsed = virtualRowHeights(request)
    browser.press('Enter')
    const body = browser.waitForValue<{ height: number; text: string; reference: string | null }>(`(() => {
      const body = document.querySelector('${request} [data-slot="conversation-body"]');
      return { height: body.getBoundingClientRect().height, text: body.textContent,
        reference: body.querySelector('a')?.getAttribute('href') ?? null };
    })()`, value => value.text.includes('final line of the request'))
    expect(body.height).toBeGreaterThan(900)
    expect(body.text).toContain('Paragraph 44')
    expect(body.reference).toBe('https://example.com/')
    // Let virtua apply the expanded height before the Tab start scrolls: a scroll first
    // windows the rows with the collapsed height and unmounts this card (hearsay-tools/cezarion#1573).
    waitForVirtualRowMeasured(request, collapsed)
    focusWithKeyboard(browser, `${request} ${connector}`)
    browser.press('Enter')
    waitForFocusedCard(replyCard)
    browser.waitForFunction(`document.querySelector('${request}') === null`)
    focusWithKeyboard(browser, `${replyCard} ${connector}`)
    browser.press('Enter')
    waitForFocusedCard(request)
    expect(browser.waitForValue<string>(`document.querySelector('${request} [data-slot="conversation-body-toggle"]').getAttribute('aria-expanded')`)).toBe('true')
    focusWithKeyboard(browser, `${request} [data-slot="conversation-body-toggle"]`)
    const expanded = virtualRowHeights(request)
    browser.press('Space')
    browser.waitForFunction(`document.querySelector('${request} [data-slot="conversation-body-toggle"]').getAttribute('aria-expanded') === 'false'`)
    // The collapse changes the row height too.
    waitForVirtualRowMeasured(request, expanded)
    // The folded request shows no link to its reply.
    expect(browser.count(`${request} ${connector}`)).toBe(0)
  })
})

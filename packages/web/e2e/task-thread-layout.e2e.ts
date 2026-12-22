import type { ChildProcess } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { visibilitySampleExpression, waitForSettledSample } from './visual-ready'
import { expectEditorFitsViewport } from './session-layout'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { openSessionActivityRow, SESSION_ACTIVITY_SUMMARY } from './session-activity'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { contrastSampleExpression, dismissWithEscape, focusWithKeyboard, type ContrastSample } from './contrast'
import { artifactsDir, LONG_RUN, RUN, RUN_ID, seedThreadDataRoot, STEP_RUN, TYPO_RUNS } from './task-thread-fixture'
// fixture-server starts: 1

/**
 * The task thread's responsive layout in a real browser, against a real cezar: phone reflow, the
 * mobile header, drafts across viewport changes, long metadata, the Session activity card at every
 * width, the responsive session composer and the follow-up pills (hearsay-tools/cezarion#522).
 *
 * The runs and their transcripts come from `task-thread-fixture.ts`. This spec owns its own
 * server, browser session and cleanup, so it passes alone and in any order.
 */

const sessionId = `e2e-thread-layout-${process.pid}`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let bootProject: string

/** A flat route target under this server's own project prefix (multi-project spec, step 3.2):
 *  every project link is scoped. */
const scoped = (path: string) => `/p/${bootProject}${path}`

beforeAll(async () => {
  dataRoot = seedThreadDataRoot('cezar-e2e-thread-layout-', [RUN, LONG_RUN, ...TYPO_RUNS, STEP_RUN])
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  bootProject = await bootProjectId(baseUrl)

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
  browser.goto(`${baseUrl}${scoped(`/tasks/${RUN_ID}`)}`)
  // The thread is async twice over (lazy route chunk, then the SSE replay) — wait for content.
  browser.waitForFunction(`document.querySelectorAll('[data-slot="user-bubble"]').length >= 2`)
}, 120_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

/** Back out of a pushed task screen to the list. Below md the facet tabs replace their history
 *  entry (#621), so one Back is always enough, however many tabs were visited. */
function backToList(): void {
  browser.click('[data-slot="mobile-top-bar"] [data-slot="mobile-back"]')
  browser.waitForFunction(`document.querySelector('[data-slot="task-card"]') !== null`)
}

// #795 review: React disclosure commit precedes the held visibility measurement.
// False is accepted and asserted, including hidden details on a phone.
const settledVisibility = (selector: string) => waitForSettledSample<boolean>(browser, visibilitySampleExpression(selector))


describe('task thread', () => {
  it('reflows at iPhone width with no horizontal overflow', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}${scoped(`/tasks/${RUN_ID}`)}`)
    browser.waitForFunction(`document.querySelectorAll('[data-slot="user-bubble"]').length >= 2`)
    browser.waitForFunction(`document.querySelector('[data-streamdown="code-block"]') !== null`)

    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true)
    // The wide fixture table/code scroll inside their own boxes, not the page.
    expect(
      waitForSettledSample(browser, `(() => {
        const main = document.querySelector('[data-slot="main"]')
        return main.scrollWidth <= main.clientWidth
      })()`),
    ).toBe(true)

    // Phone default: Session activity lives in the header trigger (collapsed), never inside the bottom dock.
    expect(browser.evaluate(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}')?.getAttribute('aria-expanded')`)).toBe('false')
    expect(browser.count('[data-slot="thread-dock"] [data-slot="run-activity-dock"]')).toBe(0)

    browser.screenshot(`${artifactsDir}/thread-mobile.png`)
    browser.setViewport(1440, 900)
  })

  it('mobile header: the action bar folds into the kebab in the top bar, beside the title', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}${scoped(`/tasks/${RUN_ID}`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="run-header"]') !== null`)

    // The desktop action bar is gone (`md:flex`), the kebab is the mobile surface.
    expect(
      browser.evaluate(
        `document.querySelector('[data-slot="run-actions"]')`,
      ),
    ).toBe(null)
    // The pushed screen's top bar carries the kebab and the title (#621); the run header drops its
    // own title row below md, so there is no h1 or pill left in it.
    const bar = waitForSettledSample(browser, `(() => {
      const top = document.querySelector('[data-slot="mobile-top-bar"]')
      const kebab = top?.querySelector('[aria-label="Run actions"]')
      const title = top?.querySelector('[data-slot="mobile-run-title"]')
      // Until Session's chunk mounts, its placeholder holds a "Loading task…" h1.
      if (!kebab || !title || !document.querySelector('[data-route="task-thread"] [data-slot="thread-transcript"]')) return null
      return { kebab: kebab.offsetParent !== null,
        h1: document.querySelector('[data-route="task-thread"] h1') !== null, pill: document.querySelector('[data-slot="run-header"] [data-slot="pill"]') !== null }
    })()`) as { kebab: boolean; h1: boolean; pill: boolean }
    expect(bar).toEqual({ kebab: true, h1: false, pill: false })

    // #737: the title fits the bar, and while renaming the input opens below the bar without
    // covering the title. Rename is an item of the run actions menu (hearsay-tools/squawk#4581),
    // so the bar keeps no pencil.
    const probe = `(() => {
      const top = document.querySelector('[data-slot="mobile-top-bar"] > div')
      const stack = top?.querySelector('[data-slot="mobile-run-title"]')
      const heading = stack?.querySelector('h1')
      const input = document.querySelector('[data-slot="title-input"]')
      if (!top || !stack || !heading) return null
      const box = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height } }
      const t = box(top), s = box(stack), h = box(heading)
      const apart = (a, b) => a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t
      const res = { stackFits: s.t >= t.t && s.b <= t.b, titleVisible: h.w > 0 && h.h > 0 }
      res.pencil = top.querySelector('[aria-label="Rename task"]') !== null
      if (input) { const i = box(input); res.input = { h: Math.round(i.h), belowBar: i.t >= t.b, clearOfTitle: apart(i, h), hitsOk: i.h >= 44, topmost: document.elementFromPoint(i.l + i.w / 2, i.t + i.h / 2) === input } }
      return res
    })()`
    type Probe = { stackFits: boolean; titleVisible: boolean; pencil: boolean
      input?: { h: number; belowBar: boolean; clearOfTitle: boolean; hitsOk: boolean; topmost: boolean } }
    const resting = browser.waitForValue(probe, (v) => v !== null) as Probe
    expect(resting).toMatchObject({ stackFits: true, titleVisible: true, pencil: false })
    browser.click('[data-slot="mobile-top-bar"] [aria-label="Run actions"]')
    // The menu is a bottom sheet (hearsay-tools/squawk#4962): a click reaches its rows once it has slid in.
    browser.waitForFunction(`(() => {
      const sheet = document.querySelector('[data-slot="run-actions-sheet"]')
      if (!sheet?.querySelector('[data-action="rename-task"]') || sheet.getAnimations().some(a => a.playState === 'running')) return false
      return Math.abs(sheet.getBoundingClientRect().bottom - innerHeight) < 1
    })()`)
    browser.click('[data-slot="run-actions-menu"] [data-action="rename-task"]')
    // The popover animates in (zoom/slide): sample only once the geometry has held still.
    const editing = browser.waitForStable<Probe | null>(probe, { holdMs: 400, matcher: (v) => v?.input !== undefined }) as Probe
    expect(editing).toMatchObject({ stackFits: true, titleVisible: true, input: { belowBar: true, clearOfTitle: true, hitsOk: true, topmost: true } })
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector('[data-slot="title-input"]') === null`)

    browser.screenshot(`${artifactsDir}/thread-header-mobile.png`)
    browser.setViewport(1440, 900)
  })

  it('phone actions preserve a selected draft and documents across viewport changes', () => {
    browser.setViewport(360, 640)
    browser.goto(`${baseUrl}${scoped(`/tasks/${RUN_ID}`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="session-controls"]') !== null`)
    const input = '[aria-label="Reply to the agent"]'
    browser.fill(input, 'first line\nsecond line\nthird line')
    browser.evaluate(`(() => {
      const el = document.querySelector('${input}'); window.__phoneTextarea = el; el.setSelectionRange(2, 8);
      const files = new DataTransfer();
      for (const [name, type] of [['notes.pdf','application/pdf'], ['notes.txt','text/plain'], ['notes.md','text/markdown']]) files.items.add(new File(['notes'], name, {type}));
      el.dispatchEvent(new ClipboardEvent('paste', {bubbles:true, clipboardData: files}));
    })()`)
    browser.waitForFunction(`document.querySelectorAll('[data-slot="composer-thumbs"] button').length === 3`)
    expect(waitForSettledSample(browser, `document.querySelector('${input}').getBoundingClientRect().height`)).toBeGreaterThan(44)
    expect(settledVisibility('[data-slot="follow-up-engine"]')).toBe(true)
    expect(waitForSettledSample(browser, `[...document.querySelectorAll('[data-slot="follow-up-engine"] button')].every(el => {const r=el.getBoundingClientRect(); return r.width >=44 && r.height >=44})`)).toBe(true)
    // `click` brings the trigger into view itself; a scroll here would also leave the saved
    // textarea handle unproven.
    browser.click('[aria-label="Run actions"]')
    // The phone menu is a bottom sheet: Escape counts only once it has slid in.
    browser.waitForFunction(`(() => {
      const sheet = document.querySelector('[data-slot="run-actions-sheet"]')
      if (!sheet?.querySelector('[data-slot="run-actions-menu"]') || sheet.getAnimations().some(a => a.playState === 'running')) return false
      return Math.abs(sheet.getBoundingClientRect().bottom - innerHeight) < 1
    })()`)
    dismissWithEscape(browser, { content: '[data-slot="run-actions-menu"]', focus: '[aria-label="Run actions"]' })
    const kept = browser.waitForValue(`(() => { const el = document.querySelector('${input}'); return [el === window.__phoneTextarea, el.value, el.selectionStart, el.selectionEnd] })()`)
    expect(kept).toEqual([true, 'first line\nsecond line\nthird line', 2, 8])
    expect(browser.count('[data-slot="composer-thumbs"] button')).toBe(3)
    expect(settledVisibility('[aria-label="Attach files"]')).toBe(true)
    expect(settledVisibility('[aria-label="Send"]')).toBe(true)
    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= innerWidth`)).toBe(true)
    for (const control of [SESSION_ACTIVITY_SUMMARY, '[aria-label="Run actions"]']) {
      expect(waitForSettledSample(browser, `(() => { const r = document.querySelector('${control}').getBoundingClientRect(); return r.width >= 44 && r.height >= 44 })()`)).toBe(true)
    }
    // At the start of the transcript, the header and bottom dock still leave reading space.
    browser.evaluate(`document.querySelector('[data-slot="thread-transcript"]').scrollTop = 0`)
    const room = waitForSettledSample(browser, `(() => {
      const transcript = document.querySelector('[data-slot="thread-transcript"]');
      const header = document.querySelector('[data-slot="run-header"]').getBoundingClientRect();
      const dock = document.querySelector('[data-slot="thread-dock"]').getBoundingClientRect();
      return { height: dock.top - header.bottom, scrollable: transcript.scrollHeight > transcript.clientHeight };
    })()`) as { height: number; scrollable: boolean }
    expect(room.scrollable).toBe(true)
    expect(room.height).toBeGreaterThanOrEqual(120)
    browser.evaluate(`document.documentElement.classList.add('light')`)
    browser.screenshot(`${artifactsDir}/phone-reading-light.png`, { viewport: true })
    browser.setViewport(1440, 900)
    // Desktop gets the one status pill back (hearsay-tools/cezarion#1333).
    expect(settledVisibility('[data-slot="run-header"] [data-slot="pill"]')).toBe(true)
    expect(settledVisibility('[data-slot="follow-up-engine"]')).toBe(true)
    browser.evaluate(`(() => { const transcript = document.querySelector('[data-slot="thread-transcript"]'); transcript.scrollTop = transcript.scrollHeight })()`)
    const headerInMain = waitForSettledSample(browser, `(() => {
      const header = document.querySelector('[data-slot="run-header"]').getBoundingClientRect();
      const main = document.querySelector('[data-slot="main"]').getBoundingClientRect();
      return { top: header.top >= main.top - 1, bottom: header.bottom <= main.bottom + 1 };
    })()`)
    expect(headerInMain).toEqual({ top: true, bottom: true })
    browser.setViewport(360, 640)
    expect(settledVisibility('[data-slot="follow-up-engine"]')).toBe(true)
    expect(browser.evaluate(`document.querySelector('${input}').value`)).toBe('first line\nsecond line\nthird line')
  })

  it('keeps long metadata inside a phone viewport across task tabs and run switches', () => {
    browser.setViewport(360, 640)
    browser.goto(`${baseUrl}${scoped('/finished')}`)
    browser.waitForFunction(`document.querySelector('[data-slot="task-card"][data-run-id="${LONG_RUN.id}"] a[href]') !== null`)
    browser.click(`[data-slot="task-card"][data-run-id="${LONG_RUN.id}"] a[href]`)
    browser.waitForFunction(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}') !== null`)
    expect(browser.count('[data-slot="run-activity-plan"]')).toBe(0)
    // The long branch and worktree path live in the Session activity card (hearsay-tools/cezarion#1333).
    openSessionActivityRow(browser, 'workspace')
    openSessionActivityRow(browser, 'usage')
    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= innerWidth`)).toBe(true)
    // Measured as painted: a span inside a `truncate` row is wider than the row, and its
    // overflow-clipping ancestor decides where it stops on screen.
    expect(waitForSettledSample(browser, `[...document.querySelectorAll('[data-slot="run-header"] *, [data-slot="run-activity-dock"] *')].filter(el => {
      let right = el.getBoundingClientRect().right
      for (let a = el.parentElement; a; a = a.parentElement) if (getComputedStyle(a).overflowX !== 'visible') right = Math.min(right, a.getBoundingClientRect().right)
      return right > innerWidth
    }).map(el => ({slot:el.dataset.slot, text:el.textContent?.slice(0,60), width:el.getBoundingClientRect().width}))`)).toEqual([])
    // #251: one defined account is not a choice — the lone login never joins the agent lines.
    const agent = browser.text('[data-slot="agent-details"]')
    expect(agent).toContain('high')
    expect(agent).not.toContain('Account')
    for (const tab of ['changes', 'commits', 'files', '']) {
      const tabSelector = `[data-slot="run-tabs"] a[href="${scoped(`/tasks/${LONG_RUN.id}${tab ? '/' + tab : ''}`)}"]`
      browser.evaluate(`document.querySelector('${tabSelector}').scrollIntoView({block: 'start'})`)
      browser.evaluate(`document.querySelector('${tabSelector}').focus()`)
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('[data-slot="run-tabs"] a[aria-current="page"]')?.getAttribute('href') === '${scoped(`/tasks/${LONG_RUN.id}${tab ? '/' + tab : ''}`)}'`)
      browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop = 0`)
      expect(settledVisibility('[aria-label="Run actions"]')).toBe(true)
      expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= innerWidth`)).toBe(true)
    }
    // Back on Session, opening Activity remembers which sections were expanded for this run.
    browser.click(SESSION_ACTIVITY_SUMMARY)
    expect(browser.waitForValue(`document.querySelector('[data-slot="run-activity-workspace"] > button')?.getAttribute('aria-expanded') ?? null`)).toBe('true')
    dismissWithEscape(browser, { content: '[data-slot="run-activity-popover"]', focus: SESSION_ACTIVITY_SUMMARY })
    // Switching runs resets the header Activity popover to closed on every run.
    for (const id of [RUN_ID, LONG_RUN.id]) {
      backToList()
      const link = `[data-slot="task-card"][data-run-id="${id}"] a[href]`
      browser.waitForFunction(`document.querySelector('${link}') !== null`)
      browser.evaluate(`document.querySelector('${link}').scrollIntoView({ block: 'center' })`)
      browser.evaluate(`document.querySelector('${link}').focus()`)
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('[data-route="task-thread"][data-run-id="${id}"] ${SESSION_ACTIVITY_SUMMARY}') !== null`)
      expect(browser.waitForValue(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}')?.getAttribute('aria-expanded') ?? null`)).toBe('false')
      expect(settledVisibility('[data-slot="session-controls"]')).toBe(true)
    }
    // A phone folds the pickers into the engine summary (hearsay-tools/squawk#4583): open it first.
    browser.click('[data-slot="follow-up-engine-summary"]')
    browser.waitForFunction(`document.querySelector('[data-slot="follow-up-model-pill"]') !== null`)
    expect(waitForSettledSample(browser, `(() => { const el = document.querySelector('[data-slot="follow-up-model-pill"]'); return el.scrollHeight <= el.clientHeight })()`)).toBe(true)
    expect(waitForSettledSample(browser, `(() => { const el = document.querySelector('[data-slot="main"]'); return el.scrollWidth <= el.clientWidth })()`)).toBe(true)
    browser.setReducedMotion()
    expect(browser.evaluate(`matchMedia('(prefers-reduced-motion: reduce)').matches`)).toBe(true)
    expect(browser.evaluate(`getComputedStyle(document.querySelector('${SESSION_ACTIVITY_SUMMARY} > svg:last-child')).transitionProperty`)).toBe('none')
    browser.click(SESSION_ACTIVITY_SUMMARY)
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-usage"] > button') !== null`)
    expect(browser.evaluate(`getComputedStyle(document.querySelector('[data-slot="run-activity-usage"] > button > [data-slot="disclosure-chevron"]')).transitionDuration`)).toBe('0s')
    dismissWithEscape(browser, { content: '[data-slot="run-activity-popover"]', focus: SESSION_ACTIVITY_SUMMARY })
    expect(browser.waitForValue(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}')?.getAttribute('aria-expanded') ?? null`)).toBe('false')
    browser.evaluate(`document.documentElement.classList.remove('light')`)
    browser.screenshot(`${artifactsDir}/phone-long-details-dark.png`, { viewport: true })
    browser.setViewport(1440, 900)
  })

  // hearsay-tools/squawk#4374: Session activity lives in the header trigger, a popover at every
  // width (hearsay-tools/squawk#4726), so opening it never reshapes the composer or transcript.
  it.each([[320, 640], [360, 640], [390, 844], [1280, 900]] as const)('Session activity fits %ipx closed and open without shifting composer or transcript', (width, height) => {
    browser.setViewport(width, height)
    browser.goto(`${baseUrl}${scoped(`/tasks/${LONG_RUN.id}`)}`)
    const threadComposer = '[data-route="task-thread"] [data-slot="composer"]'
    browser.waitForFunction(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}') !== null && document.querySelector('${threadComposer}') !== null && document.querySelector('[data-slot="thread-rows"]') !== null`)
    const boxOf = `((sel) => { const r = document.querySelector(sel)?.getBoundingClientRect(); return r ? { left: Math.round(r.left), width: Math.round(r.width) } : null })`
    const closed = waitForSettledSample<{ overflow: number; triggerHeight: number; composer: { left: number; width: number }; transcript: { left: number; width: number } | null }>(browser, `(() => {
      const trigger = document.querySelector('${SESSION_ACTIVITY_SUMMARY}')
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        triggerHeight: Math.round(trigger.getBoundingClientRect().height),
        composer: ${boxOf}('${threadComposer}'),
        transcript: ${boxOf}('[data-slot="thread-rows"]'),
      }
    })()`)
    expect(closed.overflow).toBeLessThanOrEqual(0)
    if (width < 768) expect(closed.triggerHeight).toBeGreaterThanOrEqual(44)
    openSessionActivityRow(browser, 'workspace')
    openSessionActivityRow(browser, 'usage')
    openSessionActivityRow(browser, 'workflow')
    const opened = waitForSettledSample<{ overflow: number; small: string[]; composer: { left: number; width: number }; transcript: { left: number; width: number } | null }>(browser, `(() => {
      const card = document.querySelector('[data-slot="run-activity-dock"]')
      const small = [...card.querySelectorAll('button, a')].filter(el => el.getClientRects().length && el.getBoundingClientRect().height < 44)
        .map(el => (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40))
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        small,
        composer: ${boxOf}('${threadComposer}'),
        transcript: ${boxOf}('[data-slot="thread-rows"]'),
      }
    })()`)
    expect(opened.overflow).toBeLessThanOrEqual(0)
    if (width < 768) expect(opened.small).toEqual([])
    expect(opened.composer).toEqual(closed.composer)
    expect(opened.transcript).toEqual(closed.transcript)
    browser.screenshot(`${artifactsDir}/session-activity-${width}.png`, { viewport: true })
    browser.setViewport(1440, 900)
  })

  it.each([[320, 640, 'light'], [320, 640, 'dark'], [1280, 900, 'light'], [1280, 900, 'dark']] as const)(
    'header Activity trigger names the active step at %ipx / %s and opens from the keyboard', (width, height, theme) => {
      browser.setViewport(width, height)
      browser.goto(`${baseUrl}${scoped(`/tasks/${STEP_RUN.id}`)}`)
      browser.waitForFunction(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}') !== null`)
      browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
      const trigger = waitForSettledSample<{ overflow: number; label: string; status: string }>(browser, `(() => {
        const el = document.querySelector('${SESSION_ACTIVITY_SUMMARY}')
        return {
          overflow: document.documentElement.scrollWidth - innerWidth,
          label: el.getAttribute('aria-label') ?? '',
          status: el.querySelector('[data-slot="run-activity-status-label"]')?.textContent ?? '',
        }
      })()`)
      expect(trigger.overflow).toBeLessThanOrEqual(0)
      expect(trigger.status.length).toBeGreaterThan(0)
      expect(trigger.label).toContain('Verify the change against every acceptance criterion in the ticket')

      focusWithKeyboard(browser, SESSION_ACTIVITY_SUMMARY)
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}')?.getAttribute('aria-expanded') === 'true'`)
      dismissWithEscape(browser, { content: '[data-slot="run-activity-popover"]', focus: SESSION_ACTIVITY_SUMMARY })
      browser.waitForFunction(`document.querySelector('${SESSION_ACTIVITY_SUMMARY}')?.getAttribute('aria-expanded') === 'false'`)
      browser.evaluate(`document.documentElement.classList.remove('dark'); document.documentElement.classList.add('light')`)
      browser.setViewport(1440, 900)
    })

  // The title takes the width of its text first; the trigger shows the facts that fit in the
  // rest. One page, resized: a fact that left comes back without a navigation or a render.
  it('the desktop title takes its width before the Activity trigger, which drops and restores its facts', () => {
    type Sample = { titleLines: number; shown: string[]; hidden: string[]; status: string; sameRow: boolean; switchInTabs: boolean; overflow: number }
    const sample = (width: number) => {
      browser.setViewport(width, 900)
      return waitForSettledSample<Sample>(browser, `(() => {
        const row = document.querySelector('[data-slot="run-title-row"]')
        const h1 = row?.querySelector('h1')
        const trigger = row?.querySelector('[data-slot="run-activity-trigger"]')
        if (!h1 || !trigger || innerWidth !== ${width}) return null
        const facts = hidden => [...trigger.querySelectorAll('[data-summary-item][data-hidden="' + hidden + '"]')].map(el => el.dataset.summaryItem)
        const title = h1.getBoundingClientRect(), box = trigger.getBoundingClientRect()
        return {
          titleLines: Math.round(title.height / parseFloat(getComputedStyle(h1).lineHeight)),
          shown: facts(false), hidden: facts(true),
          status: trigger.querySelector('[data-slot="run-activity-status-label"]')?.textContent ?? '',
          sameRow: box.top < title.bottom && box.bottom > title.top,
          switchInTabs: !row.querySelector('[data-slot="side-pane-switch"]') && !!document.querySelector('[data-slot="run-tabs"] > [data-slot="run-tab-actions"] > [data-slot="side-pane-switch"]'),
          overflow: document.documentElement.scrollWidth - innerWidth,
        }
      })()`)
    }
    browser.setViewport(1920, 900)
    browser.goto(`${baseUrl}${scoped(`/tasks/${STEP_RUN.id}`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="run-activity-trigger"]') !== null`)
    // 40px steps, not fixed widths per state: the width where a fact leaves follows the font.
    const widths = Array.from({ length: 13 }, (_, index) => 1920 - index * 40)
    const samples = widths.map(sample)
    const whole = { status: 'Needs review', sameRow: true, switchInTabs: true, overflow: 0 }
    expect(samples[0]).toEqual({ ...whole, titleLines: 1, shown: ['step', 'cost'], hidden: [] })
    for (const each of samples) {
      expect(each).toMatchObject(whole)
      // The step leaves before the cost, and the title wraps only after every fact has left.
      expect([['step', 'cost'], ['cost'], []]).toContainEqual(each.shown)
      if (each.titleLines > 1) expect(each.shown).toEqual([])
    }
    expect(samples.some(each => each.titleLines === 1 && each.hidden.includes('step'))).toBe(true)
    // At 1440 px every fact has left. The title keeps one line there: the side-pane switch sits at
    // the end of the tab row, not beside the title (hearsay-tools/squawk#4665, hearsay-tools/squawk#4695).
    expect(samples.at(-1)).toEqual({ ...whole, titleLines: 1, shown: [], hidden: ['step', 'cost'] })
    // A narrower page never shows more facts.
    const counts = samples.map(each => each.shown.length)
    expect(counts).toEqual([...counts].sort((a, b) => b - a))
    expect(sample(1920)).toEqual(samples[0])
    browser.setViewport(1440, 900)
  })
})

type LayoutRect = { left: number; right: number; top: number; bottom: number; width: number; height: number }
type SessionLayout = {
  controls: Record<'runner' | 'model' | 'effort' | 'attach' | 'dictation' | 'continue', LayoutRect & { hit: boolean }>
  /** Archive sits in the desktop header's fixed slot on every tab; phones keep it in the kebab. */
  headerArchive: (LayoutRect & { hit: boolean; text: string }) | null
  composerArchive: boolean
  modelChrome: Record<'icon' | 'label' | 'chevron', LayoutRect>
  group: LayoutRect
  editor: LayoutRect
  viewportHeight: number
  textarea: LayoutRect
  documentOverflow: boolean
  mainOverflow: boolean
  modelText: string
  modelTruncated: boolean
  bottomGap: number
}

const sessionLayoutExpression = `(() => {
  const editor = document.querySelector('[data-slot="composer-editor"]')
  if (!editor || !editor.checkVisibility({ contentVisibilityAuto: true })) return null
  const select = (selector) => {
    const el = document.querySelector(selector)
    if (!el) return null
    const r = el.getBoundingClientRect()
    const under = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, hit: !!under && el.contains(under) }
  }
  const controls = {
    runner: select('[data-slot="session-controls"] [aria-label^="Runner · "]'),
    model: select('[data-slot="follow-up-model-pill"]'),
    effort: select('[data-slot="follow-up-effort-pill"]'),
    attach: select('[data-slot="composer"] [aria-label="Attach files"]'),
    dictation: select('[data-slot="composer"] [aria-label="Start dictation"]'),
    continue: select('[data-slot="composer-actions"] [aria-label="Continue"]'),
  }
  if (Object.values(controls).some(value => !value)) return null
  const archive = document.querySelector('[data-slot="run-header"] [aria-label="Archive task"]')
  const headerArchive = archive ? { ...select('[data-slot="run-header"] [aria-label="Archive task"]'),
    text: [...archive.querySelectorAll('span')].filter(span => { const r = span.getBoundingClientRect(); return r.width > 1 && r.height > 1 }).map(span => span.textContent).join('').trim() } : null
  const modelChrome = {
    icon: select('[data-slot="follow-up-model-pill"] > svg:first-child'),
    label: select('[data-slot="follow-up-model-pill"] > span'),
    chevron: select('[data-slot="follow-up-model-pill"] > svg:last-child'),
  }
  if (Object.values(modelChrome).some(value => !value)) return null
  const label = document.querySelector('[data-slot="follow-up-model-pill"] [data-slot="picker-label"]')
  const main = document.querySelector('[data-slot="main"]')
  const group = select('[data-slot="session-controls"]')
  const editorRect = select('[data-slot="composer-editor"]')
  const textarea = select('[data-slot="composer"] textarea')
  return {
    controls, modelChrome, group, editor: editorRect, viewportHeight: innerHeight, textarea, headerArchive,
    composerArchive: document.querySelector('[data-slot="composer"] [aria-label="Archive task"]') !== null,
    documentOverflow: document.documentElement.scrollWidth > innerWidth + 1,
    mainOverflow: main.scrollWidth > main.clientWidth + 1,
    modelText: label?.textContent ?? '',
    modelTruncated: !!label && getComputedStyle(label).textOverflow === 'ellipsis' && label.scrollWidth > label.clientWidth + 1,
    bottomGap: editorRect.bottom - Math.max(controls.attach.bottom, controls.dictation.bottom, controls.continue.bottom),
  }
})()`

function overlaps(a: LayoutRect, b: LayoutRect): boolean {
  return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
    && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
}

function expectUsableSessionControls(facts: SessionLayout, width: number, height: number): void {
  const { runner, model, effort, attach, dictation, continue: submit } = facts.controls
  expect(Math.min(attach.top, dictation.top, submit.top)).toBeGreaterThanOrEqual(Math.max(runner.bottom, model.bottom, effort.bottom) - 1)
  // Composer controls share the default Button height: 36px from 48rem up, 44px below
  // (Button sizes in components/ui/button.tsx).
  const minTarget = width < 768 ? 44 : 36
  for (const [name, rect] of Object.entries(facts.controls)) {
    expect(rect.width, `${name} width`).toBeGreaterThanOrEqual(minTarget)
    expect(rect.height, `${name} height`).toBeGreaterThanOrEqual(minTarget)
    expect(rect.left, `${name} left edge`).toBeGreaterThanOrEqual(-1)
    expect(rect.right, `${name} right edge`).toBeLessThanOrEqual(width + 1)
    expect(rect.top, `${name} top edge`).toBeGreaterThanOrEqual(-1)
    expect(rect.bottom, `${name} bottom edge`).toBeLessThanOrEqual(height + 1)
    expect(rect.hit, `${name} center hit`).toBe(true)
  }
  const entries = Object.entries(facts.controls)
  for (const [i, [firstName, firstRect]] of entries.entries()) {
    for (const [secondName, secondRect] of entries.slice(i + 1)) {
      expect(overlaps(firstRect, secondRect), `${firstName} overlaps ${secondName}`).toBe(false)
    }
  }
  for (const [name, rect] of Object.entries(facts.modelChrome)) {
    expect(rect.left, `Model ${name} left edge`).toBeGreaterThanOrEqual(model.left - 1)
    expect(rect.right, `Model ${name} right edge`).toBeLessThanOrEqual(model.right + 1)
  }
  expect(facts.modelChrome.label.width, 'Model label remains visible').toBeGreaterThan(0)
  expect(overlaps(facts.modelChrome.icon, facts.modelChrome.label), 'Model icon overlaps label').toBe(false)
  expect(overlaps(facts.modelChrome.label, facts.modelChrome.chevron), 'Model label overlaps chevron').toBe(false)
  expect(overlaps(facts.modelChrome.icon, facts.modelChrome.chevron), 'Model icons overlap').toBe(false)
  expect(facts.textarea.left).toBeGreaterThanOrEqual(facts.editor.left - 1)
  expect(facts.textarea.right).toBeLessThanOrEqual(facts.editor.right + 1)
  expect(facts.editor.left).toBeGreaterThanOrEqual(-1)
  expect(facts.editor.right).toBeLessThanOrEqual(width + 1)
  expect(facts.documentOverflow).toBe(false)
  expect(facts.mainOverflow).toBe(false)
}

function expectUsableHeaderArchive(facts: SessionLayout, width: number): void {
  const archive = facts.headerArchive
  expect(archive, 'desktop header carries Archive').not.toBeNull()
  if (!archive) return
  expect(archive.text).toContain('Archive task')
  // The desktop header's default Button: 36px (Button sizes in components/ui/button.tsx).
  expect(archive.width).toBeGreaterThanOrEqual(36)
  expect(archive.height).toBeGreaterThanOrEqual(36)
  expect(archive.left).toBeGreaterThanOrEqual(-1)
  expect(archive.right).toBeLessThanOrEqual(width + 1)
  expect(archive.top).toBeGreaterThanOrEqual(-1)
  expect(archive.hit, 'header Archive center hit').toBe(true)
}

// #478/#460: real fixture values and real browser geometry, including the narrow action collision.
/** A phone folds the engine pickers into one summary line (hearsay-tools/squawk#4583): open it there. */
function openPhoneEnginePickers() {
  browser.waitForFunction(`document.querySelector('[data-slot="follow-up-engine"]') !== null`)
  if (browser.count('[data-slot="follow-up-engine-summary"]') > 0) browser.click('[data-slot="follow-up-engine-summary"]')
}

describe('responsive session composer', () => {
  it.each([
    { width: 360, height: 640 }, { width: 390, height: 844 },
    { width: 768, height: 900 }, { width: 800, height: 900 }, { width: 1440, height: 900 },
  ].flatMap(size => ['light', 'dark'].map(theme => ({ ...size, theme }))))('keeps settings and actions usable at $width×$height / $theme', ({ width, height, theme }) => {
    browser.setViewport(width, height)
    browser.goto(`${baseUrl}${scoped(`/tasks/${LONG_RUN.id}`)}`)
    openPhoneEnginePickers()
    browser.waitForFunction(`document.querySelector('[data-slot="follow-up-model-pill"]')?.textContent?.includes('${LONG_RUN.model}') === true && !!document.querySelector('[data-slot="composer-actions"] [aria-label="Continue"]')`)
    browser.evaluate(`document.documentElement.style.setProperty('--default-transition-duration', '0s'); document.documentElement.classList.toggle('light', ${theme === 'light'}); document.querySelector('[data-slot="composer-editor"]').scrollIntoView({block:'end'})`)
    const facts = waitForSettledSample(browser, sessionLayoutExpression) as SessionLayout
    expectEditorFitsViewport(facts)
    if (width === 360) {
      const actions = [facts.controls.attach, facts.controls.dictation, facts.controls.continue]
      for (const [i, action] of actions.entries()) {
        expect(action.hit, `action ${i} center hit`).toBe(true)
        for (const [offset, other] of actions.slice(i + 1).entries()) {
          expect(overlaps(action, other), `actions ${i} and ${i + offset + 1} overlap`).toBe(false)
        }
      }
    }
    const { runner, model, effort } = facts.controls

    // The fixture must reach the pill, not silently resolve to the automatic model.
    expect(facts.modelText).toContain(LONG_RUN.model)
    expect(facts.group.left).toBeGreaterThanOrEqual(facts.editor.left - 1)
    expect(facts.group.right).toBeLessThanOrEqual(facts.editor.right + 1)
    if (width >= 768) {
      expect(Math.max(runner.top, model.top, effort.top) - Math.min(runner.top, model.top, effort.top)).toBeLessThanOrEqual(2)
      expect(runner.right).toBeLessThan(model.left)
      expect(model.right).toBeLessThan(effort.left)
      if (width >= 1024) {
        expect(model.width).toBeGreaterThan(runner.width)
        expect(model.width).toBeGreaterThan(effort.width)
      } else {
        expect(facts.modelTruncated).toBe(true)
      }
      expectUsableHeaderArchive(facts, width)
    } else {
      expect(Math.abs(runner.top - effort.top)).toBeLessThanOrEqual(2)
      expect(model.top).toBeGreaterThanOrEqual(Math.max(runner.bottom, effort.bottom) - 1)
      expect(facts.modelTruncated).toBe(true)
      expect(facts.headerArchive, 'phones keep Archive in the run actions menu').toBeNull()
    }
    expectUsableSessionControls(facts, width, height)
    expect(facts.bottomGap).toBeGreaterThanOrEqual(0)
    expect(facts.bottomGap).toBeLessThanOrEqual(20)
    expect(facts.composerArchive, 'the composer offers no Archive of its own').toBe(false)

    // WCAG AA: small text 4.5:1; meaningful icons 3:1, sampled over their painted surfaces.
    const textTargets: Array<[string, string]> = [
      ['Runner value', '[data-slot="session-controls"] [aria-label^="Runner · "]'],
      ['Runner label', '[data-slot="session-controls"] [aria-label^="Runner · "] [data-slot="picker-label"] > span'],
      ['Model value', '[data-slot="follow-up-model-pill"]'],
      ['Model label', '[data-slot="follow-up-model-pill"] [data-slot="picker-label"] > span'],
      ['Effort value', '[data-slot="follow-up-effort-pill"]'],
      ['Effort label', '[data-slot="follow-up-effort-pill"] [data-slot="picker-label"] > span'],
      ['Send', '[data-slot="composer-actions"] [aria-label="Continue"]'],
    ]
    if (width >= 768) textTargets.push(['Archive task', '[data-slot="run-header"] [aria-label="Archive task"]'])
    const textSamples: Array<{ target: string } & ContrastSample> = []
    for (const [name, selector] of textTargets) {
      if (name.endsWith(' label') && browser.count(selector) === 0) continue
      const sample = browser.evaluate(contrastSampleExpression(selector)) as ContrastSample
      textSamples.push({ target: name, ...sample })
      expect(sample.ratio, `${theme} ${width}px ${name} text contrast`).toBeGreaterThanOrEqual(4.5)
    }
    const iconTargets: Array<[string, string]> = [
      ['Runner', '[data-slot="session-controls"] [aria-label^="Runner · "] svg:first-child'],
      ['Model', '[data-slot="follow-up-model-pill"] svg:first-child'],
      ['Effort', '[data-slot="follow-up-effort-pill"] svg:first-child'],
      ['Attach files', '[data-slot="composer"] [aria-label="Attach files"] svg'],
      ['Start dictation', '[data-slot="composer"] [aria-label="Start dictation"] svg'],
      ['Send', '[data-slot="composer-actions"] [aria-label="Continue"] svg'],
    ]
    if (width >= 768) iconTargets.push(['Archive task', '[data-slot="run-header"] [aria-label="Archive task"] svg'])
    const iconSamples: Array<{ target: string } & ContrastSample> = []
    for (const [name, selector] of iconTargets) {
      const sample = browser.evaluate(contrastSampleExpression(selector)) as ContrastSample
      iconSamples.push({ target: name, ...sample })
      expect(sample.ratio, `${theme} ${width}px ${name} icon contrast`).toBeGreaterThanOrEqual(3)
    }
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(join(artifactsDir, `responsive-session-contrast-${width}-${theme}.json`), JSON.stringify({
      viewport: { width, height }, theme,
      minimumTextRatio: Math.min(...textSamples.map(({ ratio }) => ratio)),
      minimumIconRatio: Math.min(...iconSamples.map(({ ratio }) => ratio)),
      textSamples, iconSamples,
    }, null, 2))

    browser.fill('[data-slot="composer"] textarea', 'Keep these follow-up instructions')
    // Send enables only once the composer's own state holds a draft (no host allows an empty send).
    browser.waitForFunction(`document.querySelector('[data-slot="composer-submit-row"] button[aria-label="Send"]')?.disabled === false`)
    const draft = browser.waitForValue(`document.querySelector('[data-slot="composer"] textarea')?.value === 'Keep these follow-up instructions' ? document.querySelector('[data-slot="composer"] textarea').value : null`)
    expect(draft).toBe('Keep these follow-up instructions')
    const sendLabel = browser.waitForValue(`document.querySelector('[data-slot="composer-submit-row"]')?.textContent?.includes('Send') ? document.querySelector('[data-slot="composer-submit-row"]').textContent : null`)
    expect(sendLabel).toContain('Send')
    browser.screenshot(`${artifactsDir}/responsive-session-${width}-${theme}.png`, { viewport: true })
    browser.evaluate(`document.querySelector('[aria-label="Run actions"]').scrollIntoView({block:'center'})`)
    browser.click('[aria-label="Run actions"]')
    const menu = browser.waitForValue<string>(`document.querySelector('[data-slot="run-actions-menu"]')?.textContent?.includes('Pin task') ? document.querySelector('[data-slot="run-actions-menu"]').textContent : null`)
    // Exactly one Archive per screen: the phone kebab carries it, the desktop header slot does otherwise.
    if (width >= 768) expect(menu).not.toContain('Archive task')
    else expect(menu).toContain('Archive task')
    dismissWithEscape(browser, { content: '[data-slot="run-actions-menu"]', focus: '[aria-label="Run actions"]' })
    const preservedDraft = browser.waitForValue(`document.querySelector('[data-slot="composer"] textarea')?.value`)
    expect(preservedDraft).toBe('Keep these follow-up instructions')
  }, 90_000)

  it('keeps the composer usable at 800px after widening the sidebar through its resize handle', () => {
    // 800px of session column: the project rail (#618) takes 60px of the viewport from `md` up.
    const viewport = 800 + 60
    browser.setViewport(viewport, 900)
    browser.goto(`${baseUrl}${scoped(`/tasks/${LONG_RUN.id}`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="follow-up-model-pill"]')?.textContent?.includes('${LONG_RUN.model}') === true && !!document.querySelector('[data-slot="sidebar-resize-handle"]')`)
    const sidebarWidth = () => waitForSettledSample(browser, `document.querySelector('[data-slot="sidebar"]').getBoundingClientRect().width`) as number
    const handlePoint = () => waitForSettledSample(browser, `(() => {
      const r = document.querySelector('[data-slot="sidebar-resize-handle"]')?.getBoundingClientRect()
      return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null
    })()`) as { x: number; y: number }
    expect(sidebarWidth()).toBe(264)
    const start = handlePoint()
    browser.dragTo(start, { x: start.x + 156, y: start.y })
    browser.waitForFunction(`document.querySelector('[data-slot="sidebar"]').getBoundingClientRect().width === 420`)
    try {
      browser.evaluate(`document.querySelector('[data-slot="composer-editor"]').scrollIntoView({block:'end'})`)
      const facts = waitForSettledSample(browser, sessionLayoutExpression) as SessionLayout
      expectEditorFitsViewport(facts)
      const { runner, model, effort } = facts.controls
      expect(facts.modelText).toContain(LONG_RUN.model)
      expect(Math.max(runner.top, model.top, effort.top) - Math.min(runner.top, model.top, effort.top)).toBeLessThanOrEqual(2)
      expect(runner.right).toBeLessThan(model.left)
      expect(model.right).toBeLessThan(effort.left)
      expect(facts.group.left).toBeGreaterThanOrEqual(facts.editor.left - 1)
      expect(facts.group.right).toBeLessThanOrEqual(facts.editor.right + 1)
      expectUsableSessionControls(facts, viewport, 900)
      expectUsableHeaderArchive(facts, viewport)
      browser.screenshot(`${artifactsDir}/responsive-session-800-wide-sidebar.png`, { viewport: true })
    } finally {
      const end = handlePoint()
      browser.dragTo(end, { x: end.x - 156, y: end.y })
      browser.waitForFunction(`document.querySelector('[data-slot="sidebar"]').getBoundingClientRect().width === 264`)
    }
  }, 90_000)

  it('keeps Runner, Model and Effort together while dictation is recording', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}${scoped(`/tasks/${LONG_RUN.id}`)}`)
    // A phone shows the engine as its folded summary line, which names all three values.
    browser.waitForFunction(`document.querySelector('[data-slot="follow-up-engine-summary"]')?.textContent?.includes('${LONG_RUN.model}') === true`)
    browser.evaluate(`(() => {
      class FakeRecognition { start() {} stop() {} abort() {} }
      window.SpeechRecognition = FakeRecognition
      window.webkitSpeechRecognition = FakeRecognition
      document.querySelector('[data-slot="composer-editor"]').scrollIntoView({block:'end'})
      return true
    })()`)
    browser.click('[aria-label="Start dictation"]')
    const recording = browser.waitForValue(`(() => {
      const overlay = document.querySelector('[data-slot="dictation-overlay"]')
      const groups = [...document.querySelectorAll('[data-slot="composer"] [data-slot="session-controls"]')]
      if (!overlay || groups.length !== 1) return null
      const group = document.querySelector('[data-slot="composer"] [data-slot="session-controls"]')
      return { summary: group?.querySelector('[data-slot="follow-up-engine-summary"]')?.textContent ?? null }
    })()`) as { summary: string | null }
    expect(recording.summary, 'The engine summary stays in the recording settings group').not.toBeNull()
    expect(recording.summary ?? '').toContain(LONG_RUN.model)
    expect((recording.summary ?? '').split(' · ')).toHaveLength(3)
    browser.click('[aria-label="Cancel dictation"]')
    browser.waitForFunction(`document.querySelector('[data-slot="dictation-overlay"]') === null && document.querySelector('[data-slot="composer-toolbar"]') !== null`)
  }, 90_000)
})

it.each(TYPO_RUNS.flatMap(run => [360, 906, 1280].map(width => ({ run, width }))))(
  'offers $run.model its available follow-up width at $width px (hearsay-tools/cezarion#522)', ({ run, width }) => {
    browser.setViewport(width, 800)
    browser.evaluate(`localStorage.setItem('cez-sidebar-width', '264')`)
    browser.goto(`${baseUrl}${scoped(`/tasks/${run.id}`)}`)
    openPhoneEnginePickers()
    browser.waitForFunction(`document.querySelector('[data-slot="follow-up-model-pill"]')?.getAttribute('aria-label') === 'Model · ${run.model}'`)
    const facts = waitForSettledSample(browser, `(() => {
      const group = document.querySelector('.session-engine-controls');
      const read = (slot) => {
        const pill = group.querySelector('[data-slot="' + slot + '"]');
        const label = pill.querySelector('[data-slot="picker-label"]');
        const full = pill.getAttribute('aria-label');
        const value = full.slice(full.indexOf(' · ') + 3);
        const fullWidth = label.previousElementSibling.getBoundingClientRect().width;
        const available = label.getBoundingClientRect().width;
        return { full, value, text: label.textContent, fullWidth, available,
          overflow: getComputedStyle(label).textOverflow, scrollWidth: label.scrollWidth, clientWidth: label.clientWidth };
      };
      return { runner: read('runner-pill'), model: read('follow-up-model-pill'), effort: read('follow-up-effort-pill'),
        groupWidth: group.getBoundingClientRect().width, grid: getComputedStyle(group).gridTemplateColumns,
        dockWidth: document.querySelector('[data-slot="thread-dock"]').getBoundingClientRect().width,
        chevronDisplay: getComputedStyle(group.querySelector('[data-slot="runner-pill"] > svg:last-child')).display };
    })()`) as { runner: { full: string; value: string; text: string; fullWidth: number; available: number }; model: { full: string; value: string; text: string; fullWidth: number; available: number; overflow: string; scrollWidth: number; clientWidth: number }; effort: { full: string; value: string; text: string; fullWidth: number; available: number }; groupWidth: number; grid: string; dockWidth: number; chevronDisplay: string }
    // Row-level rule (#541): a prefix shows only when every pill in the row fits with its own.
    const pills = Object.entries({ runner: facts.runner, model: facts.model, effort: facts.effort })
    const allFit = pills.every(([, pill]) => pill.fullWidth <= pill.available + 0.5)
    for (const [field, pill] of pills) {
      expect(pill.text, `${width}px ${run.model}: ${field} prefix follows the whole row`).toBe(allFit ? pill.full : pill.value)
    }
    if (width === 1280 && run.model.startsWith('opencode/')) {
      expect(facts.model.scrollWidth, `${width}px: full model ID visible without an ellipsis`).toBeLessThanOrEqual(facts.model.clientWidth)
      expect(facts.model.text).toBe(run.model)
      expect(facts.runner.text).toBe('OpenCode')
      expect(facts.effort.text).toBe('Runner default')
    }
    for (const slot of ['runner-pill', 'follow-up-model-pill', 'follow-up-effort-pill']) {
      const pill = browser.evaluate(`document.querySelector('.session-engine-controls [data-slot="${slot}"]').title`) as string
      expect(pill, `${width}px ${slot}: tooltip keeps the full value`).toContain(' · ')
    }
    if (width === 906 && run.model === 'grok-4.6') {
      expect(facts.groupWidth).toBeGreaterThan(300)
      expect(facts.runner.text).toBe('Runner · OpenCode')
      expect(facts.effort.text).toBe('Effort · Runner default')
      expect(facts.model.text, JSON.stringify(facts)).toBe('Model · grok-4.6')
    }
    if (width === 360 && run.model.startsWith('opencode/')) {
      expect(facts.model.scrollWidth).toBeGreaterThan(facts.model.clientWidth)
      expect(facts.model.overflow).toBe('ellipsis')
    }
    browser.evaluate(`document.querySelector('[data-slot="composer-editor"]')?.scrollIntoView({ block: 'end' })`)
    mkdirSync(artifactsDir, { recursive: true })
    browser.screenshot(`${artifactsDir}/522-followup-${run.model === 'grok-4.6' ? 'short' : 'long'}-${width}.png`, { viewport: true })
  },
)

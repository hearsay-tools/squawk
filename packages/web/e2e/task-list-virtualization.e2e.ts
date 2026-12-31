import { dismissWithEscape, focusWithKeyboard } from './contrast'
import { settleVisual, waitForSettledSample } from './visual-ready'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser } from './agent-browser'
import { createTabFixture } from './tab-fixture'
import { pathShown, searchShown } from './route-shown'

let fixture: Awaited<ReturnType<typeof createTabFixture>>
let browser: AgentBrowser
beforeAll(async () => {
  fixture = await createTabFixture(process.cwd(), { taskList: 'project', taskListSizes: { active: 150, archived: 150, projects: 1 } })
  browser = AgentBrowser.open(`task-list-virtual-${process.pid}`)
})
afterAll(async () => { browser?.close(); await fixture?.stop() })

// Samples every frame from now until stopped: the saved row's top and how many rows cover the viewport.
const startFrames = (id: string) => `(() => {const owner=document.querySelector('[data-slot="main"]'),frames=window.__anchorFrames=[];window.__stopFrames=false;
  const step=()=>{const view=owner.getBoundingClientRect(),row=owner.querySelector('[data-run-id="${id}"]');
    frames.push({top:row?row.getBoundingClientRect().top:null,rows:[...owner.querySelectorAll('[data-task-item]')].filter(e=>{const r=e.getBoundingClientRect();return r.bottom>view.top&&r.top<view.bottom}).length});
    if(!window.__stopFrames&&frames.length<600)requestAnimationFrame(step)};requestAnimationFrame(step)})()`
// A one-frame jump or an empty viewport is visible even when the final position is right.
function expectEveryFrame(browser: AgentBrowser, top: number) {
  const frames = browser.evaluate('(() => {window.__stopFrames=true;return window.__anchorFrames})()') as { top: number | null; rows: number }[]
  expect(frames.length).toBeGreaterThan(0)
  for (const frame of frames) {
    expect(frame.rows).toBeGreaterThan(0)
    expect(frame.top).not.toBeNull()
    expect(Math.abs(frame.top! - top)).toBeLessThanOrEqual(2)
  }
}

it('bounds rows, preserves focused controls and expansion, and follows pathname scroll rules', () => {
  browser.setViewport(1440, 900)
  browser.goto(`${fixture.origin}/p/boot/finished?tasks=virtual&archived=1`)
  browser.waitForFunction(`document.querySelector('[data-virtualized="true"] [data-slot="task-summary-row"]') !== null`)
  const count = browser.waitForValue(`document.querySelectorAll('[data-slot="task-summary-row"]').length`) as number
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThan(150)
  const first = browser.waitForValue(`document.querySelector('[data-slot="task-summary-row"]').dataset.runId`) as string
  const row = `[data-slot="task-summary-row"][data-run-id="${first}"]`
  browser.click(`${row} button[data-task-control="usage"]`)
  browser.waitForFunction(`document.querySelector('[data-slot="task-telemetry-popover"]') !== null`)
  dismissWithEscape(browser, { content: '[data-slot="task-telemetry-popover"]', focus: `${row} button[data-task-control="usage"]` })
  // Keyboard traversal advances cleanly to the next logical run.
  const next = browser.waitForValue(`(() => { const current=document.querySelector('${row}');const index=Number(current.getAttribute('aria-rowindex'))+1;return current.closest('[role="table"]').querySelector('[data-slot="task-summary-row"][aria-rowindex="'+index+'"]')?.dataset.runId })()`) as string
  const nextTitle = `[data-slot="task-summary-row"][data-run-id="${next}"] [data-task-control="title"]`
  // In tab order, the control right before the next row's title is the last control of this row.
  expect(browser.waitForValue(`(() => {
    const controls = [...document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), details > summary:first-of-type, [tabindex]:not([tabindex="-1"])')]
      .filter(el => el.getClientRects().length > 0 && el.checkVisibility({ visibilityProperty: true }))
    const index = controls.indexOf(document.querySelector('${nextTitle}'))
    return index > 0 ? controls[index - 1].closest('[data-run-id]')?.dataset.runId ?? null : null
  })()`)).toBe(first)
  // The helper holds focus there and sends a real Tab, which must land on the next row.
  focusWithKeyboard(browser, nextTitle)
  // Focus is pinned with its keyboard neighbours even when the viewport moves far away.
  browser.evaluate(`document.querySelector('${row} a').focus();document.querySelector('[data-slot="main"]').scrollTop=7000`)
  expect(browser.waitForValue(`document.activeElement?.closest('[data-run-id]')?.dataset.runId`)).toBe(first)
  browser.waitForFunction(`document.querySelector('[data-slot="main"]').scrollTop > 1000`)
  expect(browser.waitForValue(`document.querySelector('${row}') !== null`)).toBe(true)
  browser.evaluate(`document.querySelector('input[aria-label="Search tasks"]').focus();document.querySelector('[data-slot="main"]').scrollTop=7000`)
  browser.waitForFunction(`document.querySelector('${row}') === null`)
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=0`)
  browser.waitForFunction(`document.querySelector('${row}') !== null`)
  settleVisual(browser, row, { idle: true })
  browser.click(`${row} [data-slot="row-rename"]`)
  browser.fill(`${row} input[aria-label="Task title"]`, 'Pinned rename draft')
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=7000`)
  // Read the draft only once the list has rendered the far window, so the read proves the row
  // stayed pinned through the scroll.
  browser.waitForFunction(`(() => {
    const main = document.querySelector('[data-slot="main"]')
    if (main.scrollTop < 1000) return false
    const view = main.getBoundingClientRect()
    return [...document.querySelectorAll('[data-slot="task-summary-row"]')].some(row => {
      const box = row.getBoundingClientRect()
      return !row.matches('${row}') && box.bottom > view.top && box.top < view.bottom
    })
  })()`)
  expect(browser.waitForValue(`document.activeElement?.value`)).toBe('Pinned rename draft')
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=0`)
  browser.click(`${row} button[aria-label="Cancel rename"]`)
  settleVisual(browser, row, { idle: true })
  browser.evaluate(`document.querySelector('${row} [data-slot="row-rename"]').focus()`)
  browser.press('Enter')
  browser.waitForFunction(`document.querySelector('${row} input[aria-label="Task title"]') !== null`)
  browser.click(`${row} button[aria-label="Cancel rename"]`)
  // The measurement override is a query change: it must retain the page offset.
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=500`)
  browser.evaluate(`history.replaceState(null,'','?tasks=flat&archived=1');window.dispatchEvent(new PopStateEvent('popstate'))`)
  browser.waitForFunction(`document.querySelector('[data-virtualized="false"]') !== null`)
  expect(browser.waitForValue(`document.querySelector('[data-slot="main"]').scrollTop`)).toBeGreaterThan(0)
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=0`)
  browser.click(`${row} a`)
  pathShown(browser, path => path.endsWith(`/tasks/${first}`))
  expect(browser.waitForValue(`document.querySelector('[data-slot="main"]').scrollTop`)).toBe(0)
})

it.each([undefined, 'Tab task 130'])('keeps the first visible row anchored after insertion above it (%s)', async (beforeTitle) => {
  browser.setViewport(1440, 900)
  browser.goto(`${fixture.origin}/p/boot/finished?tasks=virtual`)
  browser.waitForFunction(`document.querySelector('[data-virtualized="true"] [data-slot="hangar-read-row"]') !== null`)
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=6500`)
  const firstVisible = `(() => { const owner=document.querySelector('[data-slot="main"]'); const edge=owner.getBoundingClientRect().top; const row=[...document.querySelectorAll('[data-slot="hangar-read-row"]')].find(row=>row.getBoundingClientRect().bottom>edge && row.getBoundingClientRect().top<edge+owner.clientHeight); return row ? {id:row.dataset.runId,top:row.getBoundingClientRect().top} : null })()`
  const before = waitForSettledSample(browser, firstVisible) as { id: string; top: number }
  const count = `Number(document.querySelector('[data-slot="archive-read-results"]')?.textContent.replace('Archive read results', '').trim())`
  const initial = browser.waitForValue<number>(count, n => n >= 150)
  await fixture.control({ insertTask: { title: `Inserted ${beforeTitle ?? 'prepend'}`, beforeTitle } })
  browser.waitForFunction(`${count} === ${initial + 1} && window.__cezIdle && !document.querySelector('[data-slot="hangar-read-row"][data-status="queued"]')`)
  const after = waitForSettledSample(browser, `(() => { const row=document.querySelector('[data-slot="hangar-read-row"][data-run-id="${before.id}"]');return row ? {id:row.dataset.runId,top:row.getBoundingClientRect().top} : null })()`) as { id: string; top: number }
  expect(after.id).toBe(before.id)
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2)
})

it('renders global tasks as shared mobile cards on phones and table columns on desktop', () => {
  browser.setViewport(390, 844)
  browser.goto(`${fixture.origin}/finished?tasks=virtual&archived=1`)
  browser.waitForFunction(`document.querySelector('[data-density="card"] [data-slot="global-task-row"]') !== null`)
  browser.setViewport(1440, 900)
  browser.waitForFunction(`document.querySelector('[data-slot="global-tasks-table"] [role="table"]') !== null`)
  const table = browser.waitForValue(`(() => { const wrap=document.querySelector('[data-slot="global-tasks-table"]'); const table=wrap?.querySelector('[role="table"]'); return table && { referenceColumn: wrap.dataset.referenceColumn, headers: [...table.querySelectorAll('[role="columnheader"]')].map(cell=>({name:cell.textContent,hidden:[cell,cell.parentElement].some(node=>getComputedStyle(node).display==='none'||getComputedStyle(node).visibility==='hidden')})) } })()`) as { referenceColumn: string; headers: { name: string; hidden: boolean }[] }
  // The Reference column shows only while a task on the page has a reference; this fixture has none.
  expect(table.referenceColumn).toBe('false')
  expect(table.headers).toEqual(['Squawk', 'Task', 'Workflow', 'Changes', 'Usage', 'Started'].map((name) => ({ name, hidden: false })))
})

it('paints rows on the first frame that contains a large list', async () => {
  browser.setViewport(1440, 900)
  const currentUrl = browser.url()
  await browser.withCdp(async (request) => {
    const { targetInfos } = await request('Target.getTargets')
    const target = targetInfos.find((entry: { type: string; url: string }) => entry.type === 'page' && entry.url === currentUrl)
    const { sessionId } = await request('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    try {
      await request('Page.enable', {}, sessionId)
      const { identifier } = await request('Page.addScriptToEvaluateOnNewDocument', { source: `
        const observeFirstFrame = () => {
          const list = document.querySelector('[data-slot="task-list-items"]');
          if (!list) { requestAnimationFrame(observeFirstFrame); return; }
          window.__taskListFirstFrameRows = list.querySelectorAll('[data-task-item]').length;
        };
        requestAnimationFrame(observeFirstFrame);
      ` }, sessionId)
      browser.goto(`${fixture.origin}/p/boot/finished?tasks=virtual`)
      browser.waitForFunction('window.__taskListFirstFrameRows !== undefined')
      expect(browser.waitForValue('window.__taskListFirstFrameRows')).toBeGreaterThan(0)
      await request('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId)
    } finally { await request('Target.detachFromTarget', { sessionId }) }
  })
})

it.each([['summary', 2], ['detailed', 2], ['phone', 34], ['global', 8]] as const)('bounds the %s archived footer correction and accepts a settled paging click', async (presentation, bound) => {
  const archived = await createTabFixture(process.cwd(), { taskList: 'project', taskListSizes: { active: 0, archived: 300, projects: 1 } })
  try {
    browser.setViewport(presentation === 'phone' ? 360 : 1440, presentation === 'phone' ? 640 : 900)
    browser.goto(`${archived.origin}${presentation === 'global' ? '/finished' : '/p/boot/finished'}?tasks=virtual`)
    browser.waitForFunction(`document.querySelector('[data-view="archived"]') !== null && window.__cezIdle`)
    browser.click('[data-view="archived"]')
    browser.waitForFunction(`document.querySelector('[data-slot="archive-total"]')?.getAttribute('aria-current') === 'page'`)
    if (presentation === 'detailed') {
      browser.click('[data-slot="task-columns-trigger"]')
      browser.click('[data-slot="popover-content"] button')
      // Escape restores focus to Columns. Finish that scroll before measuring the footer.
      dismissWithEscape(browser, { content: '[data-slot="popover-content"]', focus: '[data-slot="task-columns-trigger"]' })
    }
    const footer = presentation === 'global' ? '[data-slot="task-list-items"]' : '[data-route="finished"] button.self-center'
    browser.waitForFunction(`document.querySelector('${footer}') !== null && window.__cezIdle`)
    const before = browser.evaluate(`(() => {const e=document.querySelector('${footer}');e.scrollIntoView({block:'end'});return e.getBoundingClientRect().bottom})()`) as number
    const after = waitForSettledSample<number>(browser, `document.querySelector('${footer}').getBoundingClientRect().bottom`)
    // Measured fixed-row residual <=1px; card end padding costs32px, global rounding4px.
    expect(Math.abs(after - before)).toBeLessThanOrEqual(bound)
    if (presentation !== 'global') {
      browser.click(footer)
      browser.waitForFunction(`document.querySelector('[data-slot="tasks-result-count"]')?.textContent.includes('300 tasks') && !document.querySelector('${footer}')`)
    }
  } finally { await archived.stop() }
})

it.each([[1440, 900], [360, 640]] as const)('fills a large global list before any scroll at %s px', async (width, height) => {
  const large = await createTabFixture(process.cwd(), { taskList: 'global' })
  try {
    browser.setViewport(width, height)
    browser.goto(`${large.origin}/finished?tasks=virtual`)
    browser.waitForFunction(`document.querySelector('[data-view="archived"]') !== null && window.__cezIdle`)
    browser.click('[data-view="archived"]')
    browser.waitForFunction(`document.querySelector('[data-slot="global-task-row"]') !== null && window.__cezIdle`)
    const sample = waitForSettledSample<{ mounted: number; expected: number; covered: boolean; scrollTop: number }>(browser, `(() => {
      const owner=document.querySelector('[data-slot="main"]'), viewport=owner.getBoundingClientRect();
      const rows=[...document.querySelectorAll('[data-slot="global-task-row"]')].map(e=>e.getBoundingClientRect());
      const first=rows[0], available=Math.max(0,viewport.bottom-Math.max(first.top,viewport.top));
      return {mounted:rows.length,expected:Math.ceil(available/first.height),covered:available===0||Math.max(...rows.map(r=>r.bottom))>=viewport.bottom,scrollTop:owner.scrollTop};
    })()`)
    expect(sample.scrollTop).toBe(0)
    expect(sample.mounted).toBeGreaterThan(1)
    expect(sample.mounted).toBeGreaterThanOrEqual(sample.expected)
    expect(sample.covered).toBe(true)
  } finally { await large.stop() }
})

it.each(['project', 'global'] as const)('restores ordinary %s virtual-row focus across both breakpoint flips', async (scope) => {
  const large = await createTabFixture(process.cwd(), { taskList: scope, taskListSizes: { active: 310, archived: 0, projects: 1 } })
  try {
    browser.setViewport(1440, 900)
    browser.goto(`${large.origin}${scope === 'project' ? '/p/boot/finished' : '/finished'}?tasks=virtual`)
    browser.waitForFunction(`document.querySelector('[data-virtualized="true"] [data-run-id] a') !== null && window.__cezIdle`)
    const id = browser.evaluate(`(() => {const row=document.querySelector('[data-virtualized="true"] [data-run-id]');row.querySelector('[data-task-control=title]').focus();return row.dataset.runId})()`)
    browser.waitForFunction(`document.activeElement?.dataset.taskControl === 'title' && document.activeElement.closest('[data-run-id]')?.dataset.runId === ${JSON.stringify(id)}`)
    for (const [width, height] of [[360, 640], [1440, 900], [360, 640]]) {
      browser.setViewport(width!, height!)
      browser.waitForFunction(`document.activeElement?.tagName === 'A' && document.activeElement.closest('[data-run-id]')?.dataset.runId === ${JSON.stringify(id)}`)
    }
  } finally { await large.stop() }
})

it.each([['project', 1440, 900], ['project', 360, 640], ['global', 1440, 900], ['global', 360, 640]] as const)('anchors %s at %s px after a run pins above the viewport', async (scope, width, height) => {
  const large = await createTabFixture(process.cwd(), { taskList: scope, taskListSizes: { active: scope === 'global' ? 1000 : 310, archived: 0, projects: scope === 'global' ? 2 : 1 } })
  try {
    browser.setViewport(width, height)
    browser.goto(`${large.origin}${scope === 'project' ? '/p/boot/finished' : '/finished'}?tasks=virtual`)
    browser.waitForFunction(`document.querySelector('[data-virtualized="true"] [data-run-id]') !== null && window.__cezIdle`)
    const route = `[data-route="${scope === 'project' ? 'finished' : 'global-finished'}"]`
    // Deep inside Finished, but never at the end of the page: at the maximum scroll no position can
    // hold the anchor while a row above it grows. Global goes halfway down the read list.
    browser.evaluate(`(() => {const owner=document.querySelector('[data-slot="main"]'),group=document.querySelector('${route} [data-slot="hangar-read"]');owner.scrollTop+=group.getBoundingClientRect().top-owner.getBoundingClientRect().top+${scope === 'global' ? 'group.getBoundingClientRect().height/2' : 6500}})()`)
    const sample = `(() => {const owner=document.querySelector('[data-slot="main"]'),edge=owner.getBoundingClientRect().top;const rows=[...document.querySelectorAll('${route} [data-run-id]')].filter(e=>e.getBoundingClientRect().bottom>edge&&e.getBoundingClientRect().top<edge+owner.clientHeight);return rows.length>1?{id:rows[0].dataset.runId,top:rows[0].getBoundingClientRect().top,move:rows[rows.length-1].dataset.runId,project:rows[rows.length-1].dataset.project}:null})()`
    const before = waitForSettledSample(browser, sample) as { id: string; top: number; move: string; project?: string }
    // Room to scroll by the moved row, or the anchor could not hold.
    expect(waitForSettledSample<number>(browser, `(() => {const owner=document.querySelector('[data-slot="main"]');return owner.scrollHeight-owner.clientHeight-owner.scrollTop})()`)).toBeGreaterThan(200)
    browser.evaluate(startFrames(before.id))
    await large.control({ update: [{ projectId: before.project ?? 'boot', runId: before.move, patch: { pinned: true, pinnedAt: new Date().toISOString() } }] })
    browser.waitForFunction(`document.querySelector('${route} [data-run-id="${before.move}"]') === null && window.__cezIdle`)
    const after = waitForSettledSample(browser, `(() => {const row=document.querySelector('${route} [data-run-id="${before.id}"]');return row?row.getBoundingClientRect().top:null})()`) as number
    expect(Math.abs(after - before.top)).toBeLessThanOrEqual(2)
    expectEveryFrame(browser, before.top)
  } finally { await large.stop() }
})

it.each([
  ['project', 1440, 900, 'fold'], ['project', 360, 640, 'fold'],
  ['global', 1440, 900, 'fold'], ['global', 360, 640, 'fold'],
  ['global', 1440, 900, 'storage'], ['project', 360, 640, 'storage'],
] as const)('collapses %s Archived group at %s x %s via %s', async (scope, width, height, change) => {
  const large = await createTabFixture(process.cwd(), { taskList: scope, taskListSizes: { active: 0, archived: 310, projects: scope === 'global' ? 3 : 1 } })
  try {
    browser.setViewport(width, height)
    browser.goto(`${large.origin}${scope === 'project' ? '/p/boot/finished' : '/finished'}?tasks=virtual&archived=1`)
    const route = `[data-route="${scope === 'project' ? 'finished' : 'global-finished'}"]`
    const group = `${route} [data-bucket="Archived"]`
    browser.waitForFunction(`document.querySelector('${group} [data-run-id]') !== null && window.__cezIdle`)
    if (change === 'storage') browser.evaluate(`localStorage.setItem('cez-task-list-folds',JSON.stringify({[JSON.stringify([${JSON.stringify(scope === 'global' ? 'global' : 'project:boot')},'archived','Archived'])]:true}));window.dispatchEvent(new StorageEvent('storage',{key:'cez-task-list-folds'}))`)
    else browser.evaluate(`document.querySelector('${group} [data-slot="status-group-toggle"]').click()`)
    browser.waitForFunction(`document.querySelector('${group} [data-slot="status-group-toggle"]').getAttribute('aria-expanded') === 'false'`)
    expect(browser.count(`${group} [data-run-id]`)).toBe(0)
  } finally {
    // Folds persist per origin; a later fixture on a reused port would load with Archived folded.
    try { browser.evaluate(`localStorage.removeItem('cez-task-list-folds')`) } finally { await large.stop() }
  }
})

it.each(['project', 'global'] as const)('keeps %s query scroll when the anchor survives or leaves the filtered list', async (scope) => {
  // Numeric tokens also match random Squawk code and run ID prefixes. Give each scope a unique hit above the anchor.
  const target = `Tab task lighthouse-${scope}`
  await fixture.control({ insertTask: { title: target } })
  browser.setViewport(1440, 900)
  browser.goto(`${fixture.origin}${scope === 'project' ? '/p/boot/finished' : '/finished'}?tasks=virtual`)
  const route = `[data-route="${scope === 'project' ? 'finished' : 'global-finished'}"]`
  browser.waitForFunction(`document.querySelector('${route} [data-run-id]') !== null && window.__cezIdle`)
  browser.evaluate(`document.querySelector('[data-slot="main"]').scrollTop=6500`)
  const sample = `(() => {const owner=document.querySelector('[data-slot="main"]'),edge=owner.getBoundingClientRect().top;const row=[...document.querySelectorAll('${route} [data-run-id]')].find(e=>e.getBoundingClientRect().bottom>edge&&e.getBoundingClientRect().top<edge+owner.clientHeight);return row?{id:row.dataset.runId,top:row.getBoundingClientRect().top,scroll:owner.scrollTop}:null})()`
  const before = waitForSettledSample(browser, sample) as { id: string; top: number; scroll: number }
  const query = (value: string) => browser.evaluate(`(()=>{const input=document.querySelector('${route} input[placeholder*="Search"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  query('Tab task')
  searchShown(browser, search => new URLSearchParams(search).get('q') === 'Tab task')
  browser.waitForFunction(`window.__cezIdle === true`)
  const after = waitForSettledSample(browser, `(() => {const row=document.querySelector('${route} [data-run-id="${before.id}"]');return row?row.getBoundingClientRect().top:null})()`) as number
  expect(Math.abs(after - before.top)).toBeLessThanOrEqual(2)
  query(target)
  browser.waitForFunction(`new URLSearchParams(location.search).get('q') === ${JSON.stringify(target)} && window.__cezIdle
    && document.querySelector('${route} [data-run-id="${before.id}"]') === null
    && [...document.querySelectorAll('${route} [data-run-id]')].some(row => row.checkVisibility({ visibilityProperty: true }) && row.innerText.includes(${JSON.stringify(target)}))`)
  const removed = waitForSettledSample(browser, `(()=>{const owner=document.querySelector('[data-slot="main"]');return {scroll:owner.scrollTop,max:Math.max(0,owner.scrollHeight-owner.clientHeight)}})()`) as { scroll: number; max: number }
  expect(Math.abs(removed.scroll - Math.min(before.scroll, removed.max))).toBeLessThanOrEqual(2)
})

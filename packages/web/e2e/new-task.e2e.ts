import { writeMockSkills } from './runner-skills-fixture'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'

import { waitForSettledSample } from './visual-ready'
import { dismissWithEscape } from './contrast'
import { clearWithKeyboard } from './clear-field'
import { revealControl } from './control-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv, getJson } from './agent-browser'
import { pollJson, pollFor } from './poll'
import { pathShown, searchShown } from './route-shown'
// fixture-server starts: 1

/**
 * The full-screen /new composer (R4 Steps 1.1 + 1.3) end-to-end against a LIVE dry-run server:
 * client navigation from the sidebar CTA reaches the React hero, the cmdk source dropdown lists
 * this repo's project skills first, picking one + typing + submitting starts a real run — and
 * the API readback pins the created run to the exact skill-chain shape plus the persisted
 * `lastTask`. The second describe proves a full document load of `/new?skill=&ref=` only
 * prefills the composer.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-new-task-${process.pid}`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let bootProject: string

/** A flat route target under this server's own project prefix (multi-project spec, step 3.2) —
 *  what the cockpit's own links and its post-submit navigations actually spell. */
const scoped = (path: string) => `/p/${bootProject}${path}`

beforeAll(async () => {
  // A REAL git repo: the run needs a worktree, and the base-branch pill needs branches.
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-new-task-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# new-task e2e fixture repo\n', 'utf8')
  writeMockSkills(dataRoot, [{ name: 'lint-fix', description: 'Fix lint findings in the changed files', scope: 'repo' }, { name: 'spec-writer', description: 'Write a feature specification', scope: 'repo' }])
  git('add', '.')
  git('commit', '-qm', 'init')
  git('branch', 'feature/searchable-base')
  git('branch', 'develop')

  // TWO project skills, so the spec can prove an actual PICK (not just the default): the
  // picker defaults to the first project skill, then we choose the other one.

  // One real workflow file, so the picker has a Workflows group to render: the built-in
  // `quick-task` is not a row of its own any more (it IS the "No skill" row), and a fixture with
  // only the built-in would leave the group empty for reasons that have nothing to do with the
  // grouping under test.
  mkdirSync(join(dataRoot, '.ai/squawk/workflows'), { recursive: true })
  writeFileSync(
    join(dataRoot, '.ai/squawk/workflows/fix-and-verify.yaml'),
    'name: fix-and-verify\ndescription: Fix, then prove it with the tests\nskills:\n  - lint-fix\n',
    'utf8',
  )

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    { env: fixtureServeEnv(dataRoot), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  bootProject = await bootProjectId(baseUrl)

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  const resetUsage = await fetch(`${baseUrl}/api/v1/ui-state`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skillUsage: {} }),
  })
  expect(resetUsage.ok).toBe(true)
  browser.goto(`${baseUrl}${scoped('/')}`)
  browser.evaluate(`(() => {
    for (const key of Object.keys(localStorage)) {
      if (key === 'cez-new-task-draft' || key.startsWith('cez-new-task-draft:')) localStorage.removeItem(key)
    }
  })()`)
  browser.goto(`${baseUrl}${scoped('/new')}`)
  browser.waitForFunction(`(() => {
    const source = document.querySelector('[data-slot="source-pill"]')
    const input = document.querySelector('[data-slot="composer"] textarea')
    return source !== null && !source.textContent.includes('…') && input !== null && !input.disabled
  })()`)
})

/** Open the source menu and wait until the runner's skills are in it: the menu opens on the
 *  workflows first, `aria-busy` until the skill rows arrive. */
function openSourceMenu() {
  browser.click('[data-slot="source-pill"]')
  browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]')?.getAttribute('aria-busy') === 'false'`)
}

/** A phone folds Execution settings, which hold the Base branch pill, under Start. Open them when
 *  they are folded; a page that loaded at desktop width keeps them open. */
function openExecutionSettings() {
  const details = '[data-slot="execution-options"]'
  const open = browser.waitForValue<boolean>(
    `document.querySelector('${details} [data-slot="base-pill"]') ? document.querySelector('${details}').open : null`,
    (value) => typeof value === 'boolean',
  )
  if (open) return
  revealControl(browser, `${details} > summary`)
  browser.click(`${details} > summary`)
  browser.waitForFunction(`document.querySelector('${details}').open && document.querySelector('${details} [data-slot="base-pill"]').checkVisibility()`)
}

/** A base-branch menu row's label, without the quiet description line under it. */
const ROW_LABEL = `el => el.querySelector('.flex-col > :first-child')?.textContent`

/** Wait until the open base-branch menu lists exactly `labels`, in any order: the product's own
 *  filter result, which shows that a search input reached the field. */
function waitForOptions(labels: string[]) {
  const expected = JSON.stringify(JSON.stringify([...labels].sort()))
  browser.waitForFunction(`JSON.stringify(Array.from(document.querySelectorAll('[data-testid="base-pill-menu"] [role="menuitemradio"]'), ${ROW_LABEL}).sort()) === ${expected}`)
}

/** The menu row Radix marks as highlighted (it holds focus), by label; `null` when none is. */
function highlighted(label: string | null) {
  const row = `document.querySelector('[data-testid="base-pill-menu"] [role="menuitemradio"][data-highlighted]')`
  return label === null ? `${row} === null` : `(${ROW_LABEL})(${row} ?? document.createElement('div')) === ${JSON.stringify(label)}`
}

function pickSpecWriter() {
  openSourceMenu()
  browser.evaluate(`{
    const item = document.querySelector('[data-slot="source-option"][data-source-ref="spec-writer"]')
    const label = item.querySelector('span')
    label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    label.click()
  }`)
}

describe('the full-screen /new against a live dry-run server', () => {
  it.each([
    { width: 1440, height: 900, theme: 'light' },
    { width: 360, height: 640, theme: 'dark' },
  ])('filters base branches with keyboard selection at $width px in $theme', async ({ width, height, theme }) => {
    try {
      browser.goto(`${baseUrl}${scoped('/new')}`)
      browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)})`)
      browser.goto(`${baseUrl}${scoped('/new')}`)
      browser.setViewport(width, height)
      const trigger = '[data-slot="base-pill"]'
      const search = 'input[type="search"][aria-label="Search branches…"]'
      openExecutionSettings()
      revealControl(browser, trigger)
      browser.click(trigger)
      // The click counts once the menu is open on the full list. The search field takes focus
      // in a later task, so no key goes in before it holds focus.
      waitForOptions(['follow checked-out branch (main)', 'develop', 'feature/searchable-base', 'main'])
      browser.waitForFunction(`document.activeElement === document.querySelector('${search}')`)
      browser.fill(search, ' SEARCH')
      waitForOptions(['feature/searchable-base'])
      browser.hover('[role="menuitemradio"]')
      browser.waitForFunction(`document.activeElement === document.querySelector('${search}')`)
      // A printable key after the hover must reach the filter, not Radix's typeahead: the list
      // empties only when the field took the key.
      browser.press('X')
      browser.waitForFunction(`document.querySelector('[data-testid="base-pill-menu"] [role="status"]') !== null`)
      browser.fill(search, ' SEARCHABLE ')
      waitForOptions(['feature/searchable-base'])
      const geometry = waitForSettledSample(browser, `(() => {
        const menu = document.querySelector('[data-testid="base-pill-menu"]')
        const input = document.querySelector('${search}')
        const option = document.querySelector('[role="menuitemradio"]')
        if (!menu || !input || !option || menu.getAnimations().some(animation => animation.playState === 'running')) return null
        const box = menu.getBoundingClientRect()
        return { left: box.left, right: box.right, inputHeight: input.getBoundingClientRect().height, optionHeight: option.getBoundingClientRect().height }
      })()`) as { left: number; right: number; inputHeight: number; optionHeight: number }
      expect(geometry.left).toBeGreaterThanOrEqual(0)
      expect(geometry.right).toBeLessThanOrEqual(width)
      expect(geometry.inputHeight).toBeGreaterThanOrEqual(44)
      expect(geometry.optionHeight).toBeGreaterThanOrEqual(44)
      browser.screenshot(`${artifactsDir}/base-branch-filter-${theme}.png`, { viewport: true })
      // agent-browser fill('') clears the DOM without the input event React needs.
      clearWithKeyboard(browser, search)
      expect(browser.waitForValue(`document.querySelectorAll('[role="menuitemradio"]').length`, value => value === 4)).toBe(4)
      browser.fill(search, 'mainx')
      browser.waitForFunction(`document.querySelector('[data-testid="base-pill-menu"] [role="status"]') !== null`)
      // ArrowDown with no match must keep focus in the field. Focus is already there, so a focus
      // wait cannot tell a handled key from a lost one. Keys arrive in order: the Backspace
      // refilters the list only if the field still held focus after the ArrowDown.
      browser.press('ArrowDown')
      browser.press('Backspace')
      waitForOptions(['follow checked-out branch (main)', 'main'])
      dismissWithEscape(browser, { content: '[data-testid="base-pill-menu"]', focus: trigger })
      browser.click(trigger)
      // Closing cleared the search, so the menu reopens on the full list.
      waitForOptions(['follow checked-out branch (main)', 'develop', 'feature/searchable-base', 'main'])
      browser.waitForFunction(`document.activeElement === document.querySelector('${search}')`)
      expect(browser.evaluate(`document.querySelector('${search}').value`)).toBe('')
      browser.fill(search, 'searchable')
      waitForOptions(['feature/searchable-base'])
      browser.press('ArrowDown')
      browser.waitForFunction(highlighted('feature/searchable-base'))
      // ArrowUp on the first row returns to the field: the next printable key filters the list.
      browser.press('ArrowUp')
      browser.waitForFunction(highlighted(null))
      browser.press('x')
      browser.waitForFunction(`document.querySelector('[data-testid="base-pill-menu"] [role="status"]') !== null`)
      browser.fill(search, 'SEARCHABLE')
      waitForOptions(['feature/searchable-base'])
      browser.press('ArrowDown')
      browser.waitForFunction(highlighted('feature/searchable-base'))
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('${trigger}')?.textContent.includes('feature/searchable-base') && !document.querySelector('[data-testid="base-pill-menu"]')`)
      expect((await getJson<{ baseBranch: string }>(`${baseUrl}/api/v1/config`)).baseBranch).toBe('feature/searchable-base')
    } finally {
      browser.setViewport(1440, 900)
      const reset = await fetch(`${baseUrl}/api/v1/config`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ baseBranch: null }),
      })
      expect(reset.ok).toBe(true)
      browser.evaluate("localStorage.setItem('cez-theme', 'light')")
    }
  })

  it('the sidebar CTA client-navigates to the React hero, focus already in the textarea', () => {
    browser.goto(`${baseUrl}${scoped('/')}`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="sidebar"] a[href="${scoped('/new')}"]') !== null`,
    )
    browser.click(`[data-slot="sidebar"] a[href="${scoped('/new')}"]`)
    browser.waitForFunction(`document.querySelector('[data-route="new"]') !== null`)
    expect(browser.url()).toBe(`${baseUrl}${scoped('/new')}`)
    expect(browser.isVisible('[data-route="new"] [data-slot="composer"]')).toBe(true)
    browser.waitForFunction(
      `document.activeElement === document.querySelector('[data-slot="composer"] textarea')`,
    )
    expect(browser.count('[data-slot="suggested-chip"]')).toBe(0)
  })

  it('the pill row resolves: no source picked, runner pill iff >1 backend, base: main, ×1', async () => {
    // Sources are ready once the pill stops showing its loading ellipsis. A resolved composer
    // picks NOTHING — the empty state is the default, so there is no name to wait for.
    browser.waitForFunction(
      `!document.querySelector('[data-slot="source-pill"]')?.textContent.includes('…')`,
    )
    expect(browser.evaluate(
      `document.querySelector('[data-slot="source-pill"]')?.dataset.sourceKind`,
    )).toBe('none')
    // The version chip proves health arrived, but availability now refreshes in
    // the background. Wait for the first sweep before deriving the expected pill.
    browser.waitForFunction(`document.querySelector('[data-slot="version-chip"]') !== null`)
    // The rule under test is legacy's: pill iff the HOST offers >1 backend. The host's own
    // CLIs are what they are (codex/opencode may genuinely be installed here), so assert
    // consistency with the live health answer rather than assuming a bare machine.
    const health = await pollFor(async signal => {
      const snapshot = await pollJson<{ checks: Array<{ name: string; available: boolean }> }>(
        `${baseUrl}/api/v1/health`, signal,
      )
      return snapshot.checks.length > 0 ? snapshot : undefined
    }, () => 'runner availability never finished its first background sweep', { tries: 120 })
    const registered = await getJson<RunnersResponse>(`${baseUrl}/api/v1/runners`)
    // The pill names the agent by its display name ("Claude Code"), not its id.
    const claudeName = registered.runners.find((entry) => entry.id === 'claude')?.displayName
    const runners = registered.runners.map((entry) => entry.id).filter((id) =>
      health.checks.some((c) => c.name === id && c.available),
    )
    const expectedPills = runners.length > 1 ? 1 : 0
    expect(browser.waitForValue<number>(
      `document.querySelectorAll('[data-slot="runner-pill"]').length`,
      (count) => count === expectedPills,
    )).toBe(expectedPills)
    if (runners.length > 1) {
      expect(browser.count('[data-slot="runner-pill"]')).toBe(1)
      expect(claudeName).toBeTruthy()
      expect(browser.text('[data-slot="runner-pill"]')).toContain(claudeName)
    } else {
      expect(browser.count('[data-slot="runner-pill"]')).toBe(0)
    }
    // Same rule as the runner pill above, for the same reason: the model pill shows the HOST's
    // native default when the installed agent pins one (`readAgentModelDefaults` seeds
    // `defaultModels` from the agent's own settings), and `auto` only when it does not. Asserting
    // `auto` unconditionally failed on any machine whose claude settings name a model.
    const config = await getJson<{ defaultModels?: Record<string, string> }>(
      `${baseUrl}/api/v1/config`,
    )
    expect(browser.text('[data-slot="model-pill"]')).toContain(config.defaultModels?.claude || 'Runner default')
    expect(browser.text('[data-slot="base-pill"]')).toContain('main')
    browser.screenshot(`${artifactsDir}/new-task-hero.png`)
  })

  it('the source dropdown groups project skills first and picking one updates the pill', () => {
    openSourceMenu()
    const groups = browser.evaluate(`[...document.querySelectorAll('[cmdk-group-heading]')].map(h => h.textContent)`) as string[]
    expect(groups[0]).toBe('Project skills')
    expect(groups).toContain('Workflows')
    // The first row is the heading-less way out of any selection, and the built-in it runs has
    // no second row under Workflows.
    expect(browser.evaluate(
      `[...document.querySelectorAll('[data-slot="source-option"]')][0]?.textContent`,
    )).toContain('No skill')
    expect(browser.count('[data-slot="source-option"][data-source-ref="quick-task"]')).toBe(0)
    const skillRefs = browser.evaluate(
      `[...document.querySelectorAll('[data-slot="source-option"][data-source-kind="skill"]')].map(o => o.dataset.sourceRef)`,
    ) as string[]
    // Keep the fixture's two skills in their expected relative order. The source menu can
    // also include other entries from the selected runner's native list; those entries
    // must not decide an assertion about the fixture's grouping.
    expect(skillRefs.filter((ref) => ref === 'lint-fix' || ref === 'spec-writer')).toEqual([
      'lint-fix',
      'spec-writer',
    ])
    browser.screenshot(`${artifactsDir}/new-task-source-menu.png`)

    browser.evaluate(`{
      const item = document.querySelector('[data-slot="source-option"][data-source-ref="spec-writer"]')
      const label = item.querySelector('span')
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      label.click()
    }`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]').textContent.includes('spec-writer')`,
    )
    browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]') === null`)
  })

  it('the "No skill" row takes the picked skill back off, and the selected row toggles it off too', () => {
    pickSpecWriter()
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.textContent.includes('spec-writer')`,
    )
    // The way out is the first row of the menu.
    openSourceMenu()
    browser.evaluate(`{
      const item = document.querySelector('[data-slot="source-option"][data-source-kind="none"]')
      const label = item.querySelector('span')
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      label.click()
    }`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.dataset.sourceKind === 'none'`,
    )
    browser.screenshot(`${artifactsDir}/new-task-source-empty.png`)

    // The same state from inside the list: pick it, then pick it again.
    pickSpecWriter()
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.textContent.includes('spec-writer')`,
    )
    pickSpecWriter()
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.dataset.sourceKind === 'none'`,
    )
    pickSpecWriter()
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.textContent.includes('spec-writer')`,
    )
  })

  it('type + submit → the thread; the run record carries the exact skill chain', async () => {
    pickSpecWriter()
    // The multi-select picker stays open while choosing skills; dismiss before typing.
    browser.press('Escape')
    browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]') === null`)
    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', 'Draft a spec for the new-task hero e2e.')
    browser.click('[aria-label="Start task"]')
    const runId = pathShown(browser, path => path.startsWith(scoped('/tasks/'))).split('/').pop() ?? ''
    expect(runId).not.toBe('')
    // API readback: the run started from the PICKED skill, as the one-step inline chain.
    const record = await getJson<{
      task: string
      workflowDef?: { steps?: Array<Record<string, unknown>> }
    }>(`${baseUrl}/api/v1/runs/${runId}`)
    expect(record.task).toBe('Draft a spec for the new-task hero e2e.')
    expect(record.workflowDef?.steps).toEqual([
      expect.objectContaining({ id: 'task', name: 'spec-writer', skill: 'spec-writer', prompt: '{{task}}' }),
    ])

    // The source is recorded as lastTask — a record of what ran, not a preselection for the
    // next task (see `resolveSource`).
    // Delayed-save failure bundle: https://github.com/hearsay-tools/cezarion/pull/841#discussion_r4185080127
    let lastTask: unknown
    const uiState = await pollFor(async signal => {
      const state = await pollJson<{ lastTask?: { source: string; ref: string } | null }>(
        `${baseUrl}/api/v1/ui-state`, signal,
      )
      lastTask = state.lastTask
      return state.lastTask?.source === 'skill' && state.lastTask.ref === 'spec-writer' ? state : undefined
    }, () => `UI-state never recorded the spec-writer skill; lastTask: ${JSON.stringify(lastTask)}`)
    expect(uiState.lastTask).toEqual({ source: 'skill', ref: 'spec-writer' })

    // The thread really rendered (the run parks at waiting under the dry-run mock).
    browser.waitForFunction(`document.querySelector('[data-route="task-thread"] [data-slot="composer"] textarea') !== null`)
    browser.click(`[data-slot="sidebar"] a[href="${scoped('/new')}"]`)
    // The started skill does NOT follow the user into the next task — the whole point of the
    // empty state. A fresh composer picks nothing and shows the invitation. Waiting on the
    // label rather than the kind: an unpicked pill reports `none` while still loading, and a
    // "does not contain spec-writer" assertion would pass against the ellipsis for free.
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.textContent.includes('Skill')`,
    )
    expect(browser.evaluate(
      `document.querySelector('[data-slot="source-pill"]')?.dataset.sourceKind`,
    )).toBe('none')
    expect(
      browser.evaluate(`document.querySelector('[data-slot="composer"] textarea').value`),
    ).toBe('')

    browser.setViewport(390, 844)
    browser.waitForFunction(`document.querySelector('[data-route="new"]') !== null`)
    browser.screenshot(`${artifactsDir}/new-task-hero-iphone.png`, { viewport: true })
    browser.setViewport(1440, 900)
  }, 90_000)

  it('picking a WORKFLOW from the menu labels the pill, and Start posts it (#263)', async () => {
    // The reported gap, end-to-end: the row under the Workflows group, the pill taking its
    // name — and the pick surviving Start, proven by the API readback rather than the label.
    browser.click('[data-slot="source-pill"]')
    browser.waitForFunction(`document.querySelector('[data-slot="source-menu"]') !== null`)
    browser.evaluate(`{
      const item = document.querySelector('[data-slot="source-option"][data-source-kind="workflow"][data-source-ref="fix-and-verify"]')
      const label = item.querySelector('span')
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      label.click()
    }`)
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-menu"]') === null
        && document.querySelector('[data-slot="source-pill"]')?.dataset.sourceKind === 'workflow'
        && document.querySelector('[data-slot="source-pill"]').textContent.includes('fix-and-verify')`,
    )
    browser.screenshot(`${artifactsDir}/new-task-workflow-picked.png`)

    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', 'Fix the flake, then prove it with the tests.')
    browser.click('[aria-label="Start task"]')
    const runId = pathShown(browser, path => path.startsWith(scoped('/tasks/'))).split('/').pop() ?? ''
    expect(runId).not.toBe('')
    const record = await getJson<{
      task: string
      workflow?: string | undefined
      workflowDef?: { name?: string | undefined; steps?: Array<Record<string, unknown>> }
    }>(`${baseUrl}/api/v1/runs/${runId}`)
    expect(record.task).toBe('Fix the flake, then prove it with the tests.')
    expect(record.workflow).toBe('fix-and-verify')
    expect(record.workflowDef?.name).toBe('fix-and-verify')
    // The workflow's OWN chain, not a skill's one-step inline: its first step is its lint-fix skill.
    expect(record.workflowDef?.steps?.[0]).toEqual(
      expect.objectContaining({ id: 'lint-fix', name: 'lint-fix', skill: 'lint-fix', prompt: '{{task}}' }),
    )
    // The thread really rendered (the run parks at waiting under the dry-run mock).
    browser.waitForFunction(`document.querySelector('[data-route="task-thread"] [data-slot="composer"] textarea') !== null`)
  }, 90_000)
})

describe('prefill links on full /new loads', () => {
  const runCount = async (): Promise<number> =>
    (await getJson<unknown[]>(`${baseUrl}/api/v1/runs`)).length

  it('a scoped /new prefill link fills the composer — a toast, and NOT one run more', async () => {
    const before = await runCount()

    browser.goto(`${baseUrl}/p/default/new?skill=lint-fix&ref=hello`)
    browser.waitForFunction(`document.querySelector('[data-route="new"] [data-slot="composer"]') !== null`)

    expect(browser.evaluate(`document.querySelector('[data-slot="composer"] textarea').value`)).toBe('hello')
    browser.waitForFunction(
      `document.querySelector('[data-slot="source-pill"]')?.textContent.includes('lint-fix')`,
    )
    browser.waitForFunction(`document.querySelector('[data-slot="toast"]') !== null`)
    expect(browser.text('[data-slot="toast"]')).toContain('Prefilled from link')
    browser.screenshot(`${artifactsDir}/new-task-prefill-link.png`)

    // The params leave the URL, and no run started.
    searchShown(browser, '')
    expect(browser.url()).toBe(`${baseUrl}${scoped('/new')}`)
    expect(await runCount()).toBe(before)
  }, 90_000)
})

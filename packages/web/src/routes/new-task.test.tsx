import { QueryClientProvider } from '@tanstack/react-query'
import { createQueryClient } from '@/api/query-client'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { useComposerOptions } from './new-task-controller'
import { ACCOUNTS, HEALTH, HEALTH_MULTI, PROVIDERS_CONNECTED, PROVIDERS_MULTI, PROVIDERS_NONE, WORKFLOWS, WORKSPACE_CONFIG, PLAN, FALLBACK_PLAN, requests, deferredJson, serve, renderNewTask, textarea, sourcePill, location, draftSource, pillReady, startTask, postedBody, planToggle, startToggle, stepIds, planTask } from './new-task.testkit'
import { chooseOption } from '@/test/option-select.testkit'

import { act, renderHook, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceQueryKeys } from '@/api/queries'
import type { HealthResponse } from '@open-mercato/cezar-api-client'
import { resetToasts } from '@/components/ui/toaster'
import { readDraft, resetDraft, writeDraft } from './new-task-draft'

beforeAll(() => {
  // cmdk scrolls the selected item into view; jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  resetDraft()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  resetToasts()
  vi.unstubAllGlobals()
})

describe('submit', () => {
  // #458: an untouched /setup is allowed to default on; a retained explicit off must
  // survive remount and win over both workspace policy and skill selection.
  it.each([
    { choice: null, configured: null, expected: true },
    { choice: false, configured: true, expected: false },
    { choice: true, configured: false, expected: true },
    { choice: null, configured: false, expected: false },
    { choice: null, configured: true, expected: true },
    { choice: false, configured: null, expected: false },
    { choice: true, configured: null, expected: true },
  ])('/setup choice=$choice policy=$configured agrees with its payload', async ({
    choice, configured, expected,
  }) => {
    writeDraft({ ...readDraft(), autonomous: choice })
    serve({
      skills: [{ id: 'setup', name: 'setup', description: 'Set up SDLC', path: '/p/setup.md',
        scope: 'repo' }],
      workspaceConfig: { ...WORKSPACE_CONFIG, composerDefaults: {
        ...WORKSPACE_CONFIG.composerDefaults, autonomous: configured,
      } },
    })
    renderNewTask('/new?skill=setup')
    await pillReady('setup')
    await waitFor(() => expect(document.querySelector('[data-slot="autonomous-toggle"]')
      ?.getAttribute('aria-checked')).toBe(String(expected)))
    fireEvent.change(textarea(), { target: { value: 'Set up SDLC' } })
    await startTask()

    const body = postedBody() as Record<string, unknown>
    expect(body.steps).toEqual([{ id: 'task', name: 'setup', skill: 'setup', prompt: '{{task}}' }])
    // Off is omitted on the wire and normalizes to false at startRun, never to a server default.
    expect(body.autonomous).toBe(expected ? true : undefined)
    expect(readDraft().autonomous).toBe(choice)
  })

  it('a SKILL source posts the one-step inline chain and persists lastTask, then navigates', async () => {
    draftSource({ source: 'skill', ref: 'om-fix' })
    serve({ createRun: { id: 'run-9' } })
    renderNewTask()
    await pillReady('om-fix')
    fireEvent.change(textarea(), { target: { value: 'Fix the flaky worktree test' } })
    await startTask()

    expect(postedBody()).toEqual({
      task: 'Fix the flaky worktree test',
      steps: [{ id: 'task', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' }],
      // Skills default to autonomous (#autonomous).
      autonomous: true,
    })
    await waitFor(() => expect(location()).toBe('/tasks/run-9'))
    await waitFor(() =>
      expect(requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/ui-state')?.body).toEqual({
        lastTask: { source: 'skill', ref: 'om-fix' },
        // The run also lands at the head of the recency list (picker sort)...
        recentSources: [{ source: 'skill', ref: 'om-fix' }],
        // ...and bumps its usage count for the #408 frequency sort (a workflow source would
        // NOT carry a skillUsage key at all — see the WORKFLOW test below).
        skillUsage: { 'om-fix': 1 },
      }),
    )
  })

  it('a SKILL run with ui-state unavailable omits skillUsage rather than wiping the map', async () => {
    // `sourcesReady` only rules out `isPending`, so an ERRORED ui-state query still lets the
    // form submit with `uiState.data === undefined`. The PUT merge is shallow, so bumping off
    // that would send a one-entry map and replace every stored count.
    // 404, not a 5xx: the query client never retries a 4xx (query-client.ts), so the query
    // lands in its errored state immediately and the test stays deterministic.
    writeDraft({
      text: '', source: { source: 'skill', ref: 'om-fix' }, runner: null, agentProfile: null, model: null, effort: null,
      planFirst: false, worktree: null, autonomous: null, archiveWhenDone: false, autoMergePr: false, allowWorkers: true, allowMessaging: true, wakeLimit: null,
    })
    serve({ createRun: { id: 'run-9' }, uiStateStatus: 404 })
    renderNewTask()
    await pillReady('om-fix')
    fireEvent.change(textarea(), { target: { value: 'Fix the flaky worktree test' } })
    await startTask()

    await waitFor(() => expect(location()).toBe('/tasks/run-9'))
    const put = requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/ui-state')
    // The other prefs still persist — only the unknowable map is left alone.
    expect(put?.body).not.toHaveProperty('skillUsage')
  })

  it('a WORKFLOW source posts { workflow, task }', async () => {
    draftSource({ source: 'workflow', ref: 'fix-and-verify' })
    serve()
    renderNewTask()
    await pillReady('fix-and-verify')
    fireEvent.change(textarea(), { target: { value: 'Ship it' } })
    await startTask()

    expect(postedBody()).toEqual({ task: 'Ship it', workflow: 'fix-and-verify' })
  })

  it('a workflow PICKED IN THE MENU labels the pill and posts { workflow, task } (#263)', async () => {
    // The full gesture the report asked for: open the picker, click the workflow row, watch the
    // pill take its name — and the pick must STICK through Start onto the POST body.
    serve({ createRun: { id: 'run-wf' } })
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-slot="source-option"][data-source-kind="workflow"][data-source-ref="fix-and-verify"]',
      )!,
    )
    await pillReady('fix-and-verify')
    expect(sourcePill().getAttribute('data-source-kind')).toBe('workflow')
    fireEvent.change(textarea(), { target: { value: 'Ship it with the workflow' } })
    await startTask()

    expect(postedBody()).toEqual({ task: 'Ship it with the workflow', workflow: 'fix-and-verify' })
    await waitFor(() => expect(location()).toBe('/tasks/run-wf'))
  })

  it('NO source posts the plain quick-task, records lastTask:null and no recency entry', async () => {
    serve({ createRun: { id: 'run-plain' } })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Ship it' } })
    await startTask()

    expect(postedBody()).toEqual({ task: 'Ship it', workflow: 'quick-task' })
    await waitFor(() =>
      expect(requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/ui-state')?.body).toEqual({
        // An honest record of a run that picked nothing — and the value that stops an older
        // cockpit restoring a stale skill from this same file.
        lastTask: null,
        // Nothing was picked, so nothing joins the recency list or the frequency map.
      }),
    )
  })

  it('posts worktree:false after opt-out for every single-step source shape', async () => {
    const cases: Array<{
      label: string
      source?: { source: 'skill' | 'workflow'; ref: string }
      overrides: NonNullable<Parameters<typeof serve>[0]>
      expected: Record<string, unknown>
    }> = [
      {
        label: 'Skill',
        overrides: {},
        expected: { workflow: 'quick-task' },
      },
      {
        label: 'om-fix',
        source: { source: 'skill', ref: 'om-fix' },
        overrides: {},
        expected: { steps: [{ id: 'task', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' }] },
      },
      {
        label: 'one-step',
        source: { source: 'workflow', ref: 'one-step' },
        overrides: {
          workflows: {
            workflows: [
              ...WORKFLOWS.workflows,
              { name: 'one-step', source: 'file', steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }] },
            ],
            issues: [],
          },
        },
        expected: { workflow: 'one-step' },
      },
    ]

    for (const testCase of cases) {
      cleanup()
      resetDraft()
      if (testCase.source) draftSource(testCase.source)
      serve(testCase.overrides)
      renderNewTask()
      await pillReady(testCase.label)
      const worktree = document.querySelector('[data-slot="worktree-toggle"]') as HTMLButtonElement
      fireEvent.click(worktree)
      expect(worktree.getAttribute('aria-checked')).toBe('false')
      fireEvent.change(textarea(), { target: { value: `Run ${testCase.label} in place` } })
      await startTask()
      expect(postedBody()).toMatchObject({ ...testCase.expected, worktree: false })
    }
  })

  it('carries an inherited Worktree-off policy into the submitted payload', async () => {
    serve({
      workspaceConfig: {
        ...WORKSPACE_CONFIG,
        composerDefaults: {
          ...WORKSPACE_CONFIG.composerDefaults!,
          inheritedWorktree: false,
        },
      },
    })
    renderNewTask()
    await pillReady()
    const worktree = document.querySelector('[data-slot="worktree-toggle"]') as HTMLButtonElement
    expect(worktree.getAttribute('aria-checked')).toBe('false')
    fireEvent.change(textarea(), { target: { value: 'Use the environment seed' } })
    await startTask()
    expect(postedBody()).toMatchObject({ workflow: 'quick-task', worktree: false })
  })

  it('opens an old variant draft and launches one task', async () => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'Race two attempts', variants: 2 }))
    serve()
    renderNewTask()
    await pillReady()
    await startTask()
    expect(postedBody()).toMatchObject({ task: 'Race two attempts' })
    expect(postedBody()).not.toHaveProperty('variants')
  })

  it('shows a locked native default but omits it from the direct run request', async () => {
    writeDraft({ ...readDraft(), model: 'opus' })
    serve({
      providerStatus: PROVIDERS_MULTI,
      config: {
        defaultModels: { claude: 'native-sonnet', codex: 'gpt-5.6-codex' },
        modelsLocked: true,
      },
    })
    renderNewTask()
    await pillReady()

    const modelPill = document.querySelector('[data-slot="model-pill"]') as HTMLElement
    expect(modelPill.textContent).toContain('native-sonnet')
    expect(modelPill.textContent).not.toContain('opus')
    expect(screen.queryByRole('button', { name: /^Model · / })).toBeNull()

    fireEvent.pointerDown(screen.getByRole('button', { name: /^Runner · / }))
    const runnerOptions = await screen.findAllByRole('menuitemradio')
    fireEvent.click(runnerOptions.find((option) => option.textContent?.includes('Codex')) as HTMLElement)
    await waitFor(() => expect(modelPill.textContent).toContain('gpt-5.6-codex'))

    fireEvent.change(textarea(), { target: { value: 'Use native settings' } })
    await startTask()
    expect(postedBody()).toEqual({
      task: 'Use native settings',
      workflow: 'quick-task',
      runner: 'codex',
    })
  })

  it('single-backend hosts omit `runner` when it matches the server default', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'no runner key' } })
    await startTask()
    expect((postedBody() as Record<string, unknown>).runner).toBeUndefined()
  })

  it('uses the active project default rather than the boot project health default', async () => {
    serve({ health: { ...HEALTH, defaultRunner: 'codex' }, config: { defaultRunner: 'claude' } })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'follow the project default' } })
    await startTask()
    expect((postedBody() as Record<string, unknown>).runner).toBeUndefined()
  })

  it('sends an explicit runner pick when boot health claims that runner is the default', async () => {
    serve({
      health: { ...HEALTH_MULTI, defaultRunner: 'codex' },
      config: { defaultRunner: 'claude' },
      providerStatus: PROVIDERS_MULTI,
    })
    renderNewTask()
    await pillReady()
    fireEvent.pointerDown(document.querySelector('[data-slot="runner-pill"]') as HTMLElement)
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('Codex')) as HTMLElement)
    fireEvent.change(textarea(), { target: { value: 'pin codex' } })
    await startTask()
    expect(postedBody()).toMatchObject({ runner: 'codex' })
  })

  it('uses workspace defaults for a skill and submits both overrides', async () => {
    draftSource({ source: 'skill', ref: 'om-fix' })
    serve()
    renderNewTask()
    await pillReady('om-fix')
    for (const slot of ['autonomous-toggle', 'worktree-toggle']) {
      const control = document.querySelector(`[data-slot="${slot}"]`)!
      expect(control.getAttribute('aria-checked')).toBe('true')
      fireEvent.click(control)
      expect(control.getAttribute('aria-checked')).toBe('false')
    }
    fireEvent.change(textarea(), { target: { value: 'Run in place' } })
    await startTask()
    expect(postedBody()).toMatchObject({ worktree: false })
    expect(postedBody()).not.toHaveProperty('autonomous')
  })

  it('exposes the Worktree switch and its checked state', async () => {
    serve()
    renderNewTask()
    const control = await screen.findByRole('switch', { name: 'Worktree' })
    expect(control.getAttribute('aria-checked')).toBe('true')
    expect(control.getAttribute('data-state')).toBe('checked')
    fireEvent.click(control)
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(control.getAttribute('data-state')).toBe('unchecked')
  })

  it('mutes Base branch while Worktree is off', async () => {
    serve()
    renderNewTask()
    const control = await waitFor(() => document.querySelector('[data-slot="worktree-toggle"]')!)
    const row = document.querySelector('[data-slot="base-branch-row"]')!
    expect(row.hasAttribute('data-inactive')).toBe(false)
    fireEvent.click(control)
    expect(row.hasAttribute('data-inactive')).toBe(true)
    expect(row.textContent).toContain('Not used while Worktree is off.')
    expect(document.querySelector('[data-slot="execution-summary"]')?.hasAttribute('hidden')).toBe(false)
    expect(document.querySelector('[data-slot="execution-summary"]')?.textContent).toContain('no worktree')
  })

  it('lets a multi-step workflow opt out and submits worktree:false', async () => {
    draftSource({ source: 'workflow', ref: 'fix-and-verify' })
    serve({
      workflows: {
        workflows: [
          WORKFLOWS.workflows[0]!,
          {
            name: 'fix-and-verify',
            source: 'file',
            steps: [
              { id: 'fix', name: 'Fix', prompt: '{{task}}' },
              { id: 'verify', name: 'Verify', command: 'npm test' },
            ],
          },
        ],
        issues: [],
      },
    })
    renderNewTask()
    await pillReady('fix-and-verify')

    const worktree = document.querySelector('[data-slot="worktree-toggle"]') as HTMLButtonElement
    expect(worktree.disabled).toBe(false)
    fireEvent.click(worktree)
    expect(worktree.getAttribute('aria-checked')).toBe('false')
    fireEvent.change(textarea(), { target: { value: 'Run the whole workflow in place' } })
    await startTask()
    expect(postedBody()).toMatchObject({ workflow: 'fix-and-verify', worktree: false })
  })

})

describe('drafts and prefill', () => {
  it('text and picker choices survive an unmount/remount (navigation away and back)', async () => {
    serve()
    const first = renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'half-written thought' } })
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.click(document.querySelector('[data-source-ref="fix-and-verify"]') as HTMLElement)
    await pillReady('fix-and-verify')
    first.unmount()

    renderNewTask()
    await pillReady('fix-and-verify')
    expect(textarea().value).toBe('half-written thought')
  })

  it('?skill=&ref= prefill: ref becomes the text, the skill is selected — beating the draft', async () => {
    serve()
    const first = renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'stale draft' } })
    first.unmount()

    renderNewTask('/new?skill=deploy&ref=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fissues%2F5')
    await pillReady('deploy')
    expect(textarea().value).toBe('https://github.com/o/r/issues/5')
    expect(requests.some((r) => r.method === 'POST' && r.url === '/api/v1/runs')).toBe(false)
  })

  it('submit spends the draft text', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'send me' } })
    await startTask()
    await waitFor(() => expect(screen.queryByTestId('elsewhere')).not.toBeNull())

    renderNewTask()
    expect(textarea().value).toBe('')
  })
})

describe('prefill links', () => {
  const runsPosted = () => requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/runs')

  it('prefills and shows one toast, focus on Start, no run', async () => {
    serve()
    renderNewTask('/new?skill=deploy&ref=hello')
    await pillReady('deploy')
    await screen.findByText('Prefilled from link — review and press Start')
    expect(textarea().value).toBe('hello')
    expect(runsPosted()).toHaveLength(0)
    // Focus on Start, so a bare Enter submits the reviewed form.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Start task' })),
    )
  })

  it('the legacy `task` alias prefills like `ref`', async () => {
    serve()
    renderNewTask('/new?task=hello')
    await pillReady()
    await screen.findByText('Prefilled from link — review and press Start')
    expect(textarea().value).toBe('hello')
  })

  it('an unknown skill → honest toast + the quick-task embedding', async () => {
    serve()
    renderNewTask('/new?skill=ghost&ref=hello')
    await screen.findByText('Unknown skill "ghost" — prefilled for quick-task; review and press Start')
    // The intent goes into the text, quick-task resolves it.
    expect(textarea().value).toBe('Use the "ghost" skill on: hello')
    // "quick-task" IS the empty picker now — the prefill lands on it by picking nothing.
    await pillReady()
    expect(sourcePill().getAttribute('data-source-kind')).toBe('none')
    expect(runsPosted()).toHaveLength(0)
  })

  it('cleans the params from the URL', async () => {
    serve()
    renderNewTask('/new?ref=hello')
    await waitFor(() => expect(location()).toBe('/new'))
  })
})

describe('the timer wake-up limit (hearsay-tools/squawk#188)', () => {
  const limit = () => screen.findByRole('combobox', { name: 'Timer wake-up limit' })
  const start = async () => {
    fireEvent.change(textarea(), { target: { value: 'Ship it' } })
    const button = screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(postedBody()).toBeTruthy())
  }

  it('shows the project value and sends nothing while it is inherited', async () => {
    serve({ config: { wakeLimit: 100 } })
    renderNewTask()
    await waitFor(async () => expect((await limit()).textContent).toBe('Default (100)'))
    await start()
    expect(postedBody()).not.toHaveProperty('wakeLimit')
  })

  it('warns for No limit, keeps Start enabled and sends the choice', async () => {
    serve({})
    renderNewTask()
    await chooseOption(await limit(), 'No limit')
    expect(document.querySelector('[data-slot="wake-limit-warning"]')).not.toBeNull()
    await start()
    expect(postedBody()).toMatchObject({ wakeLimit: 'none' })
  })
})

describe('the Start | Plan first toggle', () => {
  it('flips the selected state (#383): aria-checked moves, the submit becomes "Plan task"', async () => {
    serve()
    renderNewTask()
    await pillReady()

    expect(startToggle().getAttribute('aria-checked')).toBe('true')
    expect(planToggle().getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Start task' })).not.toBeNull()

    fireEvent.click(planToggle())
    expect(planToggle().getAttribute('aria-checked')).toBe('true')
    expect(startToggle().getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Plan task' })).not.toBeNull()

    fireEvent.click(startToggle())
    expect(planToggle().getAttribute('aria-checked')).toBe('false')
    expect(startToggle().getAttribute('aria-checked')).toBe('true')
  })

  it('disables the Autonomous toggle in plan mode (planning is interactive)', async () => {
    serve()
    renderNewTask()
    await pillReady()
    const autonomous = () =>
      document.querySelector('[data-slot="autonomous-toggle"]') as HTMLButtonElement

    // Off plan mode the toggle is interactive.
    expect(autonomous().disabled).toBe(false)
    fireEvent.click(planToggle())
    expect(autonomous().disabled).toBe(true)
    expect(autonomous().getAttribute('aria-checked')).toBe('false')
  })

  it('persists in the draft store across unmount/remount', async () => {
    serve()
    const first = renderNewTask()
    await pillReady()
    fireEvent.click(planToggle())
    first.unmount()

    renderNewTask()
    await pillReady()
    expect(planToggle().getAttribute('aria-checked')).toBe('true')
  })
})

describe('plugin new-task options', () => {
  const options = [{ id: 'review', group: 'run', kind: 'toggle', order: 10, label: 'Request review', defaultValue: false,
    hint: 'Ask for review', slot: 'review-option-toggle', hintSlot: 'review-option-subtitle',
    title: 'Turn on to send to review.example/hook', titleOn: 'Updates go to review.example/hook' }]
  const toggle = () => document.querySelector('[data-slot="review-option-toggle"]') as HTMLButtonElement | null

  it('fetches data only and resets the choice across project and host switches', async () => {
    serve({ options })
    const client = createQueryClient()
    const { result, rerender, unmount } = renderHook((id: string) => useComposerOptions(id, false), {
      initialProps: 'first', wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
    try {
      for (const id of ['first', 'second']) {
        rerender(id)
        await waitFor(() => expect(result.current.rows[0]?.on).toBe(false))
        act(() => result.current.rows[0]!.onChange(true))
        expect(result.current.pluginOptions()).toEqual({ review: true })
      }
      initHostContext({ pathname: '/h/remote/p/second/new' })
      rerender('second')
      await waitFor(() => expect(result.current.rows[0]?.on).toBe(false))
      expect(requests.map(r => r.url)).toContain('/api/v1/hosts/remote/api/v1/p/second/cockpit/new-task-options')
      expect(requests.some(r => r.url.includes('/cockpit/components/'))).toBe(false)
    } finally { unmount(); resetHostContextForTests() }
  })

  it('keeps the switch visible during refresh, never sends a pending choice or loses the draft, and restores unchanged choices', async () => {
    const pending = deferredJson<typeof options>()
    const read = vi.fn(pending.fetch).mockResolvedValueOnce(Response.json(options))
    serve({ options: read })
    const { client } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    const row = toggle()!
    fireEvent.click(row)
    fireEvent.change(textarea(), { target: { value: 'keep me' } })
    act(() => { void client.invalidateQueries({ queryKey: ['default', 'new-task-options'] }) })
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(toggle()).toBe(row)
    expect(toggle()?.getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    await waitFor(() => expect(screen.getByText('Checking your task options — try again in a second.')).not.toBeNull())
    expect(textarea().value).toBe('keep me')
    expect(postedBody()).toBeUndefined()
    await act(async () => pending.release([...options, { ...options[0]!, id: 'unrelated', slot: 'other' }]))
    await waitFor(() => expect(toggle()?.getAttribute('aria-checked')).toBe('true'))
    await startTask()
    expect(postedBody()).toHaveProperty('pluginOptions', { review: true })
  })

  it('keeps untouched plugin rows mounted across background refreshes and remounts without flickering', async () => {
    const pendingRefresh = deferredJson<typeof options>()
    const pendingRemount = deferredJson<typeof options>()
    const read = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(options))
      .mockImplementationOnce(pendingRefresh.fetch)
      .mockImplementationOnce(pendingRemount.fetch)
    serve({ options: read })
    const { client, unmount } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    const initialToggle = toggle()!
    act(() => { void client.invalidateQueries({ queryKey: ['default', 'new-task-options'] }) })
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(toggle()).toBe(initialToggle)
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => pendingRefresh.release(options))
    expect(toggle()).toBe(initialToggle)

    unmount()
    const remount = renderHook(() => useComposerOptions(undefined, false), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
    try {
      expect(remount.result.current.rows.map(row => row.id)).toEqual(['review'])
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
      expect(remount.result.current.rows.map(row => row.id)).toEqual(['review'])
      await act(async () => pendingRemount.release(options))
      expect(remount.result.current.rows.map(row => row.id)).toEqual(['review'])
    } finally {
      remount.unmount()
    }
  })

  it('keeps an open option review stable across background refreshes', async () => {
    const changed = [{ ...options[0]!, title: 'Send to new.example', titleOn: 'Sending to new.example' }]
    const pending = deferredJson<typeof options>()
    const read = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(options))
      .mockResolvedValueOnce(Response.json(changed))
      .mockImplementationOnce(pending.fetch)
    serve({ options: read })
    const { client } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    await refresh(client)
    const button = await screen.findByRole('button', { name: 'Use updated option' })
    act(() => { void client.invalidateQueries({ queryKey: ['default', 'new-task-options'] }) })
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
    expect(screen.getByRole('button', { name: 'Use updated option' })).toBe(button)
    expect(screen.queryByText('Checking your task options…')).toBeNull()
    await act(async () => pending.release(changed))
    expect(screen.getByRole('button', { name: 'Use updated option' })).toBe(button)
  })

  const refresh = (client: ReturnType<typeof createQueryClient>) => act(async () => {
    await client.invalidateQueries({ queryKey: ['default', 'new-task-options'] })
  })

  it.each(['Use updated option', 'Continue without it'])('requires a new decision before keyboard start: %s', async decision => {
    const changed = [{ ...options[0], title: 'Send to new.example', titleOn: 'Sending to new.example' }]
    serve({ options: vi.fn().mockResolvedValueOnce(Response.json(options)).mockResolvedValueOnce(Response.json(changed)) })
    const { client } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    fireEvent.change(textarea(), { target: { value: 'keep me' } })
    await refresh(client)
    const choice = await screen.findByRole('button', { name: decision })
    expect(toggle()?.getAttribute('aria-checked')).not.toBe('true')
    await act(async () => { fireEvent.keyDown(textarea(), { key: 'Enter', ctrlKey: true }) })
    expect(postedBody()).toBeUndefined()
    expect(textarea().value).toBe('keep me')
    fireEvent.click(choice)
    await startTask()
    if (decision === 'Use updated option') expect(postedBody()).toHaveProperty('pluginOptions', { review: true })
    else expect(postedBody()).not.toHaveProperty('pluginOptions')
  })

  it('shows a titleOn-only change and keeps review open even when the change reverts', async () => {
    const changed = [{ ...options[0], titleOn: 'Sending to new.example' }]
    serve({ options: vi.fn().mockResolvedValueOnce(Response.json(options))
      .mockResolvedValueOnce(Response.json(changed)).mockResolvedValueOnce(Response.json(options)) })
    const { client } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    fireEvent.change(textarea(), { target: { value: 'keep me' } })
    await refresh(client)
    await screen.findByText(/Sending to new.example/)
    await refresh(client)
    await screen.findByText(/Updates go to review.example/)
    expect(toggle()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue without it' }))
    await startTask()
    expect(postedBody()).not.toHaveProperty('pluginOptions')
  })

  it('requires review again if an option returns default-on after Continue without it', async () => {
    serve({ options: vi.fn().mockResolvedValueOnce(Response.json(options))
      .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([{ ...options[0], defaultValue: true }])) })
    const { client } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    fireEvent.change(textarea(), { target: { value: 'keep me' } })
    await refresh(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Continue without it' }))
    expect(screen.queryByText('Continue without it')).toBeNull()
    await refresh(client)
    await screen.findByRole('button', { name: 'Use updated option' })
    expect(toggle()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue without it' }))
    await startTask()
    expect(postedBody()).toHaveProperty('pluginOptions', { review: false })
  })

  it('offers only Continue without it after removal during plan review', async () => {
    serve({ options: vi.fn().mockResolvedValueOnce(Response.json(options)).mockResolvedValueOnce(Response.json([])) })
    const { client } = renderNewTask()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    await planTask()
    await refresh(client)
    const skip = await screen.findByRole('button', { name: 'Continue without it' })
    expect(screen.queryByText('Use updated option')).toBeNull()
    const start = document.querySelector<HTMLButtonElement>('[data-slot="plan-start"]')!
    expect(start.disabled).toBe(true)
    fireEvent.click(skip)
    fireEvent.click(start)
    await waitFor(() => expect(postedBody()).toBeDefined())
    expect(postedBody()).not.toHaveProperty('pluginOptions')
  })

  it('keeps an explicit off choice off after retry and Continue without it', async () => {
    const current = [{ ...options[0], defaultValue: true }]
    serve({ options: vi.fn().mockResolvedValueOnce(Response.json(current))
      .mockResolvedValueOnce(Response.json({}, { status: 500 }))
      .mockResolvedValueOnce(Response.json([{ ...current[0], hint: 'Changed' }])) })
    const { client } = renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    fireEvent.change(textarea(), { target: { value: 'keep me' } })
    await refresh(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue without it' }))
    await startTask()
    expect(postedBody()).toHaveProperty('pluginOptions', { review: false })
  })

  it('never gates a start on failed discovery without a choice', async () => {
    serve({ options: () => Promise.resolve(Response.json({}, { status: 500 })) })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'keep me' } })
    await startTask()
    expect(postedBody()).not.toHaveProperty('pluginOptions')
  })

  it('renders access options even without core grants and submits explicit false for default-on choices', async () => {
    serve({ options: [{ ...options[0], id: 'notes', group: 'access', label: 'Notes', defaultValue: true }] })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()?.getAttribute('aria-checked')).toBe('true'))
    expect(toggle()!.closest('fieldset')?.textContent).toContain('Task access')
    fireEvent.click(toggle()!)
    fireEvent.change(textarea(), { target: { value: 'do it' } })
    await startTask()
    expect(postedBody()).toMatchObject({ pluginOptions: { notes: false } })
  })

  it('omits disabled options and carries enabled choices into a planned start', async () => {
    serve({ options: [...options, { ...options[0], id: 'direct', slot: 'direct', disabledWhenPlanFirst: true, defaultValue: true }] })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    await planTask()
    expect(document.querySelector<HTMLButtonElement>('[data-slot="direct"]')?.disabled).toBe(true)
    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    await waitFor(() => expect(postedBody()).toBeDefined())
    expect(postedBody()).toHaveProperty('pluginOptions', { review: true })
  })

  it('is not rendered when the server returns no plugin options, and the start body omits pluginOptions', async () => {
    serve({ options: [] })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(requests.some((r) => r.url.endsWith('/cockpit/new-task-options'))).toBe(true))
    expect(toggle()).toBeNull()
    fireEvent.change(textarea(), { target: { value: 'do it' } })
    await startTask()
    expect(postedBody()).not.toHaveProperty('pluginOptions')
  })

  it('renders off when a toggle option is returned, swaps title and titleOn tooltips, and sends pluginOptions once checked', async () => {
    serve({ options })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
    expect(toggle()!.getAttribute('aria-checked')).toBe('false')
    expect(toggle()!.closest('label')!.textContent).toContain('Ask for review')
    expect(toggle()!.closest('label')!.textContent).not.toContain('review.example')
    expect(toggle()!.closest('label')!.getAttribute('title')).toBe('Turn on to send to review.example/hook')
    fireEvent.click(toggle()!)
    expect(toggle()!.getAttribute('aria-checked')).toBe('true')
    expect(toggle()!.closest('label')!.getAttribute('title')).toBe('Updates go to review.example/hook')
    fireEvent.change(textarea(), { target: { value: 'do it' } })
    await startTask()
    expect(postedBody()).toMatchObject({ pluginOptions: { review: true } })
  })

  it('keeps the toggle visible while health is still loading', async () => {
    const pendingHealth = deferredJson<typeof HEALTH>()
    serve({ health: pendingHealth.fetch, options })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(toggle()).not.toBeNull())
  })
})

describe('the plan flow', () => {
  it('submit in plan mode POSTs /api/v1/plan (never /api/v1/runs) and opens the review overlay', async () => {
    serve()
    renderNewTask()
    await planTask('Tighten the flaky suite')

    expect(requests.find((r) => r.url === '/api/v1/plan')?.body).toEqual({
      task: 'Tighten the flaky suite',
    })
    expect(requests.some((r) => r.url === '/api/v1/runs' && r.method === 'POST')).toBe(false)

    // Task line, rationale, numbered cards with skill/check badges and hints.
    expect(document.querySelector('[data-slot="plan-task"]')?.textContent).toBe(
      'Tighten the flaky suite',
    )
    expect(screen.getByText('Implement, verify with tests, then review.')).toBeTruthy()
    expect(stepIds()).toEqual(['implement', 'verify', 'review'])
    expect(document.querySelector('[data-slot="plan-badge-check"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="plan-badge-skill"]')?.textContent).toBe('om-fix')
    expect(screen.getByText('npm test')).toBeTruthy()
  })

  it('a degraded answer shows the fallback note instead of a rationale', async () => {
    serve({ plan: FALLBACK_PLAN })
    renderNewTask()
    await planTask()
    expect(document.querySelector('[data-slot="plan-fallback"]')?.textContent).toBe(
      'planner unavailable — single-step plan',
    )
    expect(document.querySelector('[data-slot="plan-rationale"]')).toBeNull()
    expect(stepIds()).toEqual(['task'])
  })

  it('shows the busy state while planning: "Planning…" on the segment, submit disabled', async () => {
    let release!: () => void
    serve({
      plan: () =>
        new Promise<Response>((resolve) => {
          release = () =>
            resolve(
              new Response(JSON.stringify(PLAN), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            )
        }),
    })
    renderNewTask()
    await pillReady()
    fireEvent.click(planToggle())
    fireEvent.change(textarea(), { target: { value: 'slow plan' } })
    fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))

    await screen.findByText('Planning…')
    expect((screen.getByRole('button', { name: 'Plan task' }) as HTMLButtonElement).disabled).toBe(true)

    release()
    await screen.findByText('Proposed chain')
    expect(screen.queryByText('Planning…')).toBeNull()
  })

  it('✕ removes a step and ↑/↓ reorder (the touch-honest path)', async () => {
    serve()
    renderNewTask()
    await planTask()

    fireEvent.click(screen.getByRole('button', { name: 'Remove step 2' }))
    expect(stepIds()).toEqual(['implement', 'review'])

    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }))
    expect(stepIds()).toEqual(['review', 'implement'])

    // Edges are disabled — the first card cannot move up, the last cannot move down.
    expect((screen.getByRole('button', { name: 'Move step 1 up' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Move step 2 down' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('removing everything leaves the honest empty line and disables Start + Save', async () => {
    serve({ plan: FALLBACK_PLAN })
    renderNewTask()
    await planTask()
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 1' }))

    expect(screen.getByText('(no steps left — discard and plan again)')).toBeTruthy()
    expect((document.querySelector('[data-slot="plan-start"]') as HTMLButtonElement).disabled).toBe(true)
    expect((document.querySelector('[data-slot="plan-save"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('▶ Start posts the EDITED steps inline — the exact wire payload — and navigates', async () => {
    serve({ createRun: { id: 'planned-1' } })
    writeDraft({ ...readDraft(), archiveWhenDone: true, autoMergePr: true, allowMessaging: false })
    renderNewTask()
    await planTask('Tighten the flaky suite')

    fireEvent.click(screen.getByRole('button', { name: 'Remove step 2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }))
    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)

    await waitFor(() =>
      expect(requests.some((r) => r.url === '/api/v1/runs' && r.method === 'POST')).toBe(true),
    )
    expect(postedBody()).toEqual({
      task: 'Tighten the flaky suite',
      archiveWhenDone: true,
      autoMergePr: true,
      allowMessaging: false,
      steps: [
        { id: 'review', name: 'Review', skill: 'om-fix', prompt: 'Review the changes for {{task}}' },
        { id: 'implement', name: 'Implement', prompt: '{{task}}' },
      ],
    })
    await waitFor(() => expect(location()).toBe('/tasks/planned-1'))
  })

  it('▶ Start sends the account selected for the displayed model catalog', async () => {
    serve({ agentProfiles: ACCOUNTS })
    writeDraft({ ...readDraft(), agentProfile: 'klaudiusz' })
    renderNewTask()
    await planTask('Plan on the selected account')
    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    await waitFor(() => expect(postedBody()).toMatchObject({ agentProfile: 'klaudiusz' }))
  })

  it('Plan first sends the selected account when the stored default runner is not registered', async () => {
    serve({ config: { defaultRunner: 'ghost' }, agentProfiles: ACCOUNTS })
    writeDraft({ ...readDraft(), agentProfile: 'klaudiusz' })
    renderNewTask()
    await planTask('Plan on the resolved runner')
    expect(requests.find((request) => request.url === '/api/v1/plan')?.body).toMatchObject({
      task: 'Plan on the resolved runner',
      agentProfile: 'klaudiusz',
    })
    // No registered-only read names the unknown id: /models and /runner-skills wait for the list.
    expect(requests.some((request) => request.url.includes('runner=ghost') || request.url.includes('/models/ghost'))).toBe(false)
  })

  it('▶ Start omits a locked native default from the planned run request', async () => {
    serve({
      config: { defaultModels: { claude: 'native-sonnet' }, modelsLocked: true },
      createRun: { id: 'planned-native' },
    })
    renderNewTask()
    await planTask('Plan with native settings')
    expect((document.querySelector('[data-slot="model-pill"]') as HTMLElement).textContent).toContain(
      'native-sonnet',
    )

    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    await waitFor(() => expect(postedBody()).toBeDefined())
    expect(postedBody()).toEqual({
      task: 'Plan with native settings',
      steps: PLAN.steps,
    })
  })

  it('▶ Start uses project config while boot health is still pending', async () => {
    const delayedHealth = deferredJson<HealthResponse>()
    serve({ health: delayedHealth.fetch, createRun: { id: 'planned-before-health' } })
    renderNewTask()
    await planTask('Plan before health resolves')

    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    await waitFor(() => expect(postedBody()).toBeDefined())

    expect((postedBody() as Record<string, unknown>).runner).toBeUndefined()
    delayedHealth.release(HEALTH)
  })

  it('does not start a reviewed plan after provider status loses every connection', async () => {
    let current = PROVIDERS_CONNECTED
    serve({
      providerStatus: () =>
        Promise.resolve(
          new Response(JSON.stringify(current), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    })
    const { client } = renderNewTask()
    await planTask('Wait for a connected provider')

    current = PROVIDERS_NONE
    await client.invalidateQueries({ queryKey: workspaceQueryKeys.providerStatus })
    await waitFor(() => expect(textarea().disabled).toBe(true))
    const start = document.querySelector<HTMLButtonElement>('[data-slot="plan-start"]')!
    expect(start.disabled).toBe(true)
    expect(screen.getByText('Connect an agent provider before starting a task.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Configure providers' }).getAttribute('href')).toBe(
      '/settings/agent-defaults#providers',
    )
    start.removeAttribute('disabled')
    fireEvent.click(start)

    expect(requests.some((request) => request.url === '/api/v1/runs')).toBe(false)
  })

  it('embeds plan review in the page and Escape restores focus to the untouched draft', async () => {
    serve()
    renderNewTask()
    await planTask('keep the keyboard draft')

    expect(screen.getByRole('heading', { name: 'New task / Plan first', level: 1 })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    const review = document.querySelector('[data-slot="plan-review"]')!
    expect(document.activeElement).toBe(review)
    fireEvent.click(screen.getByRole('button', { name: 'Save as chain' }))
    const save = await screen.findByRole('dialog')
    fireEvent.keyDown(save, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.querySelector('[data-slot="plan-review"]')).toBe(review)
    fireEvent.keyDown(review, { key: 'Escape' })

    await waitFor(() => expect(document.querySelector('[data-slot="plan-review"]')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(textarea()))
    expect(textarea().value).toBe('keep the keyboard draft')
    expect(requests.some((r) => r.url === '/api/v1/runs' && r.method === 'POST')).toBe(false)
  })

  it('Discard closes the review and hands back the draft untouched', async () => {
    serve()
    renderNewTask()
    await planTask('keep this text')

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByText('Proposed chain')).toBeNull())
    expect(textarea().value).toBe('keep this text')
    expect(requests.some((r) => r.url === '/api/v1/runs' && r.method === 'POST')).toBe(false)
  })
})

describe('save as chain', () => {
  it('asks for the name in a dialog and posts { name, steps } — no overwrite key uninvited', async () => {
    serve()
    renderNewTask()
    await planTask()

    fireEvent.click(document.querySelector('[data-slot="plan-save"]') as HTMLElement)
    const nameInput = await screen.findByLabelText('Chain name')
    fireEvent.change(nameInput, { target: { value: '  my chain  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))

    await waitFor(() =>
      expect(requests.some((r) => r.url === '/api/v1/workflows' && r.method === 'POST')).toBe(true),
    )
    expect(requests.find((r) => r.url === '/api/v1/workflows' && r.method === 'POST')?.body).toEqual({
      name: 'my chain',
      steps: PLAN.steps,
    })
    // Dialog closes on success; the review itself stays open (start is a separate decision).
    await waitFor(() => expect(screen.queryByLabelText('Chain name')).toBeNull())
    expect(screen.getByText('Proposed chain')).toBeTruthy()
    await screen.findByText('Saved — my-chain.yaml')
  })

  it('a 409 opens the overwrite confirm; Yes retries with overwrite: true', async () => {
    serve({
      saveWorkflow: [
        { status: 409, body: { error: 'workflow file already exists: x.yaml', exists: true } },
        { status: 201, body: { path: '.ai/cezar/workflows/my-chain.yaml', name: 'my chain' } },
      ],
    })
    renderNewTask()
    await planTask()

    fireEvent.click(document.querySelector('[data-slot="plan-save"]') as HTMLElement)
    fireEvent.change(await screen.findByLabelText('Chain name'), { target: { value: 'my chain' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))

    await screen.findByText('Overwrite “my chain”?')
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite chain' }))

    await waitFor(() => {
      const saves = requests.filter((r) => r.url === '/api/v1/workflows' && r.method === 'POST')
      expect(saves).toHaveLength(2)
      expect(saves[1]?.body).toEqual({ name: 'my chain', steps: PLAN.steps, overwrite: true })
    })
    await waitFor(() => expect(screen.queryByLabelText('Chain name')).toBeNull())
  })

  it('a non-409 failure surfaces the server message and keeps the dialog open', async () => {
    serve({ saveWorkflow: [{ status: 400, body: { error: 'step 2: needs prompt or command' } }] })
    renderNewTask()
    await planTask()

    fireEvent.click(document.querySelector('[data-slot="plan-save"]') as HTMLElement)
    fireEvent.change(await screen.findByLabelText('Chain name'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))

    await screen.findByText('step 2: needs prompt or command')
    expect(screen.getByLabelText('Chain name')).toBeTruthy()
  })
})

describe('retained task submission (#164)', () => {
  it('keeps prompt and attachments read-only during delayed success and blocks repeat submits', async () => {
    const delayed = deferredJson<{ id: string }>()
    serve({ createRun: delayed.fetch })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: '  Keep this prompt  ' } })
    fireEvent.paste(textarea(), { clipboardData: { items: [{ kind: 'file', getAsFile: () => new File(['notes'], 'notes.txt', { type: 'text/plain' }) }] } })
    await screen.findByRole('button', { name: 'Remove notes.txt' })
    await startTask()
    expect(textarea().value).toBe('  Keep this prompt  ')
    expect(textarea().readOnly).toBe(true)
    expect(screen.getByText('Execution settings').closest('[inert]')).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Remove notes.txt' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Starting task…').getAttribute('role')).toBe('status')
    for (const keys of [{}, { ctrlKey: true }, { metaKey: true }]) fireEvent.keyDown(textarea(), { key: 'Enter', ...keys })
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    expect(requests.filter(r => r.method === 'POST' && r.url === '/api/v1/runs')).toHaveLength(1)
    await act(async () => delayed.release({ id: 'delayed-task' }))
    await waitFor(() => expect(location()).toBe('/tasks/delayed-task'))
    expect(readDraft().text).toBe('')
  })

  it.each([503, 504])('retains failed draft and offers a deliberate retry after HTTP %s', async (status) => {
    serve({ createRun: { error: status === 504 ? 'Gateway timeout' : 'Service unavailable' }, createRunStatus: status })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Retain on failure' } })
    await startTask()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Your draft is kept.'))
    // A 504 is the answer of a proxy: the task may be there.
    expect(screen.getByRole('alert').textContent?.includes('Check In flight before you start again.')).toBe(status === 504)
    expect(screen.getByRole('alert').textContent).toContain(status === 504 ? 'Gateway timeout' : 'Service unavailable')
    expect(textarea().value).toBe('Retain on failure')
    expect(textarea().readOnly).toBe(false)
    expect(readDraft().text).toBe('Retain on failure')
    expect(requests.filter(r => r.method === 'POST' && r.url === '/api/v1/runs')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    await waitFor(() => expect(requests.filter(r => r.method === 'POST' && r.url === '/api/v1/runs')).toHaveLength(2))
  })

  it('locks a form that opens during the start, and empties it when the start is answered', async () => {
    const delayed = deferredJson<{ id: string }>()
    serve({ createRun: delayed.fetch })
    const first = renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Old task' } })
    await startTask()
    first.unmount()
    renderNewTask()
    await pillReady()
    expect(textarea().value).toBe('Old task')
    expect(textarea().readOnly).toBe(true)
    expect(screen.getByText('Starting task…')).not.toBeNull()
    fireEvent.keyDown(textarea(), { key: 'Enter', ctrlKey: true })
    expect(requests.filter(r => r.method === 'POST' && r.url === '/api/v1/runs')).toHaveLength(1)
    await act(async () => delayed.release({ id: 'old-task' }))
    await waitFor(() => expect(textarea().value).toBe(''))
    expect(textarea().readOnly).toBe(false)
    expect(readDraft().text).toBe('')
    expect(location()).toBe('/new')
    expect(await screen.findByRole('button', { name: 'Open task' })).not.toBeNull()
  })
})

it('a late plan start clears the plan and the text of a form that opened again', async () => {
  const delayed = deferredJson<{ id: string }>()
  serve({ createRun: delayed.fetch })
  const first = renderNewTask('/new')
  await planTask('Old planned task')
  fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
  await waitFor(() => expect(requests.some(r => r.url === '/api/v1/runs' && r.method === 'POST')).toBe(true))
  first.unmount()
  renderNewTask()
  const start = document.querySelector('[data-slot="plan-start"]') as HTMLButtonElement
  expect(start.disabled).toBe(true)
  await act(async () => delayed.release({ id: 'old-created-task' }))
  await waitFor(() => expect(document.querySelector('[data-slot="plan-review"]')).toBeNull())
  expect(readDraft().text).toBe('')
  expect(textarea().value).toBe('')
})

it('clears the submitted dictation draft after delayed creation succeeds', async () => {
  let recognition!: { onresult: ((event: unknown) => void) | null }
  vi.stubGlobal('SpeechRecognition', class {
    onresult = null
    onerror = null
    onend = null
    start() { recognition = this }
    stop() {}
    abort() {}
  })
  const delayed = deferredJson<{ id: string }>()
  serve({ createRun: delayed.fetch })
  renderNewTask()
  await pillReady()
  fireEvent.change(textarea(), { target: { value: 'Typed' } })
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }))
  act(() => recognition.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'and spoken' } }] }))
  fireEvent.click(screen.getByRole('button', { name: 'Insert transcription and send' }))
  await waitFor(() => expect(postedBody()).toMatchObject({ task: 'Typed and spoken' }))
  expect(textarea().value).toBe('Typed and spoken')
  expect(readDraft().text).toBe('Typed and spoken')
  await act(async () => delayed.release({ id: 'dictated-task' }))
  await waitFor(() => expect(location()).toBe('/tasks/dictated-task'))
  expect(readDraft().text).toBe('')
})

// A back click can overtake the thread transition before even its loading fallback commits.
it.each([
  { mode: 'direct', boundary: 'outer' },
  { mode: 'plan', boundary: 'outer' },
  { mode: 'direct', boundary: 'inner' },
  { mode: 'plan', boundary: 'inner' },
] as const)('clears the spent $mode draft with the $boundary thread boundary', async ({ mode, boundary }) => {
  serve({ createRun: { id: 'suspended-task' } })
  renderNewTask('/new', boundary)
  await pillReady()
  if (mode === 'plan') await planTask('Spent task')
  else fireEvent.change(textarea(), { target: { value: 'Spent task' } })
  const original = textarea()
  const push = window.history.pushState.bind(window.history)
  let returned = false
  const navigation = vi.spyOn(window.history, 'pushState').mockImplementation((...args) => {
    push(...args)
    if (window.location.pathname === '/tasks/suspended-task') queueMicrotask(() => {
      fireEvent.click(screen.getByRole('link', { name: 'New task' }))
      returned = true
    })
  })
  try {
    if (mode === 'plan') fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    else await startTask()
    await waitFor(() => expect(returned).toBe(true))
    await waitFor(() => expect(location()).toBe('/new'))
    expect(textarea()).toBe(original)
    expect(textarea().value).toBe('')
    expect(readDraft().text).toBe('')
  } finally {
    navigation.mockRestore()
  }
})

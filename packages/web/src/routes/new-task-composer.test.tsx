import { CONFIG, HEALTH, HEALTH_MULTI, HEALTH_ALL, HEALTH_NO_GIT, PROVIDERS_CONNECTED, PROVIDERS_MULTI, PROVIDERS_NONE, WORKFLOWS, REPO, REPO_NO_GIT, WORKSPACE_CONFIG, requests, deferredJson, serve, renderNewTask, textarea, sourcePill, location, draftSource, pillReady, startTask, postedBody, ACCOUNTS, runnerPill, pickFrom } from './new-task.testkit'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceQueryKeys } from '@/api/queries'
import type { HealthResponse, ProviderStatusResponse } from '@open-mercato/cezar-api-client'
import { resetToasts } from '@/components/ui/toaster'
import { hasUnsentInput } from '@/lib/version-reload'
import { readDraft, resetDraft, writeDraft } from './new-task-draft'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { hostStorageKey } from '@/lib/host-storage'
import { RUNNER_PILL_SHOWN_STORAGE_KEY } from '@/lib/runner-pill-shown'

beforeAll(() => {
  // cmdk scrolls the selected item into view; jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  resetDraft()
  // Each test starts as a first visit: no remembered runner pill (hearsay-tools/squawk#4944).
  localStorage.removeItem(hostStorageKey(RUNNER_PILL_SHOWN_STORAGE_KEY))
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


/** One connected runner, the others disabled: nothing to choose, install or sign in to. A signed-out
 *  enabled runner would be a sign-in link (hearsay-tools/squawk#4116), which opens the pill. */
const PROVIDERS_NONE_MISSING: ProviderStatusResponse = { providers: [
  { provider: 'claude', status: 'connected', enabled: true },
  { provider: 'codex', status: 'disconnected', enabled: false },
  { provider: 'opencode', status: 'disconnected', enabled: false },
] }

describe('the hero surface', () => {
  it('keeps default-off completion switches in the draft and sends them on create', async () => {
    serve()
    const view = renderNewTask()
    await pillReady()
    const execution = document.querySelector('[data-slot="execution-options"]')!
    expect(screen.queryByText('After Done', { selector: 'legend:not(.sr-only)' })).toBeNull()
    expect(screen.queryByText('Merge runs before archive when both are on.')).toBeNull()
    for (const name of ['Archive when Done', 'Auto-merge PR']) {
      const control = screen.getByRole('switch', { name })
      expect(execution.contains(control)).toBe(true)
      expect(control.getAttribute('aria-checked')).toBe('false')
      fireEvent.click(control)
    }
    expect(screen.getByText('Merge runs before archive when both are on.')).toBeTruthy()
    view.unmount()
    renderNewTask()
    await pillReady()
    expect(screen.getByRole('switch', { name: 'Auto-merge PR' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('switch', { name: 'Archive when Done' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.change(textarea(), { target: { value: 'Ship it' } })
    await startTask()
    expect(postedBody()).toMatchObject({ archiveWhenDone: true, autoMergePr: true })
  })

  it('defaults task access on and sends an explicit off on create (hearsay-tools/cezarion#2784)', async () => {
    serve()
    renderNewTask()
    await pillReady()
    const execution = document.querySelector('[data-slot="execution-options"]')!
    const group = screen.getByRole('group', { name: 'Task access' })
    expect(execution.contains(group)).toBe(true)
    const workers = screen.getByRole('switch', { name: `Allow Squawk workers` })
    const messaging = screen.getByRole('switch', { name: 'Allow task messaging' })
    expect(workers.getAttribute('aria-checked')).toBe('true')
    expect(messaging.getAttribute('aria-checked')).toBe('true')
    expect(document.getElementById(workers.getAttribute('aria-describedby')!)?.textContent).toBe(
      `Agents in this task can start Squawk workers. Each worker is a separate paid agent session. Worker limits cap resources, not spending.`,
    )
    expect(document.getElementById(messaging.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Agents in this task can message other tasks in this project.',
    )
    fireEvent.click(workers)
    expect(workers.getAttribute('aria-checked')).toBe('false')
    fireEvent.change(textarea(), { target: { value: 'Ship it' } })
    await startTask()
    expect(postedBody()).toMatchObject({ allowWorkers: false })
    expect(postedBody()).not.toHaveProperty('allowMessaging')
  })

  it('inherits project false defaults from /config and sends explicit true when toggled on', async () => {
    serve({ config: { ...CONFIG, allowWorkers: false, effectiveAllowWorkers: false, allowMessaging: false, effectiveAllowMessaging: false } })
    renderNewTask()
    await pillReady()
    const workers = screen.getByRole('switch', { name: 'Allow Squawk workers' })
    const messaging = screen.getByRole('switch', { name: 'Allow task messaging' })
    expect(workers.getAttribute('aria-checked')).toBe('false')
    expect(messaging.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(workers)
    expect(workers.getAttribute('aria-checked')).toBe('true')
    fireEvent.change(textarea(), { target: { value: 'Override workers on' } })
    await startTask()
    expect(postedBody()).toMatchObject({ allowWorkers: true })
    expect(postedBody()).not.toHaveProperty('allowMessaging')
  })

  it('inherits selected workflow delegation defaults and shows custom depth summary on /new', async () => {
    serve({
      config: { ...CONFIG, allowWorkers: false, effectiveAllowWorkers: false, allowMessaging: true, effectiveAllowMessaging: true },
      workflows: {
        workflows: [
          { name: 'quick-task', description: 'One step', source: 'built-in', steps: [{ id: 'task', prompt: '{{task}}' }] },
          {
            name: 'epic-campaign',
            description: 'Campaign workflow',
            source: 'file',
            allowWorkers: true,
            allowMessaging: false,
            spawnGrant: {
              kinds: ['owned-isolated', 'shared'],
              live: 10,
              children: {
                kinds: ['owned-isolated', 'shared'],
                live: 3,
                children: { kinds: ['shared'], live: 1 },
              },
            },
            steps: [{ id: 'campaign', prompt: '{{task}}' }],
          },
        ],
        issues: [],
      },
    })
    writeDraft({ ...readDraft(), source: { source: 'workflow', ref: 'epic-campaign' } })
    renderNewTask()
    await pillReady('epic-campaign')
    const workers = screen.getByRole('switch', { name: 'Allow Squawk workers' })
    const messaging = screen.getByRole('switch', { name: 'Allow task messaging' })
    expect(workers.getAttribute('aria-checked')).toBe('true')
    expect(messaging.getAttribute('aria-checked')).toBe('false')
    expect(document.querySelector('[data-slot="workflow-delegation-summary"]')?.textContent).toBe(
      'Workflow delegation: 3 hops · Root → L1 → L2 → L3',
    )

    // Plan-first runs inline steps with project defaults, not the selected workflow's overrides.
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    expect(workers.getAttribute('aria-checked')).toBe('false')
    expect(messaging.getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[data-slot="workflow-delegation-summary"]')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: 'Run now' }))
    expect(workers.getAttribute('aria-checked')).toBe('true')
    expect(messaging.getAttribute('aria-checked')).toBe('false')
    expect(document.querySelector('[data-slot="workflow-delegation-summary"]')?.textContent).toBe(
      'Workflow delegation: 3 hops · Root → L1 → L2 → L3',
    )

    fireEvent.change(textarea(), { target: { value: 'Run epic' } })
    await startTask()
    expect(postedBody()).toMatchObject({ workflow: 'epic-campaign' })
    expect(postedBody()).not.toHaveProperty('allowWorkers')
    expect(postedBody()).not.toHaveProperty('allowMessaging')
  })

  it.each([
    { label: 'workers absent alone', workers: false, conversations: true },
    { label: 'conversations absent alone', workers: true, conversations: false },
    { label: 'both absent', workers: false, conversations: false },
  ])('gates task access switches when $label and preserves saved draft grants (hearsay-tools/squawk#4810)', async ({ workers, conversations }) => {
    const { workers: _w, conversations: _c, ...restCapabilities } = HEALTH.capabilities
    serve({
      health: {
        ...HEALTH,
        capabilities: {
          ...restCapabilities,
          ...(workers ? { workers: true } : {}),
          ...(conversations ? { conversations: true } : {}),
        },
      },
    })
    writeDraft({ ...readDraft(), allowWorkers: false, allowMessaging: false })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(requests.some((request) => request.url === '/api/v1/health')).toBe(true))
    expect(screen.queryByRole('switch', { name: 'Allow Squawk workers' }) !== null).toBe(workers)
    expect(screen.queryByRole('switch', { name: 'Allow task messaging' }) !== null).toBe(conversations)
    expect(screen.queryByRole('group', { name: 'Task access' }) !== null).toBe(workers || conversations)
    fireEvent.change(textarea(), { target: { value: 'Ship with preserved grants' } })
    await startTask()
    expect(postedBody()).toMatchObject({ allowWorkers: false, allowMessaging: false })
  })

  it('keeps task access switches hidden while health is unknown so absent features never flash (hearsay-tools/squawk#4810)', async () => {
    const pendingHealth = deferredJson<typeof HEALTH>()
    serve({ health: pendingHealth.fetch })
    renderNewTask()
    await pillReady()
    expect(screen.queryByRole('group', { name: 'Task access' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Allow Squawk workers' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Allow task messaging' })).toBeNull()

    pendingHealth.release(HEALTH)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Allow Squawk workers' })).toBeTruthy())
    expect(screen.getByRole('switch', { name: 'Allow task messaging' })).toBeTruthy()
  })

  it('describes the selected working directory under Worktree', async () => {
    serve()
    renderNewTask()
    await pillReady()
    const worktree = screen.getByRole('switch', { name: 'Worktree' })
    expect(worktree.closest('label')!.textContent).toContain('Changes stay in a separate working copy.')
    fireEvent.click(worktree)
    expect(worktree.closest('label')!.textContent).toContain('Changes are made in the current working directory.')
  })

  // hearsay-tools/cezarion#1605: Base branch sits above Autonomous. Inserting it when `/repo`
  // answered moved that toggle mid-click, so a browser's second click hit the Base branch row.
  // Removing it when `/repo` failed moved the toggle the same way.
  it.each([
    { outcome: 'answers', status: 200 },
    { outcome: 'fails', status: 404 },
  ])('keeps the rows above Autonomous in place when the repo $outcome', async ({ status }) => {
    let answerRepo!: () => void
    serve({
      repo: () => new Promise<Response>((resolve) => {
        const body = status === 200 ? REPO : { error: 'no repo' }
        answerRepo = () => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
      }),
    })
    const { client } = renderNewTask()
    await pillReady()
    const rowsAboveAutonomous = () => {
      const rows: Element[] = []
      for (let row = screen.getByRole('switch', { name: 'Autonomous' }).closest('label')!.previousElementSibling; row; row = row.previousElementSibling) rows.push(row)
      return rows
    }
    const pending = rowsAboveAutonomous()
    expect(pending[0]?.textContent).toContain('Base branch')
    answerRepo()
    const repoStatus = () => client.getQueryCache().findAll().find((query) => query.queryKey.at(-1) === 'repo')?.state.status
    await waitFor(() => {
      expect(repoStatus()).toBe(status === 200 ? 'success' : 'error')
      const settled = rowsAboveAutonomous()
      expect(settled).toHaveLength(pending.length)
      expect(settled.every((row, index) => row === pending[index])).toBe(true)
    })
    expect(document.querySelector('[data-slot="base-pill"]') !== null).toBe(status === 200)
  })

  it('keeps run options in an open disclosure whose summary follows the choices and whose toggle keeps the draft', async () => {
    serve({ health: HEALTH_MULTI, providerStatus: PROVIDERS_MULTI })
    renderNewTask()
    await pillReady()
    const summary = screen.getByText('Execution settings')
    const disclosure = summary.closest('details')!
    expect(disclosure).not.toBeNull()
    expect(disclosure.open).toBe(true)
    expect(summary.parentElement?.textContent).toContain('Claude Code')
    const model = screen.getByRole('button', { name: /^Model · / })
    fireEvent.pointerDown(model)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /sonnet/ }))
    expect(summary.parentElement?.textContent).toContain('sonnet')
    fireEvent.change(textarea(), { target: { value: 'Keep this draft' } })
    const originalTextarea = textarea()
    fireEvent.click(summary)
    fireEvent.click(summary)
    expect(textarea()).toBe(originalTextarea)
    expect(textarea().value).toBe('Keep this draft')
    expect(screen.getByRole('button', { name: /^Model · / })).toBe(model)
  })

  it('focuses the textarea once the composer is enabled', async () => {
    serve()
    renderNewTask()
    await pillReady()
    // ⌘N drops you here to type — after the provider check enables the composer, the caret
    // must land in the box without the user clicking it.
    await waitFor(() => expect(document.activeElement).toBe(textarea()))
  })

  it.each([false, true])('restores sidebar focus after providers load unless the user moved it: %s', async (moveFocus) => {
    const providers = deferredJson<typeof PROVIDERS_CONNECTED>()
    serve({ providerStatus: providers.fetch })
    const anchor = document.createElement('a')
    anchor.href = '/new'
    document.body.append(anchor)
    anchor.focus()
    const view = renderNewTask()
    try {
      expect(textarea().disabled).toBe(true)
      expect(document.activeElement).toBe(anchor)
      const other = screen.getByRole('switch', { name: 'Autonomous' })
      if (moveFocus) other.focus()
      await act(async () => { providers.release(PROVIDERS_CONNECTED) })
      await waitFor(() => expect(textarea().disabled).toBe(false))
      await waitFor(() => expect(document.activeElement).toBe(moveFocus ? other : textarea()))
    } finally {
      view.unmount()
      anchor.remove()
    }
  })

  it('keeps the scroll position when the late provider check focuses the textarea', async () => {
    const providers = deferredJson<typeof PROVIDERS_CONNECTED>()
    serve({ providerStatus: providers.fetch })
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus')
    const view = renderNewTask()
    try {
      expect(textarea().disabled).toBe(true)
      await act(async () => { providers.release(PROVIDERS_CONNECTED) })
      await waitFor(() => expect(document.activeElement).toBe(textarea()))
      // A phone user who scrolled to Execution settings meanwhile must stay there
      // (hearsay-tools/squawk#4790); jsdom has no layout, so the scroll option is the observable.
      // The mount autofocus also calls focus(), but on the still-disabled textarea, where it is a no-op.
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    } finally {
      view.unmount()
      focus.mockRestore()
    }
  })
})

describe('the reload-on-upgrade guard on /new (hearsay-tools/squawk#4094)', () => {
  it('trusts the draft text only while its localStorage write succeeds', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Kept in localStorage' } })
    expect(hasUnsentInput()).toBe(false)

    const realSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith('cez-new-task-draft')) throw new DOMException('Quota exceeded', 'QuotaExceededError')
      realSetItem.call(this, key, value)
    })
    try {
      fireEvent.change(textarea(), { target: { value: 'Storage is full now' } })
      expect(hasUnsentInput()).toBe(true)
    } finally {
      setItem.mockRestore()
    }
  })
})

describe('picker data flows', () => {
  it('hides the runner pill on a single-backend host with no missing CLI', async () => {
    serve({ providerStatus: PROVIDERS_NONE_MISSING })
    renderNewTask()
    await pillReady()
    expect(document.querySelector('[data-slot="runner-pill"]')).toBeNull()
    expect(document.querySelector('[data-slot="model-pill"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="effort-pill"]')).not.toBeNull()
  })

  it('opens the runner pill for its install links when no provider is connected', async () => {
    serve({ providerStatus: PROVIDERS_NONE })
    renderNewTask()
    const pill = await waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>('[data-slot="runner-pill"]')
      expect(element?.disabled).toBe(false)
      return element!
    })
    fireEvent.pointerDown(pill)
    const link = await screen.findByRole('menuitem', { name: /Codex/ })
    expect(link.getAttribute('href')).toBe('/settings/global/agents#agent-codex')
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0)
  })

  it('shows the runner pill on a single-backend host when a CLI is missing, linking to its Settings card', async () => {
    serve()
    renderNewTask()
    await pillReady()
    const pill = await waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>('[data-slot="runner-pill"]')
      expect(element).not.toBeNull()
      return element!
    })
    fireEvent.pointerDown(pill)
    const link = await screen.findByRole('menuitem', { name: /OpenCode/ })
    expect(link.getAttribute('href')).toBe('/settings/global/agents#agent-opencode')
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(1)
  })

  it.each([{ levels: ['low'] }, { levels: [] }])('resets unsupported effort for discovered levels $levels before submission', async ({ levels }) => {
    serve({
      health: HEALTH_MULTI,
      providerStatus: PROVIDERS_MULTI,
      models: {
        runner: 'codex',
        models: [
          { id: 'gpt-wide', label: 'gpt-wide', description: '', effortLevels: ['high', 'xhigh'] },
          { id: 'gpt-lean', label: 'gpt-lean', description: '', effortLevels: levels },
        ],
        source: 'live',
        stale: false,
      },
    })
    renderNewTask()
    await pillReady()

    const runner = document.querySelector('[data-slot="runner-pill"]') as HTMLElement
    fireEvent.pointerDown(runner)
    let options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('Codex')) as HTMLElement)
    await waitFor(() => expect(runner.textContent).toContain('Codex'))

    const model = document.querySelector('[data-slot="model-pill"]') as HTMLElement
    fireEvent.pointerDown(model)
    let modelOption: HTMLElement | undefined
    await waitFor(() => {
      modelOption = screen.getAllByRole('menuitemradio')
        .find((option) => option.textContent?.includes('gpt-wide'))
      expect(modelOption).toBeDefined()
    })
    fireEvent.click(modelOption as HTMLElement)

    const effort = screen.getByRole('button', { name: /^Effort · / })
    fireEvent.pointerDown(effort)
    options = await screen.findAllByRole('menuitemradio')
    expect(options).toHaveLength(3)
    expect(options.some((option) => option.textContent?.includes('low'))).toBe(false)
    fireEvent.click(options.find((option) => option.textContent?.includes('xhigh')) as HTMLElement)
    expect(effort.textContent).toContain('xhigh')

    fireEvent.pointerDown(model)
    options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('gpt-lean')) as HTMLElement)
    await waitFor(() => expect(effort.textContent).toContain('Runner default'))
    fireEvent.pointerDown(effort)
    expect(await screen.findAllByRole('menuitemradio')).toHaveLength(1 + levels.length)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    fireEvent.change(textarea(), { target: { value: 'use supported effort only' } })
    await startTask()
    expect(postedBody()).toMatchObject({ runner: 'codex', model: 'gpt-lean' })
    expect((postedBody() as { effort?: string | undefined }).effort).toBeUndefined()
  })

  it('keeps the agent pickers disabled until the runners list answers', async () => {
    const runners = deferredJson<typeof RUNNERS_RESPONSE>()
    serve({ health: HEALTH_MULTI, providerStatus: PROVIDERS_MULTI, runners: runners.fetch })
    const { client } = renderNewTask()
    const modelPill = () => document.querySelector<HTMLButtonElement>('[data-slot="model-pill"]')
    // Provider status has answered, so only the runners list holds the pickers.
    await waitFor(() => expect(client.getQueryData(workspaceQueryKeys.providerStatus)).toBeDefined())
    await waitFor(() => expect(requests.some((r) => r.url === '/api/v1/runners')).toBe(true))
    expect(modelPill()?.disabled).toBe(true)
    // The runner slot is held, disabled, while the list loads (hearsay-tools/squawk#4944).
    expect(document.querySelector<HTMLButtonElement>('[data-slot="runner-pill"]')?.disabled).toBe(true)

    act(() => runners.release(RUNNERS_RESPONSE))
    await waitFor(() => expect(modelPill()?.disabled).toBe(false))
    expect(document.querySelector<HTMLButtonElement>('[data-slot="runner-pill"]')?.disabled).toBe(false)
  })

  it('applies a linked runner when the runners list answers after the composer opens', async () => {
    const runners = deferredJson<typeof RUNNERS_RESPONSE>()
    serve({ health: HEALTH_MULTI, providerStatus: PROVIDERS_MULTI, runners: runners.fetch })
    renderNewTask('/new?runner=codex')
    await waitFor(() => expect(requests.some((r) => r.url === '/api/v1/runners')).toBe(true))

    act(() => runners.release(RUNNERS_RESPONSE))
    await waitFor(() => expect(document.querySelector('[data-slot="runner-pill"]')?.textContent).toContain('Codex'))
  })

  it('shows the runner pill with >1 backend, and switching runner swaps the model presets', async () => {
    serve({ health: HEALTH_MULTI, providerStatus: PROVIDERS_MULTI })
    renderNewTask()
    await pillReady()

    const runnerPill = () => document.querySelector('[data-slot="runner-pill"]') as HTMLElement
    await waitFor(() => expect(runnerPill()).not.toBeNull())
    expect(runnerPill().textContent).toContain('Claude Code')

    // claude's presets first…
    fireEvent.pointerDown(document.querySelector('[data-slot="model-pill"]') as HTMLElement)
    let options = await screen.findAllByRole('menuitemradio')
    expect(options.map((o) => o.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('opus'), expect.stringContaining('sonnet')]),
    )
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0))

    // …pick codex…
    fireEvent.pointerDown(runnerPill())
    options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Codex')) as HTMLElement)
    await waitFor(() => expect(runnerPill().textContent).toContain('Codex'))
    // …the model reset to auto and the presets are codex's now.
    expect((document.querySelector('[data-slot="model-pill"]') as HTMLElement).textContent).toContain('Runner default')
    fireEvent.pointerDown(document.querySelector('[data-slot="model-pill"]') as HTMLElement)
    // codex's catalog is fetched for the runner now SELECTED (#794), so it lands after the switch.
    await waitFor(() => {
      const labels = screen.getAllByRole('menuitemradio').map((o) => o.textContent ?? '')
      expect(labels.some((l) => l.includes('gpt-future'))).toBe(true)
      expect(labels.some((l) => l.includes('opus'))).toBe(false)
    })
  })

  it('excludes disconnected providers from the runner choices even when health detects them', async () => {
    serve({ health: HEALTH_ALL, providerStatus: PROVIDERS_MULTI })
    renderNewTask()
    await pillReady()

    const runnerPill = document.querySelector('[data-slot="runner-pill"]') as HTMLElement
    fireEvent.pointerDown(runnerPill)
    const options = await screen.findAllByRole('menuitemradio')
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('Claude Code'),
      expect.stringContaining('Codex'),
    ])
    expect(options.some((option) => option.textContent?.includes('opencode'))).toBe(false)
  })

  it('excludes connected but disabled providers while retaining an enabled runner choice', async () => {
    serve({
      health: HEALTH_ALL,
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'connected', enabled: false },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'connected', enabled: false },
        ],
      },
    })
    renderNewTask()
    await pillReady()

    expect(document.querySelector('[data-slot="runner-pill"]')).toBeNull()
    expect(textarea().disabled).toBe(false)
  })

  it('drops a persisted model preset that belongs to another runner', async () => {
    writeDraft({
      text: '', source: null, runner: 'codex', agentProfile: null, model: 'claude-opus-4-8', effort: null,
      planFirst: false, worktree: null, autonomous: null, archiveWhenDone: false, autoMergePr: false, allowWorkers: true, allowMessaging: true, wakeLimit: null,
    })
    serve({ health: HEALTH_MULTI, providerStatus: PROVIDERS_MULTI })
    renderNewTask()
    await pillReady()

    const modelPill = document.querySelector('[data-slot="model-pill"]') as HTMLElement
    await waitFor(() => expect(modelPill.textContent).toContain('Runner default'))
    fireEvent.pointerDown(modelPill)
    const options = await screen.findAllByRole('menuitemradio')
    expect(options.some((option) => option.textContent?.includes('claude-opus-4-8'))).toBe(false)
  })

  describe('the run-mode note (#793)', () => {
    const noteEl = () => document.querySelector('[data-slot="run-mode-note"]')
    const note = () => noteEl()?.textContent ?? null

    it('stays quiet for the isolated-worktree default, keeps the shortcut on Start, and omits the bottom template strip', async () => {
      serve()
      renderNewTask()
      await pillReady()
      const feedback = document.querySelector('[data-slot="composer-feedback"]') as HTMLElement
      expect(feedback.querySelector('[data-slot="run-mode-note"]')).toBeNull()
      expect(feedback.querySelector('[data-slot="new-task-mode-note"]')).toBeNull()
      expect(feedback.querySelector('[data-slot="new-task-start-hint"]')).toBeNull()
      expect(document.querySelector('[data-slot="new-task-quick-prompts"]')).toBeNull()
      const submitBtn = screen.getByRole('button', { name: 'Start task' })
      expect(submitBtn.getAttribute('title')).toMatch(/^Start task \((⌘↵|Ctrl\+↵)\)$/)

      fireEvent.change(textarea(), { target: { value: 'Fix the bug' } })
      await waitFor(() => expect(feedback.querySelector('[data-slot="run-mode-note"]')).toBeNull())
      expect(feedback.querySelector('[data-slot="new-task-mode-note"]')).toBeNull()
    })

    it('warns only when the run will modify the repo working tree directly', async () => {
      serve()
      renderNewTask()
      await pillReady()
      expect(note()).toBeNull()

      fireEvent.click(document.querySelector('[data-slot="worktree-toggle"]') as HTMLButtonElement)
      await waitFor(() => expect(note())
        .toBe('Runs in the repo working tree — your checkout is modified directly.'))
      expect(noteEl()?.className).toContain('text-semantic-amber')
    })

    it('explains a non-git folder rather than warning about a checkout', async () => {
      // There is no worktree to opt into here, so "your checkout is modified directly" would be
      // the wrong half of the truth — the user needs to know WHY there is no isolation on offer.
      serve({ health: HEALTH_NO_GIT, repo: REPO_NO_GIT })
      renderNewTask()
      await pillReady()
      expect(note())
        .toBe('Runs in place — no git repository detected, so there is no worktree to isolate in.')
      expect(noteEl()?.className).toContain('text-muted-foreground')
    })

    it('follows the workspace Worktree-off policy, not just an explicit click', async () => {
      // The resolved mode, not the draft: a run can land in the checkout because policy said so,
      // and the note has to surface that too.
      serve({
        workspaceConfig: {
          ...WORKSPACE_CONFIG,
          composerDefaults: { ...WORKSPACE_CONFIG.composerDefaults!, inheritedWorktree: false },
        },
      })
      renderNewTask()
      await pillReady()
      await waitFor(() => expect(note())
        .toBe('Runs in the repo working tree — your checkout is modified directly.'))
      expect(noteEl()?.className).toContain('text-semantic-amber')
    })
  })

  // #791: health is bound to the boot folder, so a Squawk booted outside a git repo answered
  // `repo: null` for EVERY project. Reading git state from the project-scoped `/repo` instead is
  // what keeps the worktree controls alive for a git project under a non-git boot root.
  it('offers worktrees for the project repo even when the boot folder has no git', async () => {
    serve({ health: HEALTH_NO_GIT, repo: REPO })
    renderNewTask()
    await pillReady()
    expect(document.querySelector('[data-slot="worktree-toggle"]')).not.toBeNull()
    fireEvent.change(textarea(), { target: { value: 'Fix the composer git detection' } })
    await startTask()
    // `worktree` is sent only when explicitly OFF (new-task-form.ts): an absent key IS the
    // isolated-worktree default, so absence — not `worktree: false` — is what the fix restores.
    expect(postedBody()).not.toHaveProperty('worktree')
  })

  it('base branch pill shows config default (falling back to the checkout) and PUTs /api/v1/config', async () => {
    serve({ repo: { ...REPO, baseBranch: 'develop' } })
    renderNewTask()
    await pillReady()
    const basePill = () => document.querySelector('[data-slot="base-pill"]') as HTMLElement
    await waitFor(() => expect(basePill()).not.toBeNull())
    expect(basePill().textContent).toContain('develop')

    fireEvent.pointerDown(basePill())
    const options = await screen.findAllByRole('menuitemradio')
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('follow checked-out branch (main)'),
      expect.stringContaining('main'),
      expect.stringContaining('develop'),
    ])
    fireEvent.click(options[0] as HTMLElement)
    await waitFor(() =>
      expect(requests.some((r) => r.method === 'PUT' && r.url === '/api/v1/config')).toBe(true),
    )
    // find the PUT specifically — the composer also GETs /api/v1/config for the model presets.
    expect(requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/config')?.body).toEqual({
      baseBranch: null,
    })
  })

  it('filters base branches by name', async () => {
    serve({ repo: { ...REPO, branches: ['main', 'develop', 'feature/searchable-base'] } })
    renderNewTask()
    await pillReady()

    fireEvent.pointerDown(document.querySelector('[data-slot="base-pill"]') as HTMLElement)
    const search = await screen.findByRole('searchbox', { name: 'Search branches…' })
    fireEvent.change(search, { target: { value: ' SEARCHABLE ' } })

    expect(screen.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual([
      expect.stringContaining('feature/searchable-base'),
    ])
    expect(screen.queryByText('develop')).toBeNull()

    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(4)

    fireEvent.change(search, { target: { value: 'missing' } })
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0)
    expect(screen.getByText('No matches found.')).not.toBeNull()

    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('searchbox', { name: 'Search branches…' })).toBeNull())
    fireEvent.pointerDown(document.querySelector('[data-slot="base-pill"]') as HTMLElement)
    const reopenedSearch = await screen.findByRole('searchbox', { name: 'Search branches…' })
    expect((reopenedSearch as HTMLInputElement).value).toBe('')
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(4)
  })

  it('opens with NOTHING picked, whatever the last run used', async () => {
    // The report this fixes: a skill picked once sat in the pill for every task afterwards,
    // and the composer offered no way to take it out. `lastTask` is still recorded — it just
    // no longer decides what the next task runs.
    serve({ uiState: { lastTask: { source: 'skill', ref: 'om-fix' } } })
    renderNewTask()
    await pillReady()
    expect(sourcePill().getAttribute('data-source-kind')).toBe('none')
    expect(sourcePill().textContent).not.toContain('om-fix')
  })

  it('preselects the draft pick, and drops it when the catalog no longer has it', async () => {
    draftSource({ source: 'workflow', ref: 'fix-and-verify' })
    serve()
    renderNewTask()
    await pillReady('fix-and-verify')

    cleanup()
    resetDraft()
    draftSource({ source: 'skill', ref: 'deleted-skill' })
    serve()
    renderNewTask()
    await pillReady()
    expect(sourcePill().getAttribute('data-source-kind')).toBe('none')
  })

  it('the source menu groups: Project skills (bold), Workflows, Global last', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')

    const options = [...document.querySelectorAll('[data-slot="source-option"]')]
    // "No skill" leads, heading-less; `quick-task` is NOT a row of its own — that row is it.
    expect(options.map((o) => o.getAttribute('data-source-kind'))).toEqual([
      'none', 'skill', 'workflow', 'skill',
    ])
    expect(options.map((o) => o.getAttribute('data-source-ref'))).toEqual([
      null, 'om-fix', 'fix-and-verify', 'deploy',
    ])
    expect(options[0]!.textContent).toContain('No skill')
    const headings = [...document.querySelectorAll('[cmdk-group-heading]')].map((h) => h.textContent)
    expect(headings).toEqual(['Project skills', 'Workflows', 'Global'])
  })

  it('the empty pill reads "Skill or workflow" when the catalog offers workflows — "Skill" when it has none (#263)', async () => {
    // The default mock catalog has fix-and-verify beyond the built-in, so the control must
    // announce BOTH kinds — a label that only says "Skill" hid the workflow picker (#263).
    serve()
    renderNewTask()
    // Loading, the pill is busy and already reserves the widest empty label (hearsay-tools/squawk#4621): settling
    // into either label must not change its width.
    expect(sourcePill().textContent).toBe('…')
    expect(sourcePill().getAttribute('aria-busy')).toBe('true')
    const sizer = () => sourcePill().querySelector('[data-sizer]')?.getAttribute('data-sizer')
    expect(sizer()).toBe('Skill or workflow')
    await pillReady('Skill or workflow')
    expect(sourcePill().textContent).toBe('Skill or workflow')
    expect(sourcePill().hasAttribute('aria-busy')).toBe(false)

    cleanup()
    resetDraft()
    // A catalog of only the built-in offers no workflow to pick — "Skill" stays the honest label.
    serve({ workflows: { workflows: [WORKFLOWS.workflows[0]!], issues: [] } })
    renderNewTask()
    await pillReady('Skill')
    expect(sourcePill().textContent).toBe('Skill')
    expect(sizer()).toBe('Skill or workflow')
  })

  it('multi-keyword search: "fix issue" matches om-fix via hyphen-split keywords (#411)', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    const input = await screen.findByPlaceholderText('search skills & workflows…')

    // "fix issue" should match "om-fix" because both "fix" and "issue" appear in the
    // combined value+keywords text (name splits: "om","fix" + description "Fix an issue end to end").
    fireEvent.change(input, { target: { value: 'fix issue' } })
    await waitFor(() => {
      const visible = [...document.querySelectorAll('[data-slot="source-option"]')]
      expect(visible.some((o) => o.getAttribute('data-source-ref') === 'om-fix')).toBe(true)
    })
  })

  it('multi-keyword search hides items that do not match all words (#411)', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    const input = await screen.findByPlaceholderText('search skills & workflows…')

    fireEvent.change(input, { target: { value: 'deploy fix' } })
    await waitFor(() => {
      // "deploy" does not have "fix" in its name/description, and "om-fix" does not have "deploy"
      const visible = [...document.querySelectorAll('[data-slot="source-option"]')]
      expect(visible).toHaveLength(0)
    })
  })

  it('typing an exact skill name ranks that skill first even when a weaker hit is Most used (#255)', async () => {
    serve({
      skills: [
        { id: 'om-code-review', name: 'om-code-review', description: 'Review a PR', path: '/p/om-code-review.md', scope: 'repo' },
        { id: 'review', name: 'review', description: 'The review skill', path: '/g/review.md', scope: 'user' },
      ],
      uiState: { skillUsage: { 'om-code-review': 999 } },
    })
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    const input = await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.change(input, { target: { value: 'review' } })
    await waitFor(() => {
      const skills = [...document.querySelectorAll('[data-slot="source-option"][data-source-kind="skill"]')]
      expect(skills.map((o) => o.getAttribute('data-source-ref'))).toEqual(['review', 'om-code-review'])
    })
  })
})

describe('skill picker touch focus', () => {
  function pointer(target: Element, type: string, pointerType: string) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'pointerType', { value: pointerType })
    fireEvent(target, event)
    return event
  }

  it('opens from touch without focusing search, then allows explicit search focus', async () => {
    serve()
    renderNewTask()
    await pillReady()
    pointer(sourcePill(), 'pointerdown', 'touch')
    fireEvent.click(sourcePill())
    const input = await screen.findByPlaceholderText('search skills & workflows…')
    expect(document.activeElement).not.toBe(input)
    expect(document.activeElement).toBe(input.closest('[data-slot="popover-content"]'))
    act(() => input.focus())
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'deploy' } })
    expect(document.querySelectorAll('[data-slot="source-option"]')).toHaveLength(1)
    expect(document.querySelector('[data-slot="source-option"]')?.getAttribute('data-source-ref')).toBe('deploy')
  })

  it('touch movement does not refocus search or change the hovered selection', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    const input = await screen.findByPlaceholderText('search skills & workflows…')
    expect(document.activeElement).toBe(input)
    // iOS can dismiss its keyboard while leaving the input as activeElement.
    const focus = vi.spyOn(input, 'focus')
    try {
      const selected = document.querySelector('[data-slot="source-option"][aria-selected="true"]')
      const last = document.querySelector('[data-source-ref="deploy"][data-slot="source-option"]')!
      const event = pointer(last, 'pointermove', 'touch')
      expect(focus).not.toHaveBeenCalled()
      expect(last.getAttribute('aria-selected')).toBe('false')
      expect(selected?.getAttribute('aria-selected')).toBe('true')
      expect(event.defaultPrevented).toBe(false) // native scrolling remains available
      expect(screen.queryByPlaceholderText('search skills & workflows…')).toBe(input)
      fireEvent.click(last)
      expect(sourcePill().textContent).toContain('deploy')
    } finally {
      focus.mockRestore()
    }
  })

  it('keeps desktop hover, arrow keys, Enter selection and Escape dismissal', async () => {
    serve()
    renderNewTask()
    await pillReady()
    fireEvent.click(sourcePill())
    const input = await screen.findByPlaceholderText('search skills & workflows…')
    expect(document.activeElement).toBe(input)
    const last = document.querySelector('[data-source-ref="deploy"][data-slot="source-option"]')!
    pointer(last, 'pointermove', 'mouse')
    expect(last.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(document.querySelector('[data-source-ref="fix-and-verify"][data-slot="source-option"]')?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sourcePill().textContent).toContain('deploy')
    await waitFor(() => expect(screen.queryByPlaceholderText('search skills & workflows…')).toBeNull())
    fireEvent.click(sourcePill())
    const reopened = await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.keyDown(reopened, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByPlaceholderText('search skills & workflows…')).toBeNull())
  })
})

describe('clearing the picked skill or workflow', () => {
  const openMenu = async () => {
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')
  }
  const option = (kind: string, ref?: string) =>
    document.querySelector<HTMLElement>(
      ref === undefined
        ? `[data-slot="source-option"][data-source-kind="${kind}"]`
        : `[data-slot="source-option"][data-source-kind="${kind}"][data-source-ref="${ref}"]`,
    )

  it('Backspace on the focused pill clears it, like a token in a tag field', async () => {
    draftSource({ source: 'workflow', ref: 'fix-and-verify' })
    serve()
    renderNewTask()
    await pillReady('fix-and-verify')

    fireEvent.keyDown(sourcePill(), { key: 'Backspace' })
    await waitFor(() => expect(sourcePill().getAttribute('data-source-kind')).toBe('none'))
  })

  it('leaves the pill alone on ⌘/Ctrl+Backspace — that is a text gesture, not a picker one', async () => {
    draftSource({ source: 'skill', ref: 'om-fix' })
    serve()
    renderNewTask()
    await pillReady('om-fix')

    fireEvent.keyDown(sourcePill(), { key: 'Backspace', metaKey: true })
    expect(sourcePill().getAttribute('data-source-kind')).toBe('skill')
  })

  it('picking the SELECTED row again clears it — for a skill and for a workflow', async () => {
    writeDraft({ ...readDraft(), source: { source: 'skill', ref: 'om-fix', path: '/p/om-fix.md' } })
    serve()
    renderNewTask()
    await pillReady('om-fix')

    await openMenu()
    fireEvent.click(option('skill', 'om-fix')!)
    await waitFor(() => expect(sourcePill().getAttribute('data-source-kind')).toBe('none'))

    await openMenu()
    fireEvent.click(option('workflow', 'fix-and-verify')!)
    await waitFor(() => expect(sourcePill().textContent).toContain('fix-and-verify'))
    await openMenu()
    fireEvent.click(option('workflow', 'fix-and-verify')!)
    await waitFor(() => expect(sourcePill().getAttribute('data-source-kind')).toBe('none'))
  })

  it('the "No skill" row clears the picker, and answers to a search for quick-task', async () => {
    draftSource({ source: 'skill', ref: 'om-fix' })
    serve()
    renderNewTask()
    await pillReady('om-fix')

    await openMenu()
    const input = screen.getByPlaceholderText('search skills & workflows…')
    // The built-in has no row of its own any more — typing its name finds the row that runs it.
    fireEvent.change(input, { target: { value: 'quick' } })
    await waitFor(() => {
      const visible = [...document.querySelectorAll('[data-slot="source-option"]')]
      expect(visible.map((o) => o.getAttribute('data-source-kind'))).toEqual(['none'])
    })

    fireEvent.click(option('none')!)
    await waitFor(() => expect(sourcePill().getAttribute('data-source-kind')).toBe('none'))
    // And the run really does go out as the plain built-in.
    fireEvent.change(textarea(), { target: { value: 'Ship it plain' } })
    await startTask()
    expect(postedBody()).toEqual({ task: 'Ship it plain', workflow: 'quick-task' })
  })

  it('a cleared pill stays cleared for the NEXT task, and the started one is not remembered', async () => {
    draftSource({ source: 'skill', ref: 'om-fix' })
    serve({ createRun: { id: 'run-2' } })
    renderNewTask()
    await pillReady('om-fix')
    fireEvent.change(textarea(), { target: { value: 'Fix it with the skill' } })
    await startTask()
    await waitFor(() => expect(location()).toBe('/tasks/run-2'))

    // Same browser, same project, next visit: the skill went with the task it ran.
    cleanup()
    serve()
    renderNewTask()
    await pillReady()
    expect(sourcePill().getAttribute('data-source-kind')).toBe('none')
  })
})

describe('provider authentication gate', () => {
  it('keeps a pending status honest without claiming that providers are missing', async () => {
    let release!: (response: Response) => void
    serve({
      providerStatus: () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    })
    renderNewTask()

    await waitFor(() => expect(sourcePill().textContent).toContain('Skill'))
    expect(textarea().disabled).toBe(true)
    // The prompt keeps its own placeholder while the check runs (hearsay-tools/squawk#4944).
    expect(textarea().placeholder).toBe('Describe a task — / for skills, @ for tasks and files…')
    expect(document.body.textContent).not.toContain('Checking agent providers')
    expect(screen.queryByRole('link', { name: 'Configure providers' })).toBeNull()
    expect(document.body.textContent).not.toContain('Connect an agent provider')

    release(
      new Response(JSON.stringify(PROVIDERS_CONNECTED), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  })

  it('holds every agent picker slot while providers load, so nothing moves when they arrive', async () => {
    const providers = deferredJson<typeof PROVIDERS_MULTI>()
    serve({ health: HEALTH_MULTI, providerStatus: providers.fetch })
    renderNewTask()
    const group = () => screen.getByRole('group', { name: 'Agent settings' })
    const slots = () => [...group().querySelectorAll<HTMLButtonElement>('[data-slot$="-pill"]')]
      .map((pill) => pill.dataset.slot)
    await waitFor(() => expect(sourcePill().textContent).toContain('Skill'))
    const pending = slots()
    expect([...pending].sort()).toEqual(['effort-pill', 'model-pill', 'runner-pill'])
    expect(group().getAttribute('aria-busy')).toBe('true')
    expect(document.querySelector<HTMLButtonElement>('[data-slot="runner-pill"]')?.disabled).toBe(true)

    act(() => providers.release(PROVIDERS_MULTI))
    await pillReady()
    expect(slots()).toEqual(pending)
    expect(group().getAttribute('aria-busy')).toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[data-slot="runner-pill"]')?.disabled).toBe(false)
  })

  it('remembers a single-runner host, so the next pending load holds no runner slot', async () => {
    const slots = () => [...document.querySelectorAll<HTMLElement>('[data-slot="agent-options"] [data-slot$="-pill"]')]
      .map((pill) => pill.dataset.slot)
    // First visit: nothing is known, so the slot is held, then left when the host has no choice.
    const first = deferredJson<ProviderStatusResponse>()
    serve({ providerStatus: first.fetch })
    renderNewTask()
    await waitFor(() => expect(sourcePill().textContent).toContain('Skill'))
    expect(slots()).toContain('runner-pill')
    act(() => first.release(PROVIDERS_NONE_MISSING))
    await pillReady()
    expect(slots()).not.toContain('runner-pill')
    const settled = slots()
    cleanup()

    // Next visit on the same host: the pending composer already has the settled layout.
    const second = deferredJson<ProviderStatusResponse>()
    serve({ providerStatus: second.fetch })
    renderNewTask()
    await waitFor(() => expect(sourcePill().textContent).toContain('Skill'))
    expect(textarea().disabled).toBe(true)
    expect(slots()).toEqual(settled)
    act(() => second.release(PROVIDERS_NONE_MISSING))
    await pillReady()
    expect(slots()).toEqual(settled)
  })

  it('keeps the remembered runner slot until the account list answers too', async () => {
    // One runner, nothing to install or sign in to: only the second login makes the pill a choice.
    // Settled once with two logins: the pill shows, and that is remembered.
    serve({ providerStatus: PROVIDERS_NONE_MISSING, agentProfiles: ACCOUNTS })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()).not.toBeNull())
    cleanup()

    // Providers answer before the accounts: without the logins there is no choice yet, but the
    // slot must not leave and come back.
    const accounts = deferredJson<typeof ACCOUNTS>()
    serve({ providerStatus: PROVIDERS_NONE_MISSING, agentProfiles: accounts.fetch })
    renderNewTask()
    await pillReady()
    expect(runnerPill()).not.toBeNull()
    // Without the logins the menu cannot name the saved account, so it stays closed.
    expect((runnerPill() as HTMLButtonElement).disabled).toBe(true)
    act(() => accounts.release(ACCOUNTS))
    await waitFor(() => expect(screen.getByRole('group', { name: 'Agent settings' }).getAttribute('aria-busy')).toBeNull())
    expect((runnerPill() as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables Start and Plan and links to project-aware provider settings when none connect', async () => {
    serve({ providerStatus: PROVIDERS_NONE })
    renderNewTask('/p/acme/new')

    await waitFor(() =>
      expect(textarea().placeholder).toBe('Connect an agent provider before starting a task.'),
    )
    expect((screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    expect((screen.getByRole('button', { name: 'Plan task' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('link', { name: 'Configure providers' }).getAttribute('href')).toBe(
      '/p/acme/settings/agent-defaults#providers',
    )
  })

  it('disables submission with verification-failed copy and setup guidance on a status error', async () => {
    serve({ providerStatus: { providers: [] }, providerStatusStatus: 404 })
    renderNewTask()

    await waitFor(() =>
      expect(textarea().placeholder).toBe('Provider authentication could not be verified.'),
    )
    expect((screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('link', { name: 'Configure providers' }).getAttribute('href')).toBe(
      '/settings/agent-defaults#providers',
    )
  })

  it('one connected provider lists the signed-out ones as sign-in links and leaves submission enabled', async () => {
    serve({
      health: { ...HEALTH_MULTI, defaultRunner: 'codex' },
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'disconnected', enabled: true },
        ],
      },
    })
    renderNewTask()
    await pillReady()

    expect(document.querySelector('[data-slot="runner-pill"]')).not.toBeNull()
    fireEvent.change(textarea(), { target: { value: 'Use the only connected provider' } })
    expect((screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('can safely omit the runner while boot health is pending because project config is authoritative', async () => {
    const delayedHealth = deferredJson<HealthResponse>()
    serve({ health: delayedHealth.fetch })
    renderNewTask()
    await pillReady()

    fireEvent.change(textarea(), { target: { value: 'Start before health resolves' } })
    await startTask()

    expect((postedBody() as Record<string, unknown>).runner).toBeUndefined()
    delayedHealth.release(HEALTH)
  })

  it('posts an explicit connected fallback when the configured default is disconnected', async () => {
    serve({
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Fall back safely' } })
    await startTask()

    expect((postedBody() as Record<string, unknown>).runner).toBe('codex')
  })

  it('stays enabled when one provider is connected and another status is unknown', async () => {
    serve({
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'unknown', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    })
    renderNewTask()
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Known-good provider wins' } })
    await startTask()

    expect((postedBody() as Record<string, unknown>).runner).toBe('codex')
  })

  it('a status refresh enables an already-open form without a reload', async () => {
    let current = PROVIDERS_NONE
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
    await waitFor(() =>
      expect(textarea().placeholder).toBe('Connect an agent provider before starting a task.'),
    )

    current = PROVIDERS_CONNECTED
    await client.invalidateQueries({ queryKey: workspaceQueryKeys.providerStatus })
    await waitFor(() => expect(textarea().disabled).toBe(false))
  })
})

describe('prompt templates on the new-task composer', () => {
  const ASSIGNED = [
    { id: 'assigned', label: 'Fix rules', text: 'Follow the fix rules.', skills: ['om-fix'] },
    { id: 'manual', label: 'Manual', text: 'Never auto.' },
  ]

  const templateTrigger = () => screen.getByRole('button', { name: 'Insert a prompt template' })
  const option = (id: string) =>
    document.querySelector<HTMLElement>(`[data-slot="prompt-template-option"][data-template="${id}"]`)

  const pickSource = async (ref: string) => {
    fireEvent.click(sourcePill())
    await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.click(document.querySelector(`[data-slot="source-option"][data-source-ref="${ref}"]`)!)
  }

  it('inserts a template into the composer draft at the caret', async () => {
    serve()
    renderNewTask()
    await pillReady()

    fireEvent.change(textarea(), { target: { value: 'Ship it' } })
    fireEvent.click(templateTrigger())
    await waitFor(() => expect(option('add-tests')).not.toBeNull())
    fireEvent.click(option('add-tests')!)

    await waitFor(() =>
      expect(textarea().value).toBe('Ship it\n\nAlso add or update tests covering this change.'),
    )
  })

  it('switching to a skill with nothing assigned takes the auto-applied text back out', async () => {
    serve({ uiState: { promptTemplates: ASSIGNED } })
    renderNewTask()
    await pillReady()

    await pickSource('om-fix')
    await waitFor(() => expect(textarea().value).toBe('Follow the fix rules.'))

    await pickSource('deploy')
    await waitFor(() => expect(textarea().value).toBe(''))
  })

  it('NEVER overwrites a draft the user already typed', async () => {
    serve({ uiState: { promptTemplates: ASSIGNED } })
    renderNewTask()
    await pillReady()

    fireEvent.change(textarea(), { target: { value: 'my own words' } })
    await pickSource('om-fix')

    await waitFor(() => expect(sourcePill().textContent).toContain('om-fix'))
    expect(textarea().value).toBe('my own words')
  })

  it('a workflow never auto-applies — assignment is a skill concept', async () => {
    serve({ uiState: { promptTemplates: ASSIGNED } })
    renderNewTask()
    await pillReady()

    await pickSource('fix-and-verify')
    await waitFor(() => expect(sourcePill().textContent).toContain('fix-and-verify'))
    expect(textarea().value).toBe('')
  })

  it('the auto-applied text is what actually gets submitted', async () => {
    serve({ uiState: { promptTemplates: ASSIGNED } })
    renderNewTask()
    await pillReady()

    await pickSource('om-fix')
    await waitFor(() => expect(textarea().value).toBe('Follow the fix rules.'))

    await startTask()
    // The auto-applied text is the real task text on the wire, not just something on screen.
    expect(postedBody()).toMatchObject({
      task: 'Follow the fix rules.',
      steps: [{ id: 'task', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' }],
    })
  })
})

describe('the composer runner pill carries the account', () => {
  it('requires an explicit switch from a failed project login to the only remaining account', async () => {
    serve({
      providerStatus: PROVIDERS_NONE_MISSING,
      agentProfiles: {
        ...ACCOUNTS,
        selections: { '/repo': { claude: 'klaudiusz' } },
        profiles: [ACCOUNTS.profiles[0]!, { ...ACCOUNTS.profiles[1]!, status: {
          provider: 'claude', profileId: 'klaudiusz', status: 'disconnected', authFailureId: 'incident',
        } }],
      },
    })
    renderNewTask()
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Not connected'))
    expect(textarea().disabled).toBe(true)
    await pickFrom(runnerPill()!, 'Default')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'use default' } })
    await startTask()
    expect(postedBody()).toMatchObject({ agentProfile: 'default' })
  })

  it('adds nothing when no second login exists — the zero-config composer is unchanged', async () => {
    serve({
      providerStatus: PROVIDERS_NONE_MISSING,
      agentProfiles: { ...ACCOUNTS, profiles: ACCOUNTS.profiles.filter((p: (typeof ACCOUNTS)['profiles'][number]) => p.isDefault) },
    })
    renderNewTask()
    await pillReady()
    // Settled: the model pill (rendered unconditionally beside it) is up, so this is not a race.
    await waitFor(() => expect(document.querySelector('[data-slot="model-pill"]')).not.toBeNull())
    // One runner and no accounts leaves nothing to choose, so the pill stays away entirely.
    expect(runnerPill()).toBeNull()
    expect(document.querySelector('[data-slot="account-pill"]')).toBeNull()
  })

  it('lists every agent-and-login as ONE flat row, on a single-runner host too', async () => {
    // Two regressions in one: folding the account into the runner pill must not hide it on a
    // claude-only machine (where the pill never used to render), and the list must be flat —
    // one row per thing that can run the task, not a runner choice with an account choice nested
    // under it.
    serve({ agentProfiles: ACCOUNTS })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()).not.toBeNull())

    fireEvent.pointerDown(runnerPill()!)
    const options = await screen.findAllByRole('menuitemradio')
    expect(options.map((o) => o.textContent?.replace(/\s+/g, ' '))).toEqual([
      'Claude Code · Default/home/u/.claude'.replace(/\s+/g, ' '),
      'Claude Code · Klaudiusz~/.claude-klaudiusz'.replace(/\s+/g, ' '),
    ])
    // Each row names its folder: the labels are Squawk's invention, the folder is the account.
    expect(options[1]?.textContent).toContain('~/.claude-klaudiusz')
  })

  it('starts on the account the repo is set to, without the user picking anything', async () => {
    serve({
      agentProfiles: { ...ACCOUNTS, selections: { '/repo': { claude: 'klaudiusz' } } },
    })
    renderNewTask()
    await pillReady()
    // The repo's choice IS the initial selection — no "repo default" abstraction to decode.
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Claude Code · Klaudiusz'))

    fireEvent.change(textarea(), { target: { value: 'do the thing' } })
    await startTask()
    // …and an untouched pill still sends nothing, so the repo stays in charge.
    expect(postedBody()).not.toHaveProperty('agentProfile')
  })

  it('sends `default` explicitly when the repo points elsewhere — not an absent key', async () => {
    // The one case where "follow the repo" and "the discovered account" differ. An absent key would
    // run the task on Klaudiusz, which is the opposite of what picking `claude · Default` says.
    serve({
      agentProfiles: { ...ACCOUNTS, selections: { '/repo': { claude: 'klaudiusz' } } },
    })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Claude Code · Klaudiusz'))

    await pickFrom(runnerPill()!, 'Default')
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Claude Code · Default'))
    fireEvent.change(textarea(), { target: { value: 'do the thing' } })
    await startTask()

    expect(postedBody()).toMatchObject({ agentProfile: 'default' })
  })

  it('sends the picked account on the wire', async () => {
    serve({ agentProfiles: ACCOUNTS })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()).not.toBeNull())

    await pickFrom(runnerPill()!, 'Klaudiusz')
    // The pill says which login the task will really use, not just which agent.
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Claude Code · Klaudiusz'))
    fireEvent.change(textarea(), { target: { value: 'do the thing' } })
    await startTask()

    expect(postedBody()).toMatchObject({ agentProfile: 'klaudiusz' })
  })

  it('sends NOTHING when the repo default is left alone', async () => {
    serve({ agentProfiles: ACCOUNTS })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()).not.toBeNull())

    fireEvent.change(textarea(), { target: { value: 'do the thing' } })
    await startTask()
    // An absent key means "follow the repo", which is what an untouched control means.
    expect(postedBody()).not.toHaveProperty('agentProfile')
  })

  it('switches back to the discovered account after picking another', async () => {
    serve({ agentProfiles: ACCOUNTS })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()).not.toBeNull())

    await pickFrom(runnerPill()!, 'Klaudiusz')
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Claude Code · Klaudiusz'))
    await pickFrom(runnerPill()!, 'Default')
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Claude Code · Default'))

    fireEvent.change(textarea(), { target: { value: 'do the thing' } })
    await startTask()
    // This repo has no selection of its own, so `default` and "follow the repo" agree — but the
    // pick was explicit, and saying so keeps it true if the repo setting changes before it starts.
    expect(postedBody()).toMatchObject({ agentProfile: 'default' })
  })

  it('drops an account belonging to another runner when the runner switches', async () => {
    // A Claude account must not ride along into a codex run: the id means nothing there, and
    // sending it would assert a choice the user never made for that engine.
    serve({ agentProfiles: ACCOUNTS, health: HEALTH_MULTI, providerStatus: PROVIDERS_MULTI })
    renderNewTask()
    await pillReady()
    await waitFor(() => expect(runnerPill()).not.toBeNull())

    await pickFrom(runnerPill()!, 'Klaudiusz')
    await waitFor(() => expect(runnerPill()?.textContent).toContain('Klaudiusz'))

    await pickFrom(runnerPill()!, 'Codex')

    // Codex has no second login, so the account group goes away and the pill is a runner again…
    await waitFor(() => expect(runnerPill()?.querySelector('[data-slot="picker-label"]')?.textContent?.trim()).toBe('Runner · Codex'))
    fireEvent.change(textarea(), { target: { value: 'do the thing' } })
    await startTask()
    // …and nothing account-shaped reaches the wire.
    expect(postedBody()).not.toHaveProperty('agentProfile')
  })
})

it('folds Execution settings when a desktop page narrows to a phone', async () => {
  const listeners = new Set<() => void>()
  const query = { matches: true, addEventListener: (_: string, listener: () => void) => listeners.add(listener), removeEventListener: (_: string, listener: () => void) => listeners.delete(listener) }
  vi.stubGlobal('matchMedia', () => query)
  serve()
  renderNewTask()
  await pillReady()
  const disclosure = screen.getByText('Execution settings').closest('details')!
  expect(disclosure.open).toBe(true)
  // Chrome fires `toggle` for the `open` attribute React renders on mount; it is not a reader choice.
  act(() => { disclosure.dispatchEvent(new Event('toggle')) })
  query.matches = false
  act(() => { for (const listener of listeners) listener() })
  expect(disclosure.open).toBe(false)
})

it('starts Execution settings collapsed on mobile and allows manual expansion', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  serve()
  renderNewTask()
  await pillReady()
  const summary = screen.getByText('Execution settings')
  const disclosure = summary.closest('details')!
  expect(disclosure.open).toBe(false)
  fireEvent.click(summary)
  expect(disclosure.open).toBe(true)
  expect(screen.getByRole('radio', { name: 'Run now' })).toBeTruthy()
})

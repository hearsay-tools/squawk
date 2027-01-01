import { GLOBAL_AGENTS_PATH } from '@/lib/agents-settings-path'
import { runAddress } from '@/api/run-address'
import { setApiTransport } from '@/api/transport'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { useRunnerSkills } from '@/api/queries'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type {
  AgentProfilesResponse,
  ApiRun,
  HealthResponse,
  ProviderStatusResponse,
  StepState,
} from '@open-mercato/cezar-api-client'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { HostLink } from '@/lib/project-router'

import { BesideProjectScope } from '@/api/project-scope-context'
import { useFinishRun } from './use-finish-run'
import { useStopAction } from './stop-action'
import { useThreadComposerActions } from './thread-composer'
import { useContinueAction } from './follow-up-engine'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'

/**
 * The follow-up composer's Continue control (#401): the runner + model pills default to the
 * run's current backend, so an untouched Continue posts nothing extra (backward compat); a pick
 * rides through to `POST /continue`; the runner pill is hidden on a single-backend host.
 *
 * The hook has no button of its own — the composer's send is what fires it — so the harness
 * below supplies one, standing in for that send.
 */

beforeAll(() => {
  // Radix scrolls the active item into view; jsdom has neither.
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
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

const HEALTH_MULTI: HealthResponse = {
  version: '0.1.5',
  projects: [],
  bootProject: 'default',
  plugins: { loaded: [], failed: [] },
  repoRoot: '/repo',
  repo: { root: '/repo', branch: 'main' },
  defaultRunner: 'claude',
  checks: [
    { name: 'claude', available: true },
    { name: 'codex', available: true },
    { name: 'git', available: true },
  ],
  forge: null,
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true, automations: false, preview: false },
}

type Recorded = { method: string; url: string; body?: unknown }
let requests: Recorded[]

const providersForHealth = (health: HealthResponse): ProviderStatusResponse => ({
  providers: (['claude', 'codex', 'opencode'] as const).map((provider) => ({
    provider,
    status: health.checks.some((check) => check.name === provider && check.available)
      ? 'connected' as const
      : 'not-installed' as const,
    enabled: true,
  })),
})

function postResponse(url: string) {
  if (url.endsWith('/cancel')) return { cancelled: true }
  return url.endsWith('/continue') ? { continued: true } : {}
}

function serve(
  health: HealthResponse = HEALTH_MULTI,
  defaultModels: Record<string, string> = {},
  providerStatus: ProviderStatusResponse | { error: string } = providersForHealth(health),
  providerStatusCode = 200,
  modelsLocked = false,
  /** Agent accounts (spec 2026-07-29-agent-profiles); omitted answers the zero-config host. */
  agentProfiles?: AgentProfilesResponse,
  modelCatalog: unknown | (() => Promise<Response>) = {
    runner: 'codex',
    models: [{ id: 'gpt-future', label: 'gpt-future', description: 'Newest' }],
    source: 'live',
    stale: false,
  },
) {
  requests = []
  const json = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  const reads = new Map<string, unknown>([
    ['/api/v1/health', health],
    [RUNNERS_PATH, RUNNERS_RESPONSE],
    ['/api/v1/run-summaries', []],
    ['/api/v1/repo', { info: { root: '/repo', branch: 'main' } }],
  ])
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input).replace('?archived=recent', '')
      const method = init.method ?? 'GET'
      const body = init.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      requests.push({ method, url, body })
      if (method === 'GET' && reads.has(url)) return json(reads.get(url))
      if (url === '/api/v1/providers/status') return json(providerStatus, providerStatusCode)
      if (url.includes('/runner-skills?')) {
        if (!health.capabilities.localHandoff && new URL(url, 'http://localhost').searchParams.has('account')) {
          return json({ error: 'account selection is unavailable' }, 409)
        }
        return json({ runner: 'claude', skills: [{ id: 'check', name: 'Check' }], problems: [], source: 'live' })
      }
      if (url.startsWith('/api/v1/models?runner=claude')) return json({ runner: 'claude', models: [], source: 'unavailable', stale: false })
      if (url.startsWith('/api/v1/models?runner=codex')) {
        return typeof modelCatalog === 'function' ? modelCatalog() : json(modelCatalog)
      }
      if (url === '/api/v1/config' && method === 'GET')
        return json({
          baseBranch: null,
          defaultRunner: health.defaultRunner,
          systemPrompt: null,
          defaultModels,
          modelsLocked,
          maxParallel: 1,
          memoryLimitMb: null,
        })
      if (url === '/api/v1/workspace/agent-profiles' && method === 'GET')
        return agentProfiles ? json(agentProfiles) : json({ error: 'not found' }, 404)
      if (method === 'POST') return json(postResponse(url))
      return json({}, 200)
    }),
  )
}

const step = (extra: Partial<StepState> = {}): StepState => ({
  id: 'task',
  name: 'Do the task',
  kind: STEP_KIND.agent,
  status: STEP_STATUS.done,
  iterations: 1,
  tokensUsed: 0,
  ...extra,
})

const makeRun = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'do the thing',
  workflow: 'quick-task',
  task: 'do the thing',
  status: RUN_STATUS.done,
  createdAt: '2026-07-16T00:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  runner: 'claude',
  steps: [step({ sessionId: 'sess-1' })],
  ...extra,
})

/** Stands in for the thread composer: the pills, plus a send that submits `draft`. */
function Harness({ run, draft = '' }: { run: ApiRun; draft?: string }) {
  const action = useContinueAction(run, runAddress(run.id))
  const skills = useRunnerSkills(action.skillRunner, action.skillAccount, action.available)
  if (!action.available) return null
  if (!action.canContinue) {
    return (
      <div data-slot="follow-up-provider-gate">
        <span>{action.reason}</span>
        {!action.providerPending ? (
          <HostLink to={GLOBAL_AGENTS_PATH}>Configure providers</HostLink>
        ) : null}
      </div>
    )
  }
  return (
    <>
      {action.pills}
      <output data-slot="skill-context">{action.skillRunner}/{action.skillAccount}</output>
      <output data-testid="thread-skills">{skills.data?.map((skill) => skill.name).join(', ')}</output>
      {action.startsNewConversation ? <p>Starts a new agent conversation.</p> : null}
      <button type="button" onClick={() => void action.continueWith(draft, [])}>
        Continue
      </button>
    </>
  )
}

function renderAction(record: ApiRun, draft = '', entry = '/') {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <Harness run={record} draft={draft} />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** The engine part of the request. Each Continue also names the result on the screen, and these tasks have none. */
function continueBody() {
  const sent = requests.find((r) => r.url.endsWith('/continue') && r.method === 'POST')?.body
  if (sent === undefined) return undefined
  const { expectedResult, ...engine } = sent as Record<string, unknown>
  expect(expectedResult).toBe('none')
  return engine
}

it.each(['default', 'work'])('loads hosted thread skills without an explicit %s account', async (profileId) => {
  serve({ ...HEALTH_MULTI, capabilities: { ...HEALTH_MULTI.capabilities, localHandoff: false } })
  renderAction(makeRun({ steps: [step({ sessionId: 'sess-1', profileId })] }))
  await waitFor(() => expect(screen.getByTestId('thread-skills').textContent).toBe('Check'))
  const urls = requests.filter((request) => request.url.includes('/runner-skills?')).map((request) => request.url)
  expect(urls).toEqual(['/api/v1/runner-skills?runner=claude'])
  expect(requests.filter(request => request.url.includes('/models?')).map(request => request.url)).toEqual(['/api/v1/models?runner=claude'])
})

it.each(['default', 'work'])('loads local thread skills with the recorded %s account', async (profileId) => {
  serve()
  renderAction(makeRun({ steps: [step({ sessionId: 'sess-1', profileId })] }))
  await waitFor(() => expect(screen.getByTestId('thread-skills').textContent).toBe('Check'))
  expect(requests.some((request) => request.url === `/api/v1/runner-skills?runner=claude&account=${profileId}`)).toBe(true)
  expect(requests.some(request => request.url === `/api/v1/models?runner=claude${profileId === 'default' ? '' : `&profileId=${profileId}`}`)).toBe(true)
})

it('uses the run account for models and skills when Continue starts a fresh conversation', async () => {
  serve()
  renderAction(makeRun({ agentProfile: 'work', steps: [step({ sessionId: 'old', profileId: 'default' })] }))
  await waitFor(() => expect(screen.getByTestId('thread-skills').textContent).toBe('Check'))
  expect(screen.getByText('Starts a new agent conversation.')).toBeTruthy()
  expect(requests.some(request => request.url === '/api/v1/models?runner=claude&profileId=work')).toBe(true)
  expect(document.querySelector('[data-slot="skill-context"]')?.textContent).toBe('claude/work')
})

describe('follow-up ContinueAction runner/model selection (#401)', () => {
  it('defaults the effort pill to the run pin and omits it when untouched (#45)', async () => {
    serve()
    renderAction(makeRun({ effort: 'high' }))
    const pill = await screen.findByRole('button', { name: /^Effort · / })
    expect(pill.textContent).toContain('high')
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({})
  })

  it('a Continue that settles after navigation refreshes the project it started in', async () => {
    serve()
    const base = globalThis.fetch
    let release!: () => void
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('/continue')
      ? new Promise<Response>(resolve => { release = () => resolve(base(input, init)) })
      : base(input, init))
    const client = createQueryClient()
    client.setQueryData(['default', 'runs', 'list'], [])
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Harness run={makeRun()} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }))
    await waitFor(() => expect(release).toBeDefined())
    setApiScope('next')
    try {
      await act(async () => release())
      await waitFor(() => expect(client.getQueryState(['default', 'runs', 'list'])?.isInvalidated).toBe(true))
    } finally {
      setApiScope(null)
    }
  })

  it('drops a previous run\'s effort pick when the thread switches runs (#45)', async () => {
    serve()
    const client = createQueryClient()
    const tree = (run: ApiRun) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Harness run={run} />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(tree(makeRun({ id: 'run-a', effort: 'high' })))
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Effort · / }))
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('xhigh')) as HTMLElement)
    expect(screen.getByRole('button', { name: /^Effort · / }).textContent).toContain('xhigh')

    view.rerender(tree(makeRun({ id: 'run-b', effort: 'low' })))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Effort · / }).textContent).toContain('low'))
    requests = requests.filter((r) => !r.url.endsWith('/continue'))
    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({})
  })

  it('clears an inherited effort when delayed metadata makes it unsupported', async () => {
    let release!: (response: Response) => void
    const pendingCatalog = () => new Promise<Response>((resolve) => { release = resolve })
    serve(
      HEALTH_MULTI,
      {},
      providersForHealth(HEALTH_MULTI),
      200,
      false,
      undefined,
      pendingCatalog,
    )
    renderAction(makeRun({ runner: 'codex', model: 'gpt-wide', effort: 'xhigh' }))

    const effort = await screen.findByRole('button', { name: /^Effort · / })
    expect(effort.textContent).toContain('xhigh')
    await act(async () => {
      release(new Response(JSON.stringify({
        runner: 'codex',
        models: [{ id: 'gpt-wide', label: 'gpt-wide', description: '', effortLevels: ['low'] }],
        source: 'live',
        stale: false,
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    })
    await waitFor(() => expect(effort.textContent).toContain('Runner default'))

    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({ effort: '' })
  })

  it('clears an inherited effort when a model change makes it unsupported', async () => {
    serve(
      HEALTH_MULTI,
      {},
      providersForHealth(HEALTH_MULTI),
      200,
      false,
      undefined,
      {
        runner: 'codex',
        models: [
          { id: 'gpt-wide', label: 'gpt-wide', description: '', effortLevels: ['high', 'xhigh'] },
          { id: 'gpt-lean', label: 'gpt-lean', description: '', effortLevels: ['low'] },
        ],
        source: 'live',
        stale: false,
      },
    )
    renderAction(makeRun({ runner: 'codex', model: 'gpt-wide', effort: 'xhigh' }))

    const effort = await screen.findByRole('button', { name: /^Effort · / })
    fireEvent.pointerDown(effort)
    let options: HTMLElement[] = []
    await waitFor(() => {
      options = screen.getAllByRole('menuitemradio')
      expect(options).toHaveLength(3)
    })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0))

    fireEvent.pointerDown(screen.getByRole('button', { name: /^Model · / }))
    options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('gpt-lean')) as HTMLElement)
    await waitFor(() => expect(effort.textContent).toContain('Runner default'))

    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({ model: 'gpt-lean', effort: '' })
  })

  it('sends a touched effort override through to /continue (#45)', async () => {
    serve()
    renderAction(makeRun({ effort: 'medium' }))
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Effort · / }))
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('xhigh')) as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({ effort: 'xhigh' })
  })

  it('an untouched Continue omits runner & model — the run keeps its backend', async () => {
    serve()
    renderAction(makeRun())
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({})
  })

  it('carries the composer draft as the prompt the reopened session starts on', async () => {
    serve()
    renderAction(makeRun(), 'now also update the changelog')
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    // Only `text` — the pills were never touched, so the run keeps its backend.
    expect(continueBody()).toEqual({ text: 'now also update the changelog' })
  })

  it('sends the chosen runner + model through to /continue', async () => {
    serve()
    renderAction(makeRun())

    // Two backends detected → the runner pill appears; pick codex.
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Runner · / }))
    let options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Codex')) as HTMLElement)

    // The model pill now lists codex's discovered models; pin one once the catalog lands (#794).
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Model · / }))
    let discovered: HTMLElement | undefined
    await waitFor(() => {
      discovered = screen.getAllByRole('menuitemradio').find((o) => o.textContent?.includes('gpt-future'))
      expect(discovered).toBeDefined()
    })
    fireEvent.click(discovered as HTMLElement)

    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    // The switch also writes the effort the pill displays (auto here) — the run record must
    // match the composer, not keep a pin the pills no longer show (#411).
    expect(continueBody()).toEqual({ runner: 'codex', model: 'gpt-future', effort: '' })
  })

  it('writes the displayed model and effort when a runner switch leaves the pills untouched (#411)', async () => {
    // The reported bug: switching runners put the project's claude default on the model pill
    // and `auto` on the effort pill, but the POST omitted both — the record kept `auto`/no
    // effort and the badge disagreed with the composer. What is displayed is what is sent.
    serve(HEALTH_MULTI, { claude: 'opus' })
    renderAction(makeRun({ runner: 'codex' }))

    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Runner · / }))
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Claude Code')) as HTMLElement)

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Model · / }).textContent).toContain('opus'))
    expect(screen.getByRole('button', { name: /^Effort · / }).textContent).toContain('Runner default')

    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({ runner: 'claude', model: 'opus', effort: '' })
  })

  it('shows a read-only native model while locked and still permits switching runners', async () => {
    serve(
      HEALTH_MULTI,
      { claude: 'native-sonnet', codex: 'gpt-5.6-codex' },
      providersForHealth(HEALTH_MULTI),
      200,
      true,
    )
    renderAction(makeRun({ runner: 'claude', model: 'old-run-model' }))

    const model = await screen.findByLabelText(/^Model · /)
    expect(model.textContent).toContain('native-sonnet')
    expect(screen.queryByRole('button', { name: /^Model · / })).toBeNull()

    fireEvent.pointerDown(screen.getByRole('button', { name: /^Runner · / }))
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((option) => option.textContent?.includes('Codex')) as HTMLElement)
    await waitFor(() => expect(model.textContent).toContain('gpt-5.6-codex'))

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(continueBody()).toEqual({ runner: 'codex' }))
  })

  it('a legacy run (no persisted runner) shows claude — the server continues it on claude, not defaultRunner', async () => {
    serve({ ...HEALTH_MULTI, defaultRunner: 'codex' })
    renderAction(makeRun({ runner: undefined }))
    const pill = await screen.findByRole('button', { name: /^Runner · / })
    expect(pill.textContent).toContain('Claude Code')
  })

  it('a model-only pick on a legacy run can only send a claude model — never a codex one', async () => {
    serve({ ...HEALTH_MULTI, defaultRunner: 'codex' })
    renderAction(makeRun({ runner: undefined }))
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Model · / }))
    const options = await screen.findAllByRole('menuitemradio')
    // The menu lists claude presets, so a codex model id cannot even be picked.
    expect(options.some((o) => o.textContent?.includes('gpt-5.1-codex'))).toBe(false)
    fireEvent.click(options.find((o) => o.textContent?.includes('opus')) as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({ model: 'opus' })
  })

  it("a legacy run's pinned model stays the pill default — keyed under claude, not defaultRunner", async () => {
    serve({ ...HEALTH_MULTI, defaultRunner: 'codex' })
    renderAction(makeRun({ runner: undefined, model: 'opus' }))
    const pill = await screen.findByRole('button', { name: /^Model · / })
    expect(pill.textContent).toContain('opus')
  })

  it('hides the runner pill on a single-backend host — the model pill stays', async () => {
    serve({
      ...HEALTH_MULTI,
      checks: [
        { name: 'claude', available: true },
        { name: 'git', available: true },
      ],
    })
    renderAction(makeRun())
    await screen.findByRole('button', { name: /^Model · / })
    expect(screen.queryByRole('button', { name: /^Runner · / })).toBeNull()
  })

  it('shows the run runner read-only on a single-backend host (#272)', async () => {
    serve({
      ...HEALTH_MULTI,
      checks: [
        { name: 'claude', available: true },
        { name: 'git', available: true },
      ],
    })
    renderAction(makeRun())
    await screen.findByRole('button', { name: /^Model · / })
    expect(screen.queryByRole('button', { name: /^Runner · / })).toBeNull()
    expect(screen.getByLabelText(/^Runner · /).textContent).toContain('claude')
  })

  it('preserves session affinity when the current runner remains connected', async () => {
    serve(
      HEALTH_MULTI,
      {},
      {
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'disconnected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    )
    renderAction(makeRun({ runner: 'claude', model: 'opus' }))

    fireEvent.click(await screen.findByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({})
  })

  it('sends the connected fallback when the current runner disconnected and the pills were untouched', async () => {
    serve(
      HEALTH_MULTI,
      {},
      {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    )
    renderAction(makeRun({ runner: 'claude', model: 'opus' }))

    const button = await screen.findByRole('button', { name: /continue/i })
    // Signed-out claude stays visible as a sign-in link, so the pill shows (hearsay-tools/squawk#4116).
    expect(await screen.findByRole('button', { name: /^Runner · Codex/ })).not.toBeNull()
    fireEvent.click(button)

    await waitFor(() => expect(continueBody()).toBeDefined())
    // The fallback is a runner switch too: the pills display auto/auto for codex, so the record
    // must lose the claude model pin and any effort pin they no longer show (#411).
    expect(continueBody()).toEqual({ runner: 'codex', model: '', effort: '' })
  })

  it('excludes a connected disabled current runner and sends the enabled fallback', async () => {
    serve(
      HEALTH_MULTI,
      {},
      {
        providers: [
          { provider: 'claude', status: 'connected', enabled: false },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    )
    renderAction(makeRun({ runner: 'claude', model: 'opus' }))

    const button = await screen.findByRole('button', { name: /continue/i })
    expect(screen.queryByRole('button', { name: /^Runner · / })).toBeNull()
    fireEvent.click(button)

    await waitFor(() => expect(continueBody()).toBeDefined())
    // Same fallback rule as the disconnected case: the displayed auto/auto is what is sent.
    expect(continueBody()).toEqual({ runner: 'codex', model: '', effort: '' })
  })

  it('shows project-aware setup guidance instead of controls when none are connected', async () => {
    serve(
      HEALTH_MULTI,
      {},
      {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'unknown', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    )
    renderAction(makeRun(), '', '/p/acme/tasks/r1')

    const link = await screen.findByRole('link', { name: 'Configure providers' })
    expect(link.getAttribute('href')).toBe('/settings/global/agents')
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Runner · / })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Model · / })).toBeNull()
    expect(continueBody()).toBeUndefined()
  })

  it('describes a provider route error as failed verification', async () => {
    serve(HEALTH_MULTI, {}, { error: 'provider probe failed' }, 404)
    renderAction(makeRun())

    expect(await screen.findByText('Provider authentication could not be verified.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Configure providers' })).toBeTruthy()
    expect(document.body.textContent).not.toContain('No agent provider is connected')
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull()
  })

  it('never offers disconnected providers in the runner picker', async () => {
    const providers: ProviderStatusResponse = {
      providers: [
        { provider: 'claude', status: 'connected', enabled: true },
        { provider: 'codex', status: 'disconnected', enabled: true },
        { provider: 'opencode', status: 'connected', enabled: true },
      ],
    }
    serve(HEALTH_MULTI, {}, providers)
    renderAction(makeRun({ runner: 'claude' }))

    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Runner · / }))
    const options = await screen.findAllByRole('menuitemradio')
    expect(options.map((option) => option.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Claude Code'), expect.stringContaining('OpenCode')]),
    )
    expect(options.some((option) => option.textContent?.includes('Codex'))).toBe(false)
  })
})

// ---- agent accounts (spec 2026-07-29-agent-profiles) ------------------------------------------

/** One extra Claude login beside the discovered defaults. */
const ACCOUNTS: AgentProfilesResponse = {
  editable: true,
  profileCapableProviders: ['claude', 'codex'],
  selections: {},
  projectSelections: {},
  profiles: [
    {
      id: 'default',
      provider: 'claude',
      label: 'Default',
      configDir: '/home/u/.claude',
      path: '/home/u/.claude',
      exists: true,
      looksValid: true,
      isDefault: true,
      status: { provider: 'claude', status: 'connected' },
    },
    {
      id: 'klaudiusz',
      provider: 'claude',
      label: 'Klaudiusz',
      configDir: '~/.claude-klaudiusz',
      path: '/home/u/.claude-klaudiusz',
      exists: true,
      looksValid: true,
      isDefault: false,
      status: { provider: 'claude', status: 'connected' },
    },
  ],
}

const runnerPill = () => document.querySelector('[data-slot="runner-pill"]') as HTMLElement | null

const serveAccounts = (
  accounts: AgentProfilesResponse = ACCOUNTS,
  health: HealthResponse = HEALTH_MULTI,
) => serve(health, {}, providersForHealth(health), 200, false, accounts)

describe('a task saved on a removed runner (hearsay-tools/squawk#3715)', () => {
  it('continues on the project default runner as a new session, naming it on the wire', async () => {
    serve()
    renderAction(makeRun({ runner: undefined, removedRunner: 'cursor', steps: [step()] }))
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toMatchObject({ runner: 'claude' })
  })
})

/** A Continue names no account: the pill switches agents only, and the run keeps its login. */
describe('the follow-up runner pill offers no account', () => {
  it('lists agents only when one of them has two logins', async () => {
    serveAccounts()
    renderAction(makeRun())
    await waitFor(() => expect(runnerPill()).not.toBeNull())

    fireEvent.pointerDown(runnerPill()!)
    const options = await screen.findAllByRole('menuitemradio')
    // One row per connected agent; neither Claude login is named.
    expect(options).toHaveLength(2)
    expect(options.map((o) => o.textContent).join(' ')).not.toMatch(/Default|Klaudiusz/)
  })

  it('shows no pill on a single-backend host, even with a second login', async () => {
    serveAccounts(ACCOUNTS, {
      ...HEALTH_MULTI,
      checks: [
        { name: 'claude', available: true },
        { name: 'git', available: true },
      ],
    })
    renderAction(makeRun())
    await screen.findByRole('button', { name: /^Model · / })
    expect(runnerPill()).toBeNull()
  })

  it('stays on the account the run is on, and sends no account on Continue', async () => {
    // The step that spawned is what a Continue reattaches to; the project has since been switched
    // to Klaudiusz, and that must not move a run that ran on the discovered account.
    serveAccounts({ ...ACCOUNTS, selections: { '/repo': { claude: 'klaudiusz' } } })
    renderAction(makeRun({ steps: [step({ sessionId: 'sess-1', profileId: 'default' })] }))
    await waitFor(() => expect(document.querySelector('[data-slot="skill-context"]')?.textContent).toBe('claude/default'))

    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toEqual({}))
  })
})

describe('continuation conversation hint (#201)', () => {
  it('warns before a provider switch without starting work on selection', async () => {
    serve()
    renderAction(makeRun())
    expect(screen.queryByText('Starts a new agent conversation.')).toBeNull()
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Runner · / }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Codex/ }))
    expect(screen.getByText('Starts a new agent conversation.')).toBeTruthy()
    expect(continueBody()).toBeUndefined()
  })

  it('does not warn for a model-only change', async () => {
    serve()
    renderAction(makeRun())
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Model · / }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /opus/ }))
    expect(screen.queryByText('Starts a new agent conversation.')).toBeNull()
    expect(continueBody()).toBeUndefined()
  })

  // hearsay-tools/squawk#3743: a session step saved without a backend belongs to the run's runner.
  it("reads a session saved without a backend as the run's runner's", async () => {
    serve()
    renderAction(makeRun({ runner: 'codex', steps: [step({ sessionId: 'sess-1' })] }))
    expect(await screen.findByRole('button', { name: /^Runner · / })).toBeTruthy()
    expect(screen.queryByText('Starts a new agent conversation.')).toBeNull()
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Runner · / }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Claude Code/ }))
    expect(screen.getByText('Starts a new agent conversation.')).toBeTruthy()
  })
})

describe('untouched workflow provider requirements', () => {
  const untouched = (steps: NonNullable<ApiRun['workflowDef']>['steps'], runner: ApiRun['runner'] = 'claude') => makeRun({
    status: RUN_STATUS.cancelled, runner,
    steps: steps.map(def => step({ id: def.id, status: STEP_STATUS.pending, sessionId: undefined })),
    workflowDef: { name: 'original', source: 'built-in', steps },
  })

  it('blocks Continue when any original step provider is unavailable', async () => {
    serve({ ...HEALTH_MULTI, checks: [{ name: 'claude', available: true }] })
    renderAction(untouched([{ id: 'one', prompt: 'first' }, { id: 'two', prompt: 'second', runner: 'codex' }]))
    await screen.findByText(/required workflow providers.*codex/i)
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(requests.filter(request => request.method === 'POST')).toEqual([])
  })

  it('allows a step-only Codex workflow without requiring its unused Claude fallback', async () => {
    serve({ ...HEALTH_MULTI, checks: [{ name: 'codex', available: true }] })
    renderAction(untouched([{ id: 'task', prompt: 'work', runner: 'codex' }]))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(requests.some(request => request.method === 'POST')).toBe(true))
    expect(requests.find(request => request.url.endsWith('/continue'))?.body).toMatchObject({ runner: 'codex' })
  })

  it('offers an explicit connected fallback for unpinned workflow steps', async () => {
    serve({ ...HEALTH_MULTI, checks: [{ name: 'claude', available: true }] })
    renderAction(untouched([{ id: 'task', prompt: 'work' }], 'codex'))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(requests.some(request => request.method === 'POST')).toBe(true))
    expect(requests.find(request => request.url.endsWith('/continue'))?.body).toMatchObject({ runner: 'claude' })
  })

  it('keeps the configured fallback for a never-started task with no recorded runner', async () => {
    serve({ ...HEALTH_MULTI, defaultRunner: 'codex' })
    renderAction({ ...untouched([{ id: 'task', prompt: 'work' }]), runner: undefined })
    expect((await screen.findByRole('button', { name: /^Runner · / })).textContent).toContain('Codex')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(requests.some(request => request.method === 'POST')).toBe(true))
    expect(requests.find(request => request.url.endsWith('/continue'))?.body).not.toHaveProperty('runner')
  })
})

describe('owned worker Continue engine controls', () => {
  const workerRun = (extra: Partial<ApiRun> = {}): ApiRun => makeRun({
    status: RUN_STATUS.waiting,
    autoResumeAt: '2030-01-15T12:00:00.000Z',
    autoResumeReason: 'usage-limit',
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    delegation: {
      role: 'worker',
      parentRunId: '11111111-2222-4333-8444-555555555555',
      permissions: ['inspect'],
      workspace: {
        kind: 'owned-isolated',
        ownerRunId: 'r1',
        resourceId: 'res-1',
        path: '/repo/.worktrees/r1',
        branch: 'cez/r1',
        baselineSha: '0123456789abcdef0123456789abcdef01234567',
      },
    },
    ...extra,
  })

  it('keeps the runner read-only on an owned worker while allowing same-runner model and effort changes', async () => {
    serve()
    renderAction(workerRun())
    // Runner pill is read-only even though both claude and codex are connected.
    expect(await screen.findByLabelText(/^Runner · claude/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Runner · / })).toBeNull()

    fireEvent.pointerDown(screen.getByRole('button', { name: /^Model · / }))
    const modelOptions = await screen.findAllByRole('menuitemradio')
    fireEvent.click(modelOptions.find((o) => o.textContent?.includes('sonnet')) as HTMLElement)

    fireEvent.pointerDown(screen.getByRole('button', { name: /^Effort · / }))
    const effortOptions = await screen.findAllByRole('menuitemradio')
    fireEvent.click(effortOptions.find((o) => o.textContent?.includes('medium')) as HTMLElement)

    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toBeDefined())
    expect(continueBody()).toEqual({ model: 'sonnet', effort: 'medium' })
  })

  it('does not fall back to another runner when the worker\'s own runner is disconnected', async () => {
    serve(
      HEALTH_MULTI,
      {},
      {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    )
    renderAction(workerRun())
    expect(await screen.findByText('Connect an agent provider to continue.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull()
  })

  it('uses the continued worker step account for availability and discovery on a mixed-account chain', async () => {
    const accounts: AgentProfilesResponse = {
      editable: true,
      profileCapableProviders: ['claude', 'codex'],
      selections: {},
      projectSelections: {},
      profiles: [
        {
          id: 'default',
          provider: 'claude',
          label: 'Default',
          configDir: '/home/u/.claude',
          path: '/home/u/.claude',
          exists: true,
          looksValid: false,
          isDefault: true,
          status: { provider: 'claude', status: 'disconnected' },
        },
        {
          id: 'work',
          provider: 'claude',
          label: 'Work',
          configDir: '~/.claude-work',
          path: '/home/u/.claude-work',
          exists: true,
          looksValid: true,
          isDefault: false,
          status: { provider: 'claude', status: 'connected' },
        },
      ],
    }
    serve(
      HEALTH_MULTI,
      {},
      {
        providers: [
          { provider: 'claude', status: 'disconnected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
      200,
      false,
      accounts,
    )
    renderAction(workerRun({
      runner: 'codex',
      agentProfile: 'default',
      model: 'gpt-5.1-codex',
      effort: 'low',
      workflowDef: {
        name: 'mixed',
        source: 'file',
        steps: [
          { id: 'implement', prompt: 'impl', runner: 'codex', agentProfile: 'default', model: 'gpt-5.1-codex' },
          { id: 'review', prompt: 'rev', runner: 'claude', agentProfile: 'work', model: 'opus', effort: 'high' },
        ],
      },
      workflowCursor: { mode: 'resume', stepId: 'review' },
      steps: [
        step({ id: 'implement', status: STEP_STATUS.done, backend: 'codex', profileId: 'default', sessionId: 'sess-codex', startedAt: '2026-11-23T00:01:00.000Z' }),
        step({ id: 'review', status: STEP_STATUS.failed, backend: 'claude', profileId: 'work', sessionId: 'sess-claude', startedAt: '2026-11-23T00:02:00.000Z' }),
      ],
    }))
    // Claude's default account is disconnected, but the continued review step is pinned to connected `work`.
    expect(await screen.findByLabelText(/^Runner · claude/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Model · / }).textContent).toContain('opus')
    expect(screen.getByRole('button', { name: /^Effort · / }).textContent).toContain('high')
    expect(screen.queryByText('Starts a new agent conversation.')).toBeNull()
    await waitFor(() => expect(document.querySelector('[data-slot="skill-context"]')?.textContent).toBe('claude/work'))
    expect(requests.some(request => request.url === '/api/v1/models?runner=claude&profileId=work')).toBe(true)

    fireEvent.pointerDown(screen.getByRole('button', { name: /^Model · / }))
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('sonnet')) as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toEqual({ model: 'sonnet' }))
  })

  it('resets model and effort picks when an owned worker advances to another workflow step', async () => {
    serve()
    const client = createQueryClient()
    const base = workerRun({
      runner: 'claude',
      workflowDef: {
        name: 'two-step',
        source: 'file',
        steps: [
          { id: 'draft', prompt: 'draft', runner: 'claude', model: 'opus', effort: 'high' },
          { id: 'review', prompt: 'review', runner: 'claude', model: 'haiku', effort: 'low' },
        ],
      },
      steps: [step({ id: 'draft', status: STEP_STATUS.done, backend: 'claude', sessionId: 's-1', startedAt: '2026-11-23T00:01:00.000Z' })],
    })
    const tree = (run: ApiRun) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Harness run={run} />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(tree(base))
    fireEvent.pointerDown(await screen.findByRole('button', { name: /^Model · / }))
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('sonnet')) as HTMLElement)
    expect(screen.getByRole('button', { name: /^Model · / }).textContent).toContain('sonnet')

    view.rerender(tree({
      ...base,
      steps: [
        ...base.steps,
        step({ id: 'review', status: STEP_STATUS.done, backend: 'claude', sessionId: 's-2', startedAt: '2026-11-23T00:02:00.000Z' }),
      ],
    }))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model · / }).textContent).toContain('haiku'))
    expect(screen.getByRole('button', { name: /^Effort · / }).textContent).toContain('low')
    requests = requests.filter((r) => !r.url.endsWith('/continue'))
    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
    await waitFor(() => expect(continueBody()).toEqual({}))
  })
})

const writes = [
  ['send', RUN_STATUS.queued, 'messages'],
  ['answer', RUN_STATUS.running, 'messages'],
  ['continue', RUN_STATUS.done, 'continue'],
  ['finish', RUN_STATUS.waiting, 'finish'],
  ['stop', RUN_STATUS.running, 'cancel'],
] as const

describe.each([null, 'elsewhere'])('composer beside page scope %s', (page) => {
  it.each(writes)('%s targets the displayed task and refreshes its project', async (action, status, route) => {
    serve()
    setApiScope(page)
    const client = createQueryClient()
    const run = makeRun({ status })
    const address = runAddress(run.id, { projectId: 'shown' })
    const key = ['shown', 'runs', 'detail', run.id]
    client.setQueryData(key, run)
    try {
      const { result } = renderHook(() => useThreadComposerActions(run, address), {
        wrapper: ({ children }) => <QueryClientProvider client={client}>
          <MemoryRouter><BesideProjectScope projectId="shown">{children}</BesideProjectScope></MemoryRouter>
        </QueryClientProvider>,
      })
      await waitFor(() => expect(result.current.continueAction.providerPending).toBe(false))
      await act(async () => {
        const actions = result.current
        switch (action) {
          case 'send': await actions.sendMessage.mutateAsync({ text: 'send' }); break
          case 'answer': expect(await actions.reply.send('answer', [], 42)).toBeUndefined(); break
          case 'continue': await actions.continueAction.continueWith('more', []); break
          case 'finish': await actions.finishAction.mutateAsync(); break
          case 'stop': await actions.stopAction.stop(); break
        }
      })
      const posts = requests.filter(r => r.method === 'POST')
      expect(posts.map(r => r.url)).toEqual([`/api/v1/p/shown/runs/r1/${route}`])
      if (action === 'answer') expect(posts[0]?.body).toMatchObject({ askSeq: 42, text: 'answer' })
      expect(client.getQueryState(key)?.isInvalidated).toBe(true)
      expect(requests.map(r => r.url)).toEqual(expect.arrayContaining(['/api/v1/p/shown/config', '/api/v1/p/shown/repo']))
      if (action === 'continue') expect(requests.some(r => r.url.includes('/models?') && r.url.includes('projectId=shown'))).toBe(true)
    } finally {
      setApiScope(null)
    }
  })
})

it.each(['stop', 'finish'])('refreshes only the original project after %s settles on another task', async action => {
  const client = createQueryClient()
  const first = vi.fn(), next = vi.fn()
  const key = (project: string) => [project, 'runs', 'list']
  for (const project of ['one', 'two']) client.setQueryData(key(project), [])
  let release!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { release = resolve })
  const request = vi.fn(() => pending)
  setApiTransport(request)
  const view = renderHook(({ projectId, onSuccess }) => {
    const run = makeRun({ id: projectId, status: RUN_STATUS.waiting })
    const stop = useStopAction(run, runAddress(run.id, { projectId }))
    const finish = useFinishRun(run.id, { projectId, onSuccess })
    return action === 'stop' ? stop.stop : () => finish.mutateAsync()
  }, {
    initialProps: { projectId: 'one', onSuccess: first },
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  const sent = view.result.current()
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  view.rerender({ projectId: 'two', onSuccess: next })
  await act(async () => {
    release(Response.json({ cancelled: true, finished: true }))
    await sent
  })
  expect(client.getQueryState(key('one'))?.isInvalidated).toBe(true)
  expect(client.getQueryState(key('two'))?.isInvalidated).toBe(false)
  expect(next).not.toHaveBeenCalled()
  if (action === 'finish') expect(first).toHaveBeenCalledOnce()
})

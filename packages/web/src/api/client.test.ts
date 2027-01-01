// @vitest-environment node
import {
  MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE,
  MAX_COCKPIT_TASK_FILTERS,
  MAX_COCKPIT_TASK_ROW_LABELS,
} from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { UNFAMILIAR_RUNNER } from '@/test/runners.testkit'
import { getRunners } from './runners'
import { projectAddress, runAddress } from './run-address'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  setRunRead,
  openProjectIn,
  archiveFinished,
  archiveRun,
  cancelRun,
  connectProvider,
  continueRun,
  createRun,
  deleteRun,
  finishRun,
  getGithub,
  getGithubChecks,
  getGithubCommentCounts,
  getGithubSearch,
  getGithubRefStatus,
  getGithubOwners,
  createProject,
  getHealth,
  getHostHealth,
  getProviderStatus,
  getRepo,
  getRunnerModels,
  getRun,
  getRunDiff,
  getRunHistory,
  getRunHistoryContext,
  getRunResult,
  getRuns,
  getRunsIndex,
  getArchivedRuns,
  searchRuns,
  getRunnerSkills,
  getUiState,
  getWorkflows,
  openRunInCli,
  patchRun,
  putUiState,
  runFileRawUrl,
  sendMessage,
  setProviderEnabled,
  retryProviderAuth,
} from './client'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { setApiTransport, type ApiTransport } from './transport'

/** The one seam under test: every call must go through the API transport and nothing else. */
const fetchMock = vi.fn<ApiTransport>()

beforeEach(() => {
  setApiTransport(fetchMock)
})

afterEach(() => {
  fetchMock.mockReset()
})

function reply(body: unknown, init: ResponseInit = {}): void {
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
      ...init,
    }),
  )
}

const SAMPLE_ISO = '2026-01-01T00:00:00.000Z'

const VALID_PROVIDER_STATUS = {
  providers: [
    { provider: 'claude', status: 'connected', enabled: true },
    { provider: 'codex', status: 'disconnected', enabled: true },
    { provider: 'opencode', status: 'not-installed', enabled: true },
  ],
}

const VALID_HEALTH = {
  version: '0.19.0',
  repoRoot: '/home/me/cezar',
  repo: { root: '/home/me/cezar', branch: 'main', remote: 'origin' },
  checks: [{ name: 'claude', available: true, version: '2.0.1' }],
  defaultRunner: 'claude' as const,
  forge: null,
  capabilities: {
    localHandoff: true,
    settingsAdmin: true,
    remoteSettingsAdmin: false,
    preview: true,
    tokenMetrics: true,
    tokenUsageMetrics: true,
    costMetrics: true,
  },
  projects: [{ id: 'default', name: 'cezar' }],
  bootProject: 'default',
  plugins: { loaded: [], failed: [] },
}

const VALID_RUN_SUMMARY = {
  id: 'run-1',
  title: 'Fix it',
  status: RUN_STATUS.running,
  createdAt: SAMPLE_ISO,
  archived: false,
  workflow: 'quick-task',
  workflowLabel: 'quick-task',
  tokensUsed: 0,
}

/** The (path, init) the client actually asked for. */
function lastCall(): { path: string; method: string; body: unknown; headers: Headers; credentials: RequestCredentials | undefined } {
  const call = fetchMock.mock.calls.at(-1)
  if (!call) throw new Error('fetch was never called')
  const [path, init = {}] = call as [string, RequestInit]
  return {
    path,
    method: String(init.method),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    headers: new Headers(init.headers),
    credentials: init.credentials,
  }
}

describe('request shapes', () => {
  const cases: Array<{
    name: string
    call: () => Promise<unknown>
    path: string
    method: string
    body?: unknown
  }> = [
    { name: 'getHealth', call: () => getHealth(), path: '/api/v1/health', method: 'GET' },
    {
      name: 'getProviderStatus',
      call: () => getProviderStatus(),
      path: '/api/v1/providers/status',
      method: 'GET',
    },
    {
      name: 'getProviderStatus (refresh)',
      call: () => getProviderStatus(true),
      path: '/api/v1/providers/status?refresh=1',
      method: 'GET',
    },
    {
      name: 'connectProvider',
      call: () => connectProvider('codex'),
      path: '/api/v1/providers/connect',
      method: 'POST',
      body: { provider: 'codex' },
    },
    {
      name: 'setProviderEnabled',
      call: () => setProviderEnabled('codex', false),
      path: '/api/v1/providers/codex/enabled',
      method: 'PUT',
      body: { enabled: false },
    },
    {
      name: 'retryProviderAuth',
      call: () => retryProviderAuth('claude', 'incident-1'),
      path: '/api/v1/providers/claude/retry',
      method: 'POST',
      body: { authFailureId: 'incident-1' },
    },
    { name: 'getRunnerModels', call: () => getRunnerModels('codex'), path: '/api/v1/models?runner=codex', method: 'GET' },
    { name: 'getRunnerModels(opencode)', call: () => getRunnerModels('opencode'), path: '/api/v1/models?runner=opencode', method: 'GET' },
    { name: 'getRunnerModels(pi)', call: () => getRunnerModels('pi'), path: '/api/v1/models?runner=pi', method: 'GET' },
    { name: 'getRunnerModels(project)', call: () => getRunnerModels('claude', undefined, null, 'alpha'), path: '/api/v1/models?runner=claude&projectId=alpha', method: 'GET' },
    { name: 'getRuns', call: () => getRuns(projectAddress()), path: '/api/v1/run-summaries?archived=recent', method: 'GET' },
    { name: 'getArchivedRuns', call: () => getArchivedRuns({ before: 'c1', limit: 200, q: '#864' }), path: '/api/v1/run-summaries/archived?before=c1&limit=200&q=%23864', method: 'GET' },
    { name: 'getRun', call: () => getRun(runAddress('run-1')), path: '/api/v1/runs/run-1', method: 'GET' },
    { name: 'getRunDiff', call: () => getRunDiff('run-1'), path: '/api/v1/runs/run-1/diff', method: 'GET' },
    { name: 'getUiState', call: () => getUiState(), path: '/api/v1/ui-state', method: 'GET' },
    { name: 'getWorkflows', call: () => getWorkflows(), path: '/api/v1/workflows', method: 'GET' },
    { name: 'getRunnerSkills', call: () => getRunnerSkills('codex', 'work'), path: '/api/v1/runner-skills?runner=codex&account=work', method: 'GET' },
    { name: 're-read skills', call: () => getRunnerSkills('claude', null, { refresh: true }), path: '/api/v1/runner-skills?runner=claude&refresh=1', method: 'GET' },
    { name: 'getRepo', call: () => getRepo(), path: '/api/v1/repo', method: 'GET' },

    { name: 'getGithub (no params)', call: () => getGithub(), path: '/api/v1/github', method: 'GET' },
    {
      name: 'getGithub (limit + refresh)',
      call: () => getGithub({ limit: 5, refresh: true }),
      path: '/api/v1/github?limit=5&refresh=1',
      method: 'GET',
    },
    // `refresh: false` must not become `refresh=0` — the server tests `=== '1'`, but sending a
    // parameter we do not mean is how a "false" ends up read as truthy somewhere downstream.
    { name: 'getGithub (refresh false)', call: () => getGithub({ refresh: false }), path: '/api/v1/github', method: 'GET' },
    {
      name: 'getGithub (a page: one side by cursor, the other done) (hearsay-tools/cezarion#1183)',
      call: () => getGithub({ limit: 50, prsCursor: 'p', issuesDone: true }),
      path: '/api/v1/github?limit=50&prsCursor=p&issuesDone=1',
      method: 'GET',
    },
    {
      name: 'getGithubCommentCounts (hearsay-tools/cezarion#1183)',
      call: () => getGithubCommentCounts('pr', [7, 3]),
      path: '/api/v1/github/comment-counts?kind=pr&numbers=7%2C3',
      method: 'GET',
    },
    {
      name: 'getGithubCommentCounts (refresh)',
      call: () => getGithubCommentCounts('issue', [1], { refresh: true }),
      path: '/api/v1/github/comment-counts?kind=issue&numbers=1&refresh=1',
      method: 'GET',
    },
    {
      name: 'getGithubChecks (#664)',
      call: () => getGithubChecks([7, 12]),
      path: '/api/v1/github/checks?prs=7%2C12',
      method: 'GET',
    },
    {
      name: 'getGithubRefStatus (both kinds)',
      call: () => getGithubRefStatus('api', { prs: [7, 12], issues: [3] }),
      // The project is EXPLICIT, not the active scope: the global Tasks page asks about rows
      // belonging to projects it is not standing in.
      path: '/api/v1/p/api/github/ref-status?prs=7%2C12&issues=3',
      method: 'GET',
    },
    {
      name: 'getGithubRefStatus (one kind — the empty list is not sent)',
      // An empty `prs=` is a malformed list to the route (a 400), where an ABSENT key means
      // "not asked for". The difference has to survive the client.
      call: () => getGithubRefStatus('api', { issues: [3] }),
      path: '/api/v1/p/api/github/ref-status?issues=3',
      method: 'GET',
    },
    {
      name: 'putUiState',
      call: () => putUiState({ runsView: 'table' }),
      path: '/api/v1/ui-state',
      method: 'PUT',
      body: { runsView: 'table' },
    },
    {
      name: 'createRun',
      call: () => createRun({ task: 'do it', workflow: 'quick-task' }, 'default'),
      path: '/api/v1/runs',
      method: 'POST',
      body: { task: 'do it', workflow: 'quick-task' },
    },
    { name: 'cancelRun', call: () => cancelRun(runAddress('run-1')), path: '/api/v1/runs/run-1/cancel', method: 'POST' },
    {
      name: 'archiveRun (default)',
      call: () => archiveRun(runAddress('run-1')),
      path: '/api/v1/runs/run-1/archive',
      method: 'POST',
      body: { archived: true },
    },
    {
      name: 'archiveRun (unarchive)',
      call: () => archiveRun(runAddress('run-1'), false),
      path: '/api/v1/runs/run-1/archive',
      method: 'POST',
      body: { archived: false },
    },
    {
      name: 'archiveFinished',
      call: () => archiveFinished(projectAddress()),
      path: '/api/v1/runs/archive-finished',
      method: 'POST',
      body: {},
    },
    {
      name: 'archiveFinished (scope)',
      call: () => archiveFinished(projectAddress(), { scope: 'pinned' }),
      path: '/api/v1/runs/archive-finished',
      method: 'POST',
      body: { scope: 'pinned' },
    },
    {
      name: 'archiveProjectFinished (explicit project, scope)',
      call: () => archiveFinished(projectAddress({ projectId: 'other' }), { scope: 'unpinned' }),
      path: '/api/v1/p/other/runs/archive-finished',
      method: 'POST',
      body: { scope: 'unpinned' },
    },
    {
      name: 'archiveProjectFinished (sidebar tab filter, #1332, #5459)',
      call: () => archiveFinished(projectAddress({ projectId: 'other' }), { scope: 'unpinned', filter: 'automations' }),
      path: '/api/v1/p/other/runs/archive-finished',
      method: 'POST',
      body: { scope: 'unpinned', filter: 'automations' },
    },
    { name: 'finishRun', call: () => finishRun(runAddress('run-1')), path: '/api/v1/runs/run-1/finish', method: 'POST' },
    {
      name: 'continueRun (no text)',
      call: () => continueRun(runAddress('run-1')),
      path: '/api/v1/runs/run-1/continue',
      method: 'POST',
      body: {},
    },
    {
      name: 'continueRun (with text)',
      call: () => continueRun(runAddress('run-1'), { text: 'keep going' }),
      path: '/api/v1/runs/run-1/continue',
      method: 'POST',
      body: { text: 'keep going' },
    },
    {
      name: 'continueRun (runner + model override, #401)',
      call: () => continueRun(runAddress('run-1'), { runner: 'codex', model: 'gpt-5.1-codex' }),
      path: '/api/v1/runs/run-1/continue',
      method: 'POST',
      body: { runner: 'codex', model: 'gpt-5.1-codex' },
    },
    { name: 'deleteRun', call: () => deleteRun('run-1'), path: '/api/v1/runs/run-1', method: 'DELETE' },
    {
      name: 'openRunInCli',
      call: () => openRunInCli('run-1'),
      path: '/api/v1/runs/run-1/open-in-cli',
      method: 'POST',
    },
    {
      name: 'patchRun',
      call: () => patchRun('run-1', { title: 'New name' }),
      path: '/api/v1/runs/run-1',
      method: 'PATCH',
      body: { title: 'New name' },
    },
    {
      name: 'patchRun completion choices',
      call: () => patchRun('run-1', { archiveWhenDone: true, autoMergePr: false }),
      path: '/api/v1/runs/run-1',
      method: 'PATCH',
      body: { archiveWhenDone: true, autoMergePr: false },
    },
    {
      name: 'sendMessage',
      call: () => sendMessage(runAddress('run-1'), { text: 'hi' }),
      path: '/api/v1/runs/run-1/messages',
      method: 'POST',
      // The server's schema defaults both, but an absent `images` and `[]` are the same
      // request — send the shape the endpoint documents rather than half of it.
      body: { text: 'hi', images: [] },
    },
    {
      name: 'sendMessage (images only)',
      call: () => sendMessage(runAddress('run-1'), { images: [{ mediaType: 'image/png', data: 'AAA' }] }),
      path: '/api/v1/runs/run-1/messages',
      method: 'POST',
      body: { text: '', images: [{ mediaType: 'image/png', data: 'AAA' }] },
    },
  ]

  it.each(cases)('$name hits $method $path', async ({ call, path, method, body }) => {
    reply(path.startsWith('/api/v1/providers/') ? VALID_PROVIDER_STATUS
      : path === '/api/v1/health' ? VALID_HEALTH
      : path.startsWith('/api/v1/run-summaries/archived') ? { runs: [], nextCursor: null, total: 0 }
      : path.startsWith('/api/v1/run-summaries') ? []
        : { ok: true })
    await call()

    const sent = lastCall()
    expect(sent.path).toBe(path)
    expect(sent.method).toBe(method)
    expect(sent.body).toEqual(body)
    expect(sent.credentials).toBe('include')
    if (body !== undefined) expect(sent.headers.get('content-type')).toBe('application/json')
  })

  it('escapes run ids into the path', async () => {
    reply({ cancelled: true })
    await cancelRun(runAddress('a b/../c'))
    expect(lastCall().path).toBe('/api/v1/runs/a%20b%2F..%2Fc/cancel')
  })

  it('hands out the byte-identical legacy raw-image URL when unscoped', () => {
    // The one URL this module builds without fetching it (an <img> loads it) — same invariant
    // as every case above: unscoped means exactly the pre-multi-project path.
    expect(runFileRawUrl('run-1', 'shots/final.png')).toBe('/api/v1/runs/run-1/files?path=shots%2Ffinal.png&raw=1')
  })

  it('forwards an abort signal to fetch', async () => {
    reply([])
    const controller = new AbortController()
    await getRuns(projectAddress(), { signal: controller.signal })
    expect((fetchMock.mock.calls.at(-1)![1] as RequestInit).signal).toBe(controller.signal)
  })
})

describe('project scope (multi-project spec, step 3.1)', () => {
  // NB the WHOLE unscoped table above is this feature's other half: the critical assertion is
  // that with no scope set, every path stays byte-identical — those cases prove it by never
  // touching the scope at all.
  afterEach(() => {
    setApiScope(null)
  })

  it('prefixes every request path with /api/v1/p/<id> once a scope is active', async () => {
    setApiScope('proj-a')

    reply([])
    await getRuns(projectAddress())
    expect(lastCall().path).toBe('/api/v1/p/proj-a/run-summaries?archived=recent')

    reply({ ok: true })
    await cancelRun(runAddress('run-1'))
    expect(lastCall().path).toBe('/api/v1/p/proj-a/runs/run-1/cancel')

    reply({ ok: true })
    await getGithub({ limit: 5 })
    expect(lastCall().path).toBe('/api/v1/p/proj-a/github?limit=5')

    // The non-send() site scopes the same way — the <img> URL it hands out must hit the
    // scoped route or another project's cockpit would render this project's bytes as a 404.
    expect(runFileRawUrl('run-1', 'x.png')).toBe('/api/v1/p/proj-a/runs/run-1/files?path=x.png&raw=1')
  })

  it('scopes and encodes cross-state searches, including after switching repositories', async () => {
    for (const project of ['proj-a', 'proj-b']) {
      setApiScope(project)
      reply({ available: true, items: [] })
      await getGithubSearch('issue', '#90 & text', { limit: 5 })
      const url = new URL(lastCall().path, 'http://localhost')
      expect(url.pathname).toBe(`/api/v1/p/${project}/github/search`)
      expect(url.searchParams.get('q')).toBe('#90 & text')
      expect(url.searchParams.get('kind')).toBe('issue')
      expect(url.searchParams.get('limit')).toBe('5')
    }
  })

  it('keeps workspace-level routes unprefixed under a scope — health is single-mount', async () => {
    setApiScope('proj-a')
    reply(VALID_HEALTH)
    await getHealth()
    expect(lastCall().path).toBe('/api/v1/health')
  })
})

describe('response parsing', () => {
  it('keeps the row order the server sent and drops unexpected fields from provider status', async () => {
    reply({
      ignored: 'top-level raw value',
      providers: [
        { provider: 'opencode', status: 'unknown', hint: 'Try again.', enabled: true, raw: 'private' },
        { provider: 'claude', status: 'connected', enabled: false, account: 'private@example.test' },
        { provider: 'codex', status: 'disconnected', enabled: true, authFailureId: 'incident-1', raw: 'private' },
      ],
    })

    await expect(getProviderStatus()).resolves.toEqual({
      providers: [
        { provider: 'opencode', status: 'unknown', hint: 'Try again.', enabled: true },
        { provider: 'claude', status: 'connected', enabled: false },
        { provider: 'codex', status: 'disconnected', enabled: true, authFailureId: 'incident-1' },
      ],
    })
  })

  it.each([
    ['an empty object', {}],
    ['null providers', { providers: null }],
    ['a null row', { providers: [null] }],
    [
      'an unknown state',
      {
        providers: [
          { provider: 'claude', status: 'connected' },
          { provider: 'codex', status: 'future-state' },
          { provider: 'opencode', status: 'connected' },
        ],
      },
    ],
    [
      'a duplicate provider',
      {
        providers: [
          { provider: 'claude', status: 'connected' },
          { provider: 'claude', status: 'disconnected' },
          { provider: 'opencode', status: 'connected' },
        ],
      },
    ],
    [
      'a missing provider',
      {
        providers: [
          { provider: 'claude', status: 'connected' },
          { provider: 'codex', status: 'connected' },
        ],
      },
    ],
  ])('rejects a successful provider response containing %s', async (_case, body) => {
    reply(body)

    await expect(getProviderStatus()).rejects.toThrow('Invalid provider status response')
  })

  it('returns the health payload as-is', async () => {
    const health = {
      ...VALID_HEALTH,
      version: '0.1.3',
      latestVersion: '0.2.0',
    }
    reply(health)
    await expect(getHealth()).resolves.toEqual(health)
  })

  it('returns the run list', async () => {
    reply([VALID_RUN_SUMMARY])
    const runs = await getRuns(projectAddress())
    expect(runs).toHaveLength(1)
    expect(runs[0]?.id).toBe('run-1')
  })

  it('reads a diff as text, not JSON', async () => {
    const diff = 'diff --git a/x b/x\n+added\n'
    fetchMock.mockResolvedValue(
      new Response(diff, { status: 200, headers: { 'content-type': 'text/plain' } }),
    )
    await expect(getRunDiff('run-1')).resolves.toBe(diff)
  })

  it('reads and validates a task result, requesting includeDiff=1&maxChars=200000 when includeDiff is true', async () => {
    const payload = {
      taskId: 'run-1',
      revision: 0,
      observedAt: SAMPLE_ISO,
      source: 'stored',
      status: RUN_STATUS.done,
      outcome: 'completed',
      lastExecutionOutcome: 'completed',
      settled: true,
      partial: false,
      workspace: { kind: 'owned', state: 'deleted', branch: 'cez/run-1' },
      summary: { state: 'unavailable', reason: 'no-assistant-output' },
      head: { state: 'deleted', reason: 'missing', sha: 'a'.repeat(40) },
      diff: { state: 'available', truncated: false, bytes: 24, patch: 'diff --git a/x b/x\n+added\n', patchTruncated: false },
      artifacts: { state: 'available', items: [], truncated: false },
    }
    reply(payload)
    await expect(getRunResult('run-1', { includeDiff: true })).resolves.toEqual(payload)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/v1/runs/run-1/result?includeDiff=1&maxChars=200000')

    fetchMock.mockReset()
    reply({ ...payload, diff: { state: 'available', truncated: false, bytes: 24 } })
    await getRunResult('run-1')
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/v1/runs/run-1/result')

    fetchMock.mockReset()
    reply({ invalid: true })
    await expect(getRunResult('run-1', { includeDiff: true })).rejects.toThrow(ApiError)
  })

  it('passes an unavailable GitHub through as data — it is a hint, not a failure', async () => {
    reply({ available: false, reason: 'gh is not installed', issues: [], prs: [] })
    const data = await getGithub()
    expect(data.available).toBe(false)
    expect(data.reason).toBe('gh is not installed')
  })
})

describe('errors', () => {
  function fail(status: number, body: string, contentType = 'application/json'): void {
    fetchMock.mockResolvedValue(
      new Response(body, { status, statusText: statusTextFor(status), headers: { 'content-type': contentType } }),
    )
  }

  function statusTextFor(status: number): string {
    return { 404: 'Not Found', 409: 'Conflict', 500: 'Internal Server Error' }[status] ?? ''
  }

  it('surfaces the server error message verbatim', async () => {
    fail(409, JSON.stringify({ error: 'run is active — cancel it first' }))
    const error = await deleteRun('run-1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(409)
    expect((error as ApiError).message).toBe('run is active — cancel it first')
  })

  it('carries the 409 extras the server pairs with the reason', async () => {
    fail(409, JSON.stringify({ error: 'push failed: no upstream', manual: 'git merge cez/abc' }))
    const error = (await createRun({ task: 't', workflow: 'quick-task' }, 'default').catch((e: unknown) => e)) as ApiError
    expect(error.status).toBe(409)
    expect(error.message).toBe('push failed: no upstream')
    // The manual way out has to reach the UI — a 409 the user cannot act on is a dead end.
    expect(error.manual).toBe('git merge cez/abc')
    expect(error.command).toBeUndefined()
    expect(error.exists).toBeUndefined()
  })

  it.each([
    { name: 'command (open-in-cli)', body: { error: 'no terminal emulator found', command: "cd '/r' && claude --resume x" } },
    { name: 'exists (save workflow)', body: { error: 'workflow file already exists: /r/x.yaml', exists: true } },
  ])('carries $name', async ({ body }) => {
    fail(409, JSON.stringify(body))
    const error = (await cancelRun(runAddress('run-1')).catch((e: unknown) => e)) as ApiError
    expect(error.message).toBe(body.error)
    if ('command' in body) expect(error.command).toBe(body.command)
    if ('exists' in body) expect(error.exists).toBe(true)
  })

  it('turns a non-JSON 500 into a sane ApiError rather than a parse error', async () => {
    fail(500, '<html><body>502 Bad Gateway</body></html>', 'text/html')
    const error = await getRuns(projectAddress()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(500)
    // Says what we know; does not paste a page of HTML into a toast.
    expect((error as ApiError).message).toBe('500 Internal Server Error')
    expect((error as Error).name).toBe('ApiError')
  })

  it('survives an empty error body', async () => {
    fail(404, '')
    const error = (await getRun(runAddress('nope')).catch((e: unknown) => e)) as ApiError
    expect(error.status).toBe(404)
    expect(error.message).toBe('404 Not Found')
  })

  it('ignores a non-string error field instead of stringifying junk', async () => {
    fail(400, JSON.stringify({ error: { issues: ['bad'] } }))
    const error = (await getRuns(projectAddress()).catch((e: unknown) => e)) as ApiError
    // No statusText either — the fallback still has to read as a sentence.
    expect(error.message).toBe('400 request failed')
  })

  it('reports an unreachable server as status 0, keeping the cause', async () => {
    const cause = new TypeError('Failed to fetch')
    fetchMock.mockRejectedValue(cause)
    const error = (await getHealth().catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.status).toBe(0)
    expect(error.message).toContain('/api/v1/health')
    expect(error.cause).toBe(cause)
  })

  it('lets an abort through as an AbortError, not an ApiError', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'))
    const error = await getRuns(projectAddress()).catch((e: unknown) => e)
    // Query cancellation is not a server failure and must not be reported as one.
    expect(error).not.toBeInstanceOf(ApiError)
    expect((error as DOMException).name).toBe('AbortError')
  })

  const broken = (status: number, cause: unknown) => fetchMock.mockResolvedValue(
    new Response(new ReadableStream({ start: (body) => body.error(cause) }), { status }),
  )

  it.each([
    [200, 'the answer of the Squawk server to /run-summaries broke off'],
    [500, '500 request failed'],
  ])('keeps the status of a %i whose body breaks off, and the cause', async (status, message) => {
    const cause = new TypeError('network error')
    broken(status, cause)
    const error = (await getRuns(projectAddress()).catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status, message, cause })
  })

  it('lets an abort during the body through as an AbortError', async () => {
    broken(200, new DOMException('The operation was aborted.', 'AbortError'))
    const error = await getRuns(projectAddress()).catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(ApiError)
    expect((error as DOMException).name).toBe('AbortError')
  })

  it('rejects a 200 that is not JSON on a JSON endpoint', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }))
    const error = (await getRuns(projectAddress()).catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.message).toContain('non-JSON')
  })

  it('reports a diff endpoint failure too', async () => {
    fail(404, JSON.stringify({ error: 'not found' }))
    const error = (await getRunDiff('nope').catch((e: unknown) => e)) as ApiError
    expect(error.status).toBe(404)
    expect(error.message).toBe('not found')
  })
})

/**
 * The history routes are the two whose 200 is VALIDATED, not merely cast (#827).
 *
 * `useRunHistory` iterates `page.events`, so a body that is not a page would throw a `TypeError`
 * mid-render instead of rejecting the query — and the hook's full-replay fallback only triggers
 * on a rejection. These pin that a malformed 200 becomes an `ApiError`, which is what routes it
 * into that fallback.
 */
describe('history responses are validated at the boundary (#827)', () => {
  const PAGE = {
    events: [{ seq: 1, ts: SAMPLE_ISO, type: 'assistant', text: 'hi' }],
    itemCount: 1,
    liveCursor: 'cursor-live',
    asOfSeq: 1,
    hasOlder: false,
  }
  const CONTEXT = {
    contextEvents: [{ seq: 1, ts: '2026-01-01T00:00:00.000Z', type: 'assistant' }],
    asOfSeq: 1,
  }

  it('passes a well-formed page through unchanged, additive event keys included', async () => {
    reply({ ...PAGE, olderCursor: 'cursor-older' })
    const page = await getRunHistory('run-1')
    expect(page.itemCount).toBe(1)
    expect(page.olderCursor).toBe('cursor-older')
    expect(page.newerCursor).toBeUndefined()
    // The event schema is open (append-only vocabulary) — payload keys must survive validation.
    expect(page.events[0]).toMatchObject({ seq: 1, type: 'assistant', text: 'hi' })
  })

  it('passes a well-formed context through unchanged', async () => {
    reply(CONTEXT)
    const context = await getRunHistoryContext('run-1')
    expect(context.asOfSeq).toBe(1)
    expect(context.contextEvents).toHaveLength(1)
  })

  it.each([
    ['/run-summaries/archived', () => getArchivedRuns({})],
    ['/workspace/runs-search', () => searchRuns('ab')],
  ] as const)('rejects a %s answer that is not its shape (#864), never handing the view an array', async (label, call) => {
    reply([{ id: 'r1' }])
    const error = (await call().catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.message).toBe(`the Squawk server answered ${label} with an unexpected body`)
  })

  it('rejects a 200 whose page body is the catch-all empty object', async () => {
    reply({})
    const error = (await getRunHistory('run-1').catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.status).toBe(200)
    expect(error.message).toBe(`the Squawk server answered /runs/run-1/history with an unexpected body`)
  })

  it('rejects a 200 whose page carries a non-array `events`', async () => {
    reply({ ...PAGE, events: 'nope' })
    const error = (await getRunHistory('run-1').catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.message).toContain('unexpected body')
  })

  it('rejects a 200 whose context body is the catch-all empty object', async () => {
    reply({})
    const error = (await getRunHistoryContext('run-1').catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.status).toBe(200)
    expect(error.message).toBe(
      `the Squawk server answered /runs/run-1/history-context with an unexpected body`,
    )
  })

  it('still reports a real HTTP failure with the server\'s own words', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'run not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const error = (await getRunHistory('nope').catch((e: unknown) => e)) as ApiError
    expect(error.status).toBe(404)
    expect(error.message).toBe('run not found')
  })
})

describe('new-project calls (spec 2026-10-15-create-new-project)', () => {
  it('passes a well-formed owners answer through', async () => {
    reply({ available: true, owners: [{ login: 'octo', personal: true }] })
    expect(await getGithubOwners()).toEqual({ available: true, owners: [{ login: 'octo', personal: true }] })
  })

  it('rejects an owners answer that is not its shape, never handing the dialog owner-less data', async () => {
    reply({ login: 'octo', orgs: [] })
    const error = (await getGithubOwners().catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.message).toBe(`the Squawk server answered /projects/github-owners with an unexpected body`)
  })

  it('posts the create body as given and surfaces the server error verbatim', async () => {
    reply({ error: 'folder already exists: /p/fresh' }, { status: 409 })
    const error = (await createProject({ name: 'fresh', checkoutId: 'np-1' }).catch((e: unknown) => e)) as ApiError
    expect(error).toBeInstanceOf(ApiError)
    expect(error.status).toBe(409)
    expect(error.message).toBe('folder already exists: /p/fresh')
  })
})

describe('explicit project actions', () => {
  afterEach(() => setApiScope(null))
  it('addresses receipt and open actions to the explicit project, independent of active scope', async () => {
    setApiScope('other')
    fetchMock.mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json' } }))
    await setRunRead(runAddress('run-1', { projectId: 'selected' }), true)
    fetchMock.mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json' } }))
    await openProjectIn('vscode', 'selected')
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/p/selected/runs/run-1/read', '/api/v1/p/selected/open-in',
    ])
  })
})

describe('place payload validation at the boundary (hearsay-tools/squawk#5498)', () => {
  const makeFilter = (i: number) => ({ id: `filter-${i}`, label: `Filter ${i}`, order: i })
  const makeAction = (page: string, i: number) => ({
    id: `action-${i}`, page, label: `Action ${i}`, order: i, target: { kind: 'route' as const, path: `/api/v1/action-${i}` },
  })
  const validScreen = { id: 'notes', scope: 'project' as const, title: 'Notes', route: '/notes', entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs' }
  const validNavItem = { id: 'notes', scope: 'project' as const, label: 'Notes', icon: 'book', order: 50, target: { kind: 'page' as const, path: '/notes' } }
  const makeIndex = (row: Record<string, unknown>) => ({
    runs: [{ ...row, projectId: 'proj-a' }], referenceStatuses: {}, perProjectLimit: 50, truncated: [], generation: 'gen-1', eventSeq: 1,
  })

  it('passes valid health payloads including place data and older-server payloads with partial capabilities and no plugins', async () => {
    const withPlaces = {
      ...VALID_HEALTH,
      cockpitScreens: [validScreen],
      navigation: [validNavItem],
      cockpitTaskFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS }, (_, i) => makeFilter(i)),
      cockpitPageActions: [
        ...Array.from({ length: MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE }, (_, i) => makeAction('/tasks', i)),
        ...Array.from({ length: MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE }, (_, i) => makeAction('/reports', i)),
      ],
    }
    reply(withPlaces)
    await expect(getHealth()).resolves.toEqual(withPlaces)
    reply(withPlaces)
    await expect(getHostHealth('remote-1')).resolves.toEqual(withPlaces)
    expect(lastCall().path).toBe('/api/v1/hosts/remote-1/api/v1/health')

    const { plugins: _omittedPlugins, ...withoutPlugins } = VALID_HEALTH
    const olderServer = { ...withoutPlugins, capabilities: { localHandoff: true } }
    reply(olderServer)
    await expect(getHealth()).resolves.toEqual(olderServer)
  })

  it.each([
    ['more than 16 cockpitTaskFilters', { cockpitTaskFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS + 1 }, (_, i) => makeFilter(i)) }],
    ['reserved filter id "direct"', { cockpitTaskFilters: [{ id: 'direct', label: 'Direct', order: 0 }] }],
    ['more than 8 cockpitPageActions on one page', { cockpitPageActions: Array.from({ length: MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE + 1 }, (_, i) => makeAction('/tasks', i)) }],
    ['reserved cockpitScreens route', { cockpitScreens: [{ ...validScreen, route: '/settings' }] }],
    ['control characters in cockpitScreens title', { cockpitScreens: [{ ...validScreen, title: 'Bad\u0007title' }] }],
    ['malformed navigation target', { navigation: [{ ...validNavItem, target: { kind: 'route', path: '/api/v1/../secret' } }] }],
  ])('getHealth and getHostHealth reject %s and preserve status and hostId on ApiError', async (_label, patch) => {
    const body = { ...VALID_HEALTH, ...patch }
    reply(body)
    const localError = (await getHealth().catch((e: unknown) => e)) as ApiError
    expect(localError).toBeInstanceOf(ApiError)
    expect(localError.status).toBe(200)
    expect(localError.hostId).toBeUndefined()
    expect(localError.message).toBe('the Squawk server answered /health with an unexpected body')

    reply(body)
    const remoteError = (await getHostHealth('remote-1').catch((e: unknown) => e)) as ApiError
    expect(remoteError).toBeInstanceOf(ApiError)
    expect(remoteError.status).toBe(200)
    expect(remoteError.hostId).toBe('remote-1')
    expect(remoteError.message).toBe('the Squawk server answered /hosts/remote-1/health with an unexpected body')
  })

  it('passes valid run summaries and runs-index payloads with bounded place data', async () => {
    const summaryWithPlaces = {
      ...VALID_RUN_SUMMARY,
      cockpitFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS }, (_, i) => `filter-${i}`),
      cockpitRowLabels: Array.from({ length: MAX_COCKPIT_TASK_ROW_LABELS }, (_, i) => ({ id: `label-${i}`, text: `Tag ${i}` })),
    }
    reply([summaryWithPlaces])
    await expect(getRuns(projectAddress())).resolves.toEqual([summaryWithPlaces])
    const indexPayload = makeIndex(summaryWithPlaces)
    reply(indexPayload)
    await expect(getRunsIndex()).resolves.toEqual(indexPayload)
  })

  it.each([
    ['more than 4 cockpitRowLabels', { cockpitRowLabels: Array.from({ length: MAX_COCKPIT_TASK_ROW_LABELS + 1 }, (_, i) => ({ id: `label-${i}`, text: `Tag ${i}` })) }],
    ['cockpitRowLabels text longer than 80 characters', { cockpitRowLabels: [{ id: 'long', text: 'a'.repeat(81) }] }],
    ['control characters in cockpitRowLabels text', { cockpitRowLabels: [{ id: 'ctrl', text: 'bad\u0007label' }] }],
    ['reserved filter id "all" in cockpitFilters', { cockpitFilters: ['all'] }],
    ['more than 16 entries in cockpitFilters', { cockpitFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS + 1 }, (_, i) => `filter-${i}`) }],
  ])('getRuns and getRunsIndex reject %s with ApiError', async (_label, patch) => {
    const badRow = { ...VALID_RUN_SUMMARY, ...patch }
    reply([badRow])
    const runsError = (await getRuns(projectAddress()).catch((e: unknown) => e)) as ApiError
    expect(runsError).toBeInstanceOf(ApiError)
    expect(runsError.status).toBe(200)
    expect(runsError.message).toBe('the Squawk server answered /run-summaries with an unexpected body')

    reply(makeIndex(badRow))
    const indexError = (await getRunsIndex().catch((e: unknown) => e)) as ApiError
    expect(indexError).toBeInstanceOf(ApiError)
    expect(indexError.status).toBe(200)
    expect(indexError.message).toBe('the Squawk server answered /workspace/runs-index with an unexpected body')
  })
})

it.each([true, false])('uses only validated marks when CSS path support is %s', async supported => {
  const logo = { viewBox: [0, 0, 16, 16], path: 'M0 0L16 16Z' }
  reply({ runners: [
    { ...UNFAMILIAR_RUNNER, logo },
    { ...UNFAMILIAR_RUNNER, id: 'invalid', logo: { ...logo, path: 'MZ' } },
  ] })
  vi.stubGlobal('CSS', { supports: (_key: string, value: string) => supported && !value.includes('MZ') })
  try {
    const { runners } = await getRunners()
    expect(runners.map(runner => runner.logo)).toEqual([supported ? logo : undefined, undefined])
  } finally {
    vi.unstubAllGlobals()
  }
})

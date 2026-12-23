import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import type {
  AgentProfilesResponse,
  ConfigResponse,
  ProjectListEntry,
  RepoResponse,
  Runner,
} from '@open-mercato/cezar-api-client'
import { installApiRoutes, jsonResponse, pendingResponse, type ApiRequest } from '@/test/fetch-routes'
import { chooseOption, openOptions, optionValues, selectedValue } from '@/test/option-select.testkit'
import { RUNNER_IDS, seedRunners } from '@/test/runners.testkit'
import { findRunnerRadio, openRunnerPicker, runnerRadio, runnerRow, runnerRows } from '@/test/settings-agent-picker.testkit'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { VersionReloadNotice } from '@/components/version-reload-notice'
import { hasUnsentInput } from '@/lib/version-reload'
import { AppRoutes } from '@/routes'
import { SettingsDraftScope } from './settings-save-bar'
import { AgentDefaultsSection } from './agent-defaults-section'
import { SETTINGS_GRID_CLASS, SETTINGS_TOGGLE_CELL_CLASS, SETTINGS_TOGGLE_GRID_CLASS } from './settings-field'

/**
 * Settings → Agent defaults (R6 Step 1.5): the form round-trip against a stateful `/api/v1/config` stub
 * that mimics the server's merge semantics (null clears, `defaultModels` merges per runner),
 * client-side validation of the system-prompt cap, and error surfacing — a PUT refusal (409)
 * shows the server's own words. The API contract itself is pinned server-side in
 * src/server/config-api.test.ts; this file asserts the SURFACE honors it.
 */

const REPO: RepoResponse = {
  info: { root: '/repo', branch: 'main' },
  status: [],
  log: [],
  branches: ['main', 'develop'],
  baseBranch: null,
  tracking: null,
}

/** The boot project, as the registry answers it — the Account picker writes to this entry. */
const PROJECT: ProjectListEntry = {
  id: 'boot',
  name: 'repo',
  root: '/repo',
  addedAt: '',
  lastOpenedAt: '',
  source: 'local',
  status: 'ok',
}

/** One discovered profile per provider plus one extra Claude login. */
const WITH_WORK_ACCOUNT: AgentProfilesResponse = {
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
      status: { provider: 'claude', status: 'connected', profileId: 'klaudiusz' },
    },
  ],
}

function applySelection(
  selections: Record<string, Record<string, string>>,
  projectSelections: Record<string, Record<string, string>>,
  body: { provider: string; profileId: string | null },
  editable: boolean,
) {
  const current = { ...(selections[PROJECT.root] ?? projectSelections[PROJECT.id] ?? projectSelections.default) }
  if (body.profileId === null) delete current[body.provider]
  else current[body.provider] = body.profileId
  // Absence, not an empty object — the server drops a root whose last key was cleared.
  if (Object.keys(current).length === 0) {
    delete selections[PROJECT.root]
    delete projectSelections[PROJECT.id]
    delete projectSelections.default
  } else {
    if (editable) selections[PROJECT.root] = current
    projectSelections[PROJECT.id] = current
    projectSelections.default = current
  }
  return { selections, projectSelections }
}

function applyConfigPatch(state: ConfigResponse, body: unknown): void {
  if (!body || typeof body !== 'object') return
  const patch = body as Record<string, unknown>
  if (patch.defaultRunner !== undefined) state.defaultRunner = patch.defaultRunner as Runner
  if (patch.baseBranch !== undefined) state.baseBranch = (patch.baseBranch as string | null) || null
  if (patch.systemPrompt !== undefined) state.systemPrompt = (patch.systemPrompt as string | null) || null
  if (patch.liveTitleUpdates !== undefined) state.liveTitleUpdates = patch.liveTitleUpdates as boolean | null
  if (patch.reviewGate !== undefined) state.reviewGate = patch.reviewGate as boolean | null
  if (patch.wakeLimit !== undefined) state.wakeLimit = patch.wakeLimit as ConfigResponse['wakeLimit']
  if (!patch.defaultModels) return
  for (const [runner, model] of Object.entries(patch.defaultModels as Record<string, string | null>)) {
    if (!model) delete state.defaultModels[runner as Runner]
    else state.defaultModels[runner as Runner] = model
  }
}

let requests: readonly ApiRequest[] = []

function serve({
  config = {},
  putStatus = 200,
  putError = 'nope',
  providerStatus = {
    providers: [
      { provider: 'claude', status: 'connected', enabled: true },
      { provider: 'codex', status: 'connected', enabled: true },
      { provider: 'opencode', status: 'connected', enabled: true },
      { provider: 'pi', status: 'connected', enabled: true },
      { provider: 'omp', status: 'connected', enabled: true },
    ],
  },
  providerStatusCode = 200,
  providerStatusPending = false,
  providerStatusAfterFirstError,
  agentProfiles,
  hostModels = {},
  repoRead,
}: {
  config?: Partial<ConfigResponse>
  repoRead?: () => Promise<Response>
  putStatus?: number
  putError?: string
  providerStatus?: unknown
  providerStatusCode?: number
  providerStatusPending?: boolean
  providerStatusAfterFirstError?: string
  /** Extra agent accounts (spec 2026-07-29-agent-profiles). Omitted = the route never answers,
   *  which is how every pre-existing test in this file keeps its byte-identical surface. */
  agentProfiles?: AgentProfilesResponse
  /** What each runner's host CLI reports it can run (`GET /api/v1/models?runner=…`, #794).
   *  Omitted = every catalog answers empty, so only `auto` and configured pins are offered. */
  hostModels?: Record<string, Array<{ id: string; label: string; description: string }>>
} = {}) {
  requests = []
  let providerStatusReads = 0
  // The selection store, keyed by repo root exactly as `~/.cezar/agent-accounts.json` is.
  const selections: Record<string, Record<string, string>> = {
    ...(agentProfiles?.selections as Record<string, Record<string, string>>),
  }
  const projectSelections: Record<string, Record<string, string>> = {
    ...(agentProfiles?.projectSelections as Record<string, Record<string, string>>),
  }
  const state: ConfigResponse = {
  archiveOnMerge: null,
  effectiveArchiveOnMerge: false,
  archiveOnMergeSource: 'default',
    baseBranch: null,
    defaultRunner: 'claude',
    systemPrompt: null,
    defaultModels: {},
    modelsLocked: false,
    maxParallel: 2,
    memoryLimitMb: null,
    worktreeRetention: 10,
    liveTitleUpdates: null,
    reviewGate: null,
    worktreeSetup: null,
    worktreeSetupIssue: null,
    worktreeTeardown: null,
    worktreeTeardownIssue: null,
    configPath: '/repo/.ai/squawk/config.json',
    allowWorkers: null,
    effectiveAllowWorkers: true,
    allowMessaging: null,
    effectiveAllowMessaging: true,
    spawnGrant: null,
    effectiveSpawnGrant: { kinds: ['owned-isolated', 'shared'], live: 32, children: { kinds: ['shared'], live: 1 } },
    wakeLimit: null,
    ...config,
  }
  const api = installApiRoutes(
    [
      { method: 'GET', path: '/api/v1/p/boot/config', respond: () => jsonResponse(state) },
      {
        method: 'GET',
        path: '/api/v1/providers/status',
        respond: () => {
          if (providerStatusPending) return pendingResponse({ method: 'GET', url: '/api/v1/providers/status', headers: new Headers(), signal: null })
          if (providerStatusReads++ > 0 && providerStatusAfterFirstError) {
            return jsonResponse({ error: providerStatusAfterFirstError }, 500)
          }
          return jsonResponse(providerStatus, providerStatusCode)
        },
      },
      {
        method: 'GET',
        path: '/api/v1/providers/status?refresh=1',
        respond: () => jsonResponse(providerStatus, providerStatusCode),
      },
      {
        method: 'PUT',
        path: '/api/v1/p/boot/config',
        respond: ({ body }) => {
          if (putStatus !== 200) return jsonResponse({ error: putError }, putStatus)
          // The server's merge semantics, mimicked: null clears, defaultModels merges per runner.
          applyConfigPatch(state, body)
          return jsonResponse(state)
        },
      },
      {
        method: 'GET',
        path: '/api/v1/p/boot/repo',
        respond: () => (repoRead ? repoRead() : jsonResponse(REPO)),
      },
      {
        method: 'GET',
        path: '/api/v1/workspace/agent-profiles',
        respond: () => (agentProfiles ? jsonResponse({ ...agentProfiles, selections, projectSelections }) : undefined),
      },
      {
        method: 'PUT',
        path: '/api/v1/workspace/agent-profiles/selection',
        respond: ({ body }) =>
          jsonResponse(
            applySelection(
              selections,
              projectSelections,
              body as { provider: string; profileId: string | null },
              agentProfiles?.editable !== false,
            ),
          ),
      },
      {
        method: 'GET',
        path: '/api/v1/projects',
        respond: () => jsonResponse({ projects: [PROJECT], bootProject: 'boot', projectsDir: '~/cezar/projects' }),
      },
      {
        method: 'GET',
        path: /^\/api\/v1\/models\?runner=([^&]+)(?:&projectId=([^&]+))?$/,
        respond: (_req, match) => {
          const runner = match![1]!
          return jsonResponse({ runner, models: hostModels[runner] ?? [], source: 'live', stale: false })
        },
      },
    ],
    { unmatched: pendingResponse },
  )
  requests = api.requests
  return api
}

/** Seeds the route gates — boot id (legacy redirect) + registry (known-check) — so an entry
 *  URL lands scoped immediately under `/p/boot`. */
function gateSeededClient(withRunners = true) {
  const client = createQueryClient()
  client.setDefaultOptions({
    queries: { ...client.getDefaultOptions().queries, retry: false },
  })
  client.setQueryData(queryKeys.health, { bootProject: 'boot' })
  if (withRunners) seedRunners(client)
  // Seeded WITH the boot project, not an empty list: the client's staleTime is 5 minutes, so an
  // empty seed is never refetched and `project` stays undefined for the whole test — which renders
  // the Account picker disabled and let its assertions pass only because `fireEvent` ignores
  // `disabled`. This is the state the cockpit is really in by the time Settings paints.
  client.setQueryData(workspaceQueryKeys.projects, {
    projects: [PROJECT],
    bootProject: 'boot',
    projectsDir: '~/cezar/projects',
  })
  return client
}

function renderAt(entry: string, withRunners = true) {
  const client = gateSeededClient(withRunners)
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <AppRoutes />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

const puts = () => requests.filter((r) => r.method === 'PUT' && r.url === '/api/v1/p/boot/config')
const form = () => document.querySelector('[data-slot="agent-defaults-section"]')

const barState = () => document.querySelector('[data-slot="settings-save-bar"]')?.getAttribute('data-state') ?? null

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.useRealTimers()
  sessionStorage.clear()
})

describe('the agent defaults form', () => {
  it('saves and clears the project timer wake-up limit (hearsay-tools/squawk#188)', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())
    const limit = screen.getByRole('combobox', { name: 'Timer wake-up limit' })
    const warning = () => document.querySelector('[data-slot="wake-limit-warning"]')
    expect(limit.textContent).toBe('Default (40)')
    expect(warning()).toBeNull()

    await chooseOption(limit, 'No limit')
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({ wakeLimit: 'none' }))
    await waitFor(() => expect(selectedValue(limit)).toBe('none'))
    expect(warning()?.textContent).toContain('Tasks that automations start use this default too.')

    await waitFor(() => expect((limit as HTMLButtonElement).disabled).toBe(false))
    await chooseOption(limit, /^Default/)
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({ wakeLimit: null }))
  })

  it.each([
    ['switch', 'Live title updates', "Refresh a task's short title as the run progresses."],
    ['switch', 'Review changes before finishing', 'A task with changes pauses so you can Accept, Send back, or open a Draft PR.'],
    ['combobox', 'Base branch', 'New task worktrees branch from this and draft PRs target it.'],
    ['combobox', 'Timer wake-up limit', 'How many times a timer can wake the task before it waits for you. Your message starts the count again.'],
  ])('describes the %s "%s" with the help text of its row', async (role, name, hint) => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    const control = await screen.findByRole(role, { name })
    const description = control.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(description)?.textContent).toBe(hint)
  })

  it('keeps the anchored Providers section in an explicit disclosure', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')

    await waitFor(() => expect(form()).not.toBeNull())
    const providers = document.querySelector<HTMLElement>('[data-slot="provider-settings"]')!
    expect(providers.id).toBe('providers')
    expect(providers.closest('details')).not.toBeNull()
  })

  it('opens Provider connections for a named incident even when the default is connected', async () => {
    const agentProfiles = structuredClone(WITH_WORK_ACCOUNT)
    agentProfiles.profiles[1]!.status = { provider: 'claude', status: 'disconnected', authFailureId: 'incident' }
    serve({ agentProfiles })
    renderAt('/p/boot/settings/agent-defaults')
    const account = await screen.findByText('Authentication failed.')
    expect(account.closest('details')?.open).toBe(true)
    expect(account.closest('[data-slot="provider-card"]')?.textContent).toContain('Klaudiusz')
  })

  it('draws Default runner as a dropdown: caret at the right edge, no fold chevron (hearsay-tools/squawk#5109)', async () => {
    serve({ config: { defaultRunner: 'codex' } })
    renderAt('/p/boot/settings/agent-defaults')

    const trigger = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="settings-agent-picker-trigger"]')
      expect(el?.textContent).toBe('Codex')
      return el!
    })
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    expect(trigger.querySelector('[data-slot="disclosure-chevron"]')).toBeNull()
    expect(trigger.lastElementChild?.getAttribute('data-slot')).toBe('settings-agent-picker-caret')
    expect(document.querySelector('[data-slot="agents-runner"]')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // Many accounts must not push the last choices off screen: the menu fits the viewport and scrolls.
    const menu = document.querySelector('.settings-agent-picker-menu')!
    expect(screen.getByRole('dialog', { name: 'Default runner' })).toBe(menu)
    expect(menu.className).toContain('max-h-(--radix-popover-content-available-height)')
    expect(menu.className).toContain('overflow-y-auto')
    expect(runnerRadio('Codex').getAttribute('aria-checked')).toBe('true')
  })

  it('keeps a saved disconnected runner selected while disabling its runner and model controls', async () => {
    serve({
      config: { defaultRunner: 'codex', defaultModels: { codex: 'gpt-5-codex' } },
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'disconnected', enabled: true },
          { provider: 'opencode', status: 'connected', enabled: true },
        ],
      },
    })
    renderAt('/p/boot/settings/agent-defaults')

    const codex = await findRunnerRadio('Codex')
    expect(codex.getAttribute('aria-checked')).toBe('true')
    expect((codex as HTMLButtonElement).disabled).toBe(true)
    const model = screen.getByLabelText<HTMLButtonElement>('Default model for codex')
    expect(selectedValue(model)).toBe('gpt-5-codex')
    expect(model.disabled).toBe(true)

    expect(runnerRadio('Claude Code').disabled).toBe(false)
    expect(screen.getByLabelText<HTMLButtonElement>('Default model for claude').disabled).toBe(false)
  })

  it('groups runners that are not set up into one row with one Global → Agents link', async () => {
    serve({
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'disconnected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
          { provider: 'pi', status: 'connected', enabled: false },
          { provider: 'omp', status: 'connected', enabled: true },
        ],
      },
    })
    renderAt('/p/boot/settings/agent-defaults')

    const group = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-slot="agents-model-unavailable"]')
      expect(found).not.toBeNull()
      return found!
    })
    const states = [...group.querySelectorAll('li')].map((item) => [item.dataset.runner, item.dataset.state])
    expect(states).toEqual(expect.arrayContaining([
      ['codex', 'not-connected'],
      ['opencode', 'not-installed'],
      ['pi', 'disabled'],
    ]))
    expect(states.map(([runner]) => runner)).not.toContain('claude')
    expect(states.map(([runner]) => runner)).not.toContain('omp')
    // No select and no per-runner note for a grouped runner; connected runners keep their select.
    expect(screen.queryByLabelText('Default model for codex')).toBeNull()
    expect(screen.queryByLabelText('Default model for opencode')).toBeNull()
    expect(screen.queryByLabelText('Default model for pi')).toBeNull()
    expect(screen.getByLabelText('Default model for claude')).not.toBeNull()
    expect(screen.getByLabelText('Default model for OMP')).not.toBeNull()
    expect(document.querySelector('[data-slot="agents-model-setup"]')).toBeNull()
    expect(group.textContent).toContain('Enable disabled runners in Provider connections below.')

    const links = group.querySelectorAll<HTMLAnchorElement>('[data-slot="agents-model-setup-link"]')
    expect(links).toHaveLength(1)
    const link = links[0]!
    expect(link.textContent).toBe('Set up in Global → Agents')
    expect(link.getAttribute('href')).toBe('/settings/global/agents')
    expect(link.className).toContain('pointer-coarse:min-h-[44px]')
    fireEvent.click(link)
    await waitFor(() => expect(document.querySelector('[data-route="settings-global-agents"]')).not.toBeNull())
  })

  it('links a single runner that needs setup straight to its card', async () => {
    serve({
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
          { provider: 'pi', status: 'connected', enabled: true },
          { provider: 'omp', status: 'connected', enabled: true },
        ],
      },
    })
    renderAt('/p/boot/settings/agent-defaults')

    const link = await waitFor(() => {
      const found = document.querySelector<HTMLAnchorElement>('[data-slot="agents-model-unavailable"] [data-slot="agents-model-setup-link"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(link.getAttribute('href')).toBe('/settings/global/agents#agent-opencode')
    expect(document.querySelector('[data-slot="agents-model-unavailable"]')?.textContent).not.toContain('Provider connections')
  })

  it('keeps a saved model on an unconnected runner in its own row with a setup note', async () => {
    serve({
      config: { defaultModels: { opencode: 'gpt-5-codex' } },
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      },
    })
    renderAt('/p/boot/settings/agent-defaults')

    const note = await waitFor(() => {
      const found = document.querySelector('[data-slot="agents-model-setup"][data-runner="opencode"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(note.textContent).toBe('Not installed. Set up in Global → Agents')
    expect(note.querySelector('a')?.getAttribute('href')).toBe('/settings/global/agents#agent-opencode')
    expect(screen.getByLabelText<HTMLButtonElement>('Default model for opencode').disabled).toBe(true)
    expect(document.querySelector('[data-slot="agents-model-unavailable"] li[data-runner="opencode"]')).toBeNull()
  })

  it('keeps a saved disabled runner selected and explains how to recover', async () => {
    serve({
      config: { defaultRunner: 'codex', defaultModels: { codex: 'gpt-5-codex' } },
      providerStatus: {
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: false },
          { provider: 'opencode', status: 'connected', enabled: true },
        ],
      },
    })
    renderAt('/p/boot/settings/agent-defaults')

    const codex = await findRunnerRadio('Codex')
    expect(codex.getAttribute('aria-checked')).toBe('true')
    expect((codex as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByLabelText<HTMLButtonElement>('Default model for codex').disabled).toBe(true)
    expect(document.querySelector('[data-slot="agents-runner-disabled"]')).not.toBeNull()
  })

  it('disables only provider-specific controls while provider status is pending', async () => {
    serve({ providerStatusPending: true })
    renderAt('/p/boot/settings/agent-defaults')

    const claude = await findRunnerRadio('Claude Code')
    expect((claude as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByLabelText<HTMLButtonElement>('Default model for claude').disabled).toBe(true)
    expect((screen.getByLabelText<HTMLTextAreaElement>('System prompt')).disabled).toBe(false)
    expect((screen.getByLabelText<HTMLButtonElement>('Live title updates')).disabled).toBe(false)
  })

  // hearsay-tools/squawk#3897 and hearsay-tools/squawk#3898: the runner rows come from the runners query, so they wait for it.
  it('lists the model selectors only once the runners query answers', async () => {
    serve()
    const client = renderAt('/p/boot/settings/agent-defaults', false)
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.providerStatus)?.status).toBe('success'))
    expect(screen.queryByLabelText('Default model for claude')).toBeNull()
    seedRunners(client)
    const select = await screen.findByLabelText<HTMLButtonElement>('Default model for claude')
    await waitFor(() => expect(select.disabled).toBe(false))
  })

  it('keeps unrelated settings usable when provider status errors', async () => {
    serve({ providerStatus: { error: 'probe failed' }, providerStatusCode: 500 })
    renderAt('/p/boot/settings/agent-defaults')

    expect(await screen.findByText('Provider status could not be loaded')).toBeTruthy()
    expect(runnerRadio('Claude Code').disabled).toBe(true)
    expect(screen.getByLabelText<HTMLButtonElement>('Default model for claude').disabled).toBe(true)
    expect(screen.getByLabelText<HTMLTextAreaElement>('System prompt').disabled).toBe(false)
    expect(screen.getByLabelText<HTMLButtonElement>('Review changes before finishing').disabled).toBe(false)
  })

  it('keeps unrelated settings usable and provider controls disabled for malformed status data', async () => {
    const secret = 'unexpected-provider-payload'
    serve({
      providerStatus: { providers: [null, { provider: 'future', status: secret }] },
    })
    renderAt('/p/boot/settings/agent-defaults')

    expect(await screen.findByText('Provider status could not be loaded')).toBeTruthy()
    expect(runnerRadio('Claude Code').disabled).toBe(true)
    expect(screen.getByLabelText<HTMLButtonElement>('Default model for claude').disabled).toBe(true)
    expect(screen.getByLabelText<HTMLTextAreaElement>('System prompt').disabled).toBe(false)
    expect(screen.queryByText(secret)).toBeNull()
  })

  it('disables provider controls when a failed refresh leaves connected data cached', async () => {
    serve({ providerStatusAfterFirstError: 'refresh probe failed' })
    const client = renderAt('/p/boot/settings/agent-defaults')

    const claude = await findRunnerRadio('Claude Code')
    expect((claude as HTMLButtonElement).disabled).toBe(false)
    await act(() => client.refetchQueries({ queryKey: workspaceQueryKeys.providerStatus }))

    expect(await screen.findByText('Provider status could not be loaded')).toBeTruthy()
    expect((claude as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByLabelText<HTMLTextAreaElement>('System prompt').disabled).toBe(false)
  })

  it('renders every knob from GET /api/v1/config', async () => {
    serve({
      config: {
        baseBranch: 'develop',
        defaultRunner: 'codex',
        systemPrompt: 'Be brief.',
        defaultModels: { claude: 'opus' },
      },
    })
    renderAt('/p/boot/settings/agent-defaults')

    await waitFor(() => expect(form()).not.toBeNull())
    expect(runnerRadio('Codex').getAttribute('aria-checked')).toBe('true')
    expect(runnerRadio('Claude Code').getAttribute('aria-checked')).toBe('false')
    expect(selectedValue(screen.getByLabelText('Default model for claude'))).toBe('opus')
    expect(selectedValue(screen.getByLabelText('Default model for codex'))).toBe('')
    expect(screen.getByLabelText<HTMLTextAreaElement>('System prompt').value).toBe('Be brief.')
    await waitFor(() =>
      expect(selectedValue(screen.getByLabelText('Base branch'))).toBe('develop'),
    )
  })


  it('live title updates: the switch defaults ON and PUTs the toggle', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const toggle = screen.getByLabelText('Live title updates')
    expect(toggle.getAttribute('aria-checked') ?? toggle.getAttribute('data-state')).toBeTruthy()
    fireEvent.click(toggle)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ liveTitleUpdates: false })
    await waitFor(() => expect(screen.getByText('Off')).toBeTruthy())
  })

  it('review gate: the switch defaults OFF and PUTs the toggle (#489)', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const toggle = screen.getByLabelText('Review changes before finishing')
    // Default off — the mirror image of live-title-updates.
    expect(toggle.getAttribute('aria-checked') ?? toggle.getAttribute('data-state')).toMatch(/false|unchecked/)
    fireEvent.click(toggle)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ reviewGate: true })
  })

  it('default runner round-trips: click PUTs the patch and the control follows the answer', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    fireEvent.click(runnerRadio('Codex'))
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ defaultRunner: 'codex' })
    await waitFor(() =>
      expect(runnerRadio('Codex').getAttribute('aria-checked')).toBe('true'),
    )
  })

  it('model presets round-trip per runner — auto sends null to clear the key', async () => {
    serve({ config: { defaultModels: { codex: 'gpt-5-codex' } } })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const claude = screen.getByLabelText<HTMLButtonElement>('Default model for claude')
    await chooseOption(claude, 'opus')
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ defaultModels: { claude: 'opus' } })
    // The readback is the server's merged truth: codex's preset survived claude's write.
    await waitFor(() => expect(selectedValue(claude)).toBe('opus'))
    expect(selectedValue(screen.getByLabelText('Default model for codex'))).toBe('gpt-5-codex')

    await chooseOption(claude, 'Runner default')
    await waitFor(() => expect(puts()).toHaveLength(2))
    expect(puts()[1]?.body).toEqual({ defaultModels: { claude: null } })
    await waitFor(() => expect(selectedValue(claude)).toBe(''))
  })

  it('lists every runner’s default model in the same place', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())
    expect(
      [...document.querySelectorAll('[data-slot="agents-model"]')].map((el) => el.getAttribute('data-runner')),
    ).toEqual(RUNNER_IDS)
  })

  it('offers each runner the models its own host CLI reports (#794)', async () => {
    serve({
      hostModels: {
        codex: [{ id: 'gpt-5.6-codex', label: 'gpt-5.6-codex', description: 'Newest' }],
        opencode: [
          { id: 'openai/gpt-5.5', label: 'openai/gpt-5.5', description: 'via openai' },
          { id: 'anthropic/claude-sonnet-5', label: 'anthropic/claude-sonnet-5', description: 'via anthropic' },
        ],
      },
    })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const opencode = screen.getByLabelText<HTMLButtonElement>('Default model for opencode')
    await waitFor(async () =>
      expect(await optionValues(opencode)).toEqual([
        '',
        'openai/gpt-5.5',
        'anthropic/claude-sonnet-5',
      ]),
    )
    // Codex's catalog — fetched under its own key — never leaks into OpenCode's row.
    expect(await optionValues(opencode)).not.toContain('gpt-5.6-codex')
    expect(await optionValues(screen.getByLabelText('Default model for codex'))).toEqual(['', 'gpt-5.6-codex'])
  })

  it('shows native models as read-only values while keeping the runner selectable', async () => {
    serve({
      config: {
        defaultRunner: 'claude',
        defaultModels: { claude: 'native-sonnet', codex: 'gpt-5.6-codex' },
        modelsLocked: true,
      },
    })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const claudeModel = screen.getByLabelText<HTMLOutputElement>('Default model for claude')
    expect(claudeModel.textContent).toContain('native-sonnet')
    expect(screen.queryByRole('combobox', { name: 'Default model for claude' })).toBeNull()

    fireEvent.click(runnerRadio('Codex'))
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ defaultRunner: 'codex' })
    expect(screen.getByLabelText('Default model for codex').textContent).toContain('gpt-5.6-codex')
  })

  it('system prompt saves trimmed from the save bar, and an emptied box clears with null', async () => {
    serve({ config: { systemPrompt: 'Be brief.' } })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const box = screen.getByLabelText<HTMLTextAreaElement>('System prompt')
    const saveButton = () => document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')!
    // Unchanged draft: nothing to save, so the page shows no save bar.
    expect(document.querySelector('[data-action="settings-save"]')).toBeNull()

    fireEvent.change(box, { target: { value: '  Answer in Polish.  ' } })
    expect(saveButton().disabled).toBe(false)
    fireEvent.click(saveButton())
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ systemPrompt: 'Answer in Polish.' })
    // Saved: the bar says so once the answer lands.
    await waitFor(() => expect(barState()).toBe('saved'))

    fireEvent.change(box, { target: { value: '' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(puts()).toHaveLength(2))
    expect(puts()[1]?.body).toEqual({ systemPrompt: null })
  })

  // hearsay-tools/squawk#4096 (review finding C6 on hearsay-tools/squawk#4095)
  it('holds a version reload while the system prompt is dirty, releases after Save, and catches typing the old text back', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    serve({ config: { systemPrompt: 'Be brief.' } })
    const client = gateSeededClient()
    client.setQueryData(queryKeys.health, { bootProject: 'boot', version: '1.0.0' })
    const reload = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <VersionReloadNotice reload={reload} />
          <ProjectScopeProvider projectId="boot">
            <SettingsDraftScope>
              <AgentDefaultsSection />
            </SettingsDraftScope>
          </ProjectScopeProvider>
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(form()).not.toBeNull())

    const box = screen.getByLabelText<HTMLTextAreaElement>('System prompt')
    const saveButton = () => document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')!
    const typeInto = (value: string) => {
      fireEvent.change(box, { target: { value } })
      box.dispatchEvent(new Event('input', { bubbles: true }))
    }

    expect(hasUnsentInput()).toBe(false)
    box.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    typeInto('Be thorough.')
    expect(hasUnsentInput()).toBe(true)

    fireEvent.click(saveButton())
    await waitFor(() => expect(barState()).toBe('saved'))
    expect(hasUnsentInput()).toBe(false)

    // C6: type the first-focus text back without saving; the reload guard must still wait.
    typeInto('Be brief.')
    expect(hasUnsentInput()).toBe(true)

    act(() => { client.setQueryData(queryKeys.health, { bootProject: 'boot', version: '1.1.0' }) })
    await waitFor(() =>
      expect(document.querySelector('[data-slot="version-reload"]')?.getAttribute('data-phase')).toBe('waiting-for-input'),
    )
    expect(reload).not.toHaveBeenCalled()

    // Reverting back to the saved prompt lets the waiting reload proceed.
    typeInto('Be thorough.')
    expect(hasUnsentInput()).toBe(false)
    act(() => { vi.advanceTimersByTime(2000) })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('names the empty model choice with the one canonical runner-default label', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())
    const select = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-slot="agents-model"]')
      expect(found).not.toBeNull()
      return found!
    })
    await openOptions(select)
    expect((await screen.findByRole('option', { name: 'Runner default' })).getAttribute('data-value')).toBe('')
  })

  it('shows the prompt caption and no save bar while the prompt is clean', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    const help = document.querySelector('[data-slot="agents-prompt-help"]')!
    expect(help.textContent).toBe('Leave empty and save to clear. Applied to new runs only.')
    expect(document.querySelector('[data-slot="settings-save-bar"]')).toBeNull()

    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Something new' } })
    expect(document.querySelector('[data-slot="settings-save-bar"]')?.textContent).toContain('Unsaved changes')
    expect(document.querySelectorAll('[data-action="settings-save"]')).toHaveLength(1)
  })

  it('an over-limit prompt disables Save with the reason — no request leaves', async () => {
    serve()
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'x'.repeat(20_001) } })
    const save = document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')!
    expect(save.disabled).toBe(true)
    expect(document.querySelector('[data-slot="agents-prompt-limit"]')?.textContent).toContain('20,000')
    fireEvent.click(save)
    expect(puts()).toHaveLength(0)
  })

  it('base branch round-trips through the same PUT — "" means follow the checked-out branch', async () => {
    serve({ config: { baseBranch: 'develop' } })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())
    const picker = await waitFor(() => screen.getByLabelText<HTMLButtonElement>('Base branch'))
    expect(selectedValue(picker)).toBe('develop')

    await chooseOption(picker, 'follow checked-out branch (default)')
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ baseBranch: null })
  })

  it('a PUT refusal surfaces the server\'s own words (409 → danger toast)', async () => {
    serve({ putStatus: 409, putError: 'config.json is locked by another cockpit' })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())

    fireEvent.click(runnerRadio('OpenCode'))
    await waitFor(() =>
      expect(document.querySelector('[data-slot="toast"]')?.textContent).toContain(
        'config.json is locked by another cockpit',
      ),
    )
    // The control did not lie: the runner stayed where the server left it.
    expect(runnerRadio('Claude Code').getAttribute('aria-checked')).toBe('true')
  })

  /**
   * Agent + account in ONE control (spec 2026-07-29-agent-profiles): the repo's default agent and,
   * when that agent has more than one login, which of them — the same flat list the composer's
   * runner pill uses. The invisibility case is the load-bearing one: a user with one login must see
   * exactly the control they saw before.
   */
  describe('the default agent carries the account', () => {
    const rows = runnerRows
    const rowFor = (runner: string, account = '') => runnerRow(`[data-value="${runner}"][data-account="${account}"]`)
    const selections = () =>
      requests.filter((r) => r.url === '/api/v1/workspace/agent-profiles/selection')

    it('stays exactly three rows when only the discovered profiles exist', async () => {
      serve({
        agentProfiles: {
          editable: true,
          profileCapableProviders: ['claude', 'codex'],
          selections: {},
          projectSelections: {},
          profiles: WITH_WORK_ACCOUNT.profiles.filter((profile) => profile.isDefault),
        },
      })
      renderAt('/p/boot/settings/agent-defaults')
      await waitFor(() => expect(form()).not.toBeNull())
      // Settled: the default-models field below it has rendered, so the pane is not mid-load.
      await screen.findByLabelText('Default model for claude')
      expect(rows().map((r) => r.getAttribute('data-value'))).toEqual(RUNNER_IDS)
    })

    it('splits ONLY the agent that has a second login, and names each folder', async () => {
      serve({ agentProfiles: WITH_WORK_ACCOUNT })
      renderAt('/p/boot/settings/agent-defaults')

      await waitFor(() => expect(rows()).toHaveLength(6))
      expect(rows().map((r) => `${r.getAttribute('data-value')}:${r.getAttribute('data-account')}`)).toEqual([
        'claude:',
        'claude:klaudiusz',
        ...RUNNER_IDS.filter((id) => id !== 'claude').map((id) => `${id}:`),
      ])
      expect(rowFor('claude', '')?.querySelector('[data-slot="agents-account-dir"]')?.textContent).toBe('/home/u/.claude')
      expect(rowFor('claude', 'klaudiusz')?.querySelector('[data-slot="agents-account-dir"]')?.textContent).toBe('~/.claude-klaudiusz')
      // The discovered account is the checked row until the repo says otherwise.
      expect(rowFor('claude', '')?.getAttribute('aria-checked')).toBe('true')
    })

    it('starts on the account the repo is already set to', async () => {
      serve({
        agentProfiles: { ...WITH_WORK_ACCOUNT, selections: { '/repo': { claude: 'klaudiusz' } } },
      })
      renderAt('/p/boot/settings/agent-defaults')

      await waitFor(() => expect(rowFor('claude', 'klaudiusz')?.getAttribute('aria-checked')).toBe('true'))
      expect(rowFor('claude', '')?.getAttribute('aria-checked')).toBe('false')
    })

    it('writes the account to the accounts store and the runner to the repo config', async () => {
      // One click, two stores, and that split is the point: the runner is a team decision that
      // belongs in the committable repo config, the account is personal and must never reach it.
      serve({ agentProfiles: WITH_WORK_ACCOUNT })
      renderAt('/p/boot/settings/agent-defaults')

      await waitFor(() => expect(rows()).toHaveLength(6))
      fireEvent.click(rowFor('claude', 'klaudiusz')!)

      await waitFor(() => expect(selections()).toHaveLength(1))
      expect(selections()[0]?.body).toEqual({
        projectId: 'boot',
        provider: 'claude',
        profileId: 'klaudiusz',
      })
      // An account-only change still shows the field's quiet Saved cue once it lands.
      await waitFor(() => expect(document.querySelector('[data-slot="settings-agent-picker-trigger"]')!.closest('.settings-field')?.querySelector('[data-slot="settings-saved-cue"]')?.textContent).toBe('Saved'))
      // claude was ALREADY the default runner, so nothing needed saying to the repo config…
      expect(puts()).toHaveLength(0)
      // …nor to the project registry, whose schema a downgraded Squawk would rewrite.
      expect(requests.some((r) => r.url.startsWith('/api/v1/projects/'))).toBe(false)
    })

    it('clears back to the discovered account with null, never the reserved id', async () => {
      serve({
        agentProfiles: { ...WITH_WORK_ACCOUNT, selections: { '/repo': { claude: 'klaudiusz' } } },
      })
      renderAt('/p/boot/settings/agent-defaults')

      // Wait for the SPLIT state: until the accounts land, claude is one plain row, and clicking
      // that one writes no selection — which is correct, and would make this pass for no reason.
      await waitFor(() => expect(rows()).toHaveLength(6))
      fireEvent.click(rowFor('claude', '')!)

      await waitFor(() => expect(selections()).toHaveLength(1))
      expect(selections()[0]?.body).toEqual({
        projectId: 'boot',
        provider: 'claude',
        profileId: null,
      })
    })

    it('switches agent and account together when the picked row is another agent', async () => {
      serve({ agentProfiles: WITH_WORK_ACCOUNT })
      renderAt('/p/boot/settings/agent-defaults')

      await waitFor(() => expect(rows()).toHaveLength(6))
      fireEvent.click(rowFor('codex')!)

      await waitFor(() => expect(puts()).toHaveLength(1))
      expect(puts()[0]?.body).toEqual({ defaultRunner: 'codex' })
      // Codex has one login, so nothing is written to the accounts store — a selection there would
      // record a choice the user was never offered.
      expect(selections()).toHaveLength(0)
    })

    it('warns when the chosen account has no folder yet, rather than looking fine', async () => {
      // A run under it fails on auth by design — it must NOT quietly use another login.
      serve({
        agentProfiles: {
          ...WITH_WORK_ACCOUNT,
          selections: { '/repo': { claude: 'klaudiusz' } },
          profiles: WITH_WORK_ACCOUNT.profiles.map((profile) =>
            profile.id === 'klaudiusz' ? { ...profile, exists: false, looksValid: false } : profile),
        },
      })
      renderAt('/p/boot/settings/agent-defaults')

      // The warning sits beside its row in the open dropdown.
      await waitFor(() => {
        openRunnerPicker()
        expect(document.querySelector('[data-slot="agents-account-missing"][data-runner="claude"]')).not.toBeNull()
      })
    })

    it('uses projectSelections and omits host paths in hosted read-only mode', async () => {
      serve({
        agentProfiles: {
          editable: false,
          profileCapableProviders: ['claude', 'codex'],
          selections: {},
          projectSelections: { boot: { claude: 'klaudiusz' }, default: { claude: 'klaudiusz' } },
          profiles: WITH_WORK_ACCOUNT.profiles.map(({ configDir: _c, path: _p, ...rest }) => rest),
        },
      })
      renderAt('/p/boot/settings/agent-defaults')

      await waitFor(() => expect(rowFor('claude', 'klaudiusz')?.getAttribute('aria-checked')).toBe('true'))
      expect(rowFor('claude', 'klaudiusz')?.querySelector('[data-slot="agents-account-dir"]')?.textContent).toBe('')
      expect(rowFor('claude', '')?.querySelector('[data-slot="agents-account-dir"]')?.textContent).toBe('')

      fireEvent.click(rowFor('claude', '')!)
      await waitFor(() => expect(selections()).toHaveLength(1))
      expect(selections()[0]?.body).toEqual({
        projectId: 'boot',
        provider: 'claude',
        profileId: null,
      })
      await waitFor(() => expect(rowFor('claude', '')?.getAttribute('aria-checked')).toBe('true'))
    })
  })
})

// #795: config and repo are independent. A saved prompt is not a branch-control mount gate.
describe('Agents conditional controls while repo discovery is pending (#795)', () => {
  it('keeps the unavailable state when discovery finishes without a git repository', async () => {
    serve({ repoRead: () => Promise.resolve(new Response(JSON.stringify({ ...REPO, info: null, branches: [] }))) })
    renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(document.querySelector('[data-slot="agents-base-branch-unavailable"]')?.textContent).toContain('Not a git repository'))
    expect(document.querySelector('[data-slot="agents-base-branch"]')).toBeNull()
  })

  it('leaves an empty branch answer for the original nonempty assertion to reject', async () => {
    serve({ repoRead: () => Promise.resolve(new Response(JSON.stringify({ ...REPO, branches: [] }))) })
    renderAt('/p/boot/settings/agent-defaults')
    const selector = '[data-slot="agents-base-branch"]'
    await waitFor(() => expect(document.querySelector(selector)).not.toBeNull())
    expect(await optionValues(document.querySelector<HTMLElement>(selector)!)).toEqual([''])
  })

  it('can finish the original prompt save while a cold branch control is still absent', async () => {
    let release!: (response: Response) => void
    const held = new Promise<Response>(resolve => { release = resolve })
    serve({ repoRead: () => held })
    const client = renderAt('/p/boot/settings/agent-defaults')
    await waitFor(() => expect(form()).not.toBeNull())
    const selector = '[data-slot="agents-base-branch"]'
    expect(document.querySelector(selector)).toBeNull()
    expect(document.querySelector('[data-slot="agents-base-branch-unavailable"]')?.textContent).toContain('Loading branches')
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Always add tests. (e2e)' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(client.getQueryData<ConfigResponse>(queryKeys.config)?.systemPrompt).toBe('Always add tests. (e2e)'))
    await waitFor(() => expect(barState()).toBe('saved'))
    expect(client.getQueryState(queryKeys.repo)?.status).toBe('pending')
    expect(document.querySelector(selector)).toBeNull()
    await act(async () => release(new Response(JSON.stringify(REPO), { headers: { 'content-type': 'application/json' } })))
    await waitFor(() => expect(document.querySelector(selector)).not.toBeNull())
    expect((await optionValues(document.querySelector<HTMLElement>(selector)!))[1]).toBe('main')
    expect(document.querySelector<HTMLButtonElement>(selector)?.disabled).toBe(false)
  })

  it('keeps a previously mounted branch control during the prompt-save repo refetch', async () => {
    let release!: (response: Response) => void
    const held = new Promise<Response>(resolve => { release = resolve })
    let reads = 0
    serve({ repoRead: () => ++reads === 1 ? Promise.resolve(new Response(JSON.stringify(REPO))) : held })
    const client = renderAt('/p/boot/settings/agent-defaults')
    const selector = '[data-slot="agents-base-branch"]'
    await waitFor(() => expect(document.querySelector(selector)).not.toBeNull())
    expect((await optionValues(document.querySelector<HTMLElement>(selector)!))[1]).toBe('main')
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Warm save' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(reads).toBe(2))
    expect(client.getQueryState(queryKeys.repo)?.fetchStatus).toBe('fetching')
    expect(selectedValue(document.querySelector<HTMLElement>(selector)!)).toBe('')
    expect((await optionValues(document.querySelector<HTMLElement>(selector)!))[1]).toBe('main')
    await act(async () => release(new Response(JSON.stringify(REPO))))
  })
})

// hearsay-tools/squawk#4886: the Base branch select fits its default label instead of the 16rem
// option-row width, so "follow checked-out branch (default)" is never cut mid-word.
describe('Base branch select sizing', () => {
  it('fits its label up to the row width and ends a longer one in an ellipsis', async () => {
    serve({ repoRead: () => Promise.resolve(new Response(JSON.stringify(REPO))) })
    renderAt('/p/boot/settings/agent-defaults')
    const select = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-slot="agents-base-branch"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(select.classList).toContain('settings-select-fit')
    expect(select.textContent).toContain('follow checked-out branch (default)')

    const css = readFileSync(resolve(import.meta.dirname, 'settings-interiors.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = (selector: string) => css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    expect(rule('.settings-panel .settings-option-row .settings-select-fit')).toMatch(/width:\s*auto;.*max-width:\s*min\(100%, 28rem\)/)
    expect(rule('.settings-panel .settings-select-fit > [data-slot=select-value]')).toMatch(/overflow:\s*hidden;.*text-overflow:\s*ellipsis;.*white-space:\s*nowrap/)
    // The fit rule comes after the 16rem option-row rule and before the phone's full-width rule.
    const fixed = css.indexOf('.settings-panel .settings-option-row :is(.settings-select, output) { width: 16rem')
    const fit = css.indexOf('.settings-panel .settings-option-row .settings-select-fit')
    const phone = css.indexOf('.settings-panel .settings-option-row :is(.settings-select, output) { width: 100%; }')
    expect(fixed).toBeGreaterThan(-1)
    expect(fit).toBeGreaterThan(fixed)
    expect(phone).toBeGreaterThan(fit)
  })
})

// hearsay-tools/squawk#4936: the Task runs select sits in the same control column as every other
// Settings row. hearsay-tools/squawk#5008: each switch sits at the row's right edge, after that column.
describe('Task runs row alignment', () => {
  it('keeps the selects in the control column and puts each switch at the row end', async () => {
    serve({ repoRead: () => Promise.resolve(new Response(JSON.stringify(REPO))) })
    renderAt('/p/boot/settings/agent-defaults')
    const rows = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[data-slot="agents-task-runs"] .settings-option-row')]
      expect(found).toHaveLength(4)
      return found
    })
    const gridField = document.querySelector<HTMLElement>('.settings-field[data-layout="grid"]')!
    const [liveTitle, reviewGate, baseBranch, wakeLimit] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    for (const token of SETTINGS_GRID_CLASS.split(' ')) {
      expect(gridField.classList).toContain(token)
      expect(baseBranch.classList).toContain(token)
      expect(wakeLimit.classList).toContain(token)
    }
    for (const [row, slot] of [[liveTitle, 'agents-live-title-updates'], [reviewGate, 'agents-review-gate']] as const) {
      for (const token of SETTINGS_TOGGLE_GRID_CLASS.split(' ')) expect(row.classList).toContain(token)
      const cell = row.querySelector<HTMLElement>('[data-slot="settings-field-toggle"]')!
      for (const token of SETTINGS_TOGGLE_CELL_CLASS.split(' ')) expect(cell.classList).toContain(token)
      expect(cell.querySelector(`[data-slot="${slot}"]`)).not.toBeNull()
    }
  })
})

// hearsay-tools/squawk#5159: each Default model select starts at the control column's left edge,
// under the Default runner picker, so no row puts a name column in front of it at any width.
describe('Default model row alignment', () => {
  it('stacks the runner name over its select instead of a side name column', async () => {
    serve({ repoRead: () => Promise.resolve(new Response(JSON.stringify(REPO))) })
    renderAt('/p/boot/settings/agent-defaults')
    const rows = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[data-slot="agents-model-row"]')]
      expect(found.length).toBeGreaterThan(0)
      return found
    })
    for (const row of rows) {
      expect(row.classList).toContain('flex-col')
      expect([...row.classList].some((token) => token.includes('grid'))).toBe(false)
      expect(row.firstElementChild?.tagName).toBe('H3')
      expect(row.querySelector('[data-slot="agents-model"]')).not.toBeNull()
    }
  })
})

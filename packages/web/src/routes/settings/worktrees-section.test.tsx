import { productCommand } from '@/lib/product-name'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import type { ConfigResponse } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { hasUnsentInput, trackTyping } from '@/lib/version-reload'
import { AppRoutes } from '@/routes'
import { makeHealthResponse } from '@/test/multi-host.testkit'

/**
 * Project settings → Worktrees: the "Keep last N worktrees" field (#483). Renders the
 * current value, saves the entered number (0 = unlimited, sent as a number so it
 * is never mistaken for "clear"), and rejects out-of-range / non-integer input.
 * The API contract itself is pinned server-side in src/server/config-api.test.ts.
 *
 * The field moved out of Resources into its own PROJECT section in step 3.5 (retention sizes
 * one repo's worktree pool). Its store did not move: every save below is a PUT to the
 * project-scoped `/api/v1/config`, which is exactly the half of the split this pins.
 */

let requests: Array<{ method: string; url: string; body?: unknown }> = []
/** What `/api/v1/health` answers; unset, the request never settles and the seeded health stays. */
let liveHealth: object | undefined

/** What the server stores for a PUT of one command list: the timeout filled in, empty = null. */
function applyCommandsPut(
  state: ConfigResponse,
  body: Record<string, unknown>,
  key: 'worktreeSetup' | 'worktreeTeardown',
  issueKey: 'worktreeSetupIssue' | 'worktreeTeardownIssue',
) {
  if (!(key in body)) return
  const sent = body[key] as { commands: string[]; timeoutSeconds?: number } | null
  state[key] = sent && sent.commands.length > 0
    ? { commands: sent.commands, timeoutSeconds: sent.timeoutSeconds ?? 900 }
    : null
  state[issueKey] = null
}

function serve(config: Partial<ConfigResponse> = {}) {
  requests = []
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
    configPath: '/host/boot/.ai/squawk/config.json',
    allowWorkers: null,
    effectiveAllowWorkers: true,
    allowMessaging: null,
    effectiveAllowMessaging: true,
    spawnGrant: null,
    effectiveSpawnGrant: { kinds: ['owned-isolated', 'shared'], live: 32, children: { kinds: ['shared'], live: 1 } },
    ...config,
  }
  const json = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      requests.push({ method, url, body })
      if (url === '/api/v1/health' && liveHealth !== undefined) return json(liveHealth)
      if (url === '/api/v1/config' && method === 'GET') return json(state)
      if (url === '/api/v1/p/other/config' && method === 'GET') return json({ ...state, configPath: '/host/other project/.ai/cezar/config.json' })
      if (url === '/api/v1/config' && method === 'PUT') {
        if (body?.worktreeRetention !== undefined) {
          state.worktreeRetention = body.worktreeRetention as number
        }
        if (body) {
          applyCommandsPut(state, body, 'worktreeSetup', 'worktreeSetupIssue')
          applyCommandsPut(state, body, 'worktreeTeardown', 'worktreeTeardownIssue')
        }
        return json(state)
      }
      return new Promise<never>(() => {})
    }),
  )
}

/** Seeds the step-3.2 route gates — boot id (legacy redirect) + registry (known-check) — so a
 *  flat entry URL lands scoped immediately. The boot project mounts UNSCOPED, so the exact
 *  `/api/v1/*` paths this file's fetch stub matches stay byte-identical. */
interface SeededCapabilities { localHandoff: boolean; settingsAdmin?: boolean; remoteSettingsAdmin?: boolean }

function gateSeededClient(seeded?: SeededCapabilities) {
  const client = createQueryClient()
  // Settings administration follows a local cockpit unless a case says otherwise, as on the server.
  const capabilities = seeded
    ? { settingsAdmin: seeded.localHandoff, remoteSettingsAdmin: false, ...seeded }
    : undefined
  const health = { bootProject: 'boot', ...(capabilities ? { capabilities } : {}) }
  client.setQueryData(queryKeys.health, health)
  client.setQueryData(['other', 'health'], health)
  client.setQueryData(workspaceQueryKeys.projects, {
    projects: [
      { id: 'boot', root: '/host/boot', status: 'ok' },
      { id: 'other', root: '/host/other project', status: 'ok' },
    ],
    bootProject: 'boot',
    projectsDir: '~/cezar/projects',
  })
  return client
}

function renderAt(entry: string, capabilities?: SeededCapabilities) {
  render(
    <QueryClientProvider client={gateSeededClient(capabilities)}>
      <MemoryRouter initialEntries={[entry]}>
        <AppRoutes />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const retentionInput = () =>
  document.querySelector<HTMLInputElement>('[data-slot="resources-worktree-retention"]')
const saveButton = () =>
  document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')
/** The page's one save bar is absent while nothing is dirty, so a missing bar reads as "Save off". */
const saveDisabled = () => saveButton()?.disabled ?? true
const barState = () => document.querySelector('[data-slot="settings-save-bar"]')?.getAttribute('data-state') ?? null
const puts = () =>
  requests.filter(
    (r) => r.method === 'PUT' && r.url === '/api/v1/config' && (r.body as { worktreeRetention?: unknown })?.worktreeRetention !== undefined,
  )

afterEach(() => {
  liveHealth = undefined
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

describe('Project settings → Worktrees: keep-last-N-worktrees (#483)', () => {
  it('keeps only configuration: the retention count and a link to Git → Cleanup, never the disk panel', async () => {
    serve({ worktreeRetention: 7 })
    renderAt('/p/boot/settings/worktrees')
    await waitFor(() => expect(retentionInput()).not.toBeNull())
    const link = document.querySelector('[data-slot="worktrees-manage-link"]')
    expect(link?.getAttribute('href')).toBe('/p/boot/git/cleanup')
    // Issue 06 §3: the panel is listed once, on Git.
    expect(document.querySelector('[data-slot="worktrees-panel"]')).toBeNull()
    expect(requests.some((request) => request.url.endsWith('/worktrees'))).toBe(false)
  })

  it('renders the configured value and shows no save bar until it changes', async () => {
    serve({ worktreeRetention: 7 })
    renderAt('/p/boot/settings/worktrees')
    await waitFor(() => expect(retentionInput()).not.toBeNull())
    expect(retentionInput()!.value).toBe('7')
    expect(saveDisabled()).toBe(true)
    expect(barState()).toBeNull()
  })

  it('saves the entered count through PUT /api/v1/config', async () => {
    serve({ worktreeRetention: 10 })
    renderAt('/p/boot/settings/worktrees')
    await waitFor(() => expect(retentionInput()).not.toBeNull())

    fireEvent.change(retentionInput()!, { target: { value: '3' } })
    expect(saveButton()!.disabled).toBe(false)
    fireEvent.click(saveButton()!)

    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ worktreeRetention: 3 })
  })

  it('saves 0 as a real value (unlimited), not as a clear', async () => {
    serve({ worktreeRetention: 5 })
    renderAt('/p/boot/settings/worktrees')
    await waitFor(() => expect(retentionInput()).not.toBeNull())

    fireEvent.change(retentionInput()!, { target: { value: '0' } })
    fireEvent.click(saveButton()!)

    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ worktreeRetention: 0 })
  })

  it('rejects a negative, over-limit, or non-integer count (Save stays disabled, no PUT)', async () => {
    serve({ worktreeRetention: 10 })
    renderAt('/p/boot/settings/worktrees')
    await waitFor(() => expect(retentionInput()).not.toBeNull())

    for (const bad of ['-1', '1001', '2.5', '']) {
      fireEvent.change(retentionInput()!, { target: { value: bad } })
      expect(saveDisabled()).toBe(true)
      expect(document.querySelector('[data-slot="resources-retention-invalid"]')).not.toBeNull()
    }
    expect(puts()).toHaveLength(0)
  })
})

/**
 * Project settings → Worktrees: "Prepare new worktrees" (#917, spec
 * `.ai/specs/2026-10-07-worktree-setup.md`). One command per line; the default timeout is never
 * sent; a hosted cockpit shows the setting read-only because the host runs these commands.
 */
describe('Project settings → Worktrees: worktree setup commands (#917)', () => {
  const commandsBox = () => document.querySelector<HTMLTextAreaElement>('[data-slot="worktree-setup-commands"]')
  const timeoutInput = () => document.querySelector<HTMLInputElement>('[data-slot="worktree-setup-timeout"]')
  const setupPuts = () =>
    requests.filter((r) => r.method === 'PUT' && r.url === '/api/v1/config' && r.body !== undefined && 'worktreeSetup' in (r.body as object))
  const LOCAL = { localHandoff: true }

  it.each([
    { localHandoff: true, worktreeSetup: null },
    { localHandoff: false, worktreeSetup: null },
    { localHandoff: true, worktreeSetup: { commands: [], timeoutSeconds: 900 } },
    { localHandoff: false, worktreeSetup: { commands: [], timeoutSeconds: 900 } },
  ])('an empty configuration says no commands will run ($localHandoff, $worktreeSetup)', async ({ localHandoff, worktreeSetup }) => {
    serve({ worktreeSetup })
    renderAt('/p/boot/settings/worktrees', { localHandoff })
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.value).toBe('')
    // An editable box carries labelled guidance; a read-only one stays empty so it never looks configured.
    expect(commandsBox()!.placeholder).toBe(localHandoff ? 'One command per line, for example: npm ci' : '')
    expect(commandsBox()!.placeholder).not.toBe('npm ci')
    expect(screen.getByText('No setup commands configured. No commands will run in new worktrees.')).toBeTruthy()
    expect(saveDisabled()).toBe(true)
  })

  it('remote mode names the config path the active project reads, rather than the boot project', async () => {
    serve()
    renderAt('/p/other/settings/worktrees', { localHandoff: false })
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    const readonly = document.querySelector('[data-slot="worktree-setup-readonly"]')?.textContent
    expect(readonly).toContain('/host/other project/.ai/cezar/config.json')
    expect(readonly).toContain(`on the machine running Squawk`)
    expect(screen.queryByText('/host/boot/.ai/squawk/config.json')).toBeNull()
  })

  it('shows configured commands one per line and the timeout', async () => {
    serve({ worktreeSetup: { commands: ['npm ci', 'cp a b'], timeoutSeconds: 600 } })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.value).toBe('npm ci\ncp a b')
    expect(screen.queryByText('No setup commands configured. No commands will run in new worktrees.')).toBeNull()
    expect(timeoutInput()!.value).toBe('600')
    expect(saveDisabled()).toBe(true)
  })

  it('saving sends trimmed commands and omits the default timeout', async () => {
    serve()
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(timeoutInput()!.value).toBe('900')
    fireEvent.change(commandsBox()!, { target: { value: '  npm ci  \n\n cp a b\n' } })
    expect(screen.getByText('No setup commands configured. No commands will run in new worktrees.')).toBeTruthy()
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(setupPuts()).toHaveLength(1))
    expect(setupPuts()[0]?.body).toEqual({ worktreeSetup: { commands: ['npm ci', 'cp a b'] } })
    await waitFor(() => expect(barState()).toBe('saved'))
    expect(screen.queryByText('No setup commands configured. No commands will run in new worktrees.')).toBeNull()
  })

  it('saving a non-default timeout sends it', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(timeoutInput()).not.toBeNull())
    fireEvent.change(timeoutInput()!, { target: { value: '60' } })
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(setupPuts()).toHaveLength(1))
    expect(setupPuts()[0]?.body).toEqual({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 60 } })
  })

  it('clearing every line sends null', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    fireEvent.change(commandsBox()!, { target: { value: '  \n' } })
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(setupPuts()).toHaveLength(1))
    expect(setupPuts()[0]?.body).toEqual({ worktreeSetup: null })
    await waitFor(() => expect(barState()).toBe('saved'))
  })

  it('a hosted cockpit shows the field read-only', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', { localHandoff: false })
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.readOnly).toBe(true)
    expect(commandsBox()!.value).toBe('npm ci')
    expect(screen.queryByText('No setup commands configured. No commands will run in new worktrees.')).toBeNull()
    expect(timeoutInput()!.readOnly).toBe(true)
    expect(saveDisabled()).toBe(true)
    const readonly = document.querySelector('[data-slot="worktree-setup-readonly"]')?.textContent
    expect(readonly).toContain('/host/boot/.ai/squawk/config.json')
    expect(readonly).toContain(`${productCommand()} remote-settings enable`)
    expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeNull()
  })

  it('a remote cockpit with remote settings administration edits the field and warns about host commands', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', { localHandoff: false, settingsAdmin: true, remoteSettingsAdmin: true })
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.readOnly).toBe(false)
    expect(document.querySelector('[data-slot="worktree-setup-readonly"]')).toBeNull()
    expect(document.querySelector('[data-slot="remote-settings-notice"]')?.textContent).toContain(
      `These commands run on the machine running Squawk`,
    )
    fireEvent.change(commandsBox()!, { target: { value: 'npm ci\npnpm build' } })
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(setupPuts()).toHaveLength(1))
    expect(setupPuts()[0]?.body).toEqual({ worktreeSetup: { commands: ['npm ci', 'pnpm build'] } })
  })

  // hearsay-tools/cezarion#2428: a remote cockpit gets no live health push, so the field re-reads
  // the grant when it opens instead of trusting the cached capability.
  it('opening the field re-reads a grant the host made after the cached read', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    liveHealth = { ...makeHealthResponse('boot'), capabilities: { localHandoff: false, settingsAdmin: true, remoteSettingsAdmin: true } }
    renderAt('/p/boot/settings/worktrees', { localHandoff: false })
    await waitFor(() => expect(commandsBox()?.readOnly).toBe(false))
    expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeTruthy()
  })

  it('a local cockpit shows no remote administration warning', async () => {
    serve()
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeNull()
  })

  it('an invalid config shows the issue', async () => {
    serve({ worktreeSetup: null, worktreeSetupIssue: 'commands: Invalid input' })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(document.querySelector('[data-slot="worktree-setup-issue"]')?.textContent).toBe(
      'config.json has an invalid worktreeSetup (commands: Invalid input) — saving replaces it.',
    )
    // Saving the empty box replaces the invalid value: the bar offers it with nothing typed.
    expect(saveButton()!.disabled).toBe(false)
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(setupPuts()).toHaveLength(1))
    expect(setupPuts()[0]?.body).toEqual({ worktreeSetup: null })
  })

  it('Discard dismisses the offer to replace an invalid value on disk, and an edit brings it back', async () => {
    serve({ worktreeSetup: null, worktreeSetupIssue: 'commands: Invalid input' })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(saveButton()).not.toBeNull()
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-action="settings-discard"]')!)
    expect(saveButton()).toBeNull()
    expect(setupPuts()).toHaveLength(0)
    fireEvent.change(commandsBox()!, { target: { value: 'npm ci' } })
    expect(saveButton()!.disabled).toBe(false)
  })

  it('more than 20 commands disables Save', async () => {
    serve()
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    fireEvent.change(commandsBox()!, { target: { value: Array.from({ length: 21 }, (_, i) => `echo ${i}`).join('\n') } })
    expect(saveDisabled()).toBe(true)
    expect(document.querySelector('[data-slot="worktree-setup-invalid"]')?.textContent).toContain('20')
  })

  it('a timeout outside 1–7200 disables Save', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(timeoutInput()).not.toBeNull())
    fireEvent.change(timeoutInput()!, { target: { value: '7201' } })
    expect(saveDisabled()).toBe(true)
    expect(document.querySelector('[data-slot="worktree-setup-invalid"]')).not.toBeNull()
  })
})

/**
 * Project settings → Worktrees: "Stop worktree services before removal" (hearsay-tools/squawk#914,
 * hearsay-tools/squawk#4766).
 * The same field as setup over `worktreeTeardown`; a save never sends the setup key.
 */
describe('Project settings → Worktrees: worktree teardown commands (hearsay-tools/squawk#914)', () => {
  const commandsBox = () => document.querySelector<HTMLTextAreaElement>('[data-slot="worktree-teardown-commands"]')
  const timeoutInput = () => document.querySelector<HTMLInputElement>('[data-slot="worktree-teardown-timeout"]')
  const configPuts = () => requests.filter((r) => r.method === 'PUT' && r.url === '/api/v1/config')
  const EMPTY = 'No teardown commands configured. No commands will run before worktree removal.'
  const HINT =
    'Runs in a task’s own worktree before Squawk removes it.'
  const LOCAL = { localHandoff: true }

  it('an empty configuration says no commands run before worktree removal', async () => {
    serve({ worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.value).toBe('')
    expect(screen.getByText(EMPTY)).toBeTruthy()
    expect(screen.getByText('Stop worktree services before removal')).toBeTruthy()
    expect(screen.getByText(HINT)).toBeTruthy()
    // The long story folds under Learn more after the one-line hint (hearsay-tools/squawk#5138).
    const more = screen.getByText(HINT).nextElementSibling as HTMLDetailsElement
    expect(more.dataset.slot).toBe('settings-learn-more')
    expect(more.open).toBe(false)
    expect(more.querySelector('summary')?.textContent).toBe('Learn more')
    expect(more.textContent).toContain('The first failure stops teardown but does not block removal.')
    expect(saveDisabled()).toBe(true)
  })

  it('shows configured commands and the timeout apart from setup', async () => {
    serve({
      worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 },
      worktreeTeardown: { commands: ['docker compose down'], timeoutSeconds: 120 },
    })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.value).toBe('docker compose down')
    expect(timeoutInput()!.value).toBe('120')
    expect(document.querySelector<HTMLTextAreaElement>('[data-slot="worktree-setup-commands"]')!.value).toBe('npm ci')
    expect(screen.queryByText(EMPTY)).toBeNull()
  })

  it('saving sends only worktreeTeardown, and clearing sends null', async () => {
    serve()
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    fireEvent.change(commandsBox()!, { target: { value: ' make stop \n' } })
    fireEvent.change(timeoutInput()!, { target: { value: '120' } })
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(configPuts()).toHaveLength(1))
    expect(configPuts()[0]?.body).toEqual({ worktreeTeardown: { commands: ['make stop'], timeoutSeconds: 120 } })
    await waitFor(() => expect(barState()).toBe('saved'))
    fireEvent.change(commandsBox()!, { target: { value: '' } })
    fireEvent.click(saveButton()!)
    await waitFor(() => expect(configPuts()).toHaveLength(2))
    expect(configPuts()[1]?.body).toEqual({ worktreeTeardown: null })
    await waitFor(() => expect(barState()).toBe('saved'))
  })

  it('a hosted cockpit shows the field read-only and names the key to edit', async () => {
    serve({ worktreeTeardown: { commands: ['make stop'], timeoutSeconds: 900 } })
    renderAt('/p/boot/settings/worktrees', { localHandoff: false })
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(commandsBox()!.readOnly).toBe(true)
    expect(timeoutInput()!.readOnly).toBe(true)
    expect(saveDisabled()).toBe(true)
    const readonly = document.querySelector('[data-slot="worktree-teardown-readonly"]')?.textContent
    expect(readonly).toContain('worktreeTeardown.commands')
    expect(readonly).toContain('Valid file edits apply to the next worktree removal.')
    expect(readonly).toContain(`${productCommand()} remote-settings enable`)
  })

  it('an invalid config shows its own issue', async () => {
    serve({ worktreeTeardownIssue: 'commands: Invalid input' })
    renderAt('/p/boot/settings/worktrees', LOCAL)
    await waitFor(() => expect(commandsBox()).not.toBeNull())
    expect(document.querySelector('[data-slot="worktree-teardown-issue"]')?.textContent).toBe(
      'config.json has an invalid worktreeTeardown (commands: Invalid input) — saving replaces it.',
    )
    expect(document.querySelector('[data-slot="worktree-setup-issue"]')).toBeNull()
    expect(screen.queryByText(EMPTY)).toBeNull()
  })
})

describe('Project settings → Worktrees: reload guard dirty reporting (hearsay-tools/squawk#4096)', () => {
  const LOCAL = { localHandoff: true }

  it('reports retention and setup commands dirty state across edit, Save, and C6 revert', async () => {
    const stop = trackTyping()
    try {
      serve({ worktreeRetention: 10, worktreeSetup: { commands: ['npm ci'], timeoutSeconds: 900 } })
      renderAt('/p/boot/settings/worktrees', LOCAL)
      await waitFor(() => expect(retentionInput()).not.toBeNull())
      expect(hasUnsentInput()).toBe(false)

      // Retention: edit -> Save -> type old value back -> revert.
      retentionInput()!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(retentionInput()!, { target: { value: '4' } })
      retentionInput()!.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(saveButton()!)
      await waitFor(() => expect(barState()).toBe('saved'))
      expect(hasUnsentInput()).toBe(false)

      fireEvent.change(retentionInput()!, { target: { value: '10' } })
      retentionInput()!.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.change(retentionInput()!, { target: { value: '4' } })
      expect(hasUnsentInput()).toBe(false)

      // Setup commands: edit -> Save -> type old command back -> revert.
      const setupBox = document.querySelector<HTMLTextAreaElement>('[data-slot="worktree-setup-commands"]')!
      setupBox.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(setupBox, { target: { value: 'pnpm install' } })
      setupBox.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(saveButton()!)
      await waitFor(() => expect(barState()).toBe('saved'))
      expect(hasUnsentInput()).toBe(false)

      fireEvent.change(setupBox, { target: { value: 'npm ci' } })
      setupBox.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.change(setupBox, { target: { value: 'pnpm install' } })
      expect(hasUnsentInput()).toBe(false)
    } finally {
      stop()
    }
  })

  it('does not hold the reload for a pre-existing invalid config issue with no user edit', async () => {
    const stop = trackTyping()
    try {
      serve({ worktreeSetup: null, worktreeSetupIssue: 'commands: Invalid input' })
      renderAt('/p/boot/settings/worktrees', LOCAL)
      await waitFor(() => expect(document.querySelector('[data-slot="worktree-setup-issue"]')).not.toBeNull())
      expect(hasUnsentInput()).toBe(false)
    } finally {
      stop()
    }
  })
})

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfiguredSpawnGrant } from '@hearsay-tools/squawk/plugin/contract/spawn-grant'
import type { ConfigResponse } from '@hearsay-tools/squawk/plugin/contract/workspace'
import { spawnGrantDraft } from '@hearsay-tools/squawk/cockpit-kit'
import { renderWithCockpitKit, SettingsDraftScope } from '@hearsay-tools/squawk/cockpit-kit/test'
import { WorkersSettingsSection } from './workers-settings-section'

const { DEFAULT_SPAWN_GRANT, draftToGrant, effectiveDepthSummary, grantToDraft, updateHopKinds } = spawnGrantDraft

function makeConfig(overrides: Partial<ConfigResponse> = {}): ConfigResponse {
  return {
    configPath: '/repo/.ai/squawk/config.json',
    archiveOnMerge: null,
    effectiveArchiveOnMerge: false,
    archiveOnMergeSource: 'default',
    baseBranch: null,
    defaultRunner: 'claude',
    systemPrompt: null,
    defaultModels: {},
    modelsLocked: false,
    maxParallel: 3,
    memoryLimitMb: null,
    worktreeRetention: 10,
    liveTitleUpdates: null,
    reviewGate: null,
    worktreeSetup: null,
    worktreeSetupIssue: null,
    worktreeTeardown: null,
    worktreeTeardownIssue: null,
    allowWorkers: null,
    effectiveAllowWorkers: true,
    allowMessaging: null,
    effectiveAllowMessaging: true,
    spawnGrant: null,
    effectiveSpawnGrant: DEFAULT_SPAWN_GRANT,
    wakeLimit: null,
    ...overrides,
  }
}

function stubBrowserGlobals() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  // Radix Select uses scrollIntoView and pointer capture helpers not present in jsdom.
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {}
  if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false
  if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => {}
  if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {}
}

beforeEach(() => {
  stubBrowserGlobals()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('workers-draft helpers', () => {
  it('round-trips a 3-hop spawn grant and blocks deeper hops when a parent disables spawning', () => {
    const threeHop: ConfiguredSpawnGrant = {
      kinds: ['owned-isolated', 'shared'],
      live: 10,
      children: {
        kinds: ['owned-isolated'],
        live: 3,
        children: { kinds: ['shared'], live: 2 },
      },
    }
    const draft = grantToDraft(threeHop)
    expect(draftToGrant(draft)).toEqual({ grant: threeHop, errors: {} })
    expect(effectiveDepthSummary(threeHop)).toBe('3 hops · Root → L1 → L2 → L3')

    const disabledHop2 = updateHopKinds(draft, 'hop2', 'none')
    expect(draftToGrant(disabledHop2)).toEqual({
      grant: { kinds: ['owned-isolated', 'shared'], live: 10 },
      errors: {},
    })

    const reEnabledHop2 = updateHopKinds(disabledHop2, 'hop2', 'shared')
    expect(reEnabledHop2.hop2).toEqual({ kinds: 'shared', live: '1' })
  })

  it('rejects out-of-range or non-integer live caps on active hops', () => {
    const base = grantToDraft(DEFAULT_SPAWN_GRANT)
    const bad = { ...base, hop1: { kinds: 'shared' as const, live: '33' } }
    expect(draftToGrant(bad).errors.hop1).toMatch(/0 to 32/)
    const nonInt = { ...base, hop2: { kinds: 'shared' as const, live: '1.5' } }
    expect(draftToGrant(nonInt).errors.hop2).toMatch(/0 to 32/)
  })
})

describe('WorkersSettingsSection', () => {
  it('toggles Allow Squawk workers immediately and persists to PUT /api/v1/p/:projectId/config', async () => {
    let current = makeConfig()
    const writes: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(current)))

    renderWithCockpitKit(
      <SettingsDraftScope>
        <WorkersSettingsSection projectId="demo" />
      </SettingsDraftScope>,
      {
        projectId: 'demo',
        config: current,
        onPluginApi: ({ method, url, body }) => {
          if (method === 'PUT' && url === '/api/v1/p/demo/config') {
            writes.push(body)
            const patch = body as { allowWorkers?: boolean }
            current = makeConfig({
              allowWorkers: patch.allowWorkers ?? null,
              effectiveAllowWorkers: patch.allowWorkers ?? true,
            })
            return current
          }
          return undefined
        },
      },
    )

    const toggle = screen.getByRole('switch', { name: 'Allow Squawk workers' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)

    await waitFor(() => expect(writes).toEqual([{ allowWorkers: false }]))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Allow Squawk workers' }).getAttribute('aria-checked')).toBe('false'))
    expect(screen.getByText(/New tasks start with workers off by default/)).not.toBeNull()
  })

  it('edits delegation layers via SettingsSaveBar, validates bounds, and resets custom overrides to defaults', async () => {
    let current = makeConfig()
    const writes: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(current)))

    renderWithCockpitKit(
      <SettingsDraftScope>
        <WorkersSettingsSection projectId="demo" />
      </SettingsDraftScope>,
      {
        projectId: 'demo',
        config: current,
        onPluginApi: ({ method, url, body }) => {
          if (method === 'PUT' && url === '/api/v1/p/demo/config') {
            writes.push(body)
            const patch = body as { spawnGrant?: ConfiguredSpawnGrant | null }
            current = makeConfig({
              spawnGrant: patch.spawnGrant ?? null,
              effectiveSpawnGrant: patch.spawnGrant ?? DEFAULT_SPAWN_GRANT,
            })
            return current
          }
          return undefined
        },
      },
    )

    expect(screen.getByText('2 hops · Root → L1 → L2')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).toBeNull()

    const hop1Live = screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement
    fireEvent.change(hop1Live, { target: { value: '99' } })
    expect(screen.getByText('Enter a whole number from 0 to 32.')).not.toBeNull()
    const saveButton = await screen.findByRole('button', { name: 'Save' })
    expect((saveButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(hop1Live, { target: { value: '8' } })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(writes).toEqual([
        {
          spawnGrant: {
            kinds: ['owned-isolated', 'shared'],
            live: 8,
            children: { kinds: ['shared'], live: 1 },
          },
        },
      ]),
    )

    const resetButton = await screen.findByRole('button', { name: 'Reset to defaults' })
    fireEvent.click(resetButton)
    await waitFor(() => expect(writes.at(-1)).toEqual({ spawnGrant: null }))
    await waitFor(() => expect((screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement).value).toBe('32'))
  })

  it('blocks Hop 2 and Hop 3 when Hop 1 live cap is set to 0', () => {
    const current = makeConfig()
    renderWithCockpitKit(
      <SettingsDraftScope>
        <WorkersSettingsSection projectId="demo" />
      </SettingsDraftScope>,
      { projectId: 'demo', config: current },
    )

    fireEvent.change(screen.getByLabelText('Root → L1 workers max concurrent'), { target: { value: '0' } })
    const hop2Card = document.querySelector('[data-slot="workers-layer-hop2"]') as HTMLElement
    const hop3Card = document.querySelector('[data-slot="workers-layer-hop3"]') as HTMLElement
    expect(hop2Card.getAttribute('data-blocked')).toBe('true')
    expect(hop3Card.getAttribute('data-blocked')).toBe('true')
    expect(within(hop2Card).getByText('Blocked by parent')).not.toBeNull()
    expect((screen.getByLabelText('L1 → L2 sub-workers max concurrent') as HTMLInputElement).disabled).toBe(true)
  })

  it('keeps unsaved delegation edits mounted when a background config refresh fails', async () => {
    const current = makeConfig()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('temporary outage', { status: 503, statusText: 'Service Unavailable' })))

    renderWithCockpitKit(
      <SettingsDraftScope>
        <WorkersSettingsSection projectId="demo" />
      </SettingsDraftScope>,
      {
        projectId: 'demo',
        config: current,
        onPluginApi: ({ method, url }) => {
          if (method === 'PUT' && url === '/api/v1/p/demo/config') {
            return makeConfig({ allowWorkers: false, effectiveAllowWorkers: false })
          }
          return undefined
        },
      },
    )

    const hop1Live = screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement
    fireEvent.change(hop1Live, { target: { value: '12' } })
    expect(await screen.findByRole('button', { name: 'Save' })).not.toBeNull()

    fireEvent.click(screen.getByRole('switch', { name: 'Allow Squawk workers' }))

    await waitFor(() => expect(document.querySelector('[data-slot="workers-refresh-error"]')).not.toBeNull())
    expect(screen.getByRole('switch', { name: 'Allow Squawk workers' }).getAttribute('aria-checked')).toBe('false')
    expect((screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement).value).toBe('12')
    expect(screen.getByRole('button', { name: 'Save' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull()
  })

  it('rebases hidden child hops after saving a disabled parent hop', async () => {
    let current = makeConfig()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(current)))

    renderWithCockpitKit(
      <SettingsDraftScope>
        <WorkersSettingsSection projectId="demo" />
      </SettingsDraftScope>,
      {
        projectId: 'demo',
        config: current,
        onPluginApi: ({ method, url, body }) => {
          if (method === 'PUT' && url === '/api/v1/p/demo/config') {
            const patch = body as { spawnGrant?: ConfiguredSpawnGrant | null }
            current = makeConfig({
              spawnGrant: patch.spawnGrant ?? null,
              effectiveSpawnGrant: patch.spawnGrant ?? DEFAULT_SPAWN_GRANT,
            })
            return current
          }
          return undefined
        },
      },
    )

    fireEvent.change(screen.getByLabelText('Root → L1 workers max concurrent'), { target: { value: '0' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull())
    expect((screen.getByLabelText('L1 → L2 sub-workers max concurrent') as HTMLInputElement).value).toBe('0')
  })
})

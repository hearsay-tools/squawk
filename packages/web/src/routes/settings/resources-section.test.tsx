import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import type { WorkspaceConfigResponse } from '@open-mercato/cezar-api-client'
import { MAX_PARALLEL_MAX } from '@open-mercato/cezar-api-client/contract/resource-limits'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { chooseOption, optionValues, selectedValue } from '@/test/option-select.testkit'
import { hasUnsentInput, trackTyping } from '@/lib/version-reload'
import { AppRoutes } from '@/routes'

/**
 * Global settings → Resources (step 3.5): `maxParallel` and `memoryLimitMb` moved out of the
 * per-repo config into `~/.cezar/config.json` (spec §"Resource governance" — they protect the
 * host, not a repo). What this pins is the store: every read and write goes to
 * `/api/v1/workspace/config`, and the per-repo `/api/v1/config` is never touched from here — a
 * regression there would silently re-introduce a value the engine no longer reads.
 *
 * The route contract itself (bounds, the semaphore refresh) is pinned server-side in
 * src/server/workspace-api.test.ts.
 */

let requests: Array<{ method: string; url: string; body?: unknown }> = []

function serve(resources: Partial<WorkspaceConfigResponse['resources']> = {}) {
  requests = []
  const state: WorkspaceConfigResponse = {
    homeDir: '/home/piotr',
    agentDefaults: {},
    browseRoot: '~/',
    projectsDir: '~/cezar/projects',
    archiveOnMerge: null,
    effectiveArchiveOnMerge: false,
    archiveOnMergeSource: 'default',
    composerDefaults: {
      autonomous: null,
      worktree: null,
      inheritedAutonomous: 'source-dependent',
      inheritedWorktree: true,
    },
    resources: {
      maxParallel: 2,
      maxMonitoringSessions: 2,
      monitoringWakeIntervalMinutes: null,
      autoResumeOnUsageLimit: true,
      memoryLimitMb: null,
      worktreeRetentionDefault: 10,
      ...resources,
    },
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
      if (url === '/api/v1/workspace/config' && method === 'GET') return json(state)
      if (url === '/api/v1/workspace/config' && method === 'PUT') {
        Object.assign(state.resources, (body?.resources ?? {}) as object)
        Object.assign(state.composerDefaults!, (body?.composerDefaults ?? {}) as object)
        return json(state)
      }
      return new Promise<never>(() => {})
    }),
  )
  return state
}

/** Seeds the step-3.2 route gates so the shell renders immediately. The global settings area is
 *  unscoped, but the gates still answer for the chrome rendered around it. */
function gateSeededClient() {
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, { bootProject: 'boot' })
  client.setQueryData(workspaceQueryKeys.projects, {
    projects: [],
    bootProject: 'boot',
    projectsDir: '~/cezar/projects',
  })
  return client
}

function renderResources(client = gateSeededClient()) {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/settings/global/resources']}>
        <AppRoutes />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const parallelSelect = () =>
  document.querySelector<HTMLButtonElement>('[data-slot="resources-max-parallel"]')
const memoryInput = () =>
  document.querySelector<HTMLInputElement>('[data-slot="resources-memory-limit"]')
const puts = () => requests.filter((r) => r.method === 'PUT' && r.url === '/api/v1/workspace/config')
const monitoringSelect = () => document.querySelector<HTMLButtonElement>('[data-slot="resources-max-monitoring"]')
const wakeMode = () => document.querySelector<HTMLButtonElement>('[data-slot="resources-monitoring-wake-mode"]')
const wakeInterval = () => document.querySelector<HTMLInputElement>('[data-slot="resources-monitoring-wake-interval"]')
const saveBar = () => document.querySelector('[data-slot="settings-save-bar"]')
const barSave = () => document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')
const barDiscard = () => document.querySelector<HTMLButtonElement>('[data-action="settings-discard"]')
/** The instant-save cue of the settings field that holds `control`. */
const cueOf = (control: Element) =>
  control.closest('.settings-field')?.querySelector('[data-slot="settings-saved-cue"]')?.textContent ?? null

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

describe('Global settings → Resources', () => {
  it('shows loading while the workspace config is pending', async () => {
    serve()
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(() => {}))
    renderResources()

    expect(await screen.findByText('Loading resource settings…')).toBeTruthy()
    expect(parallelSelect()).toBeNull()
  })

  it('shows the server error when the workspace config cannot load', async () => {
    serve()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Config is unreadable' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }))
    renderResources()

    expect(await screen.findByRole('heading', { name: 'Resource settings did not load' })).toBeTruthy()
    expect(screen.getByText('Config is unreadable')).toBeTruthy()
    expect(parallelSelect()).toBeNull()
  })

  it('renders the workspace values, read from /api/v1/workspace/config', async () => {
    serve({ maxParallel: 5, memoryLimitMb: 4096 })
    renderResources()

    await waitFor(() => expect(parallelSelect()).not.toBeNull())
    expect(selectedValue(parallelSelect()!)).toBe('5')
    expect(memoryInput()!.value).toBe('4096')
  })

  it('saves maxParallel to the workspace config', async () => {
    serve({ maxParallel: 2 })
    renderResources()
    await waitFor(() => expect(parallelSelect()).not.toBeNull())

    await chooseOption(parallelSelect()!, '6')

    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ resources: { maxParallel: 6 } })
  })

  it('saves an intermediate parallel limit only when applied, then displays the saved count', async () => {
    serve()
    renderResources()
    await chooseOption('Max parallel tasks', 'Custom…')
    const input = await screen.findByRole('spinbutton', { name: 'Custom task limit' })
    const apply = screen.getByRole<HTMLButtonElement>('button', { name: 'Apply' })
    for (const value of ['', '0', '1.5', '1025']) {
      fireEvent.change(input, { target: { value } })
      expect(apply.disabled).toBe(true)
    }
    fireEvent.change(input, { target: { value: '48' } })
    expect(puts()).toHaveLength(0)
    fireEvent.click(apply)
    await waitFor(() => expect(parallelSelect()!.textContent).toBe('48'))
    expect(puts().map((request) => request.body)).toEqual([{ resources: { maxParallel: 48 } }])
    expect(cueOf(parallelSelect()!)).toBe('Saved')
  })

  it('keeps a loaded custom count on cancel and can switch to the highest preset', async () => {
    serve({ maxParallel: 47 })
    renderResources()
    await chooseOption('Max parallel tasks', 'Custom…')
    const input = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Custom task limit' })
    expect(input.value).toBe('47')
    fireEvent.change(input, { target: { value: '33' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(puts()).toHaveLength(0)
    expect(parallelSelect()!.textContent).toBe('47')
    await chooseOption(parallelSelect()!, '1024')
    await waitFor(() => expect(puts()[0]?.body).toEqual({ resources: { maxParallel: 1024 } }))
  })

  it('links workspace limits to the per-project controls', async () => {
    serve()
    renderResources()

    const link = await screen.findByRole('link', { name: 'Configure per-project limits' })
    expect(link.getAttribute('href')).toBe('/settings/global/projects')
    // The cockpit's teal link token, not bold neutral text.
    expect(link.className).toContain('text-link-foreground')
  })

  it('saves the extra monitoring capacity and explains the two pools', async () => {
    serve({ maxParallel: 4, maxMonitoringSessions: 2 })
    renderResources()
    await waitFor(() => expect(monitoringSelect()).not.toBeNull())
    expect(screen.getByText(/Capacity: 4 active \+ 2 monitoring/)).not.toBeNull()
    await chooseOption(monitoringSelect()!, '3')
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ resources: { maxMonitoringSessions: 3 } })
  })

  it('offers parallel presets above 16 and every monitoring capacity, including zero extra sessions', async () => {
    serve({ maxMonitoringSessions: 0 })
    renderResources()
    await waitFor(() => expect(monitoringSelect()).not.toBeNull())

    expect(await optionValues(parallelSelect()!)).toContain('17')
    expect(await optionValues(parallelSelect()!)).toContain(String(MAX_PARALLEL_MAX))
    expect(await optionValues(monitoringSelect()!))
      .toEqual(Array.from({ length: 17 }, (_, i) => String(i)))
    expect(selectedValue(monitoringSelect()!)).toBe('0')
    expect(screen.getByText(/Capacity: 2 active \+ 0 monitoring/)).toBeTruthy()
  })

  it('defaults auto-resume to on for servers from before the usage-limit feature', async () => {
    const state = serve()
    // d3aff0aaf added this field to the v1 contract and workspaceConfigBody response.
    Reflect.deleteProperty(state.resources, 'autoResumeOnUsageLimit')
    renderResources()

    const toggle = await screen.findByRole('switch', { name: 'Auto-resume after a usage limit' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('saves the wake-up switch on change, with the default interval and a Saved cue', async () => {
    serve({ monitoringWakeIntervalMinutes: null })
    renderResources()
    await waitFor(() => expect(wakeMode()).not.toBeNull())
    expect(wakeMode()!.getAttribute('aria-checked')).toBe('false')
    expect(wakeInterval()).toBeNull()
    fireEvent.click(wakeMode()!)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ resources: { monitoringWakeIntervalMinutes: 5 } })
    await waitFor(() => expect(wakeMode()!.getAttribute('aria-checked')).toBe('true'))
    expect(wakeInterval()!.value).toBe('5')
    expect(cueOf(wakeMode()!)).toBe('Saved')
    expect(saveBar()).toBeNull()
  })

  it.each(['0', '1.5', '61'])('rejects a wake interval of %s minutes', async (value) => {
    serve({ monitoringWakeIntervalMinutes: 10 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())

    fireEvent.change(wakeInterval()!, { target: { value } })
    expect(wakeInterval()!.value).toBe(value)
    expect(screen.getByText('Enter a whole number from 1 to 60 minutes.')).toBeTruthy()
    expect(barSave()!.disabled).toBe(true)
    fireEvent.click(barSave()!)
    expect(puts()).toHaveLength(0)
  })

  it.each([1, 60])('saves the inclusive wake interval boundary of %s minutes from the bar', async (minutes) => {
    serve({ monitoringWakeIntervalMinutes: 10 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    expect(wakeMode()!.getAttribute('aria-checked')).toBe('true')
    expect(wakeInterval()!.value).toBe('10')
    expect(saveBar()).toBeNull()

    fireEvent.change(wakeInterval()!, { target: { value: String(minutes) } })
    expect(barSave()!.disabled).toBe(false)
    expect(screen.queryByText('Enter a whole number from 1 to 60 minutes.')).toBeNull()
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({ resources: { monitoringWakeIntervalMinutes: minutes } }))
    await waitFor(() => expect(saveBar()?.getAttribute('data-state')).toBe('saved'))
  })

  it('parks monitoring on switch-off even with an invalid draft interval', async () => {
    serve({ monitoringWakeIntervalMinutes: 10 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    fireEvent.change(wakeInterval()!, { target: { value: '61' } })
    fireEvent.click(wakeMode()!)

    await waitFor(() => expect(puts().at(-1)?.body).toEqual({ resources: { monitoringWakeIntervalMinutes: null } }))
    await waitFor(() => expect(wakeMode()!.getAttribute('aria-checked')).toBe('false'))
    expect(wakeInterval()).toBeNull()
    expect(saveBar()).toBeNull()
  })

  it('parking drops an unsaved interval edit, so switching back on saves the default, not the typed value', async () => {
    const state = serve({ monitoringWakeIntervalMinutes: 10 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    fireEvent.change(wakeInterval()!, { target: { value: '20' } })
    fireEvent.click(wakeMode()!)
    await waitFor(() => expect(wakeMode()!.getAttribute('aria-checked')).toBe('false'))
    await waitFor(() => expect(wakeMode()!.hasAttribute('disabled')).toBe(false))
    fireEvent.click(wakeMode()!)
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({ resources: { monitoringWakeIntervalMinutes: 5 } }))
    await waitFor(() => expect(wakeInterval()?.value).toBe('5'))
    expect(state.resources.monitoringWakeIntervalMinutes).toBe(5)
    expect(saveBar()).toBeNull()
  })

  it('parking keeps a pristine interval clean while it writes, and a refused park keeps the interval', async () => {
    serve({ monitoringWakeIntervalMinutes: 10 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    let release!: (response: Response) => void
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      requests.push({ method: init?.method ?? 'GET', url: String(input), body: JSON.parse(String(init?.body)) })
      return new Promise<Response>((resolve) => { release = resolve })
    })
    fireEvent.click(wakeMode()!)
    await waitFor(() => expect(puts()).toHaveLength(1))
    // Nothing was typed, so the park's own write offers no Save.
    expect(saveBar()).toBeNull()
    await act(async () => release(new Response(JSON.stringify({ error: 'Cannot park' }), { status: 400, headers: { 'content-type': 'application/json' } })))
    await waitFor(() => expect(wakeMode()!.hasAttribute('disabled')).toBe(false))
    expect(wakeMode()!.getAttribute('aria-checked')).toBe('true')
    expect(wakeInterval()!.value).toBe('10')
    expect(saveBar()).toBeNull()
  })

  it('locks the bar while an instant switch writes beside a typed interval', async () => {
    serve({ monitoringWakeIntervalMinutes: 10, memoryLimitMb: 1024 })
    renderResources()
    await waitFor(() => expect(memoryInput()).not.toBeNull())
    fireEvent.change(memoryInput()!, { target: { value: '2048' } })
    let release!: (response: Response) => void
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      requests.push({ method: init?.method ?? 'GET', url: String(input), body: JSON.parse(String(init?.body)) })
      return new Promise<Response>((resolve) => { release = resolve })
    })
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-resume after a usage limit' }))
    await waitFor(() => expect(saveBar()?.getAttribute('data-state')).toBe('saving'))
    expect(barSave()!.disabled).toBe(true)
    expect(barDiscard()!.disabled).toBe(true)
    await act(async () => release(new Response(JSON.stringify({ error: 'nope' }), { status: 400, headers: { 'content-type': 'application/json' } })))
    await waitFor(() => expect(barSave()!.disabled).toBe(false))
  })

  it('shows auto-resume on by default and saves the opt-out on change', async () => {
    serve()
    renderResources()
    const select = await screen.findByRole('switch', { name: 'Auto-resume after a usage limit' })
    // The shipped default (spec 2026-08-03-auto-resume-after-usage-limit) — a user who never
    // opens this pane still gets their limited tasks finished.
    expect(select.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(select)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ resources: { autoResumeOnUsageLimit: false } })
    await waitFor(() => expect(select.getAttribute('aria-checked')).toBe('false'))
    expect(cueOf(select)).toBe('Saved')
  })

  it('saves the auto-resume opt-in from an explicit off value', async () => {
    serve({ autoResumeOnUsageLimit: false })
    renderResources()
    const toggle = await screen.findByRole('switch', { name: 'Auto-resume after a usage limit' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)

    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
    expect(puts().at(-1)?.body).toEqual({ resources: { autoResumeOnUsageLimit: true } })
  })

  it('disables resource controls during a save and keeps typed drafts across it', async () => {
    const state = serve({ monitoringWakeIntervalMinutes: 10, memoryLimitMb: 1024 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    fireEvent.change(wakeInterval()!, { target: { value: '20' } })
    fireEvent.change(memoryInput()!, { target: { value: '2048' } })
    let resolveSave!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { resolveSave = resolve })
    vi.mocked(fetch).mockReturnValueOnce(pending)
    await chooseOption(parallelSelect()!, '6')

    const controls = document.querySelector('[data-slot="resources-section"]')!
      .querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')
    await waitFor(() => expect(Array.from(controls).every((control) => control.disabled)).toBe(true))
    await act(async () => resolveSave(new Response(JSON.stringify({
      ...state,
      resources: { ...state.resources, maxParallel: 6 },
    }), { headers: { 'content-type': 'application/json' } })))

    await waitFor(() => expect(parallelSelect()!.disabled).toBe(false))
    expect(selectedValue(parallelSelect()!)).toBe('6')
    expect(cueOf(parallelSelect()!)).toBe('Saved')
    expect(wakeInterval()!.value).toBe('20')
    expect(memoryInput()!.value).toBe('2048')
    expect(saveBar()?.textContent).toContain('Unsaved changes')
  })

  it('shows a failed save as a danger toast and keeps the saved config, with no Saved cue', async () => {
    serve({ maxParallel: 2 })
    renderResources()
    await waitFor(() => expect(parallelSelect()).not.toBeNull())
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Cannot save resource settings' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }))
    await chooseOption(parallelSelect()!, '6')

    const message = await screen.findByText('Cannot save resource settings')
    expect(message.closest('[role="status"]')?.getAttribute('data-tone')).toBe('danger')
    await waitFor(() => expect(parallelSelect()!.disabled).toBe(false))
    expect(selectedValue(parallelSelect()!)).toBe('2')
    expect(cueOf(parallelSelect()!)).toBe('')
  })

  it('saves a memory limit from the bar, and an empty field clears it back to "no limit"', async () => {
    serve({ memoryLimitMb: null })
    renderResources()
    await waitFor(() => expect(memoryInput()).not.toBeNull())
    expect(memoryInput()!.value).toBe('')
    expect(saveBar()).toBeNull()

    fireEvent.change(memoryInput()!, { target: { value: '2048' } })
    expect(saveBar()?.textContent).toContain('Unsaved changes')
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ resources: { memoryLimitMb: 2048 } })
    await waitFor(() => expect(saveBar()?.getAttribute('data-state')).toBe('saved'))

    fireEvent.change(memoryInput()!, { target: { value: '' } })
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(2))
    expect(puts()[1]?.body).toEqual({ resources: { memoryLimitMb: null } })
  })

  it('saves the wake interval and the memory limit with one bar click', async () => {
    serve({ monitoringWakeIntervalMinutes: 10, memoryLimitMb: 1024 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    fireEvent.change(wakeInterval()!, { target: { value: '20' } })
    fireEvent.change(memoryInput()!, { target: { value: '256' } })
    expect(document.querySelectorAll('[data-action="settings-save"]')).toHaveLength(1)
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(2))
    expect(puts().map((put) => put.body)).toEqual([
      { resources: { monitoringWakeIntervalMinutes: 20 } },
      { resources: { memoryLimitMb: 256 } },
    ])
  })

  it('stops a save batch when the user opens another settings section mid-save', async () => {
    serve({ monitoringWakeIntervalMinutes: 10, memoryLimitMb: 1024 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    fireEvent.change(wakeInterval()!, { target: { value: '20' } })
    fireEvent.change(memoryInput()!, { target: { value: '256' } })
    let release!: (response: Response) => void
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      requests.push({ method: init?.method ?? 'GET', url: String(input), body: JSON.parse(String(init?.body)) })
      return new Promise<Response>((resolve) => { release = resolve })
    })
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(1))
    const preferences = document.querySelector<HTMLAnchorElement>('a[href="/settings/global/preferences"]')!
    fireEvent.click(preferences)
    await waitFor(() => expect(document.querySelector('[data-slot="resources-section"]')).toBeNull())
    await act(async () => release(new Response(JSON.stringify({}), { status: 500, headers: { 'content-type': 'application/json' } })))
    // The memory write belonged to the page the user left: it never starts.
    expect(puts()).toHaveLength(1)
  })

  it('discards typed drafts from the bar', async () => {
    serve({ monitoringWakeIntervalMinutes: 10, memoryLimitMb: 1024 })
    renderResources()
    await waitFor(() => expect(wakeInterval()).not.toBeNull())
    fireEvent.change(wakeInterval()!, { target: { value: '20' } })
    fireEvent.change(memoryInput()!, { target: { value: '2048' } })
    fireEvent.click(barDiscard()!)
    expect(wakeInterval()!.value).toBe('10')
    expect(memoryInput()!.value).toBe('1024')
    expect(saveBar()).toBeNull()
    expect(puts()).toHaveLength(0)
  })

  it('rejects a memory limit below the floor — Save stays disabled and nothing is PUT', async () => {
    serve()
    renderResources()
    await waitFor(() => expect(memoryInput()).not.toBeNull())

    for (const bad of ['12', '1024.5', '-1']) {
      fireEvent.change(memoryInput()!, { target: { value: bad } })
      expect(barSave()!.disabled).toBe(true)
      expect(document.querySelector('[data-slot="resources-memory-invalid"]')).not.toBeNull()
    }
    expect(puts()).toHaveLength(0)
  })

  it('worktree retention is NOT here — it stayed with the project', async () => {
    serve()
    renderResources()
    await waitFor(() => expect(parallelSelect()).not.toBeNull())
    expect(document.querySelector('[data-slot="resources-worktree-retention"]')).toBeNull()
    expect(screen.queryByText('Keep last N worktrees')).toBeNull()
  })

  it('renders and saves New task On/Off/Inherit policy', async () => {
    serve()
    renderResources()
    const autonomous = await screen.findByLabelText('Autonomous by default')
    const worktree = screen.getByLabelText('Use a worktree by default')
    expect(selectedValue(autonomous)).toBe('inherit')
    expect(screen.getByText(/Source-dependent — skills on, workflows off/)).toBeTruthy()

    await chooseOption(autonomous, 'Off')
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({
      composerDefaults: { autonomous: false },
    }))
    await chooseOption(worktree, 'On')
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({
      composerDefaults: { worktree: true },
    }))
  })

  it.each([true, false])('renders explicit task defaults and inherited %s captions', async (value) => {
    const state = serve()
    state.composerDefaults = {
      autonomous: value,
      worktree: value,
      inheritedAutonomous: value,
      inheritedWorktree: value,
    }
    renderResources()

    const autonomous = await screen.findByLabelText('Autonomous by default')
    const worktree = screen.getByLabelText('Use a worktree by default')
    expect(selectedValue(autonomous)).toBe(value ? 'on' : 'off')
    expect(selectedValue(worktree)).toBe(value ? 'on' : 'off')
    expect(within(autonomous.closest('label')!).getByText(`Inherited: ${value ? 'On' : 'Off'}`)).toBeTruthy()
    expect(within(worktree.closest('label')!).getByText(`Inherited: ${value ? 'On' : 'Off'}`)).toBeTruthy()
  })

  it.each(['Autonomous by default', 'Use a worktree by default'])('saves on, off and inherit for %s', async (label) => {
    serve()
    renderResources()
    const select = await screen.findByLabelText<HTMLButtonElement>(label)
    const key = label === 'Autonomous by default' ? 'autonomous' : 'worktree'

    for (const [option, value, name] of [['on', true, 'On'], ['off', false, 'Off'], ['inherit', null, 'Inherit environment']] as const) {
      await chooseOption(select, name)
      await waitFor(() => expect(puts().at(-1)?.body).toEqual({ composerDefaults: { [key]: value } }))
      await waitFor(() => expect(select.disabled).toBe(false))
      expect(selectedValue(select)).toBe(option)
    }
    expect(puts()).toHaveLength(3)
  })

  it('reports wake interval and memory limit dirty state to the reload guard across edit, Save, and C6 revert', async () => {
    const stop = trackTyping()
    try {
      serve({ monitoringWakeIntervalMinutes: 10, memoryLimitMb: 1024 })
      renderResources()
      await waitFor(() => expect(wakeInterval()).not.toBeNull())
      expect(hasUnsentInput()).toBe(false)

      // Wake interval: edit -> Save -> type old value back -> revert.
      wakeInterval()!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(wakeInterval()!, { target: { value: '20' } })
      wakeInterval()!.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(barSave()!)
      await waitFor(() => expect(saveBar()?.getAttribute('data-state')).toBe('saved'))
      expect(hasUnsentInput()).toBe(false)

      fireEvent.change(wakeInterval()!, { target: { value: '10' } })
      wakeInterval()!.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.change(wakeInterval()!, { target: { value: '20' } })
      expect(hasUnsentInput()).toBe(false)

      // Memory limit: edit -> Save -> type old value back -> revert.
      memoryInput()!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(memoryInput()!, { target: { value: '2048' } })
      memoryInput()!.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(barSave()!)
      await waitFor(() => expect(saveBar()?.getAttribute('data-state')).toBe('saved'))
      expect(hasUnsentInput()).toBe(false)

      fireEvent.change(memoryInput()!, { target: { value: '1024' } })
      memoryInput()!.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.change(memoryInput()!, { target: { value: '2048' } })
      expect(hasUnsentInput()).toBe(false)
    } finally {
      stop()
    }
  })
})

describe('host load limits', () => {
  it('omits an untouched memory pair when another client saved it before a CPU edit', async () => {
    const state = serve()
    renderResources()
    const stop = await screen.findByLabelText('CPU stop (%)')
    state.resources.memoryWatermarks = { high: .92, low: .72 }
    fireEvent.change(stop, { target: { value: '81' } })
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(state.resources.memoryWatermarks).toEqual({ high: .92, low: .72 })
    expect(puts()[0]?.body).toEqual({ resources: { cpuWatermarks: { high: .81, low: .65 } } })
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Memory stop (%)').value).toBe('92'))
  })

  it('keeps cached drafts after a failed refetch and omits formatting-only CPU edits', async () => {
    const state = serve()
    const client = gateSeededClient()
    renderResources(client)
    const stop = await screen.findByLabelText('CPU stop (%)')
    fireEvent.change(stop, { target: { value: '85.00' } })
    fireEvent.change(screen.getByLabelText('Memory resume (%)'), { target: { value: '68' } })
    state.resources.cpuWatermarks = { high: .9, low: .6 }
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 400 }))
    await act(() => client.refetchQueries({ queryKey: workspaceQueryKeys.config }))
    expect(client.getQueryState(workspaceQueryKeys.config)?.status).toBe('error')
    expect(screen.getByLabelText<HTMLInputElement>('Memory resume (%)').value).toBe('68')
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0]?.body).toEqual({ resources: { memoryWatermarks: { high: .85, low: .68 } } })
    expect(state.resources.cpuWatermarks).toEqual({ high: .9, low: .6 })
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('CPU stop (%)').value).toBe('90'))
  })

  it('saves fractional pairs together and keeps typed thresholds across instant saves', async () => {
    const state = serve({ cpuWatermarks: { low: .291, high: .853 } })
    renderResources()
    const cpu = await screen.findByLabelText<HTMLInputElement>('CPU resume (%)')
    expect(cpu.value).toBe('29.1')
    expect(screen.getByLabelText<HTMLInputElement>('CPU stop (%)').value).toBe('85.3')
    fireEvent.change(cpu, { target: { value: '63.8' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Host load limits' }))
    await waitFor(() => expect(state.resources.loadAware).toBe(true))
    await waitFor(() => expect(barSave()?.disabled).toBe(false))
    expect(cpu.value).toBe('63.8')
    fireEvent.change(screen.getByLabelText('Memory resume (%)'), { target: { value: '71' } })
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()).toHaveLength(2))
    expect(puts()[1]?.body).toEqual({ resources: {
      cpuWatermarks: { low: .638, high: .853 }, memoryWatermarks: { low: .71, high: .85 },
    } })
  })

  it('follows new saved percentages after formatting-only edits but keeps real and invalid drafts', async () => {
    const state = serve()
    renderResources()
    const stop = await screen.findByLabelText<HTMLInputElement>('CPU stop (%)')
    const resume = screen.getByLabelText<HTMLInputElement>('CPU resume (%)')
    const memory = screen.getByLabelText<HTMLInputElement>('Memory stop (%)')
    const invalid = screen.getByLabelText<HTMLInputElement>('Memory resume (%)')
    fireEvent.change(stop, { target: { value: '85.00' } })
    fireEvent.change(resume, { target: { value: '65.0' } })
    fireEvent.change(memory, { target: { value: '88' } })
    fireEvent.change(invalid, { target: { value: '7.' } })

    // Another client saved new limits. The next instant save returns that merged config.
    state.resources.cpuWatermarks = { high: .9, low: .6 }
    state.resources.memoryWatermarks = { high: .92, low: .72 }
    fireEvent.click(screen.getByRole('switch', { name: 'Host load limits' }))
    await waitFor(() => expect(stop.value).toBe('90'))
    expect(resume.value).toBe('60')
    expect(memory.value).toBe('88')
    expect(invalid.value).toBe('7.')
    expect(barSave()?.disabled).toBe(true)
    fireEvent.change(invalid, { target: { value: '73' } })
    await waitFor(() => expect(barSave()?.disabled).toBe(false))
    fireEvent.click(barSave()!)
    await waitFor(() => expect(puts()[1]?.body).toEqual({ resources: {
      memoryWatermarks: { high: .88, low: .73 },
    } }))
    expect(state.resources.cpuWatermarks).toEqual({ high: .9, low: .6 })
  })

  it('rejects malformed or unordered thresholds and discards to the saved zero', async () => {
    serve({ memoryWatermarks: { low: 0, high: .85 } })
    renderResources()
    const memory = await screen.findByLabelText<HTMLInputElement>('Memory resume (%)')
    for (const value of ['', ' ', '-1', 'Infinity', '0x10', '1e1', '1.', '1,2', '85', '86', '101']) {
      fireEvent.change(memory, { target: { value } })
      expect(barSave()?.disabled).toBe(true)
    }
    fireEvent.click(barDiscard()!)
    expect(memory.value).toBe('0')
    expect(puts()).toEqual([])
  })
})

it('keeps unsaved limits on live refresh and a failed save, then retries', async () => {
  const state = serve()
  const fallback = vi.mocked(fetch).getMockImplementation()!
  let fail = true
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (String(input).endsWith('/workspace/resources')) return Response.json({ state: 'unavailable' })
    if (init?.method === 'PUT' && fail) {
      fail = false
      return Response.json({ error: 'Refused changes' }, { status: 400 })
    }
    return fallback(input, init)
  })
  renderResources()
  const cpu = await screen.findByLabelText<HTMLInputElement>('CPU stop (%)')
  fireEvent.change(cpu, { target: { value: '81.75' } })
  fireEvent.change(memoryInput()!, { target: { value: '1024' } })
  await screen.findByText('No fresh readings. Count limits still apply.')
  fireEvent.click(barSave()!)
  await screen.findByText(/Refused changes/)
  expect(cpu.value).toBe('81.75')
  expect(memoryInput()?.value).toBe('1024')
  await waitFor(() => expect(barSave()?.disabled).toBe(false))
  fireEvent.click(barSave()!)
  await waitFor(() => expect(state.resources.cpuWatermarks?.high).toBe(.8175))
  await waitFor(() => expect(state.resources.memoryLimitMb).toBe(1024))
})

it('shows a critical memory hold without inventing a CPU reading', async () => {
  serve({ loadAware: true })
  const fallback = vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (String(input).endsWith('/workspace/resources')) {
      return Response.json({ state: 'memory-only', reason: 'host-memory', memoryPct: 96, freshForMs: 6000 })
    }
    return fallback(input, init)
  })
  renderResources()
  await screen.findByText('Waiting for memory use to fall')
  await screen.findByText('Memory 96.0% · CPU unavailable')
  expect(screen.queryByText('No fresh readings. Count limits still apply.')).toBeNull()
})

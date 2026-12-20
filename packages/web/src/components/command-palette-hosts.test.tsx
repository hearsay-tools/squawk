// real-clock: palette debounce and Testing Library waitFor use real timers.
import { onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mainQueryKeys } from '@/api/hosts'
import { workspaceQueryKeys } from '@/api/query-keys'
import { openCommandPalette } from '@/components/command-palette'
import { resetHostContextForTests } from '@/lib/host-context'
import {
  jsonResponse,
  makeHostProjectsEntry,
  makeHostRunEntry,
  makeHostRunSummary,
  makeHostsProjectsResponse,
  makeProject,
} from '@/test/multi-host.testkit'
import { mountPaletteWithHosts } from './command-palette-hosts.testkit'

beforeEach(() => { resetHostContextForTests() })
afterEach(() => { cleanup(); resetHostContextForTests(); localStorage.clear(); vi.unstubAllGlobals() })

describe('CommandPalette multi-host search (hearsay-tools/squawk#4541)', () => {
  it('shows local matches immediately while remote search is pending, then merges host links, real Enter/anchor navigation, unanswered hosts, and caps', async () => {
    let releaseRemote!: (response: Response) => void
    const pendingRemote = new Promise<Response>((resolve) => { releaseRemote = resolve })
    const { onNavigateHostHref } = mountPaletteWithHosts({
      localRuns: [makeHostRunSummary('local-1', { title: 'Deploy pipeline local' })],
      hosts: [
        makeHostProjectsEntry('lab-a', 'connected', [makeProject('api', 'Remote API')], 'Lab A'),
        makeHostProjectsEntry('lab-off', 'unreachable', null, 'Lab Off'),
      ],
      hostsSearch: { deploy: pendingRemote },
    })

    act(() => openCommandPalette())
    const input = await screen.findByRole('combobox')
    fireEvent.change(input, { target: { value: 'deploy' } })

    await waitFor(() => expect(document.querySelector('[data-slot="palette-task"][data-run-id="local-1"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="palette-task"][data-run-id="remote-1"]')).toBeNull()

    releaseRemote(jsonResponse({
      runs: [
        makeHostRunEntry('lab-a', 'api', 'remote-1', { title: 'Deploy pipeline remote' }),
        makeHostRunEntry('lab-a', 'web', 'remote-1', { title: 'Deploy pipeline remote' }),
      ],
      truncated: [{ hostId: 'lab-a', projectId: 'api' }],
      unanswered: [{ hostId: 'lab-off', label: 'Lab Off', state: 'unreachable', reason: 'not-connected' }],
    }))

    await waitFor(() => expect(document.querySelectorAll('[data-slot="palette-task"][data-run-id="remote-1"]')).toHaveLength(2))
    const remoteValues = [...document.querySelectorAll('[data-slot="palette-task"][data-run-id="remote-1"]')].map((el) => el.getAttribute('data-value'))
    expect(new Set(remoteValues).size).toBe(2)
    const remoteLink = document.querySelector('[data-slot="palette-host-task-link"]') as HTMLAnchorElement
    expect(remoteLink.getAttribute('href')).toBe('/h/lab-a/p/api/tasks/remote-1')
    expect(remoteLink.textContent).toContain('Lab A')
    expect(remoteLink.textContent).toContain('Remote API')
    expect(document.querySelector('[data-slot="host-search-unanswered"]')?.textContent).toBe('Not searched: Lab Off (offline).')
    expect(document.querySelector('[data-slot="palette-search-truncated"]')?.textContent).toContain('Remote API (Lab A)')

    // Editing the query immediately clears stale unanswered/truncation notices until the new debounced query settles.
    fireEvent.change(input, { target: { value: 'destroy' } })
    expect(document.querySelector('[data-slot="host-search-unanswered"]')).toBeNull()
    expect(document.querySelector('[data-slot="palette-search-truncated"]')).toBeNull()
    fireEvent.change(input, { target: { value: 'deploy' } })
    await waitFor(() => expect(document.querySelector('[data-slot="host-search-unanswered"]')).not.toBeNull())

    // Real Enter key on the remote item (ArrowDown past local-1 -> Enter) invokes host navigation.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onNavigateHostHref).toHaveBeenCalledTimes(1)
    expect(onNavigateHostHref).toHaveBeenCalledWith('/h/lab-a/p/api/tasks/remote-1')

    // Reopen and test real anchor click: closes dialog without double-firing onNavigateHostHref.
    vi.mocked(onNavigateHostHref).mockClear()
    act(() => openCommandPalette())
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'deploy' } })
    await waitFor(() => expect(document.querySelector('[data-slot="palette-host-task-link"]')).not.toBeNull())
    const anchor = document.querySelector('[data-slot="palette-host-task-link"]') as HTMLAnchorElement
    anchor.addEventListener('click', (e) => e.preventDefault(), { once: true })
    fireEvent.click(anchor)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onNavigateHostHref).not.toHaveBeenCalled()
  })

  it('marks a search answered only after the saved hosts are known and their search answered', async () => {
    let releaseDirectory!: (response: Response) => void
    const hosts = [makeHostProjectsEntry('lab-a', 'connected', [makeProject('api', 'Remote API')], 'Lab A')]
    const { client, requests } = mountPaletteWithHosts({
      hostsDirectory: new Promise<Response>((resolve) => { releaseDirectory = resolve }),
    })
    act(() => openCommandPalette())
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'deploy' } })
    // The local run search answers while the directory read is still held.
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.runsSearch('deploy'))?.status).toBe('success'))
    const list = document.querySelector('[cmdk-list]')
    expect(list?.getAttribute('data-answered-search')).toBeNull()

    releaseDirectory(jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject('local-app', 'Local App')], hosts })))
    await waitFor(() => expect(list?.getAttribute('data-answered-search')).toBe('deploy'))
    expect(requests.some((url) => url.startsWith('/api/v1/hosts/runs-search?q=deploy'))).toBe(true)
  })

  it('never marks a search answered when the saved hosts could not be read', async () => {
    const { client } = mountPaletteWithHosts({ hostsDirectory: Promise.resolve(jsonResponse({ error: 'forbidden' }, 403)) })
    act(() => openCommandPalette())
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'deploy' } })
    await waitFor(() => expect(client.getQueryState(mainQueryKeys.hostsProjects)?.status).toBe('error'))
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.runsSearch('deploy'))?.status).toBe('success'))
    expect(document.querySelector('[cmdk-list]')?.getAttribute('data-answered-search')).toBeNull()
  })

  it('does not mark a cached host search answered while its refetch is paused offline', async () => {
    const { client } = mountPaletteWithHosts({
      hosts: [makeHostProjectsEntry('lab-a', 'connected', [makeProject('api', 'Remote API')], 'Lab A')],
    })
    act(() => openCommandPalette())
    const input = await screen.findByRole('combobox')
    await waitFor(() => expect(client.getQueryState(mainQueryKeys.hostsProjects)?.status).toBe('success'))
    // A fresh local answer and a long-stale host answer: only the host search refetches.
    client.setQueryData(workspaceQueryKeys.runsSearch('deploy'), { runs: [], truncated: [] })
    client.setQueryData(mainQueryKeys.hostsRunsSearch('deploy'), { runs: [], truncated: [], unanswered: [] }, { updatedAt: 1 })
    onlineManager.setOnline(false)
    try {
      fireEvent.change(input, { target: { value: 'deploy' } })
      const list = document.querySelector('[cmdk-list]')
      await waitFor(() => expect(client.getQueryState(mainQueryKeys.hostsRunsSearch('deploy'))).toMatchObject({ status: 'success', fetchStatus: 'paused' }))
      expect(list?.getAttribute('data-answered-search')).toBeNull()
      onlineManager.setOnline(true)
      await waitFor(() => expect(list?.getAttribute('data-answered-search')).toBe('deploy'))
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it('aborts an in-flight remote search when superseded by a newer query or when the palette closes', async () => {
    const never = new Promise<Response>(() => {})
    const { searchSignals } = mountPaletteWithHosts({
      hosts: [makeHostProjectsEntry('lab-a', 'connected', [makeProject('api', 'Remote API')], 'Lab A')],
      hostsSearch: { de: never, dep: never },
    })
    act(() => openCommandPalette())
    const input = await screen.findByRole('combobox')
    fireEvent.change(input, { target: { value: 'de' } })
    await waitFor(() => expect(searchSignals.some((entry) => entry.q === 'de')).toBe(true))
    const firstSignal = searchSignals.find((entry) => entry.q === 'de')!.signal!
    expect(firstSignal.aborted).toBe(false)

    fireEvent.change(input, { target: { value: 'dep' } })
    await waitFor(() => expect(searchSignals.some((entry) => entry.q === 'dep')).toBe(true))
    expect(firstSignal.aborted).toBe(true)

    const secondSignal = searchSignals.find((entry) => entry.q === 'dep')!.signal!
    expect(secondSignal.aborted).toBe(false)
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(secondSignal.aborted).toBe(true)
  })

  it('shows unanswered notice on empty matches/error and never refetches /hosts/projects on mount with zero hosts', async () => {
    mountPaletteWithHosts({
      hosts: [makeHostProjectsEntry('lab-off', 'paused', null, 'Lab Off')],
      hostsSearchError: true,
    })
    act(() => openCommandPalette())
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'zzz' } })
    await waitFor(() => expect(document.querySelector('[data-slot="host-search-unanswered"]')?.textContent).toBe('Could not search remote hosts.'))
    expect(screen.getByText('Nothing matches.')).toBeTruthy()
    cleanup()

    // Seed a stale (>30 s old) clean zero-host response and open ⌘K: zero new /hosts/projects requests.
    const { client, requests } = mountPaletteWithHosts({ hosts: [] })
    client.setQueryData(
      mainQueryKeys.hostsProjects,
      makeHostsProjectsResponse({ localProjects: [makeProject('local-app', 'Local App')], hosts: [] }),
      { updatedAt: Date.now() - 60_000 },
    )
    act(() => openCommandPalette())
    await screen.findByRole('combobox')
    expect(requests.filter((url) => url === '/api/v1/hosts/projects')).toEqual([])
  })

  it.each([
    { label: 'zero saved hosts at root', hostPrefix: null },
    { label: 'host-prefixed palette (/h/lab-a)', hostPrefix: 'lab-a' },
  ])('$label never calls /api/v1/hosts/runs-search', async ({ hostPrefix }) => {
    const { requests } = mountPaletteWithHosts({
      hostPrefix,
      localRuns: [makeHostRunSummary('r1', { title: 'Deploy local' })],
      hosts: [],
    })
    act(() => openCommandPalette())
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'deploy' } })
    await waitFor(() => expect(requests.some((url) => url.includes('/workspace/runs-search?'))).toBe(true))
    expect(requests.some((url) => url.includes('/api/v1/hosts/runs-search'))).toBe(false)
    expect(document.querySelector('[data-slot="host-search-unanswered"]')).toBeNull()
  })
})
